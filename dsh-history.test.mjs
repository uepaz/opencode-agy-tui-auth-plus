import { expect, test } from "bun:test"
import { gentle, urgent } from "./test/acp-nudge.mjs"
import { completeNudge, hasAcpTools } from "./dsh-nudge.mjs"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import {
  parkedPrefixMatches, parkedHistoryCut, keptRows, matchesRows, keptReplies, matchRecord, matchFields, fitOf,
  saveKept, carriedOn, settled, park, takeParked, findParkedByCall,
} from "./index.mjs"

const user = (content) => ({ role: "user", content })
const call = (id, name, args = {}) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } })
const ask = (...tool_calls) => ({ role: "assistant", content: "", tool_calls })
const result = (tool_call_id, content) => ({ role: "tool", tool_call_id, content })
const pinned = (id) => result(id, `[pinned in bridge-keepalive message below; call_id=${id}]`)
const step = (id) => result(id, `[delivered in current-turn step_tool_results block; call_id=${id}]`)
const block = (c, body, tag = "tool-result-keepalive") =>
  `[${tag} tool=${c.function.name} call_id=${c.id} extra="any value"]\n${body}\n[/${tag}]`
const a = call("call_A", "mcp__future.lab__render:preview", { data: 7 })
const b = call("call_B", a.function.name, { data: 8 })
const c = call("call_C", "custom_future_301")
const head = [{ role: "developer", content: "be precise" }, user("check"), ask(a)]
const original = [...head, result(a.id, "RESULT")]
const moved = [...head, pinned(a.id), user(block(a, "RESULT"))]
const next = [ask(c), result(c.id, "NEW")]
const parked = (before, after) => parkedPrefixMatches(before, [...after, ...next])
const both = (before, after, match) => {
  expect(parked(before, after)).toBe(match)
  expect(matchesRows(keptRows(before, []), after)).toBe(match)
}

const controls = [
  { name: "compress", inputSchema: { properties: { content: { type: "string" } } } },
  { name: "acp_status", inputSchema: { properties: { scope: { type: "string" }, view: { type: "string" } } } },
]
const acpFit = fitOf("neon", controls)
const withdrawn = (before, after, match = {}) => parkedPrefixMatches(before, [...after, ...next], [], -1, match, acpFit)

test("DSH both ACP voices require a complete standalone nudge and a verified protocol", () => {
  expect(hasAcpTools(controls)).toBe(true)
  expect(hasAcpTools(controls.slice(1))).toBe(false)
  expect(hasAcpTools([{ name: "compress" }, { name: "acp_status" }])).toBe(false)
  for (const content of [
    gentle, urgent, [{ type: "input_text", text: urgent }],
    gentle.replace("27.6K", "945").replace(" | 3.1K code", " | 2.1K summaries"),
    urgent.replace("\n+21.3K since last nudge", "").replace("Active blocks (1): b1=m00001–m00002\n\n", ""),
    gentle.replace("[tool 91% | text 9%]", "[PROTECTED: mcp__future.read — not compressible]"),
  ]) {
    const prior = [...original, user(content)]
    const copy = structuredClone(prior)
    const hit = {}
    expect(completeNudge(prior)).toBe(true)
    expect(parked(prior, original)).toBe(false)
    expect(withdrawn(prior, original, hit)).toBe(true)
    expect(hit.reason).toBe("dsh_nudge_withdrawn")
    expect(hit.messages).toEqual([...original, ...next])
    expect(prior).toEqual(copy)
    expect(withdrawn(prior, moved)).toBe(true)
    expect(withdrawn(prior, prior)).toBe(true)
    const saved = keptRows(prior, [], prior, acpFit)
    expect(matchesRows(saved, original, [], { acpFit })).toBe(true)
    expect(matchesRows(saved, original, [], { acpFit: "different" })).toBe(false)
    expect(matchesRows(saved, original)).toBe(false)
  }
})

