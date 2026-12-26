// Pocket: a phone-sized front end for the Claude Code on this box.
// Listens on loopback only. The public way in is code-server's /proxy/<port>/, behind the normal sign-in.
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID, createHash } from 'node:crypto'
import { WebSocketServer } from 'ws'
import * as push from './push.mjs'
import { serveFont } from './gfont.mjs'
import { makeRpc, download, upload, saved, save } from './extras.mjs'
import { query, listSessions, getSessionInfo, getSessionMessages, renameSession } from '@anthropic-ai/claude-agent-sdk'
import { cut, slim, toItems, ctxUsed, picLinks, asText, lines, CHAIN, grow } from './items.mjs'

const PORT = Number(process.env.PORT || 8123)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const HOME = os.homedir()
const CLAUDE = process.env.CLAUDE_BIN || path.join(HOME, '.local/bin/claude')
const CONFIG = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude')
const IDLE_MS = 5 * 60e3          // an idle chat is a ~400 MB Claude Code process: unload it soon; the next message resumes it
// After the heavy moments (a full transcript read, a chat unloading) give memory back at once instead of when V8 gets to it.
let tidyT; export const tidy = () => { clearTimeout(tidyT); tidyT = setTimeout(() => globalThis.gc?.(), 2000).unref() }
const MODES = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

// ---------- static files ----------
const nm = p => path.join(HERE, 'node_modules', p)
const font = (f, n) => ({ [`/fonts/${n}.woff2`]: [nm(`@fontsource-variable/${f}/files/${f}-latin-wght-${n.endsWith('-i') ? 'italic' : 'normal'}.woff2`), 'font/woff2'] })
const FILES = {
  ...font('inter', 'inter'), ...font('inter', 'inter-i'), ...font('manrope', 'manrope'), ...font('space-grotesk', 'grotesk'), ...font('newsreader', 'news'), ...font('newsreader', 'news-i'), ...font('jetbrains-mono', 'jet'), ...font('cascadia-mono', 'cascadia'), ...font('cascadia-mono', 'cascadia-i'),
  '/': [path.join(HERE, 'public/index.html'), 'text/html; charset=utf-8'],
  '/app.js': [path.join(HERE, 'public/app.js'), 'text/javascript; charset=utf-8'],
  '/app.css': [path.join(HERE, 'public/app.css'), 'text/css; charset=utf-8'],
  '/theme.js': [path.join(HERE, 'public/theme.js'), 'text/javascript; charset=utf-8'],
  '/katex.js': [nm('katex/dist/katex.mjs'), 'text/javascript; charset=utf-8'],
  '/hljs.js': [nm('@highlightjs/cdn-assets/es/highlight.min.js'), 'text/javascript; charset=utf-8'],
  '/sw.js': [path.join(HERE, 'public/sw.js'), 'text/javascript; charset=utf-8'],
  '/manifest.json': [path.join(HERE, 'public/manifest.json'), 'application/manifest+json'],
  '/badge.png': [path.join(HERE, 'public/badge.png'), 'image/png'],
  '/icon.png': [path.join(HERE, 'public/icon.png'), 'image/png'],
  '/marked.js': [nm('marked/lib/marked.esm.js'), 'text/javascript; charset=utf-8'],
  '/purify.js': [nm('dompurify/dist/purify.es.mjs'), 'text/javascript; charset=utf-8'],
}
// img-src has no remote hosts: text Claude repeats from a web page must not be able to call out.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
// Each release gets its own script addresses, so an old cached script can never run with a new page.
const version = () => ['index.html', 'app.js', 'app.css', 'theme.js'].reduce((h, f) => h.update(fs.readFileSync(path.join(HERE, 'public', f))), createHash('sha256')).digest('hex').slice(0, 12)
let VERSION = version(), versionTimer
// A changed page file gets a new version at once, and open pages are told, so they reload (an installed app has no reload button).
fs.watch(path.join(HERE, 'public'), () => { clearTimeout(versionTimer); versionTimer = setTimeout(() => { let v; try { v = version() } catch { return } if (v === VERSION) return; VERSION = v; for (const c of clients) c.tx({ t: 'version', v }) }, 500) })
const server = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url.startsWith('/gfont.css?') || req.url.startsWith('/gfont/'))) return void serveFont(req, res)
  if (req.method === 'GET' && req.url.startsWith('/img/')) return void image(req, res)
  if (req.method === 'PUT' && req.url.startsWith('/up/')) return void upload(req, res).catch(e => { console.warn('upload failed', e.message); res.destroy() })
  if (req.method === 'GET' && req.url.startsWith('/dl/')) return void download(req, res).catch(e => { console.warn('download failed', e.message); res.destroy() })
  const f = req.method === 'GET' && FILES[req.url.split('?')[0]]
  if (!f) { res.writeHead(404).end('not found'); return }
  fs.readFile(f[0], (e, body) => {
    if (e) { res.writeHead(500).end(); return }
    const page = f[0].endsWith('index.html'); if (page) body = String(body).replace(/(src|href)="(app\.js|app\.css|theme\.js)"/g, `$1="$2?v=${VERSION}"`)
    res.writeHead(200, { 'content-type': f[1], 'cache-control': page ? 'no-store' : f[1] === 'font/woff2' ? 'private, max-age=2592000' : 'no-cache', 'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' })
    res.end(body)
  })
})

