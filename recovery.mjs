// Local to one account. SQLite serializes short metadata operations between
// overlapping plugin hosts. Never keep a transaction open across an await.
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { createHash, createHmac, randomBytes } from "node:crypto"

const require = createRequire(import.meta.url)
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")
export const instance = randomBytes(8).toString("hex")
const logKey = randomBytes(32)
export const tag = value => createHmac("sha256", logKey).update(JSON.stringify(value)).digest("hex").slice(0, 16)
export const enabled = () => process.env.AGY_TUI_RECOVERY !== "0"
const running = pid => {
  if (!Number.isSafeInteger(pid) || pid < 1) return false
  try { process.kill(pid, 0); return true } catch (err) { return err.code !== "ESRCH" }
}

function open(home) {
  const file = path.join(home, "agy-tui-recovery.sqlite")
  fs.closeSync(fs.openSync(file, "a", 0o600))
  if (process.versions.bun) return new (require("bun:sqlite").Database)(file)
  return new (require("node:sqlite").DatabaseSync)(file)
}

export function locked(home, work) {
  const db = open(home)
  try {
    db.exec(`PRAGMA busy_timeout=200;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS owners (id TEXT PRIMARY KEY, pid INTEGER, helper INTEGER, updated INTEGER);
      CREATE TABLE IF NOT EXISTS waits (key TEXT PRIMARY KEY, token TEXT, expires INTEGER, data TEXT)`)
    const result = work(db)
    db.exec("COMMIT")
    return result
  } finally {
    db.close()
  }
}

// A helper can still be shutting down after its parent exits. A reused PID
// or an inaccessible process conservatively prevents takeover.
function foreign(row) {
  return row && row.pid !== process.pid && (running(row.pid) || running(row.helper))
}

export function claim(db, id, helper = null) {
  const row = db.prepare("SELECT * FROM owners WHERE id=?").get(id)
  if (foreign(row)) return false
  const active = helper ?? (row?.pid === process.pid ? row.helper : null)
  db.prepare("INSERT OR REPLACE INTO owners VALUES(?,?,?,?)").run(id, process.pid, active, Date.now())
  return true
}

export function protectedIds(home) {
  return locked(home, db => {
    const ids = new Set()
    const cutoff = Date.now() - 86400_000
    for (const row of db.prepare("SELECT * FROM owners").all()) {
      if (foreign(row)) ids.add(row.id)
      else if (row.updated < cutoff && !running(row.helper)) db.prepare("DELETE FROM owners WHERE id=?").run(row.id)
    }
    db.prepare("DELETE FROM waits WHERE expires<=?").run(Date.now())
    return ids
  })
}

const waitKey = (scope, type, id) => digest([scope, type, id])
// A crashed host can leave its temporary directories behind. A path alone
// never grants permission to clear one. Bind a random marker to the actual
// directory identity while the old terminal still owns it.
function folderTag(dir, token, original = dir) {
  const stat = fs.lstatSync(dir)
  if (!stat.isDirectory() || stat.isSymbolicLink()) return null
  return digest([token, original, stat.dev, stat.ino, stat.birthtimeMs])
}

function markFolder(dir, token) {
  if (!dir || process.env.AGY_TUI_KEEP) return
  try {
    const tag = folderTag(dir, token)
    if (!tag) return
    fs.writeFileSync(path.join(dir, ".agy-tui-" + token), "", { flag: "wx", mode: 0o600 })
    return tag
  } catch { return null }
}

// Called only from folderAt, after the temporary parent and basename,
// the dead owner and helper, and the single-use snapshot have been checked.
export function clearAbandoned(dir, token, expected) {
  if (!expected || !/^[a-f0-9]{32}$/.test(token) || process.env.AGY_TUI_KEEP) return
  if (folderTag(dir, token) !== expected) return
  const marker = path.join(dir, ".agy-tui-" + token)
  if (!fs.lstatSync(marker).isFile()) return
  const retired = dir + ".retired-" + randomBytes(16).toString("hex")
  fs.renameSync(dir, retired)
  if (folderTag(retired, token, dir) !== expected) return
  fs.rmSync(retired, { recursive: true, force: true })
}

