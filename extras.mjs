// Everything beyond plain chatting: files, rewind, usage, MCP, rules, memory. Called as request/reply from the page.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { keepSafe } from './items.mjs'
import { usage as readUsage } from './stats.mjs'
import { query, getSessionInfo, getSessionMessages, getSubagentMessages, forkSession, archiveSession, unarchiveSession, deleteSession } from '@anthropic-ai/claude-agent-sdk'

const HOME = os.homedir()
const STATE = process.env.POCKET_STATE || path.join(HOME, '.local/state/pocket')
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const MON_HOSTS = ['a5', 'dhanush']   // ssh names in ~/.ssh/config that the Server sheet may read
const run = (cmd, args, opts) => new Promise(r => execFile(cmd, args, { maxBuffer: 64 << 20, timeout: 20e3, ...opts }, (e, out) => r({ code: e ? e.code ?? 1 : 0, out: out || '' })))
const MON_EVERY = 5 * 60e3, monCache = new Map()
let usageKept = null, searching = null
// Server monitor, like htop: CPU per core and memory from /proc, processes from top's second (instant) frame.
// host: this box, or the hub / Dhanush's server over ssh.
async function readTop(host) {
  const sh = 'cat /proc/stat; echo @@; top -bn2 -d0.5 -w512 -c -o %MEM; echo @@; cat /proc/stat; echo @@; cat /proc/meminfo; echo @@; cat /proc/loadavg; echo @@; cat /proc/uptime'
  const { code, out } = host ? await run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', host, sh], { timeout: 15e3 }) : await run('sh', ['-c', sh])
  const [s1, tp, s2, mi, la, ut] = out.split('\n@@\n')
  if (ut == null) throw new Error(host ? `Cannot reach ${host} (ssh exit ${code})` : 'Cannot read the server')
  const cpu = t => t.split('\n').filter(l => /^cpu\d* /.test(l)).map(l => { const v = l.trim().split(/\s+/).slice(1).map(Number); return [v[3] + v[4], v.reduce((x, y) => x + y, 0)] })
  const a = cpu(s1), b = cpu(s2)
  const cpus = b.map(([idle, all], i) => { const d = all - a[i][1]; return d > 0 ? Math.max(0, Math.min(100, 100 * (1 - (idle - a[i][0]) / d))) : 0 })
  const mem = Object.fromEntries(mi.split('\n').filter(Boolean).map(l => [l.split(':')[0], parseInt(l.split(':')[1]) * 1024]))
  const frame = tp.slice(tp.lastIndexOf('top - ')).split('\n'), h = frame.findIndex(l => /^\s*PID\s+USER/.test(l))
  const procs = frame.slice(h + 1).filter(l => l.trim()).map(l => { const f = l.trim().split(/\s+/); return { pid: f[0], user: f[1], res: f[5], cpu: +f[8], mem: +f[9], time: f[10], cmd: f.slice(11).join(' ') } })
    .filter(p => !p.cmd.startsWith('top -bn2 -d0.5') && !p.cmd.includes('echo @@')).slice(0, 40)
  return { cpu: cpus[0], cores: cpus.slice(1), load: la.split(' ').slice(0, 3), up: +ut.split(' ')[0],
    mem: { total: mem.MemTotal, used: mem.MemTotal - mem.MemAvailable, free: mem.MemFree, avail: mem.MemAvailable, files: (mem.Buffers || 0) + mem.Cached, slab: mem.SReclaimable, shared: mem.Shmem },
    swap: { total: mem.SwapTotal, used: mem.SwapTotal - mem.SwapFree }, tasks: (frame[1] || '').replace(/^Tasks:\s*/, ''), procs }
}
async function replaceFile(file, text) { const t = `${file}.${randomUUID().slice(0, 8)}.tmp`; await fsp.writeFile(t, text, { mode: (await fsp.stat(file).catch(() => null))?.mode ?? 0o600 }); await fsp.rename(t, file) }

// Files attached from the phone are copies Claude reads in the turn they are sent: remove them after 7 days, checked daily.
export async function cleanUploads(dir = path.join(STATE, 'uploads'), days = 7) {
  for (const d of await fsp.readdir(dir).catch(() => [])) {
    const p = path.join(dir, d), st = await fsp.stat(p).catch(() => null)
    if (st && Date.now() - st.mtimeMs > days * 864e5) await fsp.rm(p, { recursive: true, force: true }).catch(() => {})
  }
}
cleanUploads(); setInterval(cleanUploads, 864e5).unref()