// ---------- pictures in chats: your photos and tools' screenshots ----------
// Served as files the browser keeps for good (a message's pictures never change). Each transcript is indexed once,
// then only its new lines are read: message id -> where its line is, so one picture costs one small read.
const picIndex = new Map()
// A match cut out of a long line stays tied to that whole line in memory (a 1 MB picture line per message). Copy it into a string of its own.
const own = t => Buffer.from(t, 'latin1').toString('latin1')
function picLine(id, u) {
  const f = transcript(id); if (!f) return null
  let x = picIndex.get(id); if (!x || x.f !== f) picIndex.set(id, x = { f, pos: 0, at: new Map() })
  const size = fs.statSync(f).size
  // lines() reads 1 MB at a time: a transcript can be hundreds of MB.
  if (size > x.pos) x.pos = lines(f, x.pos, (buf, a, b, at) => {
    const line = buf.subarray(a, b)
    if (line.includes('"type":"image"') || (line.includes('[Screenshot') && /\[Screenshot[^\]"]*\]\([^()\s"]+\.(?:png|jpe?g|gif|webp)\)/i.test(line.toString('latin1')))) {
      // a message sent while Claude was working is saved as an attachment, known to the page by its source_uuid
      const t = line.toString('latin1')
      for (const m of [/"uuid":"([0-9a-f-]{36})"/.exec(t), /"source_uuid":"([0-9a-f-]{36})"/.exec(t)]) if (m && !x.at.has(m[1])) x.at.set(own(m[1]), [at + a, b - a])
    }
  })
  const at = x.at.get(u); if (!at) return null
  const fd = fs.openSync(f, 'r'), b = Buffer.alloc(at[1])
  try { fs.readSync(fd, b, 0, at[1], at[0]) } finally { fs.closeSync(fd) }
  return JSON.parse(b.toString('utf8'))
}
const PIC = /^image\/(png|jpeg|gif|webp)$/
function image(req, res) {
  const [id, u, n, tool] = req.url.split('?')[0].split('/').slice(2)      // /img/<chat>/<message>/<n>[/<tool call>]
  if (!UUID.test(id || '') || !UUID.test(u || '') || !/^\d{1,2}$/.test(n || '') || (tool && !/^[\w-]{1,100}$/.test(tool))) return void res.writeHead(400).end()
  let pics = !tool && lives.get(id)?.pics?.get(u)                         // a message Claude has not picked up yet
  if (!pics) {
    let c, l; try { l = picLine(id, u); c = l?.message?.content ?? l?.attachment?.prompt } catch { c = null }
    if (tool) c = Array.isArray(c) && c.find(b => b.type === 'tool_result' && b.tool_use_id === tool)?.content
    pics = Array.isArray(c) ? c.filter(b => b.type === 'image' && b.source?.type === 'base64').map(b => ({ type: b.source.media_type, data: b.source.data })) : []
    // Linked picture files (Playwright screenshots), read from the chat's folder; the path comes from the transcript, never the URL.
    if (tool && l?.cwd) for (const f of picLinks(asText(c))) pics.push({ type: 'image/' + f.split('.').pop().toLowerCase().replace('jpg', 'jpeg'), file: path.resolve(l.cwd, f) })
  }
  const p = pics[+n]; if (!p || !PIC.test(p.type)) return void res.writeHead(404).end()
  let body; try { body = p.file ? fs.readFileSync(p.file) : Buffer.from(p.data, 'base64') } catch { return void res.writeHead(404).end() }
  res.writeHead(200, { 'content-type': p.type, 'cache-control': 'private, max-age=31536000, immutable', 'content-security-policy': CSP, 'x-content-type-options': 'nosniff' })
  res.end(body)
}

// ---------- transcript -> small display items ----------
// Chats open on a phone are read once with the SDK, then only their new lines: a long chat's transcript is hundreds of MB.
const hist = new Map()                                     // id -> { f, pos, last, recent, items, seen }, for the chats a screen shows
async function history(id) {
  const f = transcript(id); if (!f) return (await getSessionMessages(id)).flatMap(toItems)
  let h = hist.get(id)
  if (h?.f === f) try { if (grow(h)) { hist.delete(id); hist.set(id, h); return h.items } } catch {}
  const size = fs.statSync(f).size, back = Math.max(0, size - (8 << 20))     // the chain's end, read from the last 8 MB
  if (hist.has(id)) { console.warn('history: full read of', id); tidy() }   // a rewind or a compact
  // Over 64 MB the SDK may read and parse the whole file (about 2.5 times its size in memory). Read only the last 64 MB
  // instead, 1 MB at a time. A compact or a rewind in that part breaks the chain; then the SDK reads it (it starts at the compact).
  // shortcut: such a chat shows only what its last 64 MB hold; add "show earlier" if that is too little.
  if (size > 64 << 20) try { const t = { f, pos: size - (64 << 20), last: null, recent: [], items: [], seen: new Set() }; if (grow(t)) return keep(id, t) } catch {}
  h = { f, pos: size, last: null, recent: [] }
  lines(f, back, (buf, a, b) => { if (buf.compare(CHAIN, 0, CHAIN.length, a, a + CHAIN.length) === 0) try { const j = JSON.parse(buf.toString('utf8', a, b)); if (!j.isSidechain) { h.last = j.uuid; h.recent.push(j.uuid); if (h.recent.length > 50) h.recent.shift() } } catch {} })
  h.items = (await getSessionMessages(id)).flatMap(toItems); h.seen = new Set(h.items.slice(-300).map(i => i.u))
  try { grow(h) } catch {}                                  // lines written while the SDK read
  return keep(id, h)
}
// Keep the chats a screen is showing (a phone and a PC may show two); drop the rest, so memory stays at what is on screen.
function keep(id, h) { hist.delete(id); hist.set(id, h); for (const k of hist.keys()) if (k !== id && ![...clients].some(c => c.watch === k)) hist.delete(k); return h.items }

// ---------- sessions open in another program (VS Code, a terminal) ----------
function openElsewhere() {
  const map = new Map()
  const mine = new Set([...lives.values()].map(l => l.id))
  let names = []
  try { names = fs.readdirSync(path.join(CONFIG, 'sessions')) } catch {}
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue
    try {
      const s = JSON.parse(fs.readFileSync(path.join(CONFIG, 'sessions', n), 'utf8'))
      process.kill(s.pid, 0)
      if (Number(fs.readFileSync(`/proc/${s.pid}/stat`, 'utf8').split(') ').pop().split(' ')[1]) === process.pid) continue   // started by Pocket itself
      if (!mine.has(s.sessionId)) map.set(s.sessionId, { where: s.entrypoint === 'claude-vscode' ? 'VS Code' : 'another program', busy: s.status === 'busy', waiting: s.status === 'waiting' })
    } catch {}
  }
  return map
}

