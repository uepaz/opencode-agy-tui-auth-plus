// Read DSH envelopes only in the comparison copy of a completed history.
// A tool's name and its extra display attributes never select a parser.
const pinned = "[pinned in bridge-keepalive message below; call_id="
const delivered = "[delivered in current-turn step_tool_results block; call_id="
const isText = (p) => p?.type === "text" || p?.type === "input_text"
const marked = (s) => typeof s === "string" && (s.startsWith(pinned) || s.startsWith(delivered))

const hasPlaceholder = (m) => m?.role === "tool" && (marked(m.content) ||
  (Array.isArray(m.content) && m.content.some((p) => isText(p) && marked(p.text))))

export const hasMoves = (messages) => messages.some(hasPlaceholder)

function placeholder(content) {
  const text = Array.isArray(content) && content.length === 1 && isText(content[0]) ? content[0].text : content
  if (!marked(text) || !text.endsWith("]")) return null
  const prefix = text.startsWith(pinned) ? pinned : delivered
  return { id: text.slice(prefix.length, -1), tag: prefix === pinned ? "tool-result-keepalive" : "step_tool_results" }
}

// Only whole lines delimit an envelope. Keep adjacent user text, reminders
// and non-text parts in their original order, even when merged by a gateway.
const header = /^\[(tool-result-keepalive|step_tool_results) tool=([^\s\[\]]+) call_id=([^\s\[\]]+)([^\r\n]*)\]$/
const marker = /^\[\/?(?:tool-result-keepalive|step_tool_results)\b/
function unpack(text, accept) {
  if (!text.includes("[tool-result-keepalive") && !text.includes("[step_tool_results")) return text
  const lines = text.split("\n")
  const rest = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!marker.test(line)) {
      rest.push(line)
      continue
    }
    const match = header.exec(line)
    if (!match) return null
    const [, tag, name, id, attrs] = match
    if (attrs && (!/^ [\w.-]+=/.test(attrs) || /\s(?:call_id|tool)=/.test(attrs) || attrs.includes("]"))) return null
    const start = ++i
    while (i < lines.length && !marker.test(lines[i])) i++
    if (lines[i] !== "[/" + tag + "]" || i === start) return null
    const body = lines.slice(start, i).join("\n")
    if (!accept({ tag, name, id, body })) return null
  }
  while (rest.length && rest.at(-1) === "") rest.pop()
  return rest.join("\n").replace(/^\n+/, "")
}

function residual(content, accept) {
  if (typeof content === "string") return unpack(content, accept)
  if (!Array.isArray(content)) return content
  const parts = []
  for (const part of content) {
    if (!isText(part) || typeof part.text !== "string") {
      parts.push(part)
      continue
    }
    const text = unpack(part.text, accept)
    if (text == null) return null
    if (text === part.text) parts.push(part)
    else if (text) parts.push({ ...part, text })
  }
  return parts
}

// Require a unique earlier call and result for every moved body. The
// caller still compares the projected history against its own record.
export function projectHistory(messages) {
  const calls = new Map()
  const pending = new Map()
  const rows = []
  const moved = new Set()
  const accept = ({ tag, name, id, body }) => {
    const slot = pending.get(id)
    if (!slot || slot.tag !== tag || slot.name !== name) return false
    pending.delete(id)
    rows[slot.index] = { ...rows[slot.index], content: body }
    moved.add(slot.index)
    return true
  }
  for (const m of messages) {
    if (!m || typeof m.role !== "string") return null
    if (m.role === "assistant") {
      if (pending.size) return null
      for (const c of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        if (!c?.id || typeof c.id !== "string" || !c.function?.name || typeof c.function.name !== "string" ||
            c.function.arguments == null || calls.has(c.id)) return null
        calls.set(c.id, { name: c.function.name, answered: false })
      }
    }
    if (m.role === "tool") {
      const call = calls.get(m.tool_call_id)
      if (!call || call.answered || (m.name != null && m.name !== call.name)) return null
      call.answered = true
      const p = placeholder(m.content)
      if (p) {
        if (p.id !== m.tool_call_id) return null
        pending.set(p.id, { name: call.name, tag: p.tag, index: rows.length })
      } else if (hasPlaceholder(m)) return null
    }
    if (m.role === "user") {
      const count = pending.size
      const content = residual(m.content, accept)
      if (content == null && m.content != null) return null
      if (pending.size !== count) {
        if (content.length) rows.push({ ...m, content })
        continue
      }
    }
    rows.push(m)
  }
  if (pending.size || [...calls.values()].some((c) => !c.answered)) return null
  return { rows, moved, calls }
}

// A short excerpt or a loose substring cannot establish a truncation.
// Both ends must match the same original exactly around one explicit gap.
export function truncatedCopy(body, original) {
  if (typeof body !== "string" || typeof original !== "string" || body.length >= original.length) return false
  const parts = body.split(/\n\[(?:\.\.\. )?truncated(?: \.\.\.)?\]\n/)
  if (parts.length !== 2) return false
  const [head, tail] = parts
  return head.length >= 256 && tail.length >= 256 && original.startsWith(head) && original.endsWith(tail)
}
