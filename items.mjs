import fs from 'node:fs'
// Claude Code transcript lines -> the small display items the page draws. No side effects, so tests can load it.
export const cut = (s, n) => s.length > n ? s.slice(0, n) + `\n… ${s.length - n} more characters` : s
export const slim = (v, n = 6000) => typeof v === 'string' ? cut(v, n) : Array.isArray(v) ? v.slice(0, 60).map(x => slim(x, n))
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, slim(x, n)])) : v
// Picture files a tool names in its result, e.g. Playwright's "[Screenshot of viewport](./shot.png)": the picture itself is not in the transcript.
export const picLinks = t => [...(t || '').matchAll(/^- \[Screenshot[^\]\n]*\]\(([^()\s]+\.(?:png|jpe?g|gif|webp))\)$/gim)].map(x => x[1])
export const asText = c => typeof c === 'string' ? c : Array.isArray(c) ? c.map(b => b.type === 'text' ? b.text : `[${b.type}]`).join('\n') : ''

export function userText(t) {
  const cmd = t.match(/<command-name>\s*(.*?)\s*<\/command-name>/s)
  if (cmd) return { k: 'user', text: (cmd[1] + ' ' + (t.match(/<command-args>(.*?)<\/command-args>/s)?.[1] || '')).trim() }
  const out = t.match(/^\s*<local-command-std(?:out|err)>(.*?)<\/local-command-std/s)
  if (out) return out[1].trim() ? { k: 'note', text: cut(out[1].replace(/\x1b\[[0-9;]*m/g, '').trim(), 4000) } : null
  if (/^\s*<task-notification>/.test(t)) return { k: 'note', text: t.match(/<summary>(.*?)<\/summary>/s)?.[1] || 'Background task update' }
  if (/^\s*<local-command-caveat>/.test(t)) return null
  // A subagent's report or another session's message, handed to the chat by Claude Code: not something the user typed.
  const peer = t.match(/^\s*(?:<system-reminder\b[^>]*>\s*)?(?:Another Claude session sent a message[^\n]*\n)?<(agent-message|cross-session-message)\b([^>]*)>([\s\S]*?)(?:<\/\1>|$)/)
  if (peer) return { k: 'think', label: peer[1] === 'agent-message' ? 'Agent report' : 'Message from ' + (peer[2].match(/from-name="([^"]*)"/)?.[1] || 'another session'), text: cut(peer[3].split(/The report follows:\n/).pop().replace(/^ {2}/gm, '').trim(), 12000) }
  t = t.replace(/<(system-reminder|ide_opened_file|ide_selection|ide_diagnostics)\b[^>]*>.*?<\/\1>/gs, '').trim()
  if (!t) return null
  if (/^\[Request interrupted/.test(t)) return { k: 'note', text: 'Stopped' }
  return { k: 'user', text: t }
}

export const toItems = m => { const at = m.timestamp ? Date.parse(m.timestamp) : Date.now(); return rawItems(m).map(i => ({ ...i, u: m.uuid, at, mid: i.k === 'user' && m.isQueuedCommand || undefined })) }
export function rawItems(m) {
  if (m.parent_tool_use_id) return []            // a subagent's own steps stay inside its tool card
  const c = m.message?.content
  const blocks = typeof c === 'string' ? [{ type: 'text', text: c }] : c || []
  const out = []
  if (m.type === 'assistant') {
    for (const b of blocks) {
      if (b.type === 'text' && b.text.trim()) out.push({ k: 'text', text: b.text })
      else if (b.type === 'thinking' && b.thinking?.trim()) out.push({ k: 'think', text: cut(b.thinking, 12000) })
      else if (b.type === 'tool_use') out.push({ k: 'tool', id: b.id, name: b.name, input: slim(b.input) })
    }
  } else if (m.type === 'user') {
    let images = 0, user = null
    for (const b of blocks) {
      if (b.type === 'tool_result') out.push({ k: 'result', id: b.tool_use_id, err: !!b.is_error, text: cut(asText(b.content), 6000), imgs: (Array.isArray(b.content) ? b.content.filter(x => x.type === 'image').length : 0) + picLinks(asText(b.content)).length || undefined, agent: asText(b.content).match(/\bagentId: ([\w-]+)/)?.[1] })
      else if (b.type === 'image') images++
      else if (b.type === 'text' && m.isCompactSummary) out.push({ k: 'note', text: 'Earlier messages were summarized' })
      else if (b.type === 'text' && !m.isSynthetic) {
        const u = userText(b.text)
        if (u?.k === 'user' && m.isMeta) continue      // injected by Claude Code (skill text, reminders), never typed by the user
        if (u?.k === 'user' && user) user.text += '\n\n' + u.text
        else if (u) { out.push(u); if (u.k === 'user') user = u }
      }
    }
    if (images && !m.isSynthetic) { if (user) user.images = images; else if (!out.length) out.push({ k: 'user', text: '', images }) }
  }
  return out
}

// Tokens the last request sent, plus its reply: what the context holds now. Claude Code's own estimate misses parts of it.
export const ctxUsed = u => u ? (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0) : 0

// API list prices, $ per million tokens: [input, output, cache read]. Cache writes cost 1.25x input (5 min) or 2x (1 hour).
// Checked 26 Dec 2026 against the Claude API pricing table. shortcut: update when prices change; unknown models count as Opus 5.6.
const PRICES = [[/fable-5-2|mythos-5-2/, 8, 40, 0.2], [/fable-5-1|mythos-5-1/, 10, 50, 0.25], [/fable-5|mythos-5/, 10, 50, 1], [/opus-5-[56]/, 4, 20, 0.2],
  [/opus-(5|4-[5-8])/, 5, 25, 0.5], [/sonnet-5-[56]/, 2, 10, 0.1], [/sonnet-5/, 2, 10, 0.2], [/sonnet-4/, 3, 15, 0.3], [/haiku-5-5/, 0.1, 0.5, 0.01], [/haiku-4/, 1, 5, 0.1]]
export function cost(model, u) {
  const [, i, o, r] = PRICES.find(p => p[0].test(model || '')) || PRICES[3], w = u.cache_creation
  const h1 = w ? w.ephemeral_1h_input_tokens || 0 : 0, m5 = w ? w.ephemeral_5m_input_tokens || 0 : u.cache_creation_input_tokens || 0
  return ((u.input_tokens || 0) * i + (u.output_tokens || 0) * o + (u.cache_read_input_tokens || 0) * r + m5 * i * 1.25 + h1 * i * 2) / 1e6 * (u.speed === 'fast' ? 2 : 1)
}
// A raw transcript line as the SDK's getSessionMessages would give it, or null for lines the page never draws.
export const lineMsg = j => j.type === 'attachment'
  ? (j.attachment?.type === 'queued_command' ? { type: 'user', uuid: j.uuid, timestamp: j.timestamp, isQueuedCommand: true, message: { content: j.attachment.prompt } } : null)
  : j.type === 'user' || j.type === 'assistant' ? j : null
// Can this line follow the chain read so far? Parallel tool results point a few lines back; anything else (a rewind, a compact) needs a full read.
export const follows = (j, last, recent) => j.parentUuid === last || (recent.includes(j.parentUuid) && Array.isArray(j.message?.content) && j.message.content.some(b => b.type === 'tool_result'))

// Folders Pocket never deletes: /, a top-level folder such as /usr, your home folder and every folder above it.
export const keepSafe = (f, home) => f.split('/').filter(Boolean).length < 2 || f === home || home.startsWith(f + '/')

// ---------- reading a transcript from where the last read stopped ----------
export function lines(f, pos, each) {                             // each complete line from pos (each gets buf, start, end, buf's place in the file); returns the new position
  const fd = fs.openSync(f, 'r')
  try {
    for (let size = 1 << 20; ;) {
      const buf = Buffer.alloc(size), got = fs.readSync(fd, buf, 0, size, pos); if (!got) return pos
      const end = buf.subarray(0, got).lastIndexOf(10) + 1
      if (!end) { if (got < size) return pos; size *= 2; continue }      // a line longer than the buffer
      let a = 0; for (let nl = buf.indexOf(10, a); nl !== -1 && nl < end; a = nl + 1, nl = buf.indexOf(10, a)) if (each(buf, a, nl, pos) === false) return -1
      pos += end; size = 1 << 20
    }
  } finally { fs.closeSync(fd) }
}
export const CHAIN = Buffer.from('{"parentUuid"')
// New lines of a chat read before: false when they do not follow on (a rewind or a compact), and the chat must be read again.
export function grow(h) {
  if (fs.statSync(h.f).size < h.pos) return false
  const pos = lines(h.f, h.pos, (buf, a, b) => {
    if (b - a < CHAIN.length || buf.compare(CHAIN, 0, CHAIN.length, a, a + CHAIN.length) !== 0) return
    const j = JSON.parse(buf.toString('utf8', a, b)); if (j.isSidechain) return
    if (h.last && !follows(j, h.last, h.recent)) return false
    h.last = j.uuid; h.recent.push(j.uuid); if (h.recent.length > 50) h.recent.shift()
    const m = lineMsg(j); if (m && !h.seen.has(j.uuid)) h.items.push(...toItems(m))
  })
  if (pos < 0) return false
  h.pos = pos; return true
}