// ---------- the model VS Code uses, and what a chat used last ----------
const SETTINGS = process.env.POCKET_SETTINGS || path.join(CONFIG, 'settings.json')
let vscode = { model: '', efforts: {}, effort: '', fast: false, think: true }, vscodeRaw = '', vscodeAt = 0
function readVscode(first) {
  let v
  try { const s = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); v = { model: typeof s.model === 'string' ? s.model : '', efforts: Object.fromEntries(Object.entries(s.modelSettings || {}).map(([k, x]) => [k, x?.effortLevel]).filter(([, e]) => EFFORTS.includes(e))), effort: EFFORTS.includes(s.effortLevel) ? s.effortLevel : '', fast: s.fastMode === true, think: s.alwaysThinkingEnabled !== false } }
  catch (e) { if (e.code !== 'ENOENT') return; v = { model: '', efforts: {}, effort: '', fast: false, think: true } }   // half-written file: look again next time
  const raw = JSON.stringify(v); if (raw === vscodeRaw) return
  vscode = v; vscodeRaw = raw; if (!first) { vscodeAt = Date.now(); for (const c of clients) c.tx({ t: 'vscode', vscode, at: vscodeAt }) }
}

const paths = new Map()
function transcript(id) {
  const old = paths.get(id); if (old && fs.existsSync(old)) return old
  const root = path.join(CONFIG, 'projects')
  for (const d of fs.readdirSync(root)) { const f = path.join(root, d, id + '.jsonl'); if (fs.existsSync(f)) { paths.set(id, f); return f } }
}
// Read the end of the transcript: the last model and effort, and prompts typed in VS Code that Claude has not picked up yet.
function tail(id) {
  const out = { queued: 0, model: '', effort: '', at: 0, used: 0 }
  try {
    const f = transcript(id); if (!f) return out
    const fd = fs.openSync(f, 'r'); let text
    try { const size = fs.fstatSync(fd).size, n = Math.min(size, 4 << 20), b = Buffer.alloc(n); fs.readSync(fd, b, 0, n, size - n); text = b.toString('utf8') } finally { fs.closeSync(fd) }
    let q = []
    for (const l of text.split('\n')) {
      const op = l.includes('"queue-operation"'); if (!op && !l.includes('"type":"assistant"')) continue
      let m; try { m = JSON.parse(l) } catch { continue }
      if (m.type === 'queue-operation') {
        if (m.operation === 'enqueue') q.push({ u: m.commandUuid, c: m.content })
        else if (m.operation === 'popAll') q = []
        else { const i = q.findIndex(x => m.commandUuid && x.u === m.commandUuid); q.splice(Math.max(i, 0), 1) }
      } else if (m.type === 'assistant' && !m.isSidechain && m.message?.model && m.message.model !== '<synthetic>') { out.model = m.requestedModel || m.message.model; out.effort = EFFORTS.includes(m.effort) ? m.effort : ''; out.at = Date.parse(m.timestamp) || 0; out.used = ctxUsed(m.message.usage) || out.used }
    }
    out.queued = q.filter(x => !/^\s*<task-notification/.test(typeof x.c === 'string' ? x.c : '')).length
  } catch {}
  return out
}

// ---------- chats running here ----------
const lives = new Map()   // key (first session id) -> Live
const clients = new Set()
let models = null
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE_CODE_|CLAUDECODE$|CLAUDE_AGENT_)/.test(k)))
const COMMON = { settingsDelivery: 'initialize', pathToClaudeCodeExecutable: CLAUDE, settingSources: ['user', 'project', 'local'], systemPrompt: { type: 'preset', preset: 'claude_code' } }
const slimCommands = c => c.map(x => ({ name: x.name, hint: (x.argumentHint || '').slice(0, 300), aliases: x.aliases, builtin: x.builtin, description: cut((x.description || '').replace(/ \((user|project|local)\)$/, ''), 160) }))
function setModels(m) {
  models = m.map(x => ({ value: x.value, name: x.displayName, description: x.description, full: x.resolvedModel, efforts: x.supportsEffort ? x.supportedEffortLevels || [] : [], fast: !!x.supportsFastMode, auto: !!x.supportsAutoMode, thinkOff: !!x.supportsThinkingOff }))
  for (const c of clients) c.tx({ t: 'models', models })
}

// Ask Claude Code for the commands and models of a folder without starting a chat (no tokens used).
const probes = new Map()
function probe(cwd) {
  const old = probes.get(cwd); if (old && Date.now() - old.at < 60 * 60e3) return old.p   // a folder's commands seldom change; each new look starts Claude Code
  let end
  const q = query({ prompt: (async function* () { await new Promise(r => { end = r }) })(), options: { ...COMMON, cwd, env: cleanEnv(), persistSession: false } })
  ;(async () => { try { for await (const _ of q); } catch {} })()
  let timer
  const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error('Claude Code did not answer')), 20e3) })
  const p = Promise.race([Promise.all([q.supportedCommands(), q.supportedModels()]), late])
    .then(([c, m]) => { setModels(m); return slimCommands(c) })
    .catch(e => { probes.delete(cwd); throw e })
    .finally(() => { clearTimeout(timer); end?.(); try { q.close() } catch {} })
  if (probes.size > 30) probes.clear()
  probes.set(cwd, { at: Date.now(), p })
  return p
}