// ---------- small saved state: unread marks and bookmarks ----------
const FILE = path.join(STATE, 'state.json')
export const saved = { unread: {}, marks: {} }
try { Object.assign(saved, JSON.parse(fs.readFileSync(FILE, 'utf8'))) } catch (e) { if (e.code !== 'ENOENT') console.warn('state.json could not be read:', e.message) }
export function save() { fs.mkdirSync(STATE, { recursive: true, mode: 0o700 }); fs.writeFileSync(FILE + '.tmp', JSON.stringify(saved), { mode: 0o600 }); fs.renameSync(FILE + '.tmp', FILE) }

// ---------- downloads ----------
// The page asks for a ticket over its websocket, then the browser fetches dl/<ticket>/<name>. No ticket, no file.
const tickets = new Map()
// Pictures the file browser may show in place. No SVG: opened on its own it could run script on Pocket's address.
const PICS = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.bmp': 'image/bmp', '.ico': 'image/x-icon' }
export const isPic = f => !!PICS[path.extname(f).toLowerCase()]
export async function download(req, res) {
  const t = tickets.get(req.url.split('/')[2]), fail = (code, text) => { if (!res.headersSent) res.writeHead(code, { 'content-type': 'text/plain' }); res.end(text) }
  if (!t || t.until < Date.now()) return fail(404, 'This download link has expired. Start the download again in Pocket.')
  const name = path.basename(t.path) + (t.dir ? '.zip' : '')
  const pic = t.view && PICS[path.extname(t.path).toLowerCase()]
  const head = pic ? { 'content-type': pic, 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=600' } : { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\%]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))}`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox" }
  if (t.dir) {
    const z = spawn('zip', ['-r', '-q', '-y', '-', './' + path.basename(t.path)], { cwd: path.dirname(t.path), stdio: ['ignore', 'pipe', 'pipe'] }); let err = ''
    z.stderr.on('data', d => { err = (err + d).slice(-500) }); z.on('error', e => fail(500, e.message))
    res.writeHead(200, head); z.stdout.pipe(res, { end: false })
    z.on('close', c => { if (c) { console.warn('zip ended with', c, err); if (c !== 18) return res.destroy() } res.end() })   // 18: some files could not be read; the rest is fine
    res.on('close', () => z.kill()); return
  }
  let fh; try { fh = await fsp.open(t.path) } catch (e) { return fail(404, e.message) }
  const st = await fh.stat(); if (!st.isFile()) { fh.close(); return fail(404, 'Not a file') }
  res.writeHead(200, { ...head, 'content-length': st.size })
  if (!st.size) { fh.close(); return res.end() }
  const r = fh.createReadStream({ end: st.size - 1 }); r.on('error', () => res.destroy()); res.on('close', () => r.destroy()); r.pipe(res)
}

// ---------- uploads ----------
// The other way round: a ticket over the websocket, then the page PUTs the raw file to up/<ticket>.
// The body goes to disk as it arrives, so the server holds about 64 KB of it at a time, never the whole file.
const UP_MAX = 200 << 20, ups = new Map()
async function upOpen(t) {
  if (!t.dir) {   // for a message: its own folder in STATE/uploads, removed after 7 days
    const d = path.join(STATE, 'uploads', randomUUID().slice(0, 8)); await fsp.mkdir(d, { recursive: true, mode: 0o700 })
    const f = path.join(d, t.name); return [await fsp.open(f, 'wx', 0o600), f]
  }
  const ext = path.extname(t.name), stem = t.name.slice(0, t.name.length - ext.length)
  for (let n = 0; n < 100; n++) {   // never overwrites: a taken name gets " (1)", " (2)"…
    const f = path.join(t.dir, n ? `${stem} (${n})${ext}` : t.name)
    try { return [await fsp.open(f, 'wx'), f] } catch (e) { if (e.code !== 'EEXIST') throw new Error(e.code === 'EACCES' ? 'You do not have permission to write in this folder' : e.message) }
  }
  throw new Error('Too many files with this name')
}
export async function upload(req, res) {
  const id = req.url.split('/')[2], t = ups.get(id); ups.delete(id)   // one use only
  const fail = (code, text) => { req.resume(); if (!res.headersSent) res.writeHead(code, { 'content-type': 'text/plain' }); res.end(text) }
  if (!t || t.until < Date.now()) return fail(404, 'This upload link has expired. Try again.')
  const big = `Files can be up to ${UP_MAX >> 20} MB`
  if (+req.headers['content-length'] > UP_MAX) return fail(413, big)
  let fh, file; try { [fh, file] = await upOpen(t) } catch (e) { return fail(403, e.message) }
  let n = 0
  try {
    await pipeline(req, async function* (src) { for await (const c of src) { if ((n += c.length) > UP_MAX) throw new Error(big); yield c } }, fh.createWriteStream())
  } catch (e) {
    await fsp.rm(t.dir ? file : path.dirname(file), { recursive: true, force: true }).catch(() => {})   // no half files left behind
    return fail(e.message === big ? 413 : 400, e.message === big ? big : 'The upload did not finish. Try again.')
  }
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(file)
}

export function makeRpc({ lives, COMMON, cleanEnv, checkDir, CONFIG, toItems, history, openElsewhere, pushList, probe }) {
  let lastCpu = null
  const need = id => { if (!UUID.test(id)) throw new Error('Open a chat first'); return id }
  const cwdOf = async id => lives.get(id)?.cwd || (await getSessionInfo(id))?.cwd || HOME

  // Use the running chat, or a short-lived Claude Code that reads the chat and saves nothing.
  async function withQuery({ id, cwd, model }, fn) {
    const l = id && lives.get(id); if (l) return fn(l.q, true)
    let end
    const q = query({ prompt: (async function* () { await new Promise(r => { end = r }) })(), options: { ...COMMON, cwd: id ? await cwdOf(need(id)) : checkDir(cwd), env: cleanEnv(), persistSession: false, enableFileCheckpointing: true, ...(id ? { resume: id } : {}), ...(typeof model === 'string' && model ? { model } : {}) } })   // the chat's own model sets the window size
    ;(async () => { try { for await (const _ of q); } catch {} })()
    let timer
    try { return await Promise.race([fn(q, false), new Promise((_, no) => { timer = setTimeout(() => no(new Error('Claude Code did not answer')), 40e3) })]) }
    finally { clearTimeout(timer); end?.(); try { q.close() } catch {} }
  }

  // ---------- files ----------
  const lists = new Map()
  function fileList(cwd) {
    const c = lists.get(cwd); if (c && Date.now() - c.at < 20e3) return c.p
    const p = run('rg', ['--files', '--hidden', '-g', '!.git', '-g', '!node_modules', '--max-depth', '12'], { cwd }).then(({ out }) => {
      const files = out.split('\n').filter(Boolean).slice(0, 60000), dirs = new Set()
      for (const f of files) for (let d = path.dirname(f); d !== '.' && !dirs.has(d + '/'); d = path.dirname(d)) dirs.add(d + '/')
      return [...files, ...dirs]
    })
    lists.clear()                  // one folder's list at a time: up to 60,000 paths each
    lists.set(cwd, { at: Date.now(), p }); return p
  }
  function score(f, q) {
    const l = f.toLowerCase(), b = path.basename(l)
    if (b === q) return 0
    if (b.startsWith(q)) return 1
    if (b.includes(q)) return 2
    if (l.includes(q)) return 3
    let i = 0; for (const ch of l) if (ch === q[i]) i++
    return i === q.length ? 4 : 9
  }

  // ---------- settings files ----------
  const settingsFile = (where, cwd) => ({ user: path.join(CONFIG, 'settings.json'), project: path.join(cwd, '.claude/settings.json'), local: path.join(cwd, '.claude/settings.local.json') })[where]
  const readJson = async f => { try { return JSON.parse(await fsp.readFile(f, 'utf8')) } catch (e) { if (e.code === 'ENOENT') return {}; throw new Error(`${f} could not be read: ${e.message}`) } }
  async function changeRule({ id, cwd, where, kind, rule }, change) {
    const file = settingsFile(where, id ? await cwdOf(need(id)) : checkDir(cwd)); rule = String(rule || '').trim()
    if (!file || !['allow', 'ask', 'deny'].includes(kind) || !rule) throw new Error('Incomplete rule')
    const s = await readJson(file); s.permissions ??= {}
    s.permissions[kind] = change(s.permissions[kind] || [], rule)
    await fsp.mkdir(path.dirname(file), { recursive: true }); await replaceFile(file, JSON.stringify(s, null, 2) + '\n')
  }

  return {
    probe: async ({ cwd }) => probe(checkDir(cwd)),
    async files({ cwd, q }) {
      const all = await fileList(checkDir(cwd)), s = String(q || '').toLowerCase()
      if (!s) return all.filter(f => !f.slice(0, -1).includes('/')).slice(0, 40)
      return all.map(f => [score(f, s), f.length, f]).filter(x => x[0] < 9).sort((a, b) => a[0] - b[0] || a[1] - b[1]).slice(0, 40).map(x => x[2])
    },
    async dir({ path: p, hidden }) {
      const dir = checkDir(p), all = (await fsp.readdir(dir, { withFileTypes: true })).filter(e => hidden || !e.name.startsWith('.'))
      const rows = await Promise.all(all.slice(0, 5000).map(async e => { const st = await fsp.stat(path.join(dir, e.name)).catch(() => null); return { name: e.name, dir: !!st?.isDirectory(), file: !!st?.isFile(), size: st?.size || 0, link: e.isSymbolicLink() } }))
      rows.sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name, 'en', { numeric: true, sensitivity: 'base' }))
      return { path: dir, up: dir === '/' ? null : path.dirname(dir), home: HOME, rows: rows.slice(0, 1000), more: Math.max(0, all.length - 1000) }
    },
    async ticket({ path: p, view }) {
      if (!path.isAbsolute(String(p))) throw new Error('Bad path')
      p = path.resolve(p)                // so that /. or // is seen as /
      const st = await fsp.stat(p).catch(() => null); if (!st) throw new Error('It is no longer there')
      if (!st.isFile() && !st.isDirectory() || p === '/') throw new Error('This cannot be downloaded')
      await fsp.access(p, fs.constants.R_OK).catch(() => { throw new Error('You do not have permission to read this') })
      for (const [k, t] of tickets) if (t.until < Date.now()) tickets.delete(k)
      const id = randomUUID(); tickets.set(id, { path: path.resolve(p), dir: st.isDirectory(), view: !!view && st.isFile() && isPic(p), until: Date.now() + 10 * 60e3 })
      return `dl/${id}/${encodeURIComponent(path.basename(p) + (st.isDirectory() ? '.zip' : ''))}`
    },
    // Deletes a file or a whole folder for good (no bin). Never /, a top-level folder, or your home folder or a folder above it.
    async rmPath({ path: p }) {
      if (!path.isAbsolute(String(p))) throw new Error('Bad path')
      const f = path.resolve(p)
      if (keepSafe(f, HOME)) throw new Error('Pocket does not delete this folder')
      const st = await fsp.lstat(f).catch(() => null); if (!st) throw new Error('It is no longer there')
      await fsp.rm(f, { recursive: true }).catch(e => { throw new Error(e.code === 'EACCES' || e.code === 'EPERM' ? 'You do not have permission to delete this' : e.message) })
      return { path: f, dir: st.isDirectory() }
    },
    // Files → a folder's upload button (dir), or a file for the message (no dir). The file itself comes as PUT up/<ticket>.
    async upTicket({ dir, name, size }) {
      if (+size > UP_MAX) throw new Error(`Files can be up to ${UP_MAX >> 20} MB`)
      let base = path.basename(String(name || ''))
      if (dir) { dir = checkDir(dir); base = base.replace(/[\x00-\x1f]/g, ''); if (!base || base === '.' || base === '..') throw new Error('Bad file name') }
      else base = base.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(-100) || 'file'
      for (const [k, t] of ups) if (t.until < Date.now()) ups.delete(k)
      const id = randomUUID(); ups.set(id, { dir, name: base, until: Date.now() + 10 * 60e3 }); return `up/${id}`
    },
    async read({ id, cwd, path: p }) {
      const file = path.resolve(id ? await cwdOf(need(id)) : checkDir(cwd), String(p).replace(/^~(?=\/|$)/, HOME)), st = await fsp.stat(file).catch(() => null)
      if (!st) return { path: file, missing: true, text: '', mtime: 0 }
      if (!st.isFile()) throw new Error('That is not a file')
      const type = { '.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg', '.gif': 'gif', '.webp': 'webp' }[path.extname(file).toLowerCase()]
      if (st.size > (type ? 12 << 20 : 2 << 20)) throw new Error(`The file is too large to show here (${(st.size / 1e6).toFixed(1)} MB)`)
      const b = await fsp.readFile(file)
      if (type) return { path: file, image: `data:image/${type};base64,${b.toString('base64')}` }
      if (b.includes(0)) throw new Error('This is not a text file')
      return { path: file, text: b.toString('utf8'), mtime: st.mtimeMs }
    },
    async write({ path: p, text, mtime }) {
      if (!path.isAbsolute(p) || typeof text !== 'string') throw new Error('Bad file')
      const st = await fsp.stat(p).catch(() => null)
      if ((st?.mtimeMs || 0) !== mtime) throw new Error('The file changed after you opened it. Open it again to see the new version.')
      const real = st ? await fsp.realpath(p) : p
      await fsp.mkdir(path.dirname(real), { recursive: true }); st ? await replaceFile(real, text) : await fsp.writeFile(real, text)
      return (await fsp.stat(real)).mtimeMs
    },
    async memory({ id, cwd }) {
      const dir = id ? await cwdOf(need(id)) : checkDir(cwd), mem = path.join(CONFIG, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'), 'memory')
      const notes = (await fsp.readdir(mem).catch(() => [])).filter(f => f.endsWith('.md')).map(f => ({ name: f, about: 'Saved memory', path: path.join(mem, f) }))
      const main = [['Your instructions', 'All projects', path.join(CONFIG, 'CLAUDE.md')], ['Project instructions', 'Shared in this folder', path.join(dir, 'CLAUDE.md')], ['Local instructions', 'Only you, this folder', path.join(dir, 'CLAUDE.local.md')]]
      return [...main.map(([name, about, p]) => ({ name, about: fs.existsSync(p) ? about : about + ' · not created yet', path: p })), ...notes]
    },

    // ---------- this chat ----------
    async context(a) { return withQuery(a, async q => { const c = await q.getContextUsage(); return { total: c.totalTokens, max: c.maxTokens, percent: c.percentage, auto: c.isAutoCompactEnabled ? c.autoCompactThreshold : null, parts: c.categories.filter(x => x.kind === 'used' && x.tokens).map(x => ({ name: x.name, tokens: x.tokens })) } }) },
    // Your earlier prompts, newest first, from the 60 latest chats: the message box's autosuggest.
    async prompts() {
      const root = path.join(CONFIG, 'projects'), files = []
      for (const d of await fsp.readdir(root).catch(() => [])) for (const f of await fsp.readdir(path.join(root, d)).catch(() => [])) if (f.endsWith('.jsonl')) { const p = path.join(root, d, f); files.push([p, (await fsp.stat(p)).mtimeMs]) }
      files.sort((a, b) => b[1] - a[1])
      // -M skips long lines (pictures, pasted files): they are not prompts worth suggesting.
      const { out } = await run('rg', ['--no-filename', '-N', '-M', '6000', '-F', '"type":"user"', '--', ...files.slice(0, 60).map(f => f[0])])
      const list = []
      for (const l of out.split('\n')) {
        let m; try { m = JSON.parse(l) } catch { continue }
        if (m.isMeta || m.isSidechain || m.isCompactSummary) continue
        const c = m.message?.content, t = (typeof c === 'string' ? c : Array.isArray(c) && !c.some(b => b.type === 'tool_result') ? c.filter(b => b.type === 'text').map(b => b.text).join('\n') : '').replace(/<pasted_content\b[\s\S]*?<\/pasted_content>/g, '').trim()   // pasted blocks are not something you type again
        if (t.length >= 4 && t.length <= 2000 && !/^[<[]/.test(t)) list.push([Date.parse(m.timestamp) || 0, t.slice(0, 600)])
      }
      const seen = new Set(), r = list.sort((a, b) => b[0] - a[0]).map(x => x[1]).filter(t => !seen.has(t) && seen.add(t)).slice(0, 1500)
      return r                      // the phone keeps the list (30 minutes); the server keeps nothing
    },
    // The drawer tile: CPU since the last call and memory, from /proc only (no process started, no wait).
    load() {
      const v = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number), now = [v[3] + v[4], v.reduce((x, y) => x + y, 0)]
      const was = lastCpu; lastCpu = now; const d = was ? now[1] - was[1] : 0
      const mem = Object.fromEntries(fs.readFileSync('/proc/meminfo', 'utf8').split('\n').filter(Boolean).map(l => [l.split(':')[0], parseInt(l.split(':')[1]) * 1024]))
      return { cpu: d > 0 ? Math.max(0, Math.min(100, 100 * (1 - (now[0] - was[0]) / d))) : 0, mem: { total: mem.MemTotal, used: mem.MemTotal - mem.MemAvailable } }
    },
    // The hub and Dhanush's server are read once every 5 minutes (one ssh call); every phone shares that reading.
    async top({ host } = {}) {
      if (!host) return readTop()
      if (!MON_HOSTS.includes(host)) throw new Error('Unknown server')
      const c = monCache.get(host)
      if (c && Date.now() - c.at < MON_EVERY) return c.p
      const p = readTop(host).then(s => ({ ...s, at: Date.now() })); monCache.set(host, { at: Date.now(), p }); p.catch(() => monCache.delete(host))
      return p
    },
    // Cost and tokens, read from the transcripts by stats.mjs in a separate process: the server keeps only the small result.
    stats() { return readUsage(CONFIG, path.join(STATE, 'usage.json')) },
    // The $ chip and the Usage tile: the last 7 days from the same reading.
    async tokens() {
      const u = await readUsage(CONFIG, path.join(STATE, 'usage.json'))
      return Object.keys(u.tok).sort().slice(-7).map(day => ({ day, usd: Object.values(u.days[day] || {}).reduce((a, b) => a + b, 0), fresh: u.tok[day][0], cached: u.tok[day][1] }))
    },
    // Plan limits are the same for the whole account: ask an open chat when there is one, and keep the answer 5 minutes,
    // so the page's tiles do not start a new Claude Code (~400 MB) each time they look.
    async usage(a) {
      const own = a.id && lives.get(a.id)
      if (!own && usageKept && Date.now() - usageKept.at < MON_EVERY) return usageKept.p
      const other = own ? null : [...lives.values()].find(l => l.q)
      const p = withQuery(other ? { id: other.id } : a, async q => { const live = !!own
        const [u, acc, init] = await Promise.all([q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), q.accountInfo(), q.initializationResult()])
        const r = u.rate_limits || {}, names = { five_hour: 'Current 5 hours', seven_day: 'This week, all models', seven_day_opus: 'This week, Opus', seven_day_sonnet: 'This week, Sonnet' }
        // Per-model weekly limits (Fable now) come as a list, as in VS Code's usage panel.
        const scoped = (r.model_scoped || []).filter(m => m?.display_name && m.utilization != null).map(m => ({ name: `This week, ${m.display_name}`, percent: m.utilization, resets: m.resets_at }))
        return { limits: [...Object.entries(names).filter(([k]) => r[k]?.utilization != null).map(([k, name]) => ({ name, percent: r[k].utilization, resets: r[k].resets_at })), ...scoped],
          plan: u.subscription_type, email: acc.email, version: init.claude_code_version, cost: live ? u.session.total_cost_usd : null, lines: live ? [u.session.total_lines_added, u.session.total_lines_removed] : null }
      })
      if (!own) { usageKept = { at: Date.now(), p }; p.catch(() => { usageKept = null }) }
      return p
    },
    async mcp(a) {
      return withQuery(a, async q => {
        // Right after start-up the list is empty, then "pending": wait for it to settle, but not for ever.
        const settle = async () => { const t = Date.now(); for (;;) { const s = await q.mcpServerStatus(), ms = Date.now() - t; if (s.length ? !s.some(x => x.status === 'pending') || ms > 12e3 : ms > 3e3) return s; await new Promise(r => setTimeout(r, 150)) } }
        await q.initializationResult()
        let s = await settle()
        if (a.name && a.act) {
          if (!s.some(x => x.name === a.name)) throw new Error('That server is no longer set up')
          if (a.act === 'reconnect') await q.reconnectMcpServer(a.name); else await q.toggleMcpServer(a.name, a.act === 'on')
          s = await settle()
        }
        return s.map(x => ({ name: x.name, status: x.status, scope: x.scope, error: x.error?.slice(0, 300), tools: x.tools?.map(t => t.name) || [] }))
      })
    },
    async style(a) { return withQuery(a, async q => { if (a.set) await q.updateSettings('localSettings', { outputStyle: String(a.set) }); const i = await q.initializationResult(); return { now: a.set || i.output_style, all: i.available_output_styles } }) },
    async side({ id, text }) {
      const l = lives.get(need(id)), ac = new AbortController(), timer = setTimeout(() => ac.abort(), 120e3); let out = ''
      try {
        for await (const m of query({ prompt: `This is a side question. Answer it briefly from what you already know of this conversation. Do not use tools and do not continue the main task.\n\n${String(text)}`,
          options: { ...COMMON, cwd: await cwdOf(id), env: cleanEnv(), resume: id, forkSession: true, persistSession: false, maxTurns: 1, abortController: ac, canUseTool: async () => ({ behavior: 'deny', message: 'No tools in a side question' }), ...(l?.model ? { model: l.model } : {}) } }))
          if (m.type === 'assistant' && !m.parent_tool_use_id) out += m.message.content.filter(b => b.type === 'text').map(b => b.text).join('')
      } catch (e) { if (!out) throw e } finally { clearTimeout(timer) }
      return out || 'Claude gave no answer.'
    },
    async tasks({ id, stop, background }) {
      const l = lives.get(need(id)); if (!l) return []
      if (stop) await l.q.stopTask(String(stop))
      if (background) await l.q.backgroundTasks()
      return l.taskList
    },
    // The end of what a background command has printed so far.
    async output({ id, job }) {
      need(id); if (!/^[\w-]{1,80}$/.test(job)) throw new Error('Bad task id')
      const root = path.join(process.env.CLAUDE_CODE_TMPDIR || '/tmp', `claude-${process.getuid()}`)
      for (const d of await fsp.readdir(root).catch(() => [])) {
        let fh; try { fh = await fsp.open(path.join(root, d, id, 'tasks', job + '.output')) } catch { continue }
        try { const { size } = await fh.stat(), n = Math.min(size, 64 << 10), b = Buffer.alloc(n); await fh.read(b, 0, n, size - n); return { text: b.toString('utf8').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ''), cut: size > n } } finally { await fh.close() }
      }
      return null
    },
    async agent({ id, agent }) { if (!/^[\w-]{1,80}$/.test(agent)) throw new Error('Bad agent id'); return (await getSubagentMessages(need(id), agent)).flatMap(m => toItems({ ...m, parent_tool_use_id: null })).slice(-400) },
    async changes({ id }) {
      const items = lives.get(need(id))?.items || await history(id), bad = new Set(items.filter(i => i.k === 'result' && i.err).map(i => i.id)), files = new Map()
      for (const i of items) if (i.k === 'tool' && ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(i.name) && !bad.has(i.id)) { const f = i.input.file_path || i.input.notebook_path; if (f) files.set(f, [...(files.get(f) || []), { name: i.name, input: i.input }]) }
      return [...files].map(([file, edits]) => ({ file, edits }))
    },
    async find({ id, q }) {
      const items = lives.get(need(id))?.items || await history(id), s = String(q).toLowerCase(); if (!s) return []
      const hits = []; items.forEach((i, n) => { const t = i.text || ''; const at = ['user', 'text'].includes(i.k) ? t.toLowerCase().indexOf(s) : -1; if (at >= 0) hits.push({ n, back: items.length - n, who: i.k, text: t.slice(Math.max(0, at - 40), at + 120).replace(/\s+/g, ' ') }) })
      return hits.slice(-100).reverse()
    },
    async export({ id }) {
      const info = await getSessionInfo(need(id)), items = lives.get(id)?.items || await history(id)
      const body = items.map(i => i.k === 'user' ? `## You\n\n${i.text}${i.images ? `\n\n[${i.images} photo(s)]` : ''}` : i.k === 'text' ? `## Claude\n\n${i.text}` : i.k === 'tool' ? `> ${i.name}: ${String(i.input.description || i.input.command || i.input.file_path || i.input.pattern || '').replace(/\s+/g, ' ').slice(0, 200)}` : '').filter(Boolean).join('\n\n')
      return { title: info?.customTitle || info?.summary || 'Chat', text: body }
    },
    async fork({ id, uuid }) { const r = await forkSession(need(id), uuid ? { upToMessageId: uuid } : {}); pushList(true); return r.sessionId },
    // Go back to just before one of your messages. Files change only in the second step, after the page showed what would change.
    async rewind({ id, uuid, code, chat, dry }) {
      need(id); if (!UUID.test(uuid)) throw new Error('This message cannot be rewound')
      if (lives.get(id)?.busy || openElsewhere().get(id)?.busy) throw new Error('Claude is still working in this chat. Stop it first.')
      let files = null
      if (code) { files = await withQuery({ id }, q => q.rewindFiles(uuid, { dryRun: !!dry })); if (!dry && !files.canRewind) throw new Error(files.error || 'The files could not be restored') }
      if (dry || !chat) return { files }
      const all = await getSessionMessages(id), n = all.findIndex(m => m.uuid === uuid)
      if (n < 0) throw new Error('That message is no longer in the chat')
      if (n === 0) return { files, fresh: true, cwd: await cwdOf(id) }
      const title = (await getSessionInfo(id))?.customTitle
      const r = await forkSession(id, { upToMessageId: all[n - 1].uuid, ...(title ? { title } : {}) }); pushList(true)
      return { files, id: r.sessionId }
    },

    // ---------- list of chats ----------
    async search({ q }) {
      q = String(q || '').trim(); if (q.length < 3) return []
      searching?.abort(); const ac = searching = new AbortController()       // a new letter stops the last scan of all transcripts
      const { out } = await run('rg', ['-l', '-i', '-F', '--max-depth', '2', '-g', '*.jsonl', '-e', JSON.stringify(q).slice(1, -1), '--', path.join(CONFIG, 'projects')], { signal: ac.signal })
      if (ac.signal.aborted) return []
      return out.split('\n').map(f => path.basename(f, '.jsonl')).filter(x => UUID.test(x))
    },
    async archive({ id, on }) { on ? await archiveSession(need(id)) : await unarchiveSession(need(id)); pushList(true) },
    async unread({ id, on }) { if (on) saved.unread[need(id)] = 1; else delete saved.unread[id]; save(); pushList() },
    async remove({ id }) {
      if (openElsewhere().has(need(id))) throw new Error('This chat is open in another program. Close it there first.')
      const l = lives.get(id); if (l?.busy) throw new Error('Claude is still working in this chat. Stop it first.')
      l?.close(); await deleteSession(id); delete saved.unread[id]; delete saved.marks[id]; save(); pushList(true)
    },
    async marks({ id, add, del }) {
      const m = saved.marks[need(id)] || []
      if (add) { if (!m.some(x => x.text === add.text)) saved.marks[id] = [...m, { text: String(add.text).slice(0, 20000), at: Date.now() }].slice(-100); save() }
      if (del != null) { saved.marks[id] = m.filter((_, i) => i !== del); if (!saved.marks[id].length) delete saved.marks[id]; save() }
      return saved.marks[id] || []
    },

    // ---------- rules and hooks ----------
    async rules({ id, cwd }) {
      const dir = id ? await cwdOf(need(id)) : checkDir(cwd), out = { rules: [], hooks: [] }
      for (const where of ['user', 'project', 'local']) {
        const s = await readJson(settingsFile(where, dir))
        for (const kind of ['deny', 'ask', 'allow']) for (const rule of s.permissions?.[kind] || []) out.rules.push({ where, kind, rule })
        for (const [event, groups] of Object.entries(s.hooks || {})) for (const g of groups) for (const h of g.hooks || []) out.hooks.push({ where, event, matcher: g.matcher || '', run: String(h.command || h.url || h.prompt || h.type).slice(0, 400) })
      }
      return out
    },
    addRule: a => changeRule(a, (l, r) => l.includes(r) ? l : [...l, r]),
    dropRule: a => changeRule(a, (l, r) => l.filter(x => x !== r)),
  }
}
