import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { consume, discard, findRecovery, locked, remember, clearAbandoned } from "./recovery.mjs"
import { saveKept, routeEvidence } from "./index.mjs"

async function temporary(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-recovery-test-"))
  try { await run(dir) }
  finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

const calls = ["a", "b", "c"].map((id, i) => ({
  id, type: "function", function: {
    name: i === 2 ? "futureProbe" : "mcp__demo__extract",
    arguments: JSON.stringify({ label: "private-argument", index: i }),
  },
}))
const prefix = [{ role: "user", content: "private request" }]
const results = calls.map(c => ({ role: "tool", tool_call_id: c.id, content: "private output" })).reverse()
const turn = {
  scope: "scope", fit: "fit", messages: prefix, checkpoint: { lent: true, id: "conv", revision: "rev", fit: "fit" },
  context: () => ({ conversation: "conv", request: "id", helper_pid: 2147483645 }),
}
const request = {
  scope: "scope", fit: "fit", parallel: true, at: 1, results,
  messages: [...prefix, { role: "assistant", tool_calls: calls }, ...results, { role: "user", content: "keep me" }],
}

function previous(home, options = {}) {
  const ticket = remember(home, turn, { wait: 60_000, calls, parallel: true, ...options })
  locked(home, db => {
    const row = db.prepare("SELECT data FROM waits WHERE key=?").get(ticket.key)
    const old = { ...JSON.parse(row.data), host: "earlier", pid: 2147483646 }
    db.prepare("UPDATE waits SET data=? WHERE key=?").run(JSON.stringify(old), ticket.key)
  })
  return ticket
}

test("recovery pairs parallel MCP and future tools by id, keeps only digests and consumes once", () => temporary(async home => {
  previous(home)
  const ticket = await findRecovery(home, request)
  expect(ticket.data.anchor).toBe("rev")
  expect(ticket.reason).toBeUndefined()
  const contents = fs.readFileSync(path.join(home, "agy-tui-recovery.sqlite"))
  for (const word of ["private request", "private output", "private-argument", "futureProbe"]) expect(contents.includes(word)).toBe(false)
  expect(locked(home, db => consume(db, ticket))).toBe(true)
  expect(locked(home, db => consume(db, ticket))).toBe(false)
  expect(await findRecovery(home, request)).toBeNull()
}))

test("recovery rejects ambiguous, incomplete, modified or differently scoped tool results", () => temporary(async home => {
  previous(home)
  expect(await findRecovery(home, { ...request, scope: "other" })).toBeNull()
  for (const change of [
    r => { r.fit = "other" },
    r => { r.parallel = false },
    r => { r.messages[0].content += " edited" },
    r => { r.messages[1].tool_calls[1].function.arguments = "{}" },
    r => { r.messages[1].tool_calls[1].function.name = "other" },
    r => { r.messages[1].tool_calls[2].id = "d" },
    r => { r.results[0].tool_call_id = "a" },
    r => { delete r.results[0].content },
    r => { r.results.pop() },
    r => { r.messages.push({ role: "developer", content: "change" }) },
  ]) {
    const input = structuredClone(request)
    change(input)
    expect((await findRecovery(home, input)).reason).toBeTruthy()
  }
  const stale = previous(home)
  const fresh = previous(home)
  discard(home, stale)
  expect((await findRecovery(home, request)).token).toBe(fresh.token)
  previous(home, { wait: -1 })
  expect((await findRecovery(home, request)).reason).toBe("expired")
}))

test("a live host or a missing snapshot blocks recovery", () => temporary(async home => {
  const ticket = previous(home)
  const set = changes => locked(home, db => {
    const current = JSON.parse(db.prepare("SELECT data FROM waits WHERE key=?").get(ticket.key).data)
    db.prepare("UPDATE waits SET data=? WHERE key=?").run(JSON.stringify({ ...current, ...changes }), ticket.key)
  })
  set({ pid: process.pid })
  expect((await findRecovery(home, request)).reason).toBe("owner_active")
  set({ pid: 2147483646, helper: null })
  expect((await findRecovery(home, request)).reason).toBe("owner_unknown")
  set({ helper: 2147483645, anchor: null })
  expect((await findRecovery(home, request)).reason).toBe("no_prior_snapshot")
}))

test("cancel recovery requires the exact emitted text or an omitted reply", () => temporary(async home => {
  previous(home, { calls: undefined, sent: "visible" })
  const follow = { scope: "scope", fit: "fit", parallel: true, messages: [...prefix, { role: "user", content: "new" }] }
  expect((await findRecovery(home, follow)).data.anchor).toBe("rev")
  follow.messages.splice(1, 0, { role: "assistant", content: "visible" })
  expect((await findRecovery(home, follow)).reason).toBeUndefined()
  follow.messages[1].content = "vis"
  expect((await findRecovery(home, follow)).reason).toBe("reply_changed")
  follow.messages[1] = { role: "assistant", content: "visible", tool_calls: calls }
  expect((await findRecovery(home, follow)).reason).toBe("reply_changed")
}))

test("a stale kept list preserves concurrent inserts and cannot resurrect a deletion", () => temporary(async home => {
  const record = id => ({ id, at: Date.now(), revision: id, replies: [] })
  const a = new Map([["one", record("one")]])
  const b = new Map([["two", record("two")]])
  const file = path.join(home, "agy-tui-conversations.json")
  const keys = () => JSON.parse(fs.readFileSync(file)).kept.map(e => e.key).sort()
  saveKept(home, a)
  saveKept(home, b)
  expect(keys()).toEqual(["one", "two"])
  const stale = new Map(a)
  saveKept(home, stale)
  a.delete("one")
  saveKept(home, a)
  stale.set("three", record("three"))
  saveKept(home, stale)
  expect(keys()).toEqual(["three", "two"])
  fs.writeFileSync(file, "{torn")
  saveKept(home, b)
  expect(fs.readFileSync(file, "utf8")).toBe("{torn")
}))

test("an unrelated directory is never cleared from its path alone", () => temporary(async home => {
  const file = path.join(home, "keep")
  fs.writeFileSync(file, "original")
  clearAbandoned(home, "a".repeat(32), "invalid")
  expect(fs.readFileSync(file, "utf8")).toBe("original")
}))

test("a config deadline alone is distinct from explicit fallback and stream inactivity", () => {
  expect(routeEvidence("AICode FetchConfig deadline exceeded")).toEqual({ config_timeout: true, ccpa_fallback: false })
  expect(routeEvidence("AICode FetchConfig deadline exceeded, falling back to CCPA")).toEqual({ config_timeout: true, ccpa_fallback: true })
  expect(routeEvidence("no stream progress in 240s")).toEqual({ config_timeout: false, ccpa_fallback: false })
})