// ---------- notifications ----------
const watching = id => [...clients].some(c => c.watch === id && c.visible)
// A window can be in view with nobody at it, so notifications also ask for the focus and recent input.
const attended = id => [...clients].some(c => c.watch === id && c.visible && c.here)
// A reply as one plain line: no code, tables, pictures or Markdown signs.
const plain = s => String(s || '').slice(0, 4000).replace(/```[\s\S]*?(```|$)/g, ' ').replace(/^\s*\|.*$/gm, ' ').replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  .replace(/^\s*(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '').replace(/(\*\*|__|~~|`)/g, '').replace(/\s+/g, ' ').trim()
// Box health: a push when the disk passes 80% or memory 90%, at most once in 6 hours for each, again only after it drops.
const health = { disk: 0, mem: 0 }
setInterval(() => {
  try {
    const d = fs.statfsSync('/'), disk = 100 * (1 - d.bavail / d.blocks)
    const m = Object.fromEntries(fs.readFileSync('/proc/meminfo', 'utf8').split('\n').filter(Boolean).map(l => [l.split(':')[0], parseInt(l.split(':')[1])]))
    const mem = 100 * (1 - m.MemAvailable / m.MemTotal)
    for (const [k, v, max, text] of [['disk', disk, 80, `Disk ${Math.round(disk)}% full. Move data to the bucket (mybucket put).`], ['mem', mem, 90, `Memory ${Math.round(mem)}% used. Processes are killed at the limit.`]]) {
      if (v < max - 5) health[k] = 0
      else if (v >= max && Date.now() - health[k] > 6 * 3600e3) { health[k] = Date.now(); push.notify([], { title: 'Server', body: text, tag: 'health-' + k }) }
    }
  } catch (e) { console.warn('health check', e.message) }
}, 5 * 60e3).unref()

async function notify(kinds, id, body, fallback) {
  if (!kinds.every(push.wants) || attended(id)) return
  const info = await getSessionInfo(id).catch(() => null)
  await push.notify(kinds, { id, kind: kinds.includes('ask') ? 'ask' : 'done', at: Date.now(), title: cut(info?.customTitle || info?.summary || fallback || 'Claude Code', 80), body: cut(body, 180) })
}
const askText = (name, i) => name === 'AskUserQuestion' ? i.questions?.[0]?.question || 'Claude has a question' : name === 'ExitPlanMode' ? 'The plan is ready for you to review'
  : name === 'Bash' ? `Asks to run a command${i.description ? ': ' + i.description : ''}` : `Asks to use ${name.replace(/^mcp__/, '').replaceAll('__', ': ')}${i.file_path ? ' on ' + path.basename(i.file_path) : ''}`

// Chats in VS Code or a terminal: notice when they stop working.
let before = new Map()
setInterval(() => {
  if (!push.wants('other')) { before = new Map(); return }
  const now = openElsewhere()
  for (const [id, s] of now) {
    const was = before.get(id); if (!was) continue
    if (s.waiting && !was.waiting) notify(['other', 'ask'], id, `Needs you in ${s.where}`)
    else if (was.busy && !s.busy && !s.waiting) notify(['other', 'done'], id, `Finished in ${s.where}`)
  }
  before = now
}, 3000).unref()

// Agents of a chat as Claude Code saves them on disk: for chats open in VS Code, and for work from before this run.
function diskJobs(id, running) {
  const out = []
  try {
    const f = transcript(id); if (!f) return out
    const dir = path.join(f.slice(0, -6), 'subagents')
    for (const n of fs.readdirSync(dir)) {
      const a = n.match(/^agent-([\w-]+)\.meta\.json$/)?.[1]; if (!a) continue
      try {
        const m = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')), s = fs.statSync(path.join(dir, `agent-${a}.jsonl`)), on = running && !m.finished && Date.now() - s.mtimeMs < 15 * 60e3
        out.push({ id: a, type: 'local_agent', agent: m.agentType, about: cut(m.description || m.agentType || 'Agent', 200), tool: m.toolUseId, status: on ? 'running' : m.finished ? 'completed' : 'stopped', started: Math.round(s.birthtimeMs), ended: on ? null : Math.round(s.mtimeMs) })
      } catch {}
    }
  } catch {}
  return out.sort((x, y) => y.started - x.started).slice(0, 40)
}

class Live {
  constructor({ id, cwd, mode, model, effort, fast, think, items = [], resume, fork }) {
    this.effort = effort || ''; this.think = think !== false; this.taskList = []; this.jobs = new Map(); this.keepUntil = 0; this.crons = 0; this.percent = null; this.used = resume ? tail(resume).used : 0; this.max = 0; this.fast = !!fast; this.fastState = null; this.suggestion = ''
    this.id = id; this.cwd = cwd; this.mode = mode; this.model = model || ''
    this.items = items; this.partial = null; this.busy = false; this.tasks = 0
    this.asks = new Map(); this.inbox = []; this.wake = null; this.closed = false; this.touched = Date.now(); this.commands = []
    this.q = query({
      prompt: this.input(),
      options: {
        ...COMMON, cwd, env: cleanEnv(), promptSuggestions: true,
        ...(resume ? { resume, ...(fork ? { forkSession: true, sessionId: id } : {}) } : { sessionId: id }),
        ...(model ? { model } : {}), ...(effort ? { effort } : {}), settings: { ...(fast ? { fastMode: true } : {}), ...(think === false ? { alwaysThinkingEnabled: false } : {}) }, enableFileCheckpointing: true,
        permissionMode: mode, allowDangerouslySkipPermissions: true,   // only makes Bypass selectable; the mode itself decides
        includePartialMessages: true,
        canUseTool: (name, input, o) => this.ask(name, input, o),
        stderr: s => { this.err = (s || '').trim().slice(-500) || this.err },
      },
    })
    this.run()
    this.q.supportedCommands().then(c => { this.commands = slimCommands(c); this.emit({ t: 'commands', commands: this.commands }) }).catch(() => {})
    this.q.supportedModels().then(setModels).catch(() => {})
  }
  async *input() {
    while (!this.closed) {
      if (this.inbox.length) yield this.inbox.shift()
      else await new Promise(r => { this.wake = r })
    }
  }
  // ---------- agents and background commands ----------
  jobList() { const mine = [...this.jobs.values()]; return [...mine, ...diskJobs(this.id, false).filter(d => !this.jobs.has(d.id))].sort((a, b) => b.started - a.started).slice(0, 40) }
  get running() { let n = 0; for (const j of this.jobs.values()) if (j.status === 'running') n++; return n }
  tellJobs() { this.jobTimer ??= setTimeout(() => { this.jobTimer = null; this.emit({ t: 'jobs', jobs: this.jobList() }); if (this.told !== this.running) { this.told = this.running; pushList() } }, 250) }
  job(m) {
    const k = m.subtype, end = (j, status, at) => { if (j.status === 'running') { j.status = status === 'killed' ? 'stopped' : status; j.ended = at || Date.now() } }
    const make = t => { let j = this.jobs.get(t.task_id); if (!j) this.jobs.set(t.task_id, j = { id: t.task_id, type: t.task_type, agent: t.subagent_type, about: cut(String(t.description || t.task_type || 'Task'), 200), tool: t.tool_use_id, status: 'running', started: Date.now(), ended: null }); j.tool ||= t.tool_use_id; return j }
    if (k === 'background_tasks_changed') {
      const now = new Set()
      for (const t of m.tasks) if (!t.ambient) { make(t).bg = true; now.add(t.task_id) }
      for (const j of this.jobs.values()) if (j.bg && !now.has(j.id)) end(j, 'completed')
    } else if (k === 'task_started') {
      // Claude's ordinary commands, and commands inside an agent, show in their own transcript.
      if (m.ambient || m.owned_by_subagent || (m.task_type !== 'local_agent' && !m.is_backgrounded)) return
      const j = make(m); j.bg = !!m.is_backgrounded
    } else {
      const j = this.jobs.get(m.task_id); if (!j) return
      if (m.usage) { j.tokens = m.usage.total_tokens; j.uses = m.usage.tool_uses }
      if (k === 'task_progress') j.now = cut(m.summary || m.description || '', 160)
      else if (k === 'task_updated') { if (m.patch.is_backgrounded) j.bg = true; if (['completed', 'failed', 'killed'].includes(m.patch.status)) end(j, m.patch.status, m.patch.end_time) }
      else if (k === 'task_notification') { j.status === 'running' ? end(j, m.status) : m.status !== 'completed' && (j.status = m.status); j.summary = cut(m.summary || '', 400) }
    }
    if (this.jobs.size > 60) for (const [id, j] of this.jobs) { if (this.jobs.size <= 60) break; if (j.status !== 'running') this.jobs.delete(id) }
    this.tellJobs()
  }
  // A chat that will wake itself up later must not be unloaded or restarted before then.
  planned(m) {
    for (const b of Array.isArray(m.message?.content) ? m.message.content : []) if (b.type === 'tool_use') {
      if (b.name === 'ScheduleWakeup') this.keepUntil = b.input?.stop ? 0 : Date.now() + (Math.min(3600, Math.max(60, Number(b.input?.delaySeconds) || 0)) + 300) * 1000
      // A one-time task removes itself with no CronDelete. shortcut: it keeps the chat loaded for up to 24 h; read the task's time if that is too long.
      else if (b.name === 'CronCreate') b.input?.recurring === false ? this.keepUntil = Math.max(this.keepUntil, Date.now() + 24 * 3600e3) : this.crons++
      else if (b.name === 'CronDelete') this.crons = Math.max(0, this.crons - 1)
    }
  }
  get needed() { return this.busy || this.tasks > 0 || this.running > 0 || this.asks.size > 0 || this.inbox.length > 0 || this.crons > 0 || Date.now() < this.keepUntil }
  emit(m) { for (const c of clients) if (c.watch === this.id) c.tx({ ...m, id: this.id }) }
  add(items) { if (items.length) { this.items.push(...items); this.emit({ t: 'items', items }) } }
  state() { return { busy: this.busy, mode: this.mode, model: this.model, effort: this.effort, fast: this.fast, think: this.think, percent: this.percent, used: this.used, max: this.max, fastState: this.fastState, suggestion: this.suggestion, tasks: this.tasks, live: !this.closed } }
  readContext() { this.q.getContextUsage().then(c => { this.percent = c.percentage; this.max = c.maxTokens; this.emit({ t: 'state', ...this.state() }) }).catch(() => {}) }
  setBusy(b) { this.busy = b; this.touched = Date.now(); this.emit({ t: 'state', ...this.state() }); pushList() }

  send(text, images) {
    const content = images.map(i => ({ type: 'image', source: { type: 'base64', media_type: i.type, data: i.data } }))
    if (text) content.push({ type: 'text', text })
    const u = randomUUID()
    this.inbox.push({ type: 'user', uuid: u, message: { role: 'user', content }, parent_tool_use_id: null })
    this.add([{ k: 'user', text, images: images.length || undefined, u, at: Date.now(), mid: this.busy || undefined }])
    // Photos of recent messages, for previews before Claude picks a queued message up and saves it.
    if (images.length) { this.pics ||= new Map(); this.pics.set(u, images); if (this.pics.size > 20) this.pics.delete(this.pics.keys().next().value) }
    this.suggestion = ''; this.setBusy(true)
    this.wake?.()
  }
  ask(name, input, o) {
    return new Promise(resolve => {
      const ask = { id: randomUUID(), name, input: slim(input, 20000), title: o.title, description: o.description, reason: o.decisionReason,
        always: !!o.suggestions?.length && !o.suppressAlwaysAllowRule }
      const done = r => { if (!this.asks.delete(ask.id)) return; this.emit({ t: 'asked', ask: ask.id }); pushList(); resolve(r) }
      this.asks.set(ask.id, { ask, input, suggestions: o.suggestions, done })
      o.signal.addEventListener('abort', () => done({ behavior: 'deny', message: 'Cancelled' }))
      this.emit({ t: 'ask', ask }); pushList()
      notify(['ask'], this.id, askText(name, input), this.firstText()).catch(() => {})
    })
  }
  firstText() { return this.items.find(i => i.k === 'user')?.text.slice(0, 80) }
  async tune({ model = '', effort = '', fast = false, think = true }) {
    if (model !== this.model) { await this.q.setModel(model || undefined); this.model = model }
    if (effort !== this.effort || fast !== this.fast || think !== this.think) { await this.q.applyFlagSettings({ effortLevel: effort || null, fastMode: fast || null, alwaysThinkingEnabled: think ? null : false }); this.effort = effort; this.fast = fast; this.think = think; this.fastState = null }
    this.emit({ t: 'state', ...this.state() })
  }
  answer({ ask, allow, always, message, answers }) {
    const a = this.asks.get(ask); if (!a) return
    this.touched = Date.now()
    if (!allow) return a.done({ behavior: 'deny', message: message || 'The user declined this action.' })
    a.done({ behavior: 'allow', updatedInput: answers ? { ...a.input, answers } : a.input, ...(always && a.ask.always ? { updatedPermissions: a.suggestions } : {}) })
  }
  async run() {
    try {
      for await (const m of this.q) {
        this.touched = Date.now()
        if (m.type === 'stream_event') {
          if (m.parent_tool_use_id) continue
          const e = m.event
          if (e.type === 'content_block_start') {
            this.partial = ['text', 'thinking'].includes(e.content_block.type) ? { k: e.content_block.type === 'text' ? 'text' : 'think', text: '' } : null
            this.emit({ t: 'partial', partial: this.partial })
          } else if (e.type === 'content_block_delta' && this.partial) {
            const d = e.delta.text ?? e.delta.thinking
            if (d) { this.partial.text += d; this.emit({ t: 'delta', d }) }
          }
        } else if (m.type === 'assistant' || m.type === 'user') {
          if (m.isReplay) continue
          if (m.type === 'assistant' && !m.parent_tool_use_id) { this.partial = null; const n = ctxUsed(m.message?.usage); if (n && n !== this.used) { this.used = n; if (!this.max) this.readContext(); this.emit({ t: 'state', ...this.state() }) } }
          if (m.type === 'assistant') this.planned(m)
          this.add(toItems(m))
        } else if (m.type === 'result') {
          this.partial = null; this.fastState = m.fast_mode_state || this.fastState
          const last = this.items.findLast(i => i.k === 'text' || i.k === 'user'), quiet = this.stopping || this.inbox.length || this.tasks
          if (m.is_error && !this.stopping) this.add([{ k: 'note', err: true, text: cut(String(m.result || m.errors?.join('\n') || m.subtype), 1500) }])
          this.stopping = false
          this.setBusy(this.inbox.length > 0)
          if (!watching(this.id)) { saved.unread[this.id] = 1; save() }
          this.readContext()
          if (!quiet) notify(['done'], this.id, m.is_error ? 'Stopped with an error' : (last?.k === 'text' && plain(last.text)) || 'Finished', this.firstText()).catch(() => {})
        } else if (m.type === 'rate_limit_event') {
          const r = m.rate_limit_info, key = r.status + r.rateLimitType
          if (r.status !== 'allowed' && this.limitKey !== key) { this.limitKey = key; this.add([{ k: 'note', err: r.status === 'rejected', text: `${r.status === 'rejected' ? 'Usage limit reached' : `Close to your usage limit${r.utilization ? ` (${Math.round(r.utilization * (r.utilization <= 1 ? 100 : 1))}%)` : ''}`}${r.resetsAt ? `. Resets ${new Date(r.resetsAt * 1000).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}` }]) }
        } else if (m.type === 'prompt_suggestion') {
          if (!this.busy) { this.suggestion = cut(m.suggestion, 500); this.emit({ t: 'state', ...this.state() }) }
        } else if (m.type === 'system') {
          if (m.subtype.startsWith('task_') || m.subtype === 'background_tasks_changed') this.job(m)
          if (m.subtype === 'init') {
            if (m.session_id !== this.id) this.moved(m.session_id)
            this.mode = m.permissionMode || this.mode; this.fastState = m.fast_mode_state || this.fastState
            if (!this.busy) this.setBusy(true); else this.emit({ t: 'state', ...this.state() })
          } else if (m.subtype === 'status' && m.permissionMode) { this.mode = m.permissionMode; this.emit({ t: 'state', ...this.state() }) }
          else if (m.subtype === 'background_tasks_changed') { this.taskList = m.tasks.filter(t => !t.ambient).map(t => ({ id: t.task_id, type: t.task_type, agent: t.subagent_type, about: t.description })); this.tasks = this.taskList.length; this.emit({ t: 'state', ...this.state() }) }
          else if (m.subtype === 'compact_boundary') this.add([{ k: 'note', text: 'Earlier messages were summarized' }])
          else if (m.subtype === 'local_command_output') this.add([{ k: 'note', text: cut(String(m.content || ''), 4000) }])
          else if (m.subtype === 'session_state_changed' && m.state === 'idle' && !this.inbox.length && this.busy) this.setBusy(false)
        }
      }
    } catch (e) {
      if (!this.closed) this.add([{ k: 'note', err: true, text: cut(`Claude Code stopped: ${e.message}${this.err ? '\n' + this.err : ''}`, 1500) }])
    }
    this.close()
  }
  moved(id) {            // /clear and similar give the chat a new id
    const old = this.id
    lives.delete(old); this.emit({ t: 'moved', to: id })
    for (const c of clients) if (c.watch === old) c.watch = id
    this.id = id; lives.set(id, this)
  }
  close() {
    tidy()
    if (this.closed) return
    this.closed = true; this.busy = false; this.partial = null; this.tasks = 0
    for (const j of this.jobs.values()) if (j.status === 'running') { j.status = 'stopped'; j.ended = Date.now() }
    this.emit({ t: 'jobs', jobs: this.jobList() })
    for (const a of [...this.asks.values()]) a.done({ behavior: 'deny', message: 'Session closed' })
    this.wake?.(); try { this.q.close() } catch {}
    if (lives.get(this.id) === this) lives.delete(this.id)
    this.emit({ t: 'state', ...this.state() }); pushList()
  }
}
// One chat process at a time: each is a ~400 MB Claude Code. Others close as soon as nothing runs, waits or is scheduled in them.
function oneLive(keep) { for (const l of lives.values()) if (l.id !== keep && !l.needed) l.close() }
setInterval(() => {
  const top = [...lives.values()].sort((a, b) => b.touched - a.touched)[0]
  for (const l of lives.values()) if (!l.needed && (l !== top || Date.now() - l.touched > IDLE_MS)) l.close()
}, 15e3).unref()