const callKey = call => {
  const fn = call?.function
  if (typeof call?.id !== "string" || !call.id || typeof fn?.name !== "string" || !fn.name) return null
  let args = fn.arguments
  if (typeof args === "string") {
    try { args = JSON.parse(args) } catch { return null }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return null
  return digest([call.id, fn.name, args])
}

// The recovery point is the last *completed* answer. A pending MCP
// exchange cannot be reconnected to a new terminal by its database id.
export function remember(home, turn, options) {
  const { scope, fit, messages, checkpoint } = turn
  const { calls, sent, wait, parallel, text } = options
  const type = calls ? "tool" : "interrupt"
  const context = turn.context()
  const ids = calls?.map(c => c.id)
  const fingerprints = calls?.map(callKey)
  if (calls && (!ids.length || new Set(ids).size !== ids.length || fingerprints.includes(null))) return null
  const key = waitKey(scope, type, ids?.[0] ?? "")
  const token = randomBytes(16).toString("hex")
  const now = Date.now()
  const anchor = checkpoint?.lent && !turn.historyCut && checkpoint.id === context.conversation && checkpoint.fit === fit
    ? checkpoint.revision : null
  const data = {
    version: 1, type, host: instance, pid: process.pid, helper: context.helper_pid,
    request: context.request, conversation: context.conversation, idx: context.idx,
    at: now, fit, parallel, count: messages.length, prefix: digest(messages),
    workspace: anchor && markFolder(turn.place?.ws, token), toolHome: anchor && markFolder(turn.place?.ownHome, token),
    calls: fingerprints, text: text ? digest(text) : null,
    sent: sent ? digest(sent) : null,
    anchor,
  }
  locked(home, db => {
    db.prepare("DELETE FROM waits WHERE expires<=?").run(now)
    db.prepare("INSERT OR REPLACE INTO waits VALUES(?,?,?,?)").run(key, token, now + wait, JSON.stringify(data))
    db.exec("DELETE FROM waits WHERE rowid IN (SELECT rowid FROM waits ORDER BY rowid DESC LIMIT -1 OFFSET 128)")
  })
  return { key, token }
}

export function discard(home, ticket, place) {
  locked(home, db => db.prepare("DELETE FROM waits WHERE key=? AND token=?").run(ticket.key, ticket.token))
  for (const dir of [place?.ws, place?.ownHome]) {
    if (dir) {
      try { fs.unlinkSync(path.join(dir, ".agy-tui-" + ticket.token)) } catch {}
    }
  }
}

export function consume(db, ticket) {
  const { key, token } = ticket
  const row = db.prepare("SELECT token FROM waits WHERE key=? AND expires>?").get(key, Date.now())
  if (row?.token !== token) return false
  db.prepare("DELETE FROM waits WHERE key=? AND token=?").run(key, token)
  return true
}

function matchTools(data, messages, at, results) {
  const msg = messages[at]
  const calls = msg?.tool_calls
  if (at !== data.count || !Array.isArray(calls) || calls.length !== data.calls.length ||
      calls.some((c, i) => callKey(c) !== data.calls[i])) return "calls_changed"
  if ((msg.content ? digest(msg.content) : null) !== data.text || msg.function_call || msg.audio || msg.refusal) return "assistant_changed"
  const ids = new Set(calls.map(c => c.id))
  if (ids.size !== calls.length || results.length !== ids.size ||
      results.some(m => m.role !== "tool" || !ids.delete(m.tool_call_id))) return "results_incomplete"
  if (messages.slice(at + 1 + results.length).some(m => m?.role !== "user")) return "tail_changed"
  if (results.some(m => !Object.hasOwn(m, "content") || m.content == null)) return "missing_result"
  if (messages.slice(0, at).some(m => m.tool_calls?.some?.(c => calls.some(a => a.id === c.id)))) return "reused_id"
  return null
}

function matchCancel(data, messages) {
  let i = data.count
  const msg = messages[i]
  if (msg?.role === "assistant") {
    const c = msg.content
    const text = Array.isArray(c) && c.length === 1 && c[0]?.type === "text" ? c[0].text : c
    if (typeof text !== "string" || !text.trim() || digest(text) !== data.sent ||
        Object.keys(msg).some(k => !["role", "content"].includes(k))) return "reply_changed"
    i++
  }
  return i >= messages.length || messages.slice(i).some(m => m?.role !== "user") ? "tail_changed" : null
}

export async function findRecovery(home, { scope, messages, fit, parallel, at, results, signal }) {
  if (!enabled() || !scope || !Array.isArray(messages)) return null
  const type = results ? "tool" : "interrupt"
  const id = results ? messages[at]?.tool_calls?.[0]?.id : ""
  if (results && !id) return null
  const key = waitKey(scope, type, id)
  const row = locked(home, db => db.prepare("SELECT * FROM waits WHERE key=?").get(key))
  if (!row) return null
  const data = JSON.parse(row.data)
  if (data.host === instance) return null
  const reject = reason => ({ data, reason })
  if (type === "interrupt" && digest(messages.slice(0, data.count)) !== data.prefix) return null
  if (data.version !== 1 || data.type !== type || row.expires <= Date.now()) return reject("expired")
  if (!Number.isSafeInteger(data.pid) || data.pid < 1 || !Number.isSafeInteger(data.helper) || data.helper < 1) return reject("owner_unknown")
  if (!Number.isSafeInteger(data.count) || data.count < 1 || (results && !Array.isArray(data.calls))) return reject("invalid_record")
  if (running(data.pid)) return reject("owner_active")
  if (data.fit !== fit || data.parallel !== parallel) return reject("settings_changed")
  if (results && digest(messages.slice(0, data.count)) !== data.prefix) return reject("history_changed")
  const reason = results ? matchTools(data, messages, at, results) : matchCancel(data, messages)
  if (reason) return reject(reason)
  if (!data.anchor) return reject("no_prior_snapshot")
  // stdin closes with the host, but the helper may still be flushing.
  const until = performance.now() + 1500
  while (running(data.helper)) {
    if (signal?.aborted || performance.now() >= until) return reject("helper_active")
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return { data, key, token: row.token }
}
