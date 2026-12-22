import { createHash } from "node:crypto"

// billion-context's tier-1 renderNudgeText (0.1.218/219, Responses).
// Hash every fixed paragraph, including the voice-specific instructions.
// Only the breakdown, ranges and optional block map contain variable data.
const digest = (s) => createHash("sha256").update(s).digest("hex")
const gentle = "58586cbb402eeccca69e0d9c753d7f7e40785058642a1632b761ae44a70b2c74"
const urgent = "5fc66a8f06e72a59b45fe8a8e898b569db6c0ca23052cef5e3d90c0cdfc63e87"
const endings = new Set([
  "461fccee00361de3949e3823496d4dbac225eb941b0351a51c8ff1db62f6e7aa",
  "9ebd446c388dbe219d7bcf20640445c4673fe85527cbb1866fdd7283ce50121c",
])

// The ACP control tools identify the protocol, independently of the
// application tool that produced the result. The gateway may drop x-bili-*.
export function hasAcpTools(tools) {
  const schema = (name) => tools?.find((t) => t.name === name)?.inputSchema?.properties
  const status = schema("acp_status")
  return schema("compress")?.content?.type === "string" &&
    status?.scope?.type === "string" && status?.view?.type === "string"
}

const sizes = /^\d{1,9}(?:\.\dK)?$/
function breakdown(s) {
  const [line, growth, ...extra] = s.split("\n")
  if (extra.length || !line.startsWith("Context breakdown: ")) return false
  if (growth !== undefined && !/^\+\d{1,9}(?:\.\dK)? since last nudge$/.test(growth)) return false
  const order = ["system", "tool", "summaries", "code", "text"]
  let last = -1
  for (const part of line.slice("Context breakdown: ".length).split(" | ")) {
    const [size, kind, ...rest] = part.split(" ")
    const index = order.indexOf(kind)
    if (rest.length || !sizes.test(size) || index <= last) return false
    last = index
  }
  return true
}

const range = /^  m(\d{5,10})–m(\d{5,10})  ([1-9]\d*) msgs  (\d{1,9}(?:\.\dK)?) \[([^\]\n]+)\](?: · ([1-9]\d*) user msgs?)?(?:  ⚠️ NOT recommended unless you are certain\.)?$/
function ranges(s) {
  if (s === "[No specific ranges detected — compress any consumed content.]") return true
  const [head, ...lines] = s.split("\n")
  if (!lines.length || head !== "Compressible ranges (" + lines.length + ", oldest first):") return false
  for (const line of lines) {
    const row = range.exec(line)
    if (!row || Number(row[1]) > Number(row[2]) || Number(row[6] ?? 0) > Number(row[3])) return false
    const detail = row[5]
    const split = /^tool (\d{1,3})% \| text (\d{1,3})%$/.exec(detail)
    if (split && Number(split[1]) + Number(split[2]) === 100) continue
    if (/^PROTECTED: [\w.:-]+(?:, [\w.:-]+)* — not compressible$/.test(detail)) continue
    if (/^\d{1,9}(?:\.\dK)? compressible \| \d{1,9}(?:\.\dK)? protected: [\w.:-]+(?:, [\w.:-]+)*$/.test(detail)) continue
    return false
  }
  return true
}

function blocks(s) {
  const m = /^Active blocks \(([1-9]\d*)\): (?:…\+([1-9]\d*) older · )?(.+)$/.exec(s)
  if (!m) return false
  const items = m[3].split(" · ")
  return items.length === Math.min(8, Number(m[1])) && items.length + Number(m[2] ?? 0) === Number(m[1]) &&
    items.every((item) => /^b\d+=m\d{5,10}–m\d{5,10}(?: t[23])?$/.test(item))
}

// A partial or mixed reminder is evidence against a history cut, never
// permission to drop text. Only a standalone final user row can qualify.
export function nudgeCandidate(messages) {
  const last = messages?.at(-1)
  if (last?.role !== "user") return false
  const looksLike = (s) => typeof s === "string" && (s.includes("⚠️ Context limit reached — compress now.") ||
    s.includes("This is an efficiency nudge to compress early and keep context lean"))
  return looksLike(last.content) || (Array.isArray(last.content) && last.content.some((p) => looksLike(p?.text)))
}

export function completeNudge(messages) {
  if (messages.at(-2)?.role !== "tool" || !nudgeCandidate(messages)) return false
  const last = messages.at(-1)
  if (Object.keys(last).some((k) => k !== "role" && k !== "content" && k !== "type") ||
      (last.type != null && last.type !== "message")) return false
  let text = last.content
  if (Array.isArray(text) && text.length === 1) {
    const part = text[0]
    if (!["text", "input_text"].includes(part?.type) || Object.keys(part).some((k) => k !== "type" && k !== "text")) return false
    text = part.text
  }
  if (typeof text !== "string" || text.length > 65536) return false
  const parts = text.replaceAll("\r\n", "\n").split("\n\n")
  const emergency = parts[0].startsWith("⚠️")
  const at = emergency ? 11 : 10
  if (parts.length !== at + 4 && parts.length !== at + 5) return false
  if (!breakdown(parts[2]) || !ranges(parts[at])) return false
  if (parts.length === at + 5 && !blocks(parts[at + 1])) return false
  const fixed = [parts[0], parts[1], ...parts.slice(3, at), parts.at(-3)]
  return digest(fixed.join("\n\n")) === (emergency ? urgent : gentle) &&
    endings.has(digest(parts.slice(-2).join("\n\n")))
}