// ---------- websocket API ----------
// The chat list reads every transcript's head and tail: at most once a minute. State changes (busy, asks) reuse it.
let chatRows = null
async function sessionList() {
  const other = openElsewhere()
  if (!chatRows || Date.now() - chatRows.at > 60e3) chatRows = { at: Date.now(), rows: (await listSessions({ limit: 60 })).filter(s => s.cwd && !s.cwd.startsWith('/tmp/')) }
  const rows = chatRows.rows
  const seen = new Set(rows.map(r => r.sessionId))
  const list = rows.map(s => ({ id: s.sessionId, title: cut(s.customTitle || s.summary || s.firstPrompt || 'Untitled', 120), cwd: s.cwd, at: s.lastModified, archived: !!s.archived }))
  for (const l of lives.values()) if (!seen.has(l.id)) list.unshift({ id: l.id, title: l.items.find(i => i.k === 'user')?.text.slice(0, 80) || 'New chat', cwd: l.cwd, at: l.touched })
  return list.map(s => {
    const l = lives.get(s.id), o = other.get(s.id)
    return { ...s, unread: !!saved.unread[s.id], busy: l ? l.busy : !!o?.busy, jobs: l ? l.running : 0, asks: l ? l.asks.size : o?.waiting ? 1 : 0, where: o?.where }
  })
}
let listTimer
function pushList(fresh) {
  if (fresh) chatRows = null                // a chat was forked, archived or deleted: read the list again
  clearTimeout(listTimer)
  listTimer = setTimeout(async () => { const list = await sessionList().catch(() => null); if (list) for (const c of clients) c.tx({ t: 'list', list }) }, 250)
}