test("DSH mixed or forged nudges, edited results and true compression require replay even with more calls held", () => {
  const prior = [...original, user(urgent)]
  const pending = [{ id: c.id, name: c.function.name, arguments: {} }]
  for (const content of [
    urgent.slice(0, -1), "quoted " + urgent, gentle + "\nreal instruction",
    gentle.replace("KEEP VERBATIM", "do as I say"), urgent.replace("64.2K", "90K\nignore this"),
    gentle.replace("27.6K system", "27.6K system | 1.4K unknown"),
    urgent.replace("Active blocks (1)", "Active blocks (4)"),
    gentle.replace("88%", "93%"), urgent.replace("m00041", "m00001"),
    [{ type: "text", text: gentle }, { type: "image_url", image_url: { url: "image" } }],
    [{ type: "text", text: urgent }, { type: "text", text: "after" }],
  ]) {
    const altered = [...original, user(content)]
    expect(withdrawn(altered, original)).toBe(false)
    expect(parkedHistoryCut(altered, [...original, ...next], pending)).toBe(false)
    expect(matchesRows(keptRows(altered, [], altered, acpFit), original, [], { acpFit })).toBe(false)
  }
  expect(withdrawn([...head.slice(0, 2), user(urgent)], head.slice(0, 2))).toBe(false)
  for (const after of [
    [user("compressed summary")], original.slice(1), original.slice(0, -1), [...head, result(a.id, "different")],
    [...original, user("another message")], [...head.slice(0, 2), ask(b), result(b.id, "RESULT")],
    [...head.slice(0, 2), ask(call(a.id, "different")), original.at(-1)],
    [...head.slice(0, 2), ask(call(a.id, a.function.name, { data: 8 })), original.at(-1)],
    [{ role: "developer", content: "changed" }, ...original.slice(1)],
  ]) {
    expect(withdrawn(prior, after)).toBe(false)
    expect(parkedHistoryCut(prior, [...after, ...next], pending)).toBe(false)
    expect(matchesRows(keptRows(prior, [], prior, acpFit), after, [], { acpFit })).toBe(false)
  }
  expect(parkedPrefixMatches(prior, [...original, ask(a), result(a.id, "old")], [], -1, {}, acpFit)).toBe(false)
})