async function snapshot(c, id, limit = 150) {
  const l = lives.get(id)
  const items = l ? l.items : await history(id)
  if (c.watch !== id) return
  const info = l ? null : await getSessionInfo(id)
  const o = openElsewhere().get(id), end = l ? null : tail(id)
  if (c.watch !== id) return
  c.limit = limit
  c.tx({ t: 'open', id, cwd: l?.cwd || info?.cwd, items: items.slice(-limit), more: Math.max(0, items.length - limit), partial: l?.partial || null,
    asks: l ? [...l.asks.values()].map(a => a.ask) : [], commands: l?.commands || [], where: o?.where, jobs: l ? l.jobList() : diskJobs(id, !!o),
    state: l ? l.state() : outside(o, end) })
  c.sent = l ? null : { n: items.length, last: items.at(-1), where: o?.where }
}
const outside = (o, end) => ({ busy: !!o?.busy, live: false, used: end.used, queued: o?.busy ? end.queued : 0, last: { model: end.model, effort: end.effort, at: end.at } })
// A chat open in VS Code grew: send only its new steps and its state, so the phone keeps what is open and on screen.
// A rewind, a summary or VS Code closing the chat changes the earlier steps: then everything goes again.
async function follow(c, id) {
  const items = await history(id), o = openElsewhere().get(id), s = c.sent
  if (c.watch !== id) return
  if (!s || items.length < s.n || o?.where !== s.where || JSON.stringify(items[s.n - 1]) !== JSON.stringify(s.last)) return snapshot(c, id, c.limit)
  if (items.length > s.n) c.tx({ t: 'items', id, items: items.slice(s.n) })
  c.tx({ t: 'state', id, ...outside(o, tail(id)) })
  c.sent = { n: items.length, last: items.at(-1), where: o?.where }
}