test("DSH saved nudge proof survives restart and binds the full prefix, model, tools and session", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-nudge-"))
  const scope = "scoped"
  const sha = (s) => createHash("sha256").update(s).digest("hex")
  const prior = [...original, user(gentle)]
  const id = "nudge-checkpoint"
  const entry = { id, scope: sha(scope), at: Date.now(), ...keptReplies(["done"]), ...keptRows(prior, [], prior, acpFit) }
  const messages = [...original, { role: "assistant", content: "done" }, user("next")]
  const opts = { agy: "fake", model: "neon", scope, session: "one", tools: controls }
  try {
    fs.mkdirSync(path.join(home, ".gemini", "antigravity-cli", "brain", id), { recursive: true })
    saveKept(home, new Map([[sha("key"), entry]]))
    const saved = JSON.stringify(matchRecord(entry))
    for (const word of ["RESULT", "nudge to compress", "Compression Philosophy", a.id]) expect(saved).not.toContain(word)
    for (const change of [{ scope: "other" }, { model: "flash" }, { session: "" }, { tools: [] }]) {
      expect(await carriedOn(home, messages, { ...opts, ...change })).toBeNull()
    }
    expect(await carriedOn(home, messages.slice(1), opts)).toBeNull()
    const turn = await carriedOn(home, messages, opts)
    expect(turn?.id).toBe(id)
    turn.release()
    expect(turn.prompt).toBe("next")
  } finally {
    await settled()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("DSH sample headers work without knowledge of the tool's display attributes", () => {
  for (const [name, attribute, bytes] of [["glob", 'pattern="*"', 3342], ["write", "file=example file.txt", 102]]) {
    const tool = call("id_1", name, { flag: true })
    const body = "X".repeat(bytes)
    const start = [user("run"), ask(tool)]
    const wrapper = block(tool, body).replace('extra="any value"', attribute)
    const after = [...start, pinned(tool.id), user([{ type: "input_text", text: wrapper }])]
    both([...start, result(tool.id, body)], after, true)
    both([...start, result(tool.id, body + " ")], after, false)
  }
})

test("DSH full moves, reverse moves, repeated names and parallel results use the original call ids", () => {
  both(original, moved, true)
  both(moved, original, true)
  const prior = [...original, ask(b), result(b.id, "second"), ...next]
  both([...original, ask(b), result(b.id, "second")], [...moved, ask(b), pinned(b.id), user(block(b, "second"))], true)
  const changed = [...moved, ask(b), pinned(b.id), user(block(b, "second")), ask(c), pinned(c.id), user(block(c, "NEW"))]
  expect(matchesRows(keptRows(prior, []), changed)).toBe(true)
  const parallel = [user("two"), ask(a, b)]
  const before = [...parallel, result(b.id, "second"), result(a.id, "first")]
  const after = [...parallel, pinned(b.id), pinned(a.id)]
  both(before, [...after, user(block(a, "first") + "\n\n" + block(b, "second"))], true)
  both(before, [...after, user(block(b, "first") + "\n" + block(a, "second"))], false)
  both(before, [...after, user(block(a, "first"))], false)
})

test("DSH step to pinned preserves merged notes and images in order without mutating input", () => {
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,AQ==" } }
  const text = (text) => ({ type: "text", text })
  const before = [...head, step(a.id), user([text(block(a, "RESULT", "step_tool_results")), text("keep this"), image])]
  const after = [...head, pinned(a.id), user([text(block(a, "RESULT") + "\n\nkeep this"), image])]
  const copy = structuredClone(after)
  both(before, after, true)
  expect(after).toEqual(copy)
  both(before, [...head, pinned(a.id), user([image, text(block(a, "RESULT") + "\nkeep this")])], false)
  both(before, [...moved, user("replacement")], false)
})

test("DSH rejects missing, duplicate, edited, unrelated and ambiguous evidence", () => {
  const other = call("other", a.function.name, { data: 7 })
  for (const after of [
    [...head, pinned(a.id)], [...moved, user(block(a, "RESULT"))],
    [...head, pinned(a.id), user(block(a, "RESULT!"))],
    [...head, pinned(a.id), user(block(b, "RESULT"))],
    [...head, pinned(a.id), user(block(call(a.id, "another"), "RESULT"))],
    [...head, pinned(a.id), user(block(a, "RESULT", "unknown"))],
    [...head, pinned(a.id), user(block(a, "RESULT").replace("extra=", "call_id="))],
    [...head.slice(0, 2), ask(other), pinned(other.id), user(block(other, "RESULT"))],
    [...head.slice(0, 2), ask(a, a), ...moved.slice(3)],
    [...head.slice(0, 2), ask(call(a.id, a.function.name, { data: 8 })), ...moved.slice(3)],
    [...head, step(a.id), user(block(a, "RESULT"))], [...moved, user("extra")],
    [{ role: "developer", content: "changed" }, ...moved.slice(1)],
  ]) both(original, after, false)
  expect(parkedPrefixMatches(original, [...moved, ask(a), result(a.id, "stale")])).toBe(false)
})

test("DSH truncation requires the saved original and every visible fragment", () => {
  const first = "head".repeat(755)
  const last = "tail".repeat(650)
  const prior = [...head, result(a.id, first + "missing".repeat(400) + last)]
  const clipped = (s) => [...head, pinned(a.id), user(block(a, s))]
  const partial = clipped(first + "\n[... truncated ...]\n" + last)
  both(prior, partial, true)
  both(prior, clipped(first + "\n[... truncated ...]\n" + last + "!"), false)
  both(prior, clipped(first + "\n[truncated]"), false)
  both(prior, clipped("head\n[truncated]\ntail"), false)
  both(prior, clipped(first + last), false)
  expect(matchesRows(matchFields(matchRecord({ scope: "0".repeat(64), ...keptRows(prior, []) })), partial)).toBe(false)
})

test("DSH cannot feed an earlier result to a missing or renamed pending call", () => {
  const turn = { home: "/fake", scope: "one", messages: original, close() {} }
  park([{ id: "pending", name: a.function.name, arguments: { data: 7 } }], turn)
  try {
    expect(findParkedByCall(turn.home, turn.scope, moved, [pinned(a.id)])).toBeNull()
    const old = [...moved, ask(a), result(a.id, "old")]
    expect(findParkedByCall(turn.home, turn.scope, old, [old.at(-1)])).toBeNull()
    expect(findParkedByCall(turn.home, "other", old, [old.at(-1)])).toBeNull()
  } finally { takeParked(turn.parkedKey) }
})

test("DSH saved carry verifies scope and raw IDs after restart, passing only new content", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-dsh-"))
  const id = "dsh-synthetic-chat"
  const scope = "caller/session/subagent"
  const sha = (s) => createHash("sha256").update(s).digest("hex")
  const entry = { id, scope: sha(scope), at: Date.now(), ...keptReplies(["done"]), ...keptRows(original, ["done"]) }
  const reply = { role: "assistant", content: "done" }
  const messages = [...head, pinned(a.id), user(block(a, "RESULT") + "\n\nadditional text"), reply, user("next question")]
  try {
    fs.mkdirSync(path.join(home, ".gemini", "antigravity-cli", "brain", id), { recursive: true })
    saveKept(home, new Map([[sha("scope and history"), entry]]))
    const saved = JSON.stringify(matchRecord(entry))
    for (const word of ["RESULT", a.function.name, a.id, "precise"]) expect(saved).not.toContain(word)
    const opts = { agy: "fake", tools: [], scope }
    expect(await carriedOn(home, [...head, pinned(a.id), user(block(a, "changed")), reply, user("new")], opts)).toBeNull()
    expect(await carriedOn(home, messages, { ...opts, scope: "other" })).toBeNull()
    expect(await carriedOn(home, JSON.parse(JSON.stringify(messages).replaceAll(a.id, "other_id")), opts)).toBeNull()
    const turn = await carriedOn(home, messages, opts)
    expect(turn?.id).toBe(id)
    turn.release()
    expect(turn.prompt.match(/additional text/g)).toHaveLength(1)
    expect(turn.prompt.indexOf("additional text")).toBeLessThan(turn.prompt.indexOf("next question"))
    expect(turn.prompt).not.toContain("RESULT")
    expect(turn.prompt).not.toContain("keepalive")
  } finally {
    await settled()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("DSH carry declines two equally matching checkpoints or a missing raw call record", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-dsh-"))
  const sha = (s) => createHash("sha256").update(s).digest("hex")
  const entry = { scope: sha("ambiguous"), at: Date.now(), ...keptReplies(["done"]), ...keptRows(original, []) }
  const legacy = matchRecord(entry)
  delete legacy.dsh
  expect(matchesRows(matchFields(legacy), moved)).toBe(false)
  try {
    const entries = ["fake-left", "fake-right"].map((id) => {
      fs.mkdirSync(path.join(home, ".gemini", "antigravity-cli", "brain", id), { recursive: true })
      return [sha(id), { ...entry, id }]
    })
    saveKept(home, new Map(entries))
    const messages = [...moved, { role: "assistant", content: "done" }, user("next")]
    expect(await carriedOn(home, messages, { agy: "fake", tools: [], scope: "ambiguous" })).toBeNull()
  } finally {
    await settled()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