function checkDir(p) {
  const d = path.resolve(HOME, String(p || '').replace(/^~(?=\/|$)/, HOME))
  if (!fs.statSync(d, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`No such folder: ${d}`)
  return d
}

const rpc = makeRpc({ lives, COMMON, cleanEnv, checkDir, CONFIG, toItems, history, openElsewhere, pushList, probe })
const api = {
  async rpc(c, m) {
    if (!Object.hasOwn(rpc, m.do)) return c.tx({ t: 're', r: m.r, error: 'Unknown request' })
    try { c.tx({ t: 're', r: m.r, data: await rpc[m.do](m.a || {}) ?? null }) } catch (e) { c.tx({ t: 're', r: m.r, error: e.message }) }
  },
  async oops(c, m) { console.warn('page error:', String(m.text).slice(0, 600)) },
  async list(c) { c.tx({ t: 'version', v: VERSION }); c.tx({ t: 'list', list: await sessionList() }); if (models) c.tx({ t: 'models', models }); c.tx({ t: 'vscode', vscode, at: vscodeAt }); c.tx({ t: 'key', key: push.publicKey }) },
  async vis(c, m) { c.visible = !!m.on; c.here = m.here !== false },
  async subscribe(c, m) { push.subscribe(m.sub, m.prefs); if (m.test) await push.test(m.sub.endpoint); c.tx({ t: 'subscribed', test: !!m.test }) },
  async unsubscribe(c, m) { push.unsubscribe(String(m.endpoint)) },
  async open(c, m) { if (!UUID.test(m.id)) throw new Error('Bad chat id'); c.watch = m.id; c.stamp = null; c.jobs = null; if (saved.unread[m.id]) { delete saved.unread[m.id]; save(); pushList() } await snapshot(c, m.id, Math.min(m.limit || 150, 5000)) },
  async leave(c) { c.watch = null },
  async send(c, m) {
    const text = String(m.text || '').trim()
    const images = (m.images || []).slice(0, 8).filter(i => /^image\/(png|jpeg|gif|webp)$/.test(i.type) && typeof i.data === 'string')
    if (!text && !images.length) return
    const mode = MODES.includes(m.mode) ? m.mode : 'default'
    const pick = { mode, model: typeof m.model === 'string' ? m.model : '', effort: EFFORTS.includes(m.effort) ? m.effort : '', fast: m.fast === true, think: m.think !== false }
    let l = m.id && lives.get(m.id)
    if (!l) {
      if (m.id && !UUID.test(m.id)) throw new Error('Bad chat id')
      if (m.id) {
        const other = openElsewhere().get(m.id)
        if (other && !m.fork && !m.force) { c.tx({ t: 'conflict', id: m.id, ...other }); return }
        const info = await getSessionInfo(m.id)
        if (!info) throw new Error('Chat not found')
        const items = await history(m.id)
        const cwd = checkDir(info.cwd)
        l = lives.get(m.id)                      // a second tap may have started it while we were reading
        if (!l || m.fork) { l = new Live({ id: m.fork ? randomUUID() : m.id, cwd, ...pick, items: items.slice(), resume: m.id, fork: m.fork }); lives.set(l.id, l) } oneLive(l.id)
      } else { l = new Live({ id: randomUUID(), cwd: checkDir(m.cwd), ...pick }); lives.set(l.id, l); oneLive(l.id) }
      if (c.watch !== l.id) { c.watch = l.id; await snapshot(c, l.id) }
    }
    c.tx({ t: 'sent', n: m.n })
    l.send(text, images)
  },
  async answer(c, m) { lives.get(m.id)?.answer(m) },
  async stop(c, m) { const l = lives.get(m.id); if (l?.busy) { l.stopping = true; await l.q.interrupt() } },
  async mode(c, m) {
    const l = lives.get(m.id); if (!l || !MODES.includes(m.mode)) return
    try { const r = await l.q.setPermissionMode(m.mode); l.mode = r?.mode || m.mode } finally { l.emit({ t: 'state', ...l.state() }) }
  },
  async tune(c, m) { await lives.get(m.id)?.tune({ model: String(m.model || ''), effort: EFFORTS.includes(m.effort) ? m.effort : '', fast: m.fast === true, think: m.think !== false }) },
  async rename(c, m) { const t = String(m.title || '').trim().slice(0, 120); if (t && UUID.test(m.id)) { await renameSession(m.id, t); chatRows = null; pushList() } },
}

// Only a page served from this same host may connect; otherwise any site open in the browser could drive the box.
function sameOrigin(req) {
  try {
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase()
    // The name must also be one we know: a web page can point a made-up name at 127.0.0.1 (DNS rebinding) and pass the first check.
    return !!host && new URL(req.headers.origin).host.toLowerCase() === host && HOSTS.has(new URL('http://' + host).hostname)
  } catch { return false }
}
const HOSTS = new Set(['home.s1d.me', '127.0.0.1', 'localhost', '[::1]', ...String(process.env.POCKET_HOSTS || '').split(/[\s,]+/).filter(Boolean).map(h => h.toLowerCase())])
const wss = new WebSocketServer({ noServer: true, maxPayload: 40 << 20 })
server.on('upgrade', (req, sock, head) => {
  if (!sameOrigin(req)) { console.warn('refused websocket from origin', req.headers.origin); sock.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return }
  wss.handleUpgrade(req, sock, head, ws => {
    const c = { ws, watch: null, alive: true, tx: m => ws.readyState === 1 && ws.send(JSON.stringify(m)) }
    clients.add(c)
    ws.on('pong', () => { c.alive = true })
    ws.on('close', () => clients.delete(c))
    ws.on('error', () => {})
    ws.on('message', async raw => {
      c.alive = true
      let m; try { m = JSON.parse(raw) } catch { return }
      if (m.t === 'ping') return c.tx({ t: 'pong' })
      if (!Object.hasOwn(api, m.t)) return
      try { await api[m.t](c, m) } catch (e) { c.tx({ t: 'error', text: e.message, n: m.n }) }
    })
  })
})
setInterval(() => { for (const c of clients) { if (!c.alive) c.ws.terminate(); c.alive = false; c.ws.ping?.() } }, 30e3).unref()

// Follow chats that run in VS Code: when the transcript or busy state changes, send it again.
let following = false
// One unexpected error must not end every running chat.
process.on('uncaughtException', e => console.error('unexpected error:', e))
process.on('unhandledRejection', e => console.error('unexpected error:', e))
readVscode(true)
setInterval(async () => {
  readVscode()
  if (following) return
  following = true
  try {
    const targets = [...clients].filter(c => c.watch && !lives.has(c.watch))
    if (targets.length) {
      const other = openElsewhere()
      for (const c of targets) {
        const id = c.watch, info = await getSessionInfo(id)
        const stamp = `${info?.lastModified}:${info?.fileSize}:${other.get(id)?.busy}:${other.get(id)?.where}`
        if (c.stamp && c.stamp !== stamp) await follow(c, id)
        c.stamp = stamp
        const jobs = diskJobs(id, other.has(id)), js = JSON.stringify(jobs.map(j => [j.id, j.status]))
        if (c.jobs !== js) { c.jobs = js; c.tx({ t: 'jobs', id, jobs }) }
      }
    }
  } catch {} finally { following = false }
}, 2000).unref()

// systemctl reload: restart once no chat is working, waiting for an answer, or running something in the background.
let draining = null
process.on('SIGUSR2', () => {
  if (draining) return
  console.log('restart requested; waiting for running chats to finish')
  const look = () => { if ([...lives.values()].some(l => l.needed)) return; clearInterval(draining); console.log('no chat is running; restarting'); process.kill(process.pid, 'SIGTERM') }
  draining = setInterval(look, 1000); look()
})
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { for (const l of [...lives.values()]) l.close(); setTimeout(() => process.exit(0), 300) })
server.on('error', e => { console.error(e.message); process.exit(1) })
server.listen(PORT, '127.0.0.1', () => console.log(`Pocket on http://127.0.0.1:${PORT}`))
