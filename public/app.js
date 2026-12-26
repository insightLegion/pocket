import { marked } from './marked.js'
import DOMPurify from './purify.js'
import hljs from './hljs.js'

// The live reply and the working line move into the last turn, so they keep working when they are off the page for a moment.
const held = {}, $ = id => document.getElementById(id) || held[id]
for (const k of ['live', 'work', 'queued']) held[k] = document.getElementById(k)
// Each prompt and everything after it form one turn, so the prompt sticks until its own answer ends.
const tail = () => { const t = $('log').querySelector(':scope>.turn:last-child'); (t || $('scroll')).append(held.live, held.work, held.queued) }
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids.filter(k => k != null)); return n }
const store = { get: (k, d) => { try { return JSON.parse(localStorage.getItem('pocket.' + k)) ?? d } catch { return d } }, set: (k, v) => { try { v == null || v === '' ? localStorage.removeItem('pocket.' + k) : localStorage.setItem('pocket.' + k, JSON.stringify(v)) } catch {} } }   // empty values are removed, so the storage does not fill
const MODES = { default: ['Ask first', 'Claude asks before edits and commands'], acceptEdits: ['Accept edits', 'Edits files freely, asks before other commands'], plan: ['Plan', 'Reads and plans, changes nothing'], auto: ['Auto', 'Claude runs most things, with a safety check on each'], bypassPermissions: ['Bypass', 'Runs everything without asking, this chat only'] }

const START = '~/temp-use/temp'   // where new chats start until you pick a folder
let ws, up = false, list = [], models = store.get('models', []), id = null, cwd = store.get('cwd', START), st = {}, commands = [], asks = [], where = null
let mode = store.get('mode', 'default'), model = store.get('model', ''), effort = store.get('effort', ''), fast = store.get('fast', false), think = store.get('think', true), marks = [], files = [], showOld = false, inText = null, pics = [], tools = new Map(), partial = null, liveEl = null, loaded = 0, pending = null, n = 0, stick = true, title = ''

// ---------- haptics: on by themselves on a phone; Settings turns them off ----------
const canBuzz = !!navigator.vibrate && matchMedia('(pointer:coarse)').matches
// Small motors need longer pulses before you feel them, so the strength stretches each pulse, not the pauses.
const FORCE = { l: 1, m: 1.9, s: 3.2 }, SNAP = 42    // SNAP: where a switch clicks into place
const haptics = () => store.get('haptics', canBuzz)
let buzzEnd = 0
// soft: a notch of a slider. It never cuts off a stronger tick that is still going.
const buzz = (p, soft) => { const t = performance.now(); if (!canBuzz || soft && t < buzzEnd || !haptics()) return; const k = FORCE[store.get('force', 'm')] || 1, l = [p].flat().map((x, i) => i % 2 ? x : Math.round(x * k)); navigator.vibrate(l); buzzEnd = t + l.reduce((a, b) => a + b, 0) + (!soft && l.length === 1 && p >= SNAP ? 70 : 14) }
// Notches along a slider: call it with how far the finger is, 0 to 1. null starts anew.
const ratchet = (n = 24) => { let was = null; return p => { const k = p === null ? null : Math.round(p * n); if (k !== null && was !== null && k !== was) buzz(5, true); was = k } }
const setBuzz = v => { store.set('haptics', v); buzz([18, 60, 18]) }
addEventListener('input', e => { if (e.isTrusted && e.target.type === 'range') buzz(5, true) }, true)
addEventListener('click', e => { if (e.isTrusted && e.target.closest?.('button,summary,a')) buzz(16) }, true)

// ---------- connection ----------
const tx = m => { if (ws?.readyState === 1) { ws.send(JSON.stringify(m)); return true } return false }
let retry = 0, timer
function connect() {
  clearTimeout(timer)
  if (ws && ws.readyState < 2) return
  const u = new URL('ws', location.href); u.protocol = u.protocol.replace('http', 'ws'); u.search = u.hash = ''
  const s = ws = new WebSocket(u)
  s.onopen = () => { retry = 0; up = true; $('net').hidden = true; vis(); tx({ t: 'list' }); if (!id) probe(); if (id) tx({ t: 'open', id, limit: Math.max(150, loaded) }); paint(); loadPrompts(); loadTokens(); flushOutbox() }
  s.onmessage = e => { seen = Date.now(); const m = JSON.parse(e.data); on[m.t]?.(m) }
  s.onclose = () => {
    if (ws !== s) return
    lost(); paint(); timer = setTimeout(connect, Math.min(8000, 500 * 2 ** retry++))
  }
}
// Requests and a send that were waiting on a socket that is gone: fail them, so buttons and tiles do not wait for ever.
function lost() {
  up = false; $('net').hidden = false
  for (const w of waits.values()) w.no(new Error('Connection lost. Try again.')); waits.clear()
  if (pending) failSend('Connection lost. Check the chat before you send again.')
}
// here: somebody is at this window. Without it, a page left open on a desk would keep your phone silent.
let lastTouch = Date.now(), wasHere = true
const isHere = () => !document.hidden && document.hasFocus() && Date.now() - lastTouch < 120e3
const vis = () => tx({ t: 'vis', on: !document.hidden, here: wasHere = isHere() })
const checkHere = () => { if (up && isHere() !== wasHere) vis() }
for (const e of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchmove']) addEventListener(e, () => { lastTouch = Date.now(); if (!wasHere) checkHere() }, { passive: true, capture: true })
addEventListener('focus', () => { lastTouch = Date.now(); checkHere(); clearNotes() }); addEventListener('blur', () => setTimeout(checkHere, 100)); setInterval(checkHere, 15e3)
let seen = Date.now()
setInterval(() => { if (up && !document.hidden) { if (Date.now() - seen > 40000) ws.close(); else tx({ t: 'ping' }) } }, 15000)
// Phones freeze background tabs and leave a dead socket behind, so check it on return.
document.addEventListener('visibilitychange', () => {
  vis(); clearNotes()
  if (document.hidden) return
  if (!up) return connect()
  const t = Date.now(); tx({ t: 'ping' }); setTimeout(() => { if (seen < t) { const old = ws; ws = null; old.close(); lost(); connect() } }, 2500)
})

// Ask the server something and wait for its answer.
const waits = new Map(); let rn = 0
const req = (name, a = {}) => new Promise((ok, no) => { const r = ++rn; if (!tx({ t: 'rpc', r, do: name, a })) return no(new Error('Not connected. Try again in a moment.')); waits.set(r, { ok, no }) })
addEventListener('error', e => tx({ t: 'oops', text: `${e.message} ${e.filename}:${e.lineno}` }))
addEventListener('unhandledrejection', e => tx({ t: 'oops', text: String(e.reason?.stack || e.reason) }))

// ---------- messages from the server ----------
let shownChat = null
const on = {
  // The server was updated while this page was open: load the new page, once, unless attachments would be lost.
  version(m) {
    const mine = new URL(import.meta.url).searchParams.get('v'); if (!mine || mine === m.v) return
    let tried; try { tried = sessionStorage.getItem('pocket.reload') === m.v; sessionStorage.setItem('pocket.reload', m.v) } catch { tried = true }
    if (tried || pics.length || files.length || pending) toast('Pocket was updated. Reload the page.'); else { store.set('draft.' + (id || 'new'), T.value); location.reload() }
  },
  re(m) { const w = waits.get(m.r); if (!w) return; waits.delete(m.r); m.error ? w.no(new Error(m.error)) : w.ok(m.data) },
  list(m) { list = m.list; store.set('homeList', [...list].filter(s => !s.archived).sort((a, b) => b.at - a.at).slice(0, 12).map(s => ({ ...s, asks: 0, busy: false, jobs: 0, where: undefined }))); const r = list.find(x => x.id === id); if (r) { title = r.title; where = r.where } drawList(); drawHome(); homeUsage(); paint() },
  models(m) { models = m.models; store.set('models', models); matchVs(); paint() },
  vscode(m) { vs = m.vscode; vsAt = m.at; matchVs(); paint() },
  open(m) {
    if (pending && !id) { id = m.id; history.replaceState({ chat: 1 }, '', '#' + id) }
    else if (m.id !== id && !pending) return
    else if (m.id !== id) { id = m.id; history.replaceState({ chat: 1 }, '', '#' + id) }
    const keep = $('scroll').scrollHeight - $('scroll').scrollTop, was = stick
    cwd = m.cwd || cwd; st = m.state; where = m.where; take(m.state); matchVs(); if (m.commands.length) commands = m.commands; else probe(); asks = m.asks; where = m.where; partial = null; liveEl = null
    jobs = m.jobs || []; pinNew = false; loaded = m.items.length; tools.clear(); $('log').replaceChildren(); $('live').replaceChildren(); tail()
    if (m.more) $('log').append(el('button', { className: 'more', textContent: `Show earlier (${m.more})`, onclick: () => { stick = false; tx({ t: 'open', id, limit: loaded + 300 }) } }))
    quietAdd = true; try { add(m.items) } finally { quietAdd = false; pinNew = true } drawJobs()
    if (shownChat !== id) { shownChat = id; $('log').classList.remove('enter'); void $('log').offsetWidth; $('log').classList.add('enter') }
    if (m.partial) startPartial(m.partial)
    title = list.find(x => x.id === id)?.title || title || 'New chat'
    drawAsks(); paint(); if (after) { const f = after; after = null; f() } else was ? bottom() : $('scroll').scrollTop = $('scroll').scrollHeight - keep
  },
  jobs(m) { if (m.id === id) { jobs = m.jobs; drawJobs() } },
  moved(m) { if (m.id === id) { id = m.to; history.replaceState({ chat: 1 }, '', '#' + id) } },
  items(m) { if (m.id !== id) return; if (m.items.some(i => i.k === 'text' || i.k === 'think' || i.k === 'tool')) endPartial(); loaded += m.items.length; add(m.items); paint() },
  partial(m) { if (m.id === id) { endPartial(); if (m.partial) startPartial(m.partial) } },
  delta(m) { if (m.id === id && partial) { partial.text += m.d; queueDraw() } },
  state(m) { if (m.id !== id) return; if (st.busy && !m.busy) for (const u of $('log').querySelectorAll('.user')) u.past = true; st = m; take(m); if (!m.busy) { endPartial(); for (const t of tools.values()) t.classList.remove('run') } paint() },
  commands(m) { if (m.id === id) commands = m.commands },
  key(m) { pushKey = m.key; keepPush() },
  subscribed(m) { if (m.test) toast('Test sent. It should arrive in a few seconds.') },
  ask(m) { if (m.id === id) { if (panel === 'bar') close(); asks.push(m.ask); drawAsks(); buzz(60) } },
  asked(m) { asks = asks.filter(a => a.id !== m.ask); $('cards').querySelector(`[data-ask="${m.ask}"]`)?.remove(); foot() },
  sent(m) { if (pending?.n !== m.n) return; pending = null; pics = []; files = []; $('text').value = ''; store.set('draft.' + (id || 'new'), ''); store.set('draft.new', ''); grow(); drawPics(); stick = true; paint() },
  conflict(m) {
    const p = pending; pending = null; paint()
    sheet(`This chat is open in ${m.where}`, el('p', { textContent: m.busy ? `Claude is still working there. You can wait, continue in a copy, or send here anyway: Claude then also works on this chat here while ${m.where} keeps going, and the two can write over each other. Reload the chat in ${m.where} afterwards.` : `If you continue here, reload the chat in ${m.where} before you use it there again. Otherwise the two can drift apart.` }),
      m.busy ? null : btn('pri', 'Continue here', () => { close(); go({ ...p.m, force: true }) }),
      btn(m.busy ? 'pri' : 'sec', 'Continue in a copy', () => { close(); go({ ...p.m, fork: true }) }), m.busy ? btn('sec', 'Send here anyway', () => { close(); go({ ...p.m, force: true }) }) : null, btn('sec', 'Cancel', close))
  },
  error(m) { if (pending && pending.n === m.n) failSend(m.text); else toast(m.text) },
}
const take = s => { if (s.live) { mode = s.mode; model = s.model; effort = s.effort; fast = s.fast; think = s.think } }
const picks = () => { mode = store.get('mode', 'default'); model = store.get('model', ''); effort = store.get('effort', ''); fast = store.get('fast', false); think = store.get('think', true) }
let cmdErr = '', turnAt = 0
async function probe() { const c = cwd; cmdErr = ''; if (!commands.length) commands = store.get('cmds.' + c, []); try { const r = await req('probe', { cwd: c }); store.set('cmds.' + c, r); if (c === cwd && !(st.live && commands.length)) commands = r } catch (e) { if (c === cwd) cmdErr = e.message; if (c === cwd && /^No such folder/.test(e.message) && c !== '~') { const to = c === START ? '~' : START; toast(`${short(c)} is gone, so new chats start in ${to}`); cwd = to; store.set('cwd', to); if (!id) hello(); paint(); return probe() } } if (c === cwd) { drawCmds(); menuDraw?.() } }
const failSend = t => { pending = null; paint(); toast(t) }
let tt; const toast = t => { const n = $('toast'); n.textContent = t; n.hidden = false; onTop(n); clearTimeout(tt); tt = setTimeout(() => { n.hidden = true }, Math.min(9000, 3000 + String(t).length * 45)) }
// Popovers sit in the browser's top layer, so a message also shows over Settings and other panels. Opened again each time to be the topmost.
const onTop = n => { try { if (n.matches(':popover-open')) n.hidePopover(); n.showPopover() } catch {} }
$('toast').onclick = () => { $('toast').hidden = true }
// News from another chat while Pocket is in front of you: a banner that opens the chat.
function note(m) {
  if (m.id === id) return
  const box = $('notes'), drop = n => { clearTimeout(n.t); n.remove(); if (!box.children.length) try { box.hidePopover() } catch {} }
  for (const o of [...box.children]) if (o.dataset.id === m.id) drop(o)
  const x = el('button', { className: 'ic', onclick: () => drop(n) }, icon('M6 6l12 12M18 6L6 18')); x.setAttribute('aria-label', 'Dismiss')
  const n = el('div', { className: 'nb' + (m.kind === 'ask' ? ' ask' : '') }, el('button', { className: 'nbt', onclick: () => { drop(n); close(); side(false); openChat(m.id) } }, el('b', { textContent: m.title || 'Pocket' }), el('small', { textContent: m.body || '' })), x)
  n.dataset.id = m.id; box.prepend(n); while (box.children.length > 3) drop(box.lastChild)
  onTop(box); const wait = () => { clearTimeout(n.t); n.t = setTimeout(() => drop(n), m.kind === 'ask' ? 15000 : 7000) }; wait(); n.onpointerenter = () => clearTimeout(n.t); n.onpointerleave = wait
}

// ---------- drawing the chat ----------
const purify = html => DOMPurify.sanitize(html, { RETURN_DOM_FRAGMENT: true, FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'iframe', 'svg', 'math', 'audio', 'video'], FORBID_ATTR: ['style', 'id', 'name'] })
DOMPurify.addHook('uponSanitizeAttribute', (n, d) => { if (d.attrName === 'class' && !(n.nodeName === 'CODE' && /^language-[\w+#.-]+$/.test(d.attrValue))) d.keepAttr = false })
// Maths is kept aside as plain text by the parser, then drawn as MathML after cleaning.
const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
const maths = (name, level, start, re, block) => ({ name, level, start: s => { const i = s.search(start); return i < 0 ? undefined : i }, tokenizer(s) { const m = re.exec(s); if (m) return { type: name, raw: m[0], text: (m[1] ?? m[2]).trim() } }, renderer: t => `<code data-math="${block ? 2 : 1}">${esc(t.text)}</code>` })
marked.use({ extensions: [maths('mathb', 'block', /\$\$|\\\[/, /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])(?:\n|$)/, true), maths('mathd', 'inline', /\$\$|\\\[/, /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])/, true), maths('mathi', 'inline', /\$(?=\S)|\\\(/, /^(?:\$(?![\s$\d])((?:\\.|[^$\n\\])*?[^\s\\$])\$(?![\d\w])|\\\(([\s\S]+?)\\\))/, false)] })
let katex
async function drawMath(node) {
  const all = [...node.querySelectorAll('code[data-math]')]; if (!all.length) return
  katex ??= import('./katex.js').then(m => m.default)
  const k = await katex; for (const c of all) try { const s = el('span'); k.render(c.textContent, s, { output: 'mathml', displayMode: c.dataset.math === '2', throwOnError: true, trust: false }); c.replaceWith(s) } catch {}
}
function md(text, node = el('div', { className: 'md' }), live = false) {
  node.replaceChildren(purify(marked.parse(text, { gfm: true, breaks: false })))
  for (const a of node.querySelectorAll('a')) { if (/^https?:/i.test(a.getAttribute('href') || '')) { a.target = '_blank'; a.rel = 'noopener noreferrer' } else a.replaceWith(el('code', { textContent: a.textContent })) }
  for (const i of node.querySelectorAll('img')) i.replaceWith(el('code', { textContent: i.alt || 'image' }))
  for (const p of node.querySelectorAll('pre')) { const w = el('div', { className: 'pre' }); p.replaceWith(w); w.append(p, el('button', { textContent: 'Copy', onclick: e => copy(p.textContent, e.target) })) }
  for (const t of node.querySelectorAll('table')) { const w = el('div', { className: 'tbl' }); t.replaceWith(w); w.append(t) }
  if (!live) { for (const c of node.querySelectorAll('pre code')) { const l = c.className.slice(9).toLowerCase(); if (l && hljs.getLanguage(l) && c.textContent.length < 40000) c.innerHTML = hljs.highlight(c.textContent, { language: l }).value } drawMath(node).catch(() => {}) }
  return node
}
async function copy(t, b) { try { await navigator.clipboard.writeText(t); b.textContent = 'Copied' } catch { b.textContent = 'Copy failed' } setTimeout(() => { b.textContent = 'Copy' }, 1500) }
const base = p => String(p || '').split('/').pop()
function label(name, i = {}) {
  const f = base(i.file_path || i.notebook_path || i.path)
  switch (name) {
    case 'Bash': return ['Command', i.description || i.command]
    case 'Read': return ['Read', f]
    case 'Edit': case 'MultiEdit': case 'NotebookEdit': return ['Edit', f]
    case 'Write': return ['Write', f]
    case 'Grep': case 'Glob': return ['Searched', i.pattern]
    case 'WebSearch': return ['Searched the web', i.query]
    case 'WebFetch': return ['Fetched', i.url]
    case 'Agent': case 'Task': return ['Agent', i.description]
    case 'Skill': return ['Skill', i.skill]
    case 'AskUserQuestion': return ['Asked you', i.questions?.[0]?.question]
    case 'ExitPlanMode': return ['Plan', 'Ready for review']
    case 'TodoWrite': return ['Updated tasks', '']
  }
  return [name.replace(/^mcp__/, '').replaceAll('__', ': ').replaceAll('_', ' '), i.description || i.title || '']
}
function detail(name, i = {}) {
  if (name === 'Bash') return el('pre', { textContent: i.command })
  if (name === 'ExitPlanMode' && i.plan) return md(i.plan)
  if (name === 'TodoWrite' && Array.isArray(i.todos)) return el('ul', { className: 'todo' }, ...i.todos.map(t => el('li', { className: t.status, textContent: t.content })))
  const edits = i.edits || (i.old_string != null ? [i] : null)
  if (edits) { const p = el('pre', {}, el('span', { textContent: i.file_path + '\n' })); for (const e of edits) { for (const l of String(e.old_string ?? '').split('\n')) if (e.old_string) p.append(el('del', { textContent: '- ' + l })); for (const l of String(e.new_string ?? '').split('\n')) if (e.new_string) p.append(el('ins', { textContent: '+ ' + l })) } return p }
  if (name === 'Write') return el('pre', { textContent: i.file_path + '\n\n' + (i.content ?? '') })
  return el('pre', { textContent: Object.entries(i).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v, null, 1)}`).join('\n') })
}
let quietAdd = false
// How much of Claude's work a chat shows: replies only, a line for each step, file changes opened, or every step opened.
const DEPTH = [['replies', 'Replies'], ['steps', 'Steps'], ['edits', 'Edits'], ['all', 'All']]
const depth = () => store.get('detail', store.get('focus', false) ? 'replies' : 'steps')
const opens = (d, v = depth()) => v === 'all' || v === 'edits' && !!d.edit
function setDetail(v) {
  // What you are reading stays where it is while the steps around it come and go.
  const box = $('scroll'), top = box.getBoundingClientRect().top + 60, mark = stick ? null : [...$('log').querySelectorAll('.msg,.user')].find(n => n.getBoundingClientRect().bottom > top), was = mark?.getBoundingClientRect().top
  store.set('detail', v); store.set('focus', v === 'replies'); applyTheme()
  for (const d of document.querySelectorAll('#log>details,#log>.turn>details')) { const o = opens(d, v); if (o) d.fillIn?.(); d.open = o }
  if (stick) bottom(); else if (mark) box.scrollTop += (mark.getBoundingClientRect().top - was) / (box.currentCSSZoom || 1)
  pin()
}
function add(items) {
  const log = $('log'), made = []; log.querySelector('.hello')?.remove()
  let turn = log.querySelector(':scope>.turn:last-child')
  const put = n => { (turn || log).append(n); made.push(n) }
  for (const i of items) {
    if (i.k === 'user') {
      const b = el('div', { className: 'user' }, i.text || null, i.images ? photos(i) : null)
      if (i.text.length > 900) b.classList.add('long')
      b.say = i.text.trim() || (i.images === 1 ? '1 photo' : `${i.images} photos`); b.past = !pinNew
      b.onclick = () => { if (getSelection().toString()) return; if (b.classList.contains('stuck')) return void b.classList.toggle('open'); b.classList.contains('long') ? b.classList.remove('long') : userSheet(i) }
      turn = el('div', { className: 'turn' }); log.append(turn); put(b); if (i.at) put(el('time', { className: 'when', textContent: clock(i.at) })); if (!i.mid) turnAt = i.at || turnAt   // a message sent while Claude works does not restart the clock
    } else if (i.k === 'text') put(reply1(i))
    else if (i.k === 'note') put(el('div', { className: 'note' + (i.err ? ' err' : ''), textContent: i.text }))
    else if (i.k === 'think') put(el('details', { className: 'think', open: depth() === 'all' }, el('summary', {}, el('span', { textContent: i.label || 'Thought' })), el('div', { textContent: i.text })))
    else if (i.k === 'tool') {
      const [a, b] = label(i.name, i.input), d = el('details', { className: 'run' }, el('summary', {}, el('b', { textContent: a }), el('span', { textContent: b || '' })))
      d.fillIn = () => { if (!d.filled) { d.filled = 1; d.append(detail(i.name, i.input)); const f = i.input?.file_path || i.input?.notebook_path; if (f) d.append(btn('sec', 'Open file', () => fileSheet(f))); if (d.result) d.append(el('pre', { textContent: d.result })); if (d.agent) d.append(btn('sec', 'Open transcript', () => jobView(d.agent, i.input?.description))) } }
      d.addEventListener('toggle', () => { if (d.open) d.fillIn() }); d.edit = /^(Edit|MultiEdit|Write|NotebookEdit)$/.test(i.name); if (opens(d)) { d.fillIn(); d.open = true }
      tools.set(i.id, d); put(d)
    } else if (i.k === 'result') {
      const d = tools.get(i.id); if (!d) continue
      d.classList.remove('run'); d.classList.toggle('bad', i.err); d.result = i.text; d.agent = i.agent
      if (d.filled && i.text) d.append(el('pre', { textContent: i.text }))
      if (i.imgs && !d.pics) { d.pics = photos({ images: i.imgs, u: i.u }, i.id); d.after(d.pics) }
    }
  }
  if (!st.busy) for (const t of tools.values()) t.classList.remove('run')
  // Only new messages move in. A finished reply is already on screen as live text.
  if (!quietAdd) for (const n of made) if (!n.matches('.msg')) n.classList.add('new')
  tail(); follow()
}
let raf
function startPartial(p) { partial = { ...p }; liveEl = p.k === 'text' ? el('div', { className: 'md' }) : null; $('live').replaceChildren(...(liveEl ? [liveEl] : [])); queueDraw() }
function endPartial() { partial = liveEl = null; $('live').replaceChildren(); paint() }
function queueDraw() { if (raf) return; raf = setTimeout(() => { raf = 0; if (partial && liveEl) { md(partial.text, liveEl, true); follow() } paintWork() }, 70) }
const bottom = () => { const s = $('scroll'); s.scrollTop = s.scrollHeight; stick = true; $('down').hidden = true }
const follow = () => { if (stick) bottom(); else $('down').hidden = false; pin() }
// ---------- the prompt being answered stays at the top while its answer scrolls by ----------
let pinNew = true, pinRaf = 0
const pin = () => { pinRaf ||= requestAnimationFrame(() => { pinRaf = 0; drawPin() }) }
// A stuck prompt shrinks to two lines, so it does not cover the answer. One tap shows all of it.
function drawPin() {
  const top = $('scroll').getBoundingClientRect().top
  for (const u of $('log').querySelectorAll('.turn>.user')) { const y = u.getBoundingClientRect().top, on = y - u.parentNode.getBoundingClientRect().top > parseFloat(getComputedStyle(u).marginTop) + 1 && y < top + 40; if (on !== u.classList.contains('stuck')) { u.style.setProperty('--full', u.offsetHeight + 'px'); u.classList.toggle('stuck', on); if (!on) u.classList.remove('open') } }
}
$('scroll').addEventListener('scroll', () => { const s = $('scroll'); stick = s.scrollHeight - s.scrollTop - s.clientHeight < 80; $('down').hidden = stick; pin() }, { passive: true })
$('down').onclick = bottom

// ---------- Clawd: types while Claude works, stands while it thinks, waves when it needs an answer ----------
// Drawn on the same pixel grid as in the terminal. The delay ties every Clawd to the clock, so a redraw does not restart the movement.
function clawd(pose) {
  const N = 'http://www.w3.org/2000/svg', s = document.createElementNS(N, 'svg')
  const g = (cls, ...rs) => { const n = document.createElementNS(N, 'g'); n.setAttribute('class', cls); for (const [x, y, w, h] of rs) { const r = document.createElementNS(N, 'rect'); for (const [k, v] of Object.entries({ x, y, width: w, height: h })) r.setAttribute(k, v); n.append(r) } return n }
  const box = (cls, ...kids) => { const n = g(cls); n.append(...kids); return n }
  s.setAttribute('viewBox', '0 -2 18 14'); s.setAttribute('class', 'clawd ' + pose); s.setAttribute('aria-hidden', 'true'); s.style.setProperty('--t', `-${Date.now() % 60000}ms`)
  s.append(g('legs', [4, 7, 1, 4], [6, 7, 1, 4], [11, 7, 1, 4], [13, 7, 1, 4]),
    box('body', g('skin', [3, 0, 12, 8]), g('eyes', [5, 2, 1, 2], [12, 2, 1, 2]), g('arm l', [1, 4, 3, 2]), g('arm r', [14, 4, 3, 2])),
    g('lap', [5, 6, 8, 5], [3, 11, 12, 1]), g('logo', [8, 8, 2, 1]))
  return s
}

// ---------- home: the page Pocket opens on ----------
const ago = t => { const m = Math.max(0, Math.round((Date.now() - t) / 60000)); return m < 1 ? 'now' : m < 60 ? `${m} min` : m < 1440 ? `${Math.round(m / 60)} h` : m < 10080 ? `${Math.round(m / 1440)} d` : new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' }) }
let askInstall = null
addEventListener('beforeinstallprompt', e => { e.preventDefault(); askInstall = e; drawHome() })
addEventListener('appinstalled', () => { askInstall = null; store.set('pinned', true); drawHome() })
function hello() {
  const h = new Date().getHours()
  $('log').replaceChildren(el('div', { className: 'hello' }, el('div', { className: 'hi' }, clawd('stand'), el('h1', { textContent: h < 5 ? 'Up late?' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening' })),
    el('button', { className: 'where', onclick: pickFolder }, el('small', { textContent: 'New chats start in' }), short(cwd)), el('div', { id: 'homeIn' })))
  $('live').replaceChildren(); tail(); drawHome(); stick = false; $('scroll').scrollTop = 0; homeUsage()
}
function drawHome() {
  const box = $('homeIn'); if (!box) return
  const all = (list.length ? list : store.get('homeList', [])).filter(s => !s.archived).sort((a, b) => b.at - a.at)
  const need = all.filter(s => s.asks), busy = all.filter(s => (s.busy || s.jobs) && !s.asks), rest = all.filter(s => !s.asks && !s.busy && !s.jobs).slice(0, 4)
  const row = s => { const k = s.asks ? 'ask' : s.busy || s.jobs ? 'busy' : s.unread ? 'new1' : '', d = k === 'ask' ? clawd('wave') : k === 'busy' ? clawd('type') : k && el('span', { className: 'st ' + k })
    return el('button', { className: 'hrow', onclick: () => openChat(s.id) }, d || null, el('span', { className: 'ht' }, el('b', { textContent: s.title }), el('small', { textContent: [s.asks ? 'Waiting for you' : s.busy ? 'Working' : s.unread && !s.jobs ? 'New reply' : '', s.jobs ? `${s.jobs} task${s.jobs > 1 ? 's' : ''} running` : '', short(s.cwd), s.where ? `in ${s.where}` : ''].filter(Boolean).join(' · ') })), el('time', { textContent: ago(s.at) })) }
  const sec = (t, kids, cls = '') => kids.length ? el('section', { className: 'hsec ' + cls }, el('h3', { textContent: t }), el('div', { className: 'hcard' }, ...kids)) : null
  const dirs = [...new Set(all.map(s => s.cwd))].slice(0, 1).map(d => el('button', { className: 'hrow', onclick: () => { cwd = d; store.set('cwd', short(d)); commands = []; probe(); hello(); paint(); if (matchMedia('(hover:hover) and (pointer:fine)').matches) T.focus() } }, icon('M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'), el('span', { className: 'ht' }, el('b', { textContent: short(d).split('/').pop() || '/' }), el('small', { textContent: short(d) })), short(d) === short(cwd) ? el('em', { textContent: 'Selected' }) : null))
  const u = store.get('usage', null), lim = (u?.limits || []).map(limRow)
  const code = location.pathname.includes('/proxy/') ? location.pathname.split('/proxy/')[0] + '/' : '', act = (d, t, f) => el('button', { className: 'hact', onclick: f }, icon(d), t)
  const acts = el('div', { className: 'hacts' }, act('M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', 'Files', openFiles), code ? act('M8 7l-5 5 5 5M16 7l5 5-5 5', 'VS Code', () => open(code, '_blank', 'noopener')) : null, act('M4 7h9M17 7h3M4 17h3M11 17h9M15 4.8v4.4M9 14.8v4.4', 'Settings', () => settings()))
  const app = matchMedia('(display-mode:standalone),(display-mode:fullscreen)').matches || navigator.standalone, ios = /iPhone|iPad/.test(navigator.userAgent)
  const pin = !app && !store.get('pinned', false) && (askInstall || ios) ? el('div', { className: 'hcard hpin' }, el('span', { className: 'ht' }, el('b', { textContent: 'Pin Pocket to this device' }), el('small', { textContent: askInstall ? 'It opens in its own window, with its own icon' : 'Tap Share, then Add to Home Screen' })), askInstall ? btn('pri', 'Pin', async () => { const e = askInstall; askInstall = null; e.prompt(); if ((await e.userChoice).outcome === 'accepted') store.set('pinned', true); drawHome() }) : null, btn('mini', 'Not now', () => { store.set('pinned', true); drawHome() })) : null
  box.replaceChildren(...[pin, acts, sec('Needs you', need.map(row), 'hot'), sec('Working now', busy.map(row)), sec('Usage', lim, 'use'), el('div', { className: 'hgrid' }, ...[sec('Recents', rest.map(row)), el('div', {}, ...[sec('Start in a folder', dirs), ].filter(Boolean))].filter(Boolean))].filter(Boolean))
  fitHome()
}
// Plan limits take a moment to read, so the last values stay on screen meanwhile.
let usageBusy = false
async function homeUsage(any) {
  if (usageBusy || !up || !any && !$('homeIn') || Date.now() - (store.get('usage', null)?.at || 0) < 5 * 60e3) return
  usageBusy = true; try { const u = await req('usage', { cwd }); store.set('usage', { at: Date.now(), limits: u.limits }); drawHome(); if ($('set').open && setPage === 'quick') redraw() } catch {} usageBusy = false
}
setInterval(() => { if (!document.hidden && $('homeIn')) { drawHome(); homeUsage() } }, 60e3)
const short = p => String(p || '').replace(/^\/home\/[^/]+(?=\/|$)/, '~')

// ---------- permission and question cards ----------
const btn = (c, t, f) => el('button', { className: c, textContent: t, onclick: f })
function drawAsks() {
  for (const c of [...$('cards').children]) if (!asks.some(a => a.id === c.dataset.ask)) c.remove()
  for (const a of asks) if (!$('cards').querySelector(`[data-ask="${a.id}"]`)) { const c = a.name === 'AskUserQuestion' ? question(a) : permission(a); c.dataset.ask = a.id; $('cards').append(c) }
  foot(); follow()
}
const reply = (a, r) => { if (!tx({ t: 'answer', id, ask: a.id, ...r })) toast('Not connected. Try again in a moment.') }
function permission(a) {
  const plan = a.name === 'ExitPlanMode', i = a.input
  const c = el('section', { className: 'card' }, el('h2', { textContent: plan ? 'Start on this plan?' : a.title || `Allow ${label(a.name, i)[0] === 'Command' ? 'this command' : a.name}?` }))
  const why = a.description || i.description || a.reason; if (why && !plan) c.append(el('p', { textContent: why }))
  c.append(detail(a.name, i))
  const note = el('input', { type: 'text', placeholder: 'Tell Claude what to do instead', hidden: true })
  const no = btn('sec', plan ? 'Keep planning' : 'Deny', () => { if (note.hidden) { note.hidden = false; note.focus(); no.textContent = 'Send' ; foot() } else reply(a, { allow: false, message: note.value.trim() ? `The user declined and said: ${note.value.trim()}` : '' }) })
  note.onkeydown = e => { if (e.key === 'Enter') no.click() }
  c.append(note, el('div', { className: 'btns' }, no, a.always && !plan ? btn('sec', 'Always allow', () => reply(a, { allow: true, always: true })) : null, btn('pri', plan ? 'Start' : 'Allow', () => reply(a, { allow: true }))))
  return c
}
function question(a) {
  const c = el('section', { className: 'card' }), got = new Map()
  const send = btn('pri', 'Answer', () => reply(a, { allow: true, answers: Object.fromEntries([...got].map(([q, s]) => [q, [...s].join(', ')])) }))
  const check = () => { send.disabled = !a.input.questions.every(q => got.get(q.question)?.size) }
  for (const q of a.input.questions) {
    const s = new Set(); got.set(q.question, s)
    const opts = [], other = el('input', { type: 'text', placeholder: 'Something else' }); let typed = ''
    const sync = () => { opts.forEach(([b, l]) => b.setAttribute('aria-pressed', s.has(l))); check() }
    other.oninput = () => { if (typed) s.delete(typed); if (!q.multiSelect) s.clear(); typed = other.value.trim(); if (typed) s.add(typed); sync() }
    for (const o of q.options) { const b = el('button', { className: 'opt', onclick: () => { const had = s.has(o.label); if (!q.multiSelect) { s.clear(); other.value = typed = '' } had ? s.delete(o.label) : s.add(o.label); sync() } }, o.label, o.description ? el('small', { textContent: o.description }) : null); opts.push([b, o.label]) }
    c.append(el('div', { className: 'q' }, el('h2', { textContent: q.question }), ...opts.map(o => o[0]), other)); sync()
  }
  c.append(el('div', { className: 'btns' }, btn('sec', 'Skip', () => reply(a, { allow: false, message: 'The user skipped the question.' })), send)); check()
  return c
}

// ---------- chat list ----------
function drawList() {
  const f = $('search').value.trim().toLowerCase(), box = $('list'), top = box.scrollTop; let day = ''
  box.replaceChildren()
  const now = new Date().setHours(0, 0, 0, 0)
  const pins = store.get('pins', [])
  for (const s of [...list].sort((a, b) => (b.asks > 0) - (a.asks > 0) || pins.includes(b.id) - pins.includes(a.id) || b.at - a.at)) {
    if (f && !(s.title + ' ' + s.cwd).toLowerCase().includes(f) && !inText?.has(s.id)) continue
    if (!f && !!s.archived !== showOld) continue
    const d = s.asks ? 'Needs you' : pins.includes(s.id) ? 'Pinned' : s.at >= now ? 'Today' : s.at >= now - 864e5 ? 'Yesterday' : s.at >= now - 7 * 864e5 ? 'Past week' : 'Older'
    if (d !== day) box.append(el('h3', { textContent: day = d }))
    const b = el('button', { className: 'row1' + (s.unread ? ' un' : ''), onclick: () => { side(false); openChat(s.id) } }, el('div', { className: 't' }, el('span', { textContent: s.title }), s.asks || s.busy || s.jobs || s.unread ? el('i', { textContent: s.asks ? 'Waiting' : s.busy || s.jobs ? 'Working' : 'New' }) : null), el('small', { textContent: short(s.cwd) + (s.where ? ` · open in ${s.where}` : '') }))
    if (s.id === id) b.setAttribute('aria-current', 'true')
    const dots = el('button', { className: 'ic dots', onclick: () => chatSheet(s) }, icon('M5 12h.01M12 12h.01M19 12h.01')); dots.setAttribute('aria-label', 'Options for ' + s.title)
    box.append(el('div', { className: 'r' }, b, dots))
  }
  if (!f) { const n = list.filter(s => s.archived).length; if (n || showOld) box.append(el('button', { className: 'more', textContent: showOld ? 'Back to current chats' : `Archived (${n})`, onclick: () => { showOld = !showOld; drawList() } })) }
  if (!box.children.length) box.append(el('h3', { textContent: f ? 'No chats match' : 'No chats yet' }))
  const wants = list.filter(s => s.asks).length; try { wants ? navigator.setAppBadge?.(wants)?.catch(() => {}) : navigator.clearAppBadge?.()?.catch(() => {}) } catch {}
  box.scrollTop = top; $('dot').hidden = !list.some(s => (s.asks || s.unread) && s.id !== id)
}
let findT; $('search').oninput = () => { inText = null; drawList(); clearTimeout(findT); const q = $('search').value.trim(); if (q.length > 2) findT = setTimeout(async () => { try { const r = await req('search', { q }); if ($('search').value.trim() === q) { inText = new Set(r); drawList() } } catch {} }, 350) }
const side = o => { document.body.classList.toggle('side', o); if (o) { tx({ t: 'list' }); document.activeElement?.blur(); tiles() } }
// On a laptop the chat list can be folded away. The choice is kept in this browser.
const roomy = matchMedia('(min-width:1000px)')
function fold(o, focus = true) { store.set('slim', o); document.documentElement.classList.toggle('slim', o); if (o) document.body.classList.remove('side'); else { tx({ t: 'list' }); tiles() }; if (focus) $(o ? 'menu' : 'fold').focus({ preventScroll: true }) }
$('fold').onclick = () => fold(true)
addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b' && roomy.matches && !document.querySelector('dialog[open]')) { e.preventDefault(); fold(!store.get('slim', false), false) } })
$('menu').onclick = () => roomy.matches ? fold(false) : side(true); $('scrim').onclick = () => { side(false); if (!wide.matches) showFiles(false) }

function reset() { turnAt = 0; jobs = []; drawJobs();  shownChat = null; picked = false;  store.set('draft.' + (id || 'new'), $('text').value); asks = []; commands = []; tools.clear(); partial = null; st = {}; where = null; loaded = 0; stick = true; pics = []; files = []; marks = []; $('cards').replaceChildren(); $('live').replaceChildren(); drawPics() }
function openChat(to, push = true) {
  reset(); id = to; title = list.find(x => x.id === to)?.title || ''; picks(); clearNotes()
  $('log').replaceChildren(el('div', { className: 'note', textContent: 'Loading…' })); tail()
  if (push) history.pushState({ chat: 1 }, '', '#' + to)
  $('text').value = store.get('draft.' + to, ''); grow(); tx({ t: 'open', id: to }); loadMarks(); drawList(); paint()
}
function newChat(push = true) {
  reset(); id = null; title = ''; cwd = store.get('cwd', START); picks(); matchVs(); tx({ t: 'leave' }); probe(); side(false)
  if (push && location.hash) history.pushState({}, '', location.pathname)
  $('text').value = store.get('draft.new', ''); grow(); hello(); drawList(); paint()
}
$('new').onclick = $('new2').onclick = $('home').onclick = () => newChat()
addEventListener('popstate', () => { side(false); close(); const h = location.hash.slice(1); h ? openChat(h, false) : newChat(false) })

// ---------- bottom sheets ----------
// A panel opened from the message bar grows out of the bar itself. Others open over the page.
let panel = null, inBar = false, closing = false
const body = () => $(panel === 'bar' ? 'dockin' : 'sheetin'), scroller = () => $(panel === 'bar' ? 'dockin' : 'sheet')
let flowing = null
function flow(change, end, shut) {
  const b = $('box'), h0 = b.getBoundingClientRect().height; flowing?.cancel(); flowing = null; b.classList.remove('flow')
  change(); const h1 = shut ? shut() : b.offsetHeight
  const fin = () => { flowing = null; b.classList.remove('flow'); end?.(); foot() }
  if (still() || Math.abs(h0 - h1) < 1) return fin()
  b.classList.add('flow'); flowing = b.animate([{ height: h0 + 'px' }, { height: h1 + 'px' }], { duration: 350, easing: 'cubic-bezier(.2,.8,.2,1)' }); flowing.onfinish = fin
}
// Pictures in chats (your photos, tools' screenshots): plain files the browser fetches in parallel and keeps. Tap one to see it whole.
function photos(i, tool) {
  const row = el('div', { className: 'photos' })
  for (let k = 0; k < i.images; k++) {
    const src = `img/${id}/${i.u}/${k}${tool ? '/' + tool : ''}`, im = el('img', { src, alt: 'Photo', decoding: 'async', onclick: e => { e.stopPropagation(); sheet('Photo', el('img', { src, className: 'full', alt: 'Photo' })) } })
    im.onerror = () => im.tried ? im.replaceWith(el('small', { textContent: 'Photo not found' })) : setTimeout(() => { im.tried = 1; im.src = src + '?r' }, 3000)   // a tool's picture can be asked for before Claude Code saves it
    row.append(im)
  }
  return row
}
// A sheet opened from another one (Files → a folder's options) keeps a way back. Android's back gesture
// cancels the open sheet; for these it goes back one step instead of closing everything.
let sheetBack = null
const subSheet = (back, t, ...kids) => { sheet(t, ...kids); sheetBack = back }
$('sheet').addEventListener('cancel', e => { if (!sheetBack) return; e.preventDefault(); const f = sheetBack; sheetBack = null; f() })
function sheet(t, ...kids) {
  $('sheet').classList.remove('wide')
  sheetBack = null; menuDraw = null; kids = kids.filter(Boolean); closing = false
  if (inBar || panel === 'bar') {
    const same = panel === 'bar' && $('dockhead').dataset.t === t, x = el('button', { className: 'ic', onclick: close }, icon('M6 6l12 12M18 6L6 18')); x.setAttribute('aria-label', 'Close')
    const find = kids.filter(k => k.matches('.find')), rest = kids.filter(k => !find.includes(k) && !k.shut)
    panel = 'bar'; $('dock').classList.remove('out')
    flow(() => { $('cmds').hidden = true; $('dock').hidden = false; $('dockhead').dataset.t = t; $('dockhead').replaceChildren(el('div', { className: 'dt' }, el('h2', { textContent: t }), x), ...find); $('dockin').replaceChildren(...rest); if (!same) { $('dockin').scrollTop = 0; $('dock').classList.remove('in'); void $('dock').offsetWidth; $('dock').classList.add('in') } })
    document.body.classList.add('docked')
  } else {
    panel = 'page'; $('sheetin').replaceChildren(el('h2', { textContent: t }), ...kids); if (!$('sheet').open) { $('sheet').showModal(); document.activeElement?.blur() } $('sheet').scrollTop = 0
  }
}
function close() {
  if ($('set').open) $('set').close()
  if (panel === 'page') { panel = null; if ($('sheet').open) $('sheet').close() }
  // Another panel may follow in the same tap, so the bar only shrinks if none does.
  else if (panel === 'bar' && !closing) { closing = true; queueMicrotask(() => { if (closing) shrink() }) }
}
function shrink() {
  closing = false; panel = null; menuDraw = null; document.body.classList.remove('docked')
  if ($('dock').contains(document.activeElement)) document.activeElement.blur()
  const d = $('dock'); d.classList.remove('in'); d.classList.add('out')
  flow(() => {}, () => { d.hidden = true; d.classList.remove('out'); $('dockhead').replaceChildren(); $('dockin').replaceChildren(); delete $('dockhead').dataset.t }, () => { d.hidden = true; const h = $('box').offsetHeight; d.hidden = false; return h })
}
const fromBar = (name, f) => { if (panel === 'bar' && $('dockhead').dataset.from === name) return close(); inBar = true; try { f() } finally { inBar = false } $('dockhead').dataset.from = name }
$('sheet').onclick = e => { if (e.target === $('sheet')) close() }
$('sheet').addEventListener('close', () => { if ($('sheet').open) return; if (panel === 'page') panel = null; setTimeout(() => { if (!$('sheet').open) $('sheetin').replaceChildren() }, still() ? 0 : 320) })
document.addEventListener('pointerdown', e => { if (panel === 'bar' && !$('box').contains(e.target) && !$('sheet').open) close() })
addEventListener('keydown', e => { if (e.key === 'Escape' && panel === 'bar') { e.stopPropagation(); e.preventDefault(); close(); T.focus() } }, true)
const shut = () => Object.assign(btn('sec', 'Close', close), { shut: true })
const opt = (t, d, sel, f) => { const b = el('button', { className: 'opt', onclick: () => { close(); f() } }, t, d ? el('small', { textContent: d }) : null); b.setAttribute('aria-pressed', sel); return b }
const modeSheet = () => sheet('Permissions', ...Object.entries(MODES).map(([k, [t, d]]) => opt(t, d, k === mode, () => k === 'bypassPermissions' && mode !== k ? askBypass() : setMode(k))))
$('mode').onclick = () => fromBar('mode', modeSheet)
function setMode(k) { mode = k; if (k !== 'bypassPermissions') store.set('mode', k); if (st.live) tx({ t: 'mode', id, mode: k }); paint() }
function askBypass() { sheet('Turn on Bypass?', el('p', { textContent: 'Claude will run any command and change any file on this box without asking, including deleting things or pushing code. Text in a web page or file could also trick it into doing harm. It stays on for this chat until you change it.' }), btn('sec danger', 'Turn on for this chat', () => { close(); setMode('bypassPermissions') }), btn('pri', 'Cancel', close)) }
const EFFORT = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' }
const SHORT = { low: 'Low', medium: 'Med', high: 'High', xhigh: 'XH', max: 'Max' }   // the message bar has room for a few letters
const info = v => models.find(m => (m.value === 'default' ? '' : m.value) === v)
const toggle = (t, d, on, f, off) => { const b = el('button', { className: 'tog', disabled: !!off, onclick: () => f(!on) }, el('span', {}, t, el('small', { textContent: d })), el('i')); b.setAttribute('role', 'switch'); b.setAttribute('aria-checked', on); return b }
const keepOpen = (t, d, sel, f) => { const b = opt(t, d, sel, () => {}); b.onclick = f; return b }
let picked = false
function tune(ch, quiet) {
  const before = model
  if ('model' in ch) { model = ch.model; if (!('effort' in ch) && matching()) effort = vsEffort(model) || effort }
  if ('effort' in ch) effort = ch.effort
  if ('fast' in ch) fast = ch.fast
  const m = info(model)
  if (m && effort && !m.efforts.includes(effort)) effort = ''
  if (m && !m.fast) fast = false
  if ('think' in ch) think = ch.think
  if (m && !m.thinkOff) think = true
  picked = true
  if (!matching()) { store.set('model', model); store.set('effort', effort); store.set('fast', fast); store.set('think', think) }
  if (st.live) tx({ t: 'tune', id, model, effort, fast, think })
  paint(); if (!quiet || before !== model) modelSheet()
}
const SAY = { '': 'Claude Code decides. Drag to choose', low: 'Quick answers, light on your limit', medium: 'A balance of speed and care', high: 'Thinks longer on hard problems', xhigh: 'Long, careful thinking', max: 'Everything it has. Slow, uses the most' }
// The effort slider. It follows the finger, then settles on the nearest step.
function effortBar(m) {
  const all = m.efforts, n = all.length - 1, name = el('b'), say = el('small'), dots = all.map((_, i) => { const d = el('i', { className: 'dot' }); d.style.setProperty('--at', i / n); return d })
  const sparks = el('i', { className: 'sparks' }, ...Array.from({ length: 9 }, (_, k) => { const x = el('b'); x.style.setProperty('--sx', (6 + k * 11) % 97 + '%'); x.style.setProperty('--sd', (.9 + (k * 37 % 10) / 10).toFixed(2) + 's'); x.style.setProperty('--sdl', (-(k * 0.29)).toFixed(2) + 's'); return x }))
  const thumb = el('div', { className: 'thumb' }), bar = el('div', { className: 'eff', tabIndex: 0 }, el('i', { className: 'halo' }), el('div', { className: 'fill' }, el('i', { className: 'flow' }), el('i', { className: 'sheen' }), sparks), ...dots, thumb), reset = btn('mini', 'Use default', () => { set(''); save() })
  bar.setAttribute('role', 'slider'); bar.setAttribute('aria-label', 'Thinking effort'); bar.setAttribute('aria-valuemin', 0); bar.setAttribute('aria-valuemax', n)
  let cur = effort, t
  const shown = () => cur || all[0]
  const at = p => { bar.style.setProperty('--p', p); bar.style.setProperty('--mix', Math.round(38 + p * 62) + '%'); bar.style.setProperty('--pace', (3 - p * 2.2).toFixed(2) + 's') }
  const words = () => { const w = cur ? EFFORT[cur] || cur : 'Default'; if (name.textContent !== w) { if (name.textContent && !still()) thumb.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.18)' }, { transform: 'scale(1)' }], { duration: 260, easing: 'cubic-bezier(.2,.8,.2,1)' }); name.textContent = w; say.textContent = SAY[cur] || ''; for (const x of [name, say]) if (!still()) x.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 220, easing: 'cubic-bezier(.2,.8,.2,1)' }) }
    const i = all.indexOf(shown()); bar.setAttribute('aria-valuenow', i); bar.setAttribute('aria-valuetext', w); bar.classList.toggle('auto', !cur); bar.classList.toggle('top', i === n && !!cur); dots.forEach((d, k) => d.classList.toggle('on', !!cur && k <= i)); reset.style.visibility = cur ? '' : 'hidden' }
  const set = v => { cur = v; words(); at(Math.max(0, all.indexOf(shown())) / n) }
  const save = () => { clearTimeout(t); t = setTimeout(() => { if (cur !== effort) tune({ effort: cur }, true) }, 200) }
  const from = e => { const b = bar.getBoundingClientRect(); return Math.min(1, Math.max(0, (e.clientX - b.left - 22) / (b.width - 44))) }
  const notch = ratchet(28), drag = e => { bar.classList.remove('auto'); const p = from(e), v = all[Math.round(p * n)]; if (v !== cur) { cur = v; words(); buzz(SNAP) } notch(p); at(p) }
  bar.onpointerdown = e => { if (e.button) return; bar.setPointerCapture(e.pointerId); bar.down = { x: e.clientX, moved: false }; notch(null) }
  bar.onpointermove = e => { if (!bar.down) return; if (!bar.down.moved && Math.abs(e.clientX - bar.down.x) < 5) return; bar.down.moved = true; bar.classList.add('drag'); drag(e) }
  bar.onpointerup = e => { if (!bar.down) return; if (!bar.down.moved) buzz(SNAP); bar.classList.remove('drag'); bar.down = null; set(all[Math.round(from(e) * n)]); save() }
  bar.onpointercancel = () => { bar.down = null; bar.classList.remove('drag'); set(effort) }
  bar.onkeydown = e => { const i = all.indexOf(shown()), to = !cur ? 0 : { ArrowRight: i + 1, ArrowUp: i + 1, ArrowLeft: i - 1, ArrowDown: i - 1, Home: 0, End: n }[e.key]; if (to == null || !/^(Arrow|Home|End)/.test(e.key)) return; e.preventDefault(); set(all[Math.min(n, Math.max(0, to))]); save() }
  set(cur); if (!bar.style.length) at(0)
  return el('div', { className: 'think-set' }, el('div', { className: 'eh' }, el('span', {}, name, say), reset), bar, el('div', { className: 'ends' }, el('span', { textContent: 'Faster' }), el('span', { textContent: 'Smarter' })))
}
function modelSheet() {
  if (!models.length) { probe(); return sheet('Model', el('p', { textContent: 'Loading models… Try again in a moment.' }), shut()) }
  const open = panel && body().querySelector('.models'), top = open ? scroller().scrollTop : 0, was = open && body().querySelector('details')?.open, m = info(model)
  const row = x => { const v = x.value === 'default' ? '' : x.value, b = keepOpen(x.name, x.description, v === model, () => tune({ model: v })); if (x.full) b.append(el('em', { textContent: x.full })); return b }
  const more = models.filter(x => x.value.startsWith('claude-')), d = el('details', { open: was ?? more.some(x => x.value === model) }, el('summary', {}, el('span', { textContent: `Other versions (${more.length})` })), ...more.map(row))
  sheet('Model', m?.efforts.length ? effortBar(m) : el('p', { className: 'hint', textContent: 'This model has no effort setting.' }), el('div', { className: 'models' }, ...models.filter(x => !more.includes(x)).map(row), more.length ? d : null),
    m?.fast ? toggle('Fast mode', fast && st.live && st.fastState === 'off' ? 'Requested, but Claude Code reports it is off for this chat' : 'Faster replies at a higher usage cost', fast, v => tune({ fast: v })) : null, m?.thinkOff ? toggle('Thinking', 'Claude thinks before it replies', think, v => tune({ think: v })) : null,
    matching() ? el('p', { className: 'hint', textContent: 'Changes here apply to this chat. New chats use the model set in VS Code.' }) : null, done())
  scroller().scrollTop = top
}
$('model').onclick = () => fromBar('model', modelSheet)

// ---------- the same model as VS Code ----------
let vs = null, vsAt = 0
const matching = () => store.get('follow', true)
// "claude-opus-5-5" and "opus" can be the same model; prefer the name in the main list.
function known(v) { if (!v) return ''; if (info(v)) return v; const bare = v.replace(/\[1m\]$/, ''), m = models.find(x => x.value !== 'default' && x.full === v) || models.find(x => x.value === bare || x.value !== 'default' && x.full === bare); return m ? m.value : v }
const vsEffort = v => { const full = info(v)?.full || v; return vs?.efforts[full] || vs?.effort || '' }
function matchVs() {
  if (!matching() || picked || st.live || !vs) return
  const l = st.last, useLast = id && l?.model && !(where === 'VS Code' && vsAt > l.at)
  model = known(useLast ? l.model : vs.model); effort = useLast ? l.effort : vsEffort(model); fast = vs.fast; think = vs.think
}

// ---------- stay awake: the screen stays on while Claude works in the open chat ----------
const canWake = 'wakeLock' in navigator
let lock = null, locking = false
async function wake() {
  if (!canWake || locking) return
  const want = () => store.get('awake', false) && !!st.busy && !document.hidden
  if (want() === !!lock) return
  locking = true
  try { if (lock) { const l = lock; lock = null; await l.release() } else { const l = await navigator.wakeLock.request('screen'); lock = l; l.addEventListener('release', () => { if (lock === l) lock = null }) } } catch {}
  locking = false; if (!want() && lock) wake()
}
document.addEventListener('visibilitychange', () => wake())

// ---------- notifications ----------
let pushKey = null, reg = null
const canPush = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
const prefs = () => ({ ask: true, done: true, other: false, ...store.get('push', {}) })
const pushOn = () => canPush && store.get('pushOn', false) && Notification.permission === 'granted'
const bell = () => { $('bell').lastElementChild.textContent = pushOn() ? 'On' : 'Off' }
const swReady = canPush ? navigator.serviceWorker.register('sw.js').then(() => navigator.serviceWorker.ready).then(r => { reg = r; clearNotes(); return r }) : Promise.reject(new Error('No push'))
swReady.catch(() => {})
if (canPush) navigator.serviceWorker.addEventListener('message', e => { if (e.data?.note) return note(e.data.note); if (e.data?.open && e.data.open !== id) { close(); side(false); openChat(e.data.open) } })
// Takes away notifications that are dealt with: this chat, and chats read or answered on another device.
async function clearNotes() { if (reg && !document.hidden) for (const x of await reg.getNotifications()) { const s = list.find(s => s.id === x.tag); if (x.tag === id || s && !s.asks && !s.unread && !s.where) x.close() } }
const LEVELS = [['none', 'None'], ['ask', 'Important'], ['all', 'All']]
const level = () => !pushOn() ? 'none' : prefs().done ? 'all' : 'ask'
const setLevel = v => {
  if (!canPush) return settings('alerts')
  if (v === 'none') return setPush(false)
  store.set('push', { ...prefs(), ask: true, done: v === 'all' }); pushOn() ? (keepPush(), redraw()) : setPush(true)
}
const quiet = () => store.get('quiet', false)
const setQuiet = async v => { try { await LOOK.idb.set('quiet', v); store.set('quiet', v) } catch { toast('This browser could not save that') } redraw() }   // the service worker reads it from the browser's database
const keyBytes = k => Uint8Array.from(atob(k.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
async function getSub() {
  const r = await swReady, old = await r.pushManager.getSubscription(), key = keyBytes(pushKey)
  if (old) { const k = new Uint8Array(old.options.applicationServerKey || []); if (k.length === key.length && k.every((x, i) => x === key[i])) return old; await old.unsubscribe() }
  return r.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
}
// Phones replace subscriptions now and then, so send the current one again on each connection.
async function keepPush() { bell(); if (pushOn()) try { tx({ t: 'subscribe', sub: (await getSub()).toJSON(), prefs: prefs() }) } catch {} }
async function setPush(on, test) {
  try {
    if (on) {
      if (await Notification.requestPermission() !== 'granted') throw new Error('Notifications are blocked for this site. Allow them in the browser settings.')
      const sub = await getSub(); store.set('pushOn', true)
      if (!tx({ t: 'subscribe', sub: sub.toJSON(), prefs: prefs(), test })) toast('Not connected. Try again in a moment.')
    } else { store.set('pushOn', false); const s = await (await swReady).pushManager.getSubscription(); if (s) { tx({ t: 'unsubscribe', endpoint: s.endpoint }); await s.unsubscribe() } }
  } catch (e) { toast(e.message) }
  bell(); if ($('set').open) redraw()
}
function alerts() {
  if (!canPush) return [card(el('p', { className: 'say', textContent: /iPhone|iPad/.test(navigator.userAgent) ? 'On iPhone, notifications work only from the Home Screen. Tap Share, then Add to Home Screen, and open Pocket from there.' : 'This browser does not support notifications.' }))]
  const on = pushOn(), p = prefs(), set = k => v => { store.set('push', { ...p, [k]: v }); keepPush(); redraw() }
  return [card(toggle('Notify this device', 'Works while Pocket is closed', on, v => setPush(v, v)), on ? line('Sound', quiet() ? 'They appear without a sound or vibration' : 'They use the notification sound of the device', segment('Notification sound', [[true, 'Silent'], [false, 'Sound']], quiet, setQuiet)) : null, on ? line('Test', 'Sends one notification now', btn('mini', 'Send a test', () => setPush(true, true))) : null),
    h3('Tell me when'), card(toggle('Claude needs you', 'Permissions, questions and plans', p.ask, set('ask'), !on), toggle('Claude is finished', 'A reply is ready', p.done, set('done'), !on),
      toggle('Chats outside Pocket', 'The same alerts for VS Code and terminal chats', p.other, set('other'), !on))]
}
$('bell').onclick = () => settings('alerts')

// ---------- settings, in the layout of r1ytm and r1e9 ----------
const h3 = t => el('h3', { textContent: t })
const card = (...k) => el('div', { className: 'card' }, ...k.filter(Boolean))
const line = (t, d, ...c) => el('div', { className: 'line' }, el('span', { className: 'lbl' }, t, d ? el('small', { textContent: d }) : null), ...c.filter(Boolean))
function segment(name, options, get, set) {
  let slid = false, from = null
  const notch = ratchet(18), n = options.length, bs = options.map(([v, t]) => el('button', { textContent: t, onclick: () => { if (slid) { slid = false; return } set(v); draw(v) } })), d = el('div', { className: 'segm' }, ...bs); d.style.setProperty('--n', n); d.setAttribute('role', 'group'); d.setAttribute('aria-label', name)
  const mark = i => bs.forEach((b, k) => b.setAttribute('aria-pressed', k === i)), at = () => Math.max(0, bs.findIndex(b => b.getAttribute('aria-pressed') === 'true'))
  const draw = (v = get()) => { const i = Math.max(0, options.findIndex(o => o[0] === v)); d.style.setProperty('--i', i); mark(i) }
  // The highlight can also be dragged. It follows the finger, clicks at each choice, and counts when you let go.
  d.addEventListener('pointerdown', e => { if (e.button) return; slid = false; notch(null); from = { x: e.clientX, i: at(), k: at(), on: false } })
  d.addEventListener('pointermove', e => {
    if (!from) return; const dx = e.clientX - from.x
    if (!from.on) { if (Math.abs(dx) < 7) return; from.on = true; d.setPointerCapture(e.pointerId); d.classList.add('drag') }
    const p = Math.max(0, Math.min(n - 1, from.i + dx / (d.getBoundingClientRect().width / n))), k = Math.round(p); d.style.setProperty('--i', p); if (k !== from.k) { from.k = k; mark(k); buzz(SNAP) } notch(p / (n - 1))
  })
  const end = ok => { if (!from) return; const f = from; from = null; if (!f.on) return; d.classList.remove('drag'); slid = true; setTimeout(() => { slid = false }, 60); const k = ok ? f.k : f.i; d.style.setProperty('--i', k); mark(k); if (k !== f.i) set(options[k][0]) }
  d.addEventListener('pointerup', () => end(true)); d.addEventListener('pointercancel', () => end(false)); d.addEventListener('pointerleave', () => { if (!from?.on) from = null })
  draw(); return d
}
const flip = (t, d, get, set) => { const b = toggle(t, d, get(), () => { const v = !get(); set(v); b.setAttribute('aria-checked', v) }); return b }
// A slider that changes the page while it moves.
function range(t, get, set, min, max, step, unit) {
  const val = el('span', { className: 'val' }), inp = el('input', { type: 'range', min, max, step, value: get() }); inp.setAttribute('aria-label', t)
  const show = () => { val.textContent = inp.value + unit; inp.style.setProperty('--p', (inp.value - min) / (max - min) * 100 + '%') }
  inp.oninput = () => { show(); set(+inp.value) }; show()
  return el('div', { className: 'line rng' }, el('span', { className: 'lbl' }, t), val, inp)
}
const pick = (accept, f) => { const i = el('input', { type: 'file', accept }); i.onchange = () => i.files[0] && f(i.files[0]); i.click() }
const isGlass = () => store.get('style', 'claude') === 'r1ytm'
// Change the look: the page fades to the new colours.
// A colour flows over the whole page: the page is recoloured once, and a picture of the old one fades out over it.
let tinting = null, tinted = 0
const look = (k, v, again) => { const tint = k === 'colour' || k === 'shade' && v !== true && v !== false, go = () => { store.set(k, v); applyTheme(); if (again) redraw() }; if (!document.startViewTransition || still() || !tint && $('set').open && inCc()) return go()
  const t = document.startViewTransition(go), root = document.documentElement; t.ready.catch(() => {}); if (!tint) return
  tinting = t; root.classList.add('flow'); t.finished.catch(() => {}).then(() => { tinted = performance.now(); if (tinting === t) { tinting = null; root.classList.remove('flow') } }) }
// While it flows the browser gives every tap to the page as a whole. Finish at once and pass the tap on to what lies under the finger.
addEventListener('click', e => {
  if (!tinting && performance.now() - tinted > 600 || !e.isTrusted || e.target !== document.documentElement) return     // the finger may lift just after the end
  const x = e.clientX, y = e.clientY, t = tinting; e.stopPropagation(); t?.skipTransition()
  Promise.resolve(t?.finished).catch(() => {}).then(() => requestAnimationFrame(() => document.elementFromPoint(x, y)?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }))))
}, true)
// A ready colour takes the place of a shade or accent of your own.
const colourIn = k => { const c = { ...store.get('colors', {}) }; delete c.accent; store.set('colors', c); store.set('shade', null); look('colour', k, true) }
const part = (k, d) => ({ ...d, ...store.get(k, {}) })
const glassOnly = () => isGlass() ? null : card(line('These settings are for the Glass design', 'The other designs have no glass or background picture', btn('mini', 'Use Glass', () => design('r1ytm'))))

// A small Pocket in the colours of a theme.
function preview(key) {
  const p = LOOK.palette(key, false), v = el('span', { className: 'pv' })
  v.style.background = (p.glow.length ? p.glow.slice(0, 3).map((g, i) => `radial-gradient(circle at ${[15, 90, 60][i]}% ${[10, 30, 110][i]}%,${g},transparent 62%)`).join(',') + ',' : '') + p.base
  const box = (c, css) => { const i = el('i', { className: c }); Object.assign(i.style, css); v.append(i); return i }
  box('u', { background: p.glass ? 'rgb(255 255 255/.14)' : p.user })
  box('t1', { background: p.text, opacity: .55 }); box('t2', { background: p.text, opacity: .35 })
  const bar = box('b', { background: p.glass ? 'rgb(40 40 40/.55)' : p.card, borderColor: p.glass ? 'rgb(255 255 255/.16)' : p.line })
  const go = el('i', { className: 'go' }); go.style.background = p.accent; bar.append(go)
  return v
}
// The three designs. The same choice shows in Themes, in Layout and on the phone's sheet. The Glass button there goes back to the design you had before.
const DESIGNS = [['claude', 'Claude'], ['r1ytm', 'Glass'], ['gpt', 'ChatGPT']], design = v => { if (v !== 'r1ytm') store.set('plain', v); look('style', v, true) }
const designLine = () => line('Design', { claude: 'Claude’s own look: warm, solid panels', r1ytm: 'Dark frosted glass over a soft glow', gpt: 'Like the ChatGPT app: neutral greys, pill shapes' }[store.get('style', 'claude')] || '',
  segment('Design', DESIGNS, () => store.get('style', 'claude'), design))
function themesPage() {
  const glass = isGlass(), cur = LOOK.palette().key, tiles = el('div', { className: 'tiles' })
  for (const [k, [n]] of Object.entries(LOOK.COLOURS)) {
    const t = el('button', { className: 'tile' + (k === cur ? ' on' : ''), onclick: () => { for (const x of tiles.children) x.classList.toggle('on', x === t); colourIn(k) } }, preview(k), el('span', { className: 'nm', textContent: n }))
    t.setAttribute('aria-pressed', k === cur); tiles.append(t)
  }
  const p = LOOK.palette(), mine = store.get('colors', {})
  const colour = (k, n, d) => {
    const undo = btn('mini plain', 'Reset', () => { const c = { ...store.get('colors', {}) }; delete c[k]; look('colors', c, true) }), inp = el('input', { type: 'color', value: /^#[0-9a-f]{6}$/i.test(p[k]) ? p[k] : '#808080' })
    undo.style.visibility = mine[k] ? '' : 'hidden'; inp.setAttribute('aria-label', n)
    inp.oninput = () => { store.set('colors', { ...store.get('colors', {}), [k]: inp.value }); applyTheme(); undo.style.visibility = '' }
    return line(n, d, el('div', { className: 'cols' }, undo, inp))
  }
  return [card(designLine(),
      glass || store.get('style', 'claude') === 'gpt' ? null : line('Brightness', '', segment('Brightness', [['auto', 'Auto'], ['light', 'Light'], ['dark', 'Dark']], () => store.get('theme', 'auto'), v => look('theme', v, true))),
      flip('Pure black', 'For OLED screens. Used whenever the page is dark', () => store.get('oled', false), v => look('oled', v, true))),
    h3('Colour themes'), card(tiles),
    h3('Your colours'), card(colour('accent', 'Accent', 'Buttons, links and the effort bar'), colour('text', 'Text', ''), colour('tint', glass ? 'Glass tint' : 'Surfaces', glass ? 'The colour of the glass' : 'Mixed into the panels'), colour('base', 'Page', glass ? 'Under the glows. Background settings can replace it' : ''))]
}
function glassPage() {
  const g = (k, v) => { store.set('glass', { ...part('glass', LOOK.GLASS), [k]: v }); applyTheme() }, G = part('glass', LOOK.GLASS)
  const c = card(range('Opacity', () => G.alpha, v => g('alpha', v), 10, 95, 1, '%'), range('Blur', () => G.blur, v => g('blur', v), 0, 60, 1, 'px'), range('Colour boost', () => G.sat, v => g('sat', v), 100, 240, 5, '%'),
    range('Edge light', () => G.rim, v => g('rim', v), 0, 40, 1, '%'), range('Corner radius', () => G.radius, v => g('radius', v), 6, 30, 1, 'px'), line('Default glass', '', btn('mini', 'Reset', () => look('glass', {}, true))))
  if (!isGlass()) c.classList.add('dim')
  return [glassOnly(), c]
}
function fontsPage() {
  const slot = (title, key, list, sample) => {
    const body = el('div'), f = () => store.get('fonts', {})[key] || { kind: 'default', name: '' }
    const save = v => { store.set('fonts', { ...store.get('fonts', {}), [key]: v }); applyTheme() }
    const file = () => pick('.ttf,.otf,.woff,.woff2', async x => { try { await LOOK.setFont(key, x); render(); seg.redraw() } catch { toast('That is not a font file the browser can read') } })
    const note = el('small', { className: 'note' }), demo = el('div', { className: 'demo', textContent: sample })
    demo.style.fontFamily = `var(${{ ui: '--sans', read: '--serif', code: '--mono' }[key]})`
    note.dataset.slot = key; const tellNote = () => { note.textContent = LOOK.status[key] || '' }
    const render = () => {
      const k = f().kind, rows = []
      if (k === 'google' || k === 'device') {
        const inp = el('input', { type: 'text', className: 'txt', value: f().name, spellcheck: false, placeholder: k === 'google' ? `A Google font, such as ${list[0]}` : 'A font installed on this device' }); inp.setAttribute('aria-label', title + ' font name')
        if (k === 'google') { const dl = el('datalist', { id: 'fl-' + key }, ...list.map(n => el('option', { value: n }))); inp.setAttribute('list', dl.id); rows.push(dl) }
        const commit = () => { const n = inp.value.trim().slice(0, 48); if (n !== f().name) save({ kind: k, name: n }) }
        inp.onchange = commit; inp.oninput = e => { if (!e.inputType || e.inputType === 'insertReplacementText') commit() }
        const browse = k === 'google' ? el('a', { className: 'mini', href: 'https://fonts.google.com/', target: '_blank', rel: 'noopener noreferrer', textContent: 'Browse' }) : null
        rows.unshift(el('div', { className: 'line' }, inp, browse))
      } else if (k === 'file') rows.push(line(f().name || 'No file', '', btn('mini', 'Change', file)))
      body.replaceChildren(...rows, el('div', { className: 'it' }, demo, note)); tellNote()
    }
    const seg = segment(title, [['default', 'Default'], ['google', 'Google'], ['device', 'Device'], ['file', 'File']], () => f().kind, v => {
      if (v === 'file') { if (f().kind !== 'file') file(); return }
      save({ kind: v, name: v === f().kind ? f().name : '' }); render()
    }); seg.redraw = () => { const i = ['default', 'google', 'device', 'file'].indexOf(f().kind); seg.style.setProperty('--i', i); [...seg.children].forEach((b, n) => b.setAttribute('aria-pressed', n === i)) }
    render(); return [h3(title), card(el('div', { className: 'line' }, seg), body)]
  }
  return [...slot('Interface', 'ui', [...LOOK.GOOGLE_CODE, ...LOOK.GOOGLE], 'Menus, buttons and your messages'), ...slot('Replies', 'read', [...LOOK.GOOGLE_CODE, ...LOOK.GOOGLE], 'Claude’s answers read in this font'), ...slot('Code', 'code', LOOK.GOOGLE_CODE, 'const answer = 42 // code blocks'),
    el('p', { className: 'say', textContent: 'Google fonts are fetched by the box and kept there, so the page still loads nothing from other sites. Font files stay in this browser.' })]
}
function bgPage() {
  const B = () => part('bg', LOOK.BG), set = (k, v, again) => { store.set('bg', { ...B(), [k]: v }); applyTheme(); if (again) render() }
  const img = () => pick('image/*', async f => { try { await LOOK.setImage(f); render(); seg.redraw() } catch { toast('Could not read that picture') } })
  const body = el('div')
  const render = () => {
    const b = B(), rows = []
    if (b.kind === 'color') { const i = el('input', { type: 'color', value: b.color }); i.setAttribute('aria-label', 'Background colour'); i.oninput = () => set('color', i.value); rows.push(line('Colour', '', i)) }
    else if (b.kind === 'glows') rows.push(line('Glow colours', '', el('div', { className: 'cols' }, ...b.glows.map((c, n) => { const i = el('input', { type: 'color', value: c }); i.setAttribute('aria-label', `Glow ${n + 1}`); i.oninput = () => { const g = [...B().glows]; g[n] = i.value; set('glows', g) }; return i }))))
    else if (b.kind === 'image') rows.push(line(b.name || 'Picture', 'A GIF moves unless it is blurred', btn('mini', 'Change', img)), range('Dim', () => b.dim, v => set('dim', v), 0, 90, 1, '%'), range('Blur', () => b.blur, v => set('blur', v), 0, 60, 1, 'px'))
    else rows.push(el('small', { className: 'note it', textContent: `The glows of ${LOOK.palette().name}` }))
    body.replaceChildren(...rows)
  }
  const seg = segment('Background', [['theme', 'Theme'], ['color', 'Colour'], ['glows', 'Glows'], ['image', 'Picture']], () => B().kind, v => { if (v === 'image' && !B().name) return img(); look('bg', { ...B(), kind: v }); render() })
  seg.redraw = () => { const i = ['theme', 'color', 'glows', 'image'].indexOf(B().kind); seg.style.setProperty('--i', i); [...seg.children].forEach((b, n) => b.setAttribute('aria-pressed', n === i)) }
  render()
  const c = card(el('div', { className: 'line' }, seg), body); if (!isGlass()) c.classList.add('dim')
  return [glassOnly(), c, el('p', { className: 'say', textContent: 'The picture stays in this browser. It is not sent to the box.' })]
}
function layoutPage() {
  const set = (k, v) => { store.set(k, v); applyTheme() }
  return [card(designLine(), line('Header', 'Bar across the top, a floating rounded bar, or a bar with curved lower corners', segment('Header', [['bar', 'Bar'], ['float', 'Floating'], ['curve', 'Curved']], () => store.get('header', 'bar'), v => look('header', v)))), h3('Files'), card(line('Position', '', segment('Where files open', [['left', 'Left'], ['right', 'Right'], ['popup', 'Popup']], filesPos, v => { const was = filesOn; if (was) showFiles(false); store.set('filesPos', v); document.body.dataset.files = v; if (was && v !== 'popup') openFiles() })), flip('Hidden files', 'Names that start with a dot', () => store.get('hidden', false), v => { store.set('hidden', v); if (filesOn) filesSheet(filesAt) })),
    h3('Screen'), card(canWake ? flip('Stay awake', 'The screen stays on while Claude works in the open chat', () => store.get('awake', false), v => { store.set('awake', v); wake() }) : null, flip('Full screen', matchMedia('(display-mode: fullscreen)').matches && !document.fullscreenElement ? 'The installed app is already full screen, so this does nothing here' : 'Hides the notification bar from your first tap after Pocket opens. Adding a photo brings the bar back. For full screen with no notice, remove Pocket from the home screen and install it again', () => store.get('full', false), v => { store.set('full', v); v ? goFull() : document.fullscreenElement && document.exitFullscreen().catch(() => {}) }), flip('Compact', 'Smaller text and tighter edges, so more fits on the screen', () => store.get('compact', true), v => set('compact', v)), flip('Top bar in the camera row', 'In the installed app (full screen), the top bar sits level with the front camera', () => store.get('camrow', true), v => set('camrow', v))),
    h3('Chat'), card(flip('Hide the chat list', 'On a laptop. Ctrl+B does the same', () => store.get('slim', false), v => set('slim', v)), flip('Always centre the message bar', 'Keeps it in the middle of the screen when sidebars are open', () => store.get('centre', false), v => set('centre', v)), flip('Keep the prompt in view', 'The prompt being answered stays at the top while you scroll', () => store.get('pinPrompt', false), v => { set('pinPrompt', v); pin() }), line('Detail', 'How much of Claude’s work you see: replies only, a line for each step, file changes opened, or everything opened', segment('Detail', DEPTH, depth, setDetail))),
    h3('Model'), card(flip('Match VS Code', 'New chats start with the model and effort set in VS Code. Opened chats keep the one they used last', matching, v => { store.set('follow', v); if (v) { picked = false; matchVs() } else if (!st.live) { store.set('model', model); store.set('effort', effort); store.set('fast', fast); store.set('think', think) } paint() }))]
}
const motionPage = () => [canBuzz ? h3('Haptics') : null, canBuzz ? card(flip('Haptic feedback', 'Small vibrations when you tap, slide, send, and when Claude finishes or needs you', haptics, setBuzz),
    line('Strength', '', segment('Haptic strength', [['l', 'Light'], ['m', 'Medium'], ['s', 'Strong']], () => store.get('force', 'm'), v => { store.set('force', v); buzz([18, 60, 18]) })),
    line('Test', 'A buzz of 1.5 seconds. If you feel nothing, the phone blocks it: turn off Do Not Disturb and silent mode, and turn on touch feedback in the phone’s vibration settings', btn('mini', 'Buzz', () => setTimeout(() => { if (!navigator.vibrate(1500)) toast('The browser refused to vibrate') }, 60)))) : null,
  h3('Motion and battery'), card(line('Animations', '', segment('Animations', [['auto', 'System'], ['on', 'On'], ['off', 'Off']], () => store.get('motion', 'auto'), v => { store.set('motion', v); applyTheme() })),
    line('Battery saver', 'Solid surfaces and fewer effects' + (canTell ? '. Auto turns it on at 20% battery' : ''), segment('Battery saver', [['off', 'Off'], ...(canTell ? [['auto', 'Auto']] : []), ['on', 'On']], () => store.get('saver', 'off'), setSaver)))]
// Battery saver: no blur and no endless lights.
const canTell = 'getBattery' in navigator; let power = null
const drawSaver = () => { const v = store.get('saver', 'off'), r = document.documentElement.classList, low = !!power && !power.charging && power.level <= (r.contains('saver') ? .25 : .2); r.toggle('saver', v === 'on' || v === 'auto' && low) }
const setSaver = v => { store.set('saver', v); drawSaver() }
drawSaver(); if (canTell) navigator.getBattery().then(b => { power = b; for (const e of ['levelchange', 'chargingchange']) b.addEventListener(e, drawSaver); drawSaver() }).catch(() => {})
const PAGES = [['themes', 'Themes', themesPage], ['glass', 'Glass', glassPage], ['fonts', 'Fonts', fontsPage], ['background', 'Background', bgPage], ['layout', 'Layout', layoutPage], ['motion', 'Motion', motionPage], ['alerts', 'Alerts', alerts], ['quick', 'Settings', () => ccPage(), 1], ['action', 'Your button', () => actionPage(), 1]]   // 1: only on a phone
let setPage = 'themes'
function redraw() { if (!$('set').open || $('setin').querySelector('.picking:not(.done)')) return; const mixed = $('setin').querySelector('.corner.done'); if ($('set').classList.contains('cc') !== inCc()) frame(); drawPage(true); if (mixed) $('setin').querySelector('.corner')?.reform?.(mixed) }
function drawPage(keep) {
  const cc = inCc(); if (!cc && PAGES.find(p => p[0] === setPage)[3]) setPage = 'themes'
  const pane = $('setin').querySelector('.pane'), y = pane.scrollTop, [k, n, f] = PAGES.find(p => p[0] === setPage), home = k === 'quick'
  for (const b of $('setin').querySelectorAll('.snav button')) { b.classList.toggle('on', b.dataset.k === k); b.setAttribute('aria-current', b.dataset.k === k ? 'page' : 'false'); if (b.dataset.k === k) b.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }
  if (cc) { $('setin').querySelector('.ttl').textContent = n; $('set').classList.toggle('home', home) }
  pane.replaceChildren(...[cc ? null : el('h2', { textContent: n }), ...f(), ...(cc && k === 'background' && isGlass() ? [h3('Glass'), ...glassPage()] : [])].filter(Boolean))
  pane.scrollTop = keep ? y : 0; if (keep) return
  pane.classList.remove('in')
  if (cc) { if (slideBy && !still()) pane.animate([{ opacity: 0, transform: `translateY(${slideBy * 56}px)` }, {}], { duration: 260, easing: 'cubic-bezier(.32,.72,0,1)' }) } else { void pane.offsetWidth; pane.classList.add('in') }
}
// Fetch every part of the page anew, past any cache, and load it.
async function freshPage() { await Promise.all([...document.scripts].map(s => s.src).concat(new URL('app.css', location.href).href).filter(Boolean).map(u => fetch(u, { cache: 'reload' }).catch(() => {}))); location.reload() }
// Takes back the look, not the layout. Asks for a second tap first.
function resetBtn() {
  let sure = 0; const rs = btn('mini plain', 'Reset look', () => {
    if (!sure) { rs.textContent = 'Tap again to reset'; sure = setTimeout(() => { sure = 0; rs.textContent = 'Reset look' }, 3000); return }
    clearTimeout(sure); sure = 0; rs.textContent = 'Reset look'
    const go = () => { for (const k of ['style', 'theme', 'oled', 'plain', 'colour', 'shade', 'colors', 'glass', 'fonts', 'bg']) localStorage.removeItem('pocket.' + k); applyTheme(); redraw() }
    document.startViewTransition && !still() ? document.startViewTransition(go) : go(); toast('Look reset. Your picture and font files are kept')
  }); return rs
}
// What stays while the pages change: a side list on a wide screen, only a title on a phone.
function frame() {
  const cc = inCc()
  const nav = (k => { setPage = k; drawPage(false) }); $('set').classList.toggle('cc', cc); $('set').classList.remove('home')
  const x = el('button', { className: 'ic', onclick: close }, cc ? ph('x') : icon('M6 6l12 12M18 6L6 18')); x.setAttribute('aria-label', 'Close settings')
  const again = el('button', { className: 'ic', onclick: () => { again.classList.add('spin'); freshPage() } }, cc ? ph('arrow-clockwise') : icon('M20 11a8 8 0 1 0-2.300 6.300M20 5v6h-6')); again.setAttribute('aria-label', 'Reload Pocket'); again.title = 'Reload Pocket'
  const back = el('button', { className: 'ic back', onclick: () => goPage('quick', -1) }, ph('caret-left')); back.setAttribute('aria-label', 'All settings')
  const logo = icon('M3 17v2h6v-2H3zM3 5v2h10V5H3zm10 16v-2h8v-2h-8v-2h-2v6h2zM7 9v2H3v2h4v2h2V9H7zm14 4v-2H11v2h10zm-6-4h2V7h4V5h-4V3h-2v6z'); logo.classList.add('solid')
  const pane = el('div', { className: 'pane' })
  $('setin').replaceChildren(el('div', { className: 'shead' }, cc ? back : logo, el('div', { className: 'ttl' }, 'Settings'), cc ? resetBtn() : null, again, x), ...(cc ? [pane] : [el('nav', { className: 'snav' }, ...PAGES.filter(p => !p[3]).map(([k, n]) => { const b = el('button', { textContent: n, onclick: () => nav(k) }); b.dataset.k = k; return b })), pane, el('div', { className: 'sfoot' }, resetBtn(), btn('pri', 'Done', close))]))
}
function settings(page = inCc() ? 'quick' : setPage) {
  if (page === 'look') page = 'themes'
  const fresh = !$('set').open; setPage = page
  if (fresh) { close(); side(false); frame() }
  drawPage(false)
  if (fresh) { $('set').showModal(); document.activeElement?.blur(); if (inCc()) homeUsage(true) }
}
// ---------- settings on a phone: one sheet of tiles (from R1ftzy/pocket) ----------
const narrow = matchMedia('(max-width:999px)'), inCc = () => narrow.matches
// Icons of the sheet: Phosphor (MIT licence, phosphoricons.com). ~ marks the soft layer of a two-tone icon.
const PH = { 'bell-ringing': ['~M208,192H48a8,8,0,0,1-6.88-12C47.71,168.6,56,147.81,56,112a72,72,0,0,1,144,0c0,35.82,8.3,56.6,14.9,68A8,8,0,0,1,208,192Z', 'M224,71.1a8,8,0,0,1-10.78-3.42,94.13,94.13,0,0,0-33.46-36.91,8,8,0,1,1,8.54-13.54,111.46,111.46,0,0,1,39.12,43.09A8,8,0,0,1,224,71.1ZM35.71,72a8,8,0,0,0,7.1-4.32A94.13,94.13,0,0,1,76.27,30.77a8,8,0,1,0-8.54-13.54A111.46,111.46,0,0,0,28.61,60.32,8,8,0,0,0,35.71,72Zm186.1,103.94A16,16,0,0,1,208,200H167.2a40,40,0,0,1-78.4,0H48a16,16,0,0,1-13.79-24.06C43.22,160.39,48,138.28,48,112a80,80,0,0,1,160,0C208,138.27,212.78,160.38,221.81,175.94ZM150.62,200H105.38a24,24,0,0,0,45.24,0ZM208,184c-10.64-18.27-16-42.49-16-72a64,64,0,0,0-128,0c0,29.52-5.38,53.74-16,72Z'],
  'bell-slash': ['~M208,192H48a8,8,0,0,1-6.88-12C47.71,168.6,56,139.81,56,104a72,72,0,0,1,144,0c0,35.82,8.3,64.6,14.9,76A8,8,0,0,1,208,192Z', 'M53.92,34.62A8,8,0,1,0,42.08,45.38L58.82,63.8A79.59,79.59,0,0,0,48,104c0,35.34-8.26,62.38-13.81,71.94A16,16,0,0,0,48,200H88.8a40,40,0,0,0,78.4,0h15.44l19.44,21.38a8,8,0,1,0,11.84-10.76ZM128,216a24,24,0,0,1-22.62-16h45.24A24,24,0,0,1,128,216ZM48,184c7.7-13.24,16-43.92,16-80a63.65,63.65,0,0,1,6.26-27.62L168.09,184Zm166-4.73a8.13,8.13,0,0,1-2.93.55,8,8,0,0,1-7.44-5.08C196.35,156.19,192,129.75,192,104A64,64,0,0,0,96.43,48.31a8,8,0,0,1-7.9-13.91A80,80,0,0,1,208,104c0,35.35,8.05,58.59,10.52,64.88A8,8,0,0,1,214,179.25Z'],
 'paperclip': ['~M180.75,104.75,204,128l-82.06,81.94a48,48,0,0,1-67.88-67.88L153.37,41.37a32,32,0,0,1,45.26,45.26Z', 'M209.66,122.34a8,8,0,0,1,0,11.32l-82.05,82a56,56,0,0,1-79.2-79.21L147.67,35.73a40,40,0,1,1,56.61,56.55L105,193A24,24,0,1,1,71,159L154.3,74.38A8,8,0,1,1,165.7,85.6L82.39,170.31a8,8,0,1,0,11.27,11.36L192.93,81A24,24,0,1,0,159,47L59.76,147.68a40,40,0,1,0,56.53,56.62l82.06-82A8,8,0,0,1,209.66,122.34Z'],
  'at': ['~M224,128a96,96,0,1,1-96-96A96,96,0,0,1,224,128Z', 'M128,24a104,104,0,0,0,0,208c21.51,0,44.1-6.48,60.43-17.33a8,8,0,0,0-8.86-13.33C166,210.38,146.21,216,128,216a88,88,0,1,1,88-88c0,26.45-10.88,32-20,32s-20-5.55-20-32V88a8,8,0,0,0-16,0v4.26a48,48,0,1,0,5.93,65.1c6,12,16.35,18.64,30.07,18.64,22.54,0,36-17.94,36-48A104.11,104.11,0,0,0,128,24Zm0,136a32,32,0,1,1,32-32A32,32,0,0,1,128,160Z'],
  'folder': ['~M128,80H32V56a8,8,0,0,1,8-8H92.69a8,8,0,0,1,5.65,2.34Z', 'M216,72H131.31L104,44.69A15.86,15.86,0,0,0,92.69,40H40A16,16,0,0,0,24,56V200.62A15.4,15.4,0,0,0,39.38,216H216.89A15.13,15.13,0,0,0,232,200.89V88A16,16,0,0,0,216,72ZM92.69,56l16,16H40V56ZM216,200H40V88H216Z'],
  'terminal-window': ['~M224,56V200a8,8,0,0,1-8,8H40a8,8,0,0,1-8-8V56a8,8,0,0,1,8-8H216A8,8,0,0,1,224,56Z', 'M128,128a8,8,0,0,1-3,6.25l-40,32a8,8,0,1,1-10-12.5L107.19,128,75,102.25a8,8,0,1,1,10-12.5l40,32A8,8,0,0,1,128,128Zm48,24H136a8,8,0,0,0,0,16h40a8,8,0,0,0,0-16Zm56-96V200a16,16,0,0,1-16,16H40a16,16,0,0,1-16-16V56A16,16,0,0,1,40,40H216A16,16,0,0,1,232,56ZM216,200V56H40V200H216Z'],
  'terminal': ['~M216,80V192H40V64H200A16,16,0,0,1,216,80Z', 'M117.31,134l-72,64a8,8,0,1,1-10.63-12L100,128,34.69,70A8,8,0,1,1,45.32,58l72,64a8,8,0,0,1,0,12ZM216,184H120a8,8,0,0,0,0,16h96a8,8,0,0,0,0-16Z'],
  'note-pencil': ['~M200,88l-72,72H96V128l72-72Z', 'M229.66,58.34l-32-32a8,8,0,0,0-11.32,0l-96,96A8,8,0,0,0,88,128v32a8,8,0,0,0,8,8h32a8,8,0,0,0,5.66-2.34l96-96A8,8,0,0,0,229.66,58.34ZM124.69,152H104V131.31l64-64L188.69,88ZM200,76.69,179.31,56,192,43.31,212.69,64ZM224,128v80a16,16,0,0,1-16,16H48a16,16,0,0,1-16-16V48A16,16,0,0,1,48,32h80a8,8,0,0,1,0,16H48V208H208V128a8,8,0,0,1,16,0Z'],
  'clock-counter-clockwise': ['~M216,128a88,88,0,1,1-88-88A88,88,0,0,1,216,128Z', 'M136,80v43.47l36.12,21.67a8,8,0,0,1-8.24,13.72l-40-24A8,8,0,0,1,120,128V80a8,8,0,0,1,16,0Zm-8-48A95.44,95.44,0,0,0,60.08,60.15C52.81,67.51,46.35,74.59,40,82V64a8,8,0,0,0-16,0v40a8,8,0,0,0,8,8H72a8,8,0,0,0,0-16H49c7.15-8.42,14.27-16.35,22.39-24.57a80,80,0,1,1,1.66,114.75,8,8,0,1,0-11,11.64A96,96,0,1,0,128,32Z'],
  'copy': ['~M216,40V168H168V88H88V40Z', 'M216,32H88a8,8,0,0,0-8,8V80H40a8,8,0,0,0-8,8V216a8,8,0,0,0,8,8H168a8,8,0,0,0,8-8V176h40a8,8,0,0,0,8-8V40A8,8,0,0,0,216,32ZM160,208H48V96H160Zm48-48H176V88a8,8,0,0,0-8-8H96V48H208Z'],
  'question': ['~M224,128a96,96,0,1,1-96-96A96,96,0,0,1,224,128Z', 'M140,180a12,12,0,1,1-12-12A12,12,0,0,1,140,180ZM128,72c-22.06,0-40,16.15-40,36v4a8,8,0,0,0,16,0v-4c0-11,10.77-20,24-20s24,9,24,20-10.77,20-24,20a8,8,0,0,0-8,8v8a8,8,0,0,0,16,0v-.72c18.24-3.35,32-17.9,32-35.28C168,88.15,150.06,72,128,72Zm104,56A104,104,0,1,1,128,24,104.11,104.11,0,0,1,232,128Zm-16,0a88,88,0,1,0-88,88A88.1,88.1,0,0,0,216,128Z'],
  'magnifying-glass': ['~M192,112a80,80,0,1,1-80-80A80,80,0,0,1,192,112Z', 'M229.66,218.34,179.6,168.28a88.21,88.21,0,1,0-11.32,11.31l50.06,50.07a8,8,0,0,0,11.32-11.32ZM40,112a72,72,0,1,1,72,72A72.08,72.08,0,0,1,40,112Z'],
  'git-diff': ['~M80,64A24,24,0,1,1,56,40,24,24,0,0,1,80,64ZM200,168a24,24,0,1,0,24,24A24,24,0,0,0,200,168Z', 'M112,152a8,8,0,0,0-8,8v28.69L66.34,151A8,8,0,0,1,64,145.37V95a32,32,0,1,0-16,0v50.38a23.85,23.85,0,0,0,7,17L92.69,200H64a8,8,0,0,0,0,16h48a8,8,0,0,0,8-8V160A8,8,0,0,0,112,152ZM40,64A16,16,0,1,1,56,80,16,16,0,0,1,40,64Zm168,97V110.63a23.85,23.85,0,0,0-7-17L163.31,56H192a8,8,0,0,0,0-16H144a8,8,0,0,0-8,8V96a8,8,0,0,0,16,0V67.31L189.66,105a8,8,0,0,1,2.34,5.66V161a32,32,0,1,0,16,0Zm-8,47a16,16,0,1,1,16-16A16,16,0,0,1,200,208Z'],
  'bookmark-simple': ['~M192,48V224l-64-40L64,224V48a8,8,0,0,1,8-8H184A8,8,0,0,1,192,48Z', 'M184,32H72A16,16,0,0,0,56,48V224a8,8,0,0,0,12.24,6.78L128,193.43l59.77,37.35A8,8,0,0,0,200,224V48A16,16,0,0,0,184,32Zm0,177.57-51.77-32.35a8,8,0,0,0-8.48,0L72,209.57V48H184Z'],
  'list-checks': ['~M216,64V192H128V64Z', 'M224,128a8,8,0,0,1-8,8H128a8,8,0,0,1,0-16h88A8,8,0,0,1,224,128ZM128,72h88a8,8,0,0,0,0-16H128a8,8,0,0,0,0,16Zm88,112H128a8,8,0,0,0,0,16h88a8,8,0,0,0,0-16ZM82.34,42.34,56,68.69,45.66,58.34A8,8,0,0,0,34.34,69.66l16,16a8,8,0,0,0,11.32,0l32-32A8,8,0,0,0,82.34,42.34Zm0,64L56,132.69,45.66,122.34a8,8,0,0,0-11.32,11.32l16,16a8,8,0,0,0,11.32,0l32-32a8,8,0,0,0-11.32-11.32Zm0,64L56,196.69,45.66,186.34a8,8,0,0,0-11.32,11.32l16,16a8,8,0,0,0,11.32,0l32-32a8,8,0,0,0-11.32-11.32Z'],
  'clipboard-text': ['~M208,48V216a8,8,0,0,1-8,8H56a8,8,0,0,1-8-8V48a8,8,0,0,1,8-8H96a39.83,39.83,0,0,0-8,24v8h80V64a39.83,39.83,0,0,0-8-24h40A8,8,0,0,1,208,48Z', 'M168,152a8,8,0,0,1-8,8H96a8,8,0,0,1,0-16h64A8,8,0,0,1,168,152Zm-8-40H96a8,8,0,0,0,0,16h64a8,8,0,0,0,0-16Zm56-64V216a16,16,0,0,1-16,16H56a16,16,0,0,1-16-16V48A16,16,0,0,1,56,32H92.26a47.92,47.92,0,0,1,71.48,0H200A16,16,0,0,1,216,48ZM96,64h64a32,32,0,0,0-64,0ZM200,48H173.25A47.93,47.93,0,0,1,176,64v8a8,8,0,0,1-8,8H88a8,8,0,0,1-8-8V64a47.93,47.93,0,0,1,2.75-16H56V216H200Z'],
  'export': ['~M208,104V216H48V104Z', 'M216,112v96a16,16,0,0,1-16,16H56a16,16,0,0,1-16-16V112A16,16,0,0,1,56,96H80a8,8,0,0,1,0,16H56v96H200V112H176a8,8,0,0,1,0-16h24A16,16,0,0,1,216,112ZM93.66,69.66,120,43.31V136a8,8,0,0,0,16,0V43.31l26.34,26.35a8,8,0,0,0,11.32-11.32l-40-40a8,8,0,0,0-11.32,0l-40,40A8,8,0,0,0,93.66,69.66Z'],
  'cpu': ['~M200,48H56a8,8,0,0,0-8,8V200a8,8,0,0,0,8,8H200a8,8,0,0,0,8-8V56A8,8,0,0,0,200,48ZM152,152H104V104h48Z', 'M152,96H104a8,8,0,0,0-8,8v48a8,8,0,0,0,8,8h48a8,8,0,0,0,8-8V104A8,8,0,0,0,152,96Zm-8,48H112V112h32Zm88,0H216V112h16a8,8,0,0,0,0-16H216V56a16,16,0,0,0-16-16H160V24a8,8,0,0,0-16,0V40H112V24a8,8,0,0,0-16,0V40H56A16,16,0,0,0,40,56V96H24a8,8,0,0,0,0,16H40v32H24a8,8,0,0,0,0,16H40v40a16,16,0,0,0,16,16H96v16a8,8,0,0,0,16,0V216h32v16a8,8,0,0,0,16,0V216h40a16,16,0,0,0,16-16V160h16a8,8,0,0,0,0-16Zm-32,56H56V56H200v95.87s0,.09,0,.13,0,.09,0,.13V200Z'],
  'shield-check': ['~M216,56v56c0,96-88,120-88,120S40,208,40,112V56a8,8,0,0,1,8-8H208A8,8,0,0,1,216,56Z', 'M208,40H48A16,16,0,0,0,32,56v56c0,52.72,25.52,84.67,46.93,102.19,23.06,18.86,46,25.26,47,25.53a8,8,0,0,0,4.2,0c1-.27,23.91-6.67,47-25.53C198.48,196.67,224,164.72,224,112V56A16,16,0,0,0,208,40Zm0,72c0,37.07-13.66,67.16-40.6,89.42A129.3,129.3,0,0,1,128,223.62a128.25,128.25,0,0,1-38.92-21.81C61.82,179.51,48,149.3,48,112l0-56,160,0ZM82.34,141.66a8,8,0,0,1,11.32-11.32L112,148.69l50.34-50.35a8,8,0,0,1,11.32,11.32l-56,56a8,8,0,0,1-11.32,0Z'],
  'pen-nib': ['~M128,48,68.32,70.38a8,8,0,0,0-5.08,6.17L40,216l139.45-23.24a8,8,0,0,0,6.17-5.08L208,128Zm-4,104a20,20,0,1,1,20-20A20,20,0,0,1,124,152Z', 'M248,92.68a15.86,15.86,0,0,0-4.69-11.31L174.63,12.68a16,16,0,0,0-22.63,0L123.57,41.11l-58,21.77A16.06,16.06,0,0,0,55.35,75.23L32.11,214.68A8,8,0,0,0,40,224a8.4,8.4,0,0,0,1.32-.11l139.44-23.24a16,16,0,0,0,12.35-10.17l21.77-58L243.31,104A15.87,15.87,0,0,0,248,92.68Zm-69.87,92.19L63.32,204l47.37-47.37a28,28,0,1,0-11.32-11.32L52,192.7,71.13,77.86,126,57.29,198.7,130ZM112,132a12,12,0,1,1,12,12A12,12,0,0,1,112,132Zm96-15.32L139.31,48l24-24L232,92.68Z'],
  'gauge': ['~M232,152v24a8,8,0,0,1-8,8H32a8,8,0,0,1-8-8V153.13C24,95.65,70.15,48.2,127.63,48A104,104,0,0,1,232,152Z', 'M207.06,72.67A111.24,111.24,0,0,0,128,40h-.4C66.07,40.21,16,91,16,153.13V176a16,16,0,0,0,16,16H224a16,16,0,0,0,16-16V152A111.25,111.25,0,0,0,207.06,72.67ZM224,176H119.71l54.76-75.3a8,8,0,0,0-12.94-9.42L99.92,176H32V153.13c0-3.08.15-6.12.43-9.13H56a8,8,0,0,0,0-16H35.27c10.32-38.86,44-68.24,84.73-71.66V80a8,8,0,0,0,16,0V56.33A96.14,96.14,0,0,1,221,128H200a8,8,0,0,0,0,16h23.67c.21,2.65.33,5.31.33,8Z'],
  'arrows-in': ['~M224,48V208a16,16,0,0,1-16,16H48a16,16,0,0,1-16-16V48A16,16,0,0,1,48,32H208A16,16,0,0,1,224,48Z', 'M144,104V64a8,8,0,0,1,16,0V84.69l42.34-42.35a8,8,0,0,1,11.32,11.32L171.31,96H192a8,8,0,0,1,0,16H152A8,8,0,0,1,144,104Zm-40,40H64a8,8,0,0,0,0,16H84.69L42.34,202.34a8,8,0,0,0,11.32,11.32L96,171.31V192a8,8,0,0,0,16,0V152A8,8,0,0,0,104,144Zm67.31,16H192a8,8,0,0,0,0-16H152a8,8,0,0,0-8,8v40a8,8,0,0,0,16,0V171.31l42.34,42.35a8,8,0,0,0,11.32-11.32ZM104,56a8,8,0,0,0-8,8V84.69L53.66,42.34A8,8,0,0,0,42.34,53.66L84.69,96H64a8,8,0,0,0,0,16h40a8,8,0,0,0,8-8V64A8,8,0,0,0,104,56Z'],
  'chart-bar': ['~M208,40V208H152V40Z', 'M224,200h-8V40a8,8,0,0,0-8-8H152a8,8,0,0,0-8,8V80H96a8,8,0,0,0-8,8v40H48a8,8,0,0,0-8,8v64H32a8,8,0,0,0,0,16H224a8,8,0,0,0,0-16ZM160,48h40V200H160ZM104,96h40V200H104ZM56,144H88v56H56Z'],
  'user-circle': ['~M224,128a95.76,95.76,0,0,1-31.8,71.37A72,72,0,0,0,128,160a40,40,0,1,0-40-40,40,40,0,0,0,40,40,72,72,0,0,0-64.2,39.37h0A96,96,0,1,1,224,128Z', 'M128,24A104,104,0,1,0,232,128,104.11,104.11,0,0,0,128,24ZM74.08,197.5a64,64,0,0,1,107.84,0,87.83,87.83,0,0,1-107.84,0ZM96,120a32,32,0,1,1,32,32A32,32,0,0,1,96,120Zm97.76,66.41a79.66,79.66,0,0,0-36.06-28.75,48,48,0,1,0-59.4,0,79.66,79.66,0,0,0-36.06,28.75,88,88,0,1,1,131.52,0Z'],
  'notebook': ['~M80,40V216H48a8,8,0,0,1-8-8V48a8,8,0,0,1,8-8Z', 'M184,112a8,8,0,0,1-8,8H112a8,8,0,0,1,0-16h64A8,8,0,0,1,184,112Zm-8,24H112a8,8,0,0,0,0,16h64a8,8,0,0,0,0-16Zm48-88V208a16,16,0,0,1-16,16H48a16,16,0,0,1-16-16V48A16,16,0,0,1,48,32H208A16,16,0,0,1,224,48ZM48,208H72V48H48Zm160,0V48H88V208H208Z'],
  'lock-key': ['~M208,88H48a8,8,0,0,0-8,8V208a8,8,0,0,0,8,8H208a8,8,0,0,0,8-8V96A8,8,0,0,0,208,88Zm-80,72a20,20,0,1,1,20-20A20,20,0,0,1,128,160Z', 'M208,80H176V56a48,48,0,0,0-96,0V80H48A16,16,0,0,0,32,96V208a16,16,0,0,0,16,16H208a16,16,0,0,0,16-16V96A16,16,0,0,0,208,80ZM96,56a32,32,0,0,1,64,0V80H96ZM208,208H48V96H208V208Zm-80-96a28,28,0,0,0-8,54.83V184a8,8,0,0,0,16,0V166.83A28,28,0,0,0,128,112Zm0,40a12,12,0,1,1,12-12A12,12,0,0,1,128,152Z'],
  'gear-six': ['~M230.1,108.76,198.25,90.62c-.64-1.16-1.31-2.29-2-3.41l-.12-36A104.61,104.61,0,0,0,162,32L130,49.89c-1.34,0-2.69,0-4,0L94,32A104.58,104.58,0,0,0,59.89,51.25l-.16,36c-.7,1.12-1.37,2.26-2,3.41l-31.84,18.1a99.15,99.15,0,0,0,0,38.46l31.85,18.14c.64,1.16,1.31,2.29,2,3.41l.12,36A104.61,104.61,0,0,0,94,224l32-17.87c1.34,0,2.69,0,4,0L162,224a104.58,104.58,0,0,0,34.08-19.25l.16-36c.7-1.12,1.37-2.26,2-3.41l31.84-18.1A99.15,99.15,0,0,0,230.1,108.76ZM128,168a40,40,0,1,1,40-40A40,40,0,0,1,128,168Z', 'M128,80a48,48,0,1,0,48,48A48.05,48.05,0,0,0,128,80Zm0,80a32,32,0,1,1,32-32A32,32,0,0,1,128,160Zm109.94-52.79a8,8,0,0,0-3.89-5.4l-29.83-17-.12-33.62a8,8,0,0,0-2.83-6.08,111.91,111.91,0,0,0-36.72-20.67,8,8,0,0,0-6.46.59L128,41.85,97.88,25a8,8,0,0,0-6.47-.6A111.92,111.92,0,0,0,54.73,45.15a8,8,0,0,0-2.83,6.07l-.15,33.65-29.83,17a8,8,0,0,0-3.89,5.4,106.47,106.47,0,0,0,0,41.56,8,8,0,0,0,3.89,5.4l29.83,17,.12,33.63a8,8,0,0,0,2.83,6.08,111.91,111.91,0,0,0,36.72,20.67,8,8,0,0,0,6.46-.59L128,214.15,158.12,231a7.91,7.91,0,0,0,3.9,1,8.09,8.09,0,0,0,2.57-.42,112.1,112.1,0,0,0,36.68-20.73,8,8,0,0,0,2.83-6.07l.15-33.65,29.83-17a8,8,0,0,0,3.89-5.4A106.47,106.47,0,0,0,237.94,107.21Zm-15,34.91-28.57,16.25a8,8,0,0,0-3,3c-.58,1-1.19,2.06-1.81,3.06a7.94,7.94,0,0,0-1.22,4.21l-.15,32.25a95.89,95.89,0,0,1-25.37,14.3L134,199.13a8,8,0,0,0-3.91-1h-.19c-1.21,0-2.43,0-3.64,0a8.1,8.1,0,0,0-4.1,1l-28.84,16.1A96,96,0,0,1,67.88,201l-.11-32.2a8,8,0,0,0-1.22-4.22c-.62-1-1.23-2-1.8-3.06a8.09,8.09,0,0,0-3-3.06l-28.6-16.29a90.49,90.49,0,0,1,0-28.26L61.67,97.63a8,8,0,0,0,3-3c.58-1,1.19-2.06,1.81-3.06a7.94,7.94,0,0,0,1.22-4.21l.15-32.25a95.89,95.89,0,0,1,25.37-14.3L122,56.87a8,8,0,0,0,4.1,1c1.21,0,2.43,0,3.64,0a8,8,0,0,0,4.1-1l28.84-16.1A96,96,0,0,1,188.12,55l.11,32.2a8,8,0,0,0,1.22,4.22c.62,1,1.23,2,1.8,3.06a8.09,8.09,0,0,0,3,3.06l28.6,16.29A90.49,90.49,0,0,1,222.9,142.12Z'],
  'plus': ['~M216,56V200a16,16,0,0,1-16,16H56a16,16,0,0,1-16-16V56A16,16,0,0,1,56,40H200A16,16,0,0,1,216,56Z', 'M224,128a8,8,0,0,1-8,8H136v80a8,8,0,0,1-16,0V136H40a8,8,0,0,1,0-16h80V40a8,8,0,0,1,16,0v80h80A8,8,0,0,1,224,128Z'],
  'vibrate': ['~M176,56V200a16,16,0,0,1-16,16H96a16,16,0,0,1-16-16V56A16,16,0,0,1,96,40h64A16,16,0,0,1,176,56Z', 'M160,32H96A24,24,0,0,0,72,56V200a24,24,0,0,0,24,24h64a24,24,0,0,0,24-24V56A24,24,0,0,0,160,32Zm8,168a8,8,0,0,1-8,8H96a8,8,0,0,1-8-8V56a8,8,0,0,1,8-8h64a8,8,0,0,1,8,8ZM216,88v80a8,8,0,0,1-16,0V88a8,8,0,0,1,16,0Zm32,16v48a8,8,0,0,1-16,0V104a8,8,0,0,1,16,0ZM56,88v80a8,8,0,0,1-16,0V88a8,8,0,0,1,16,0ZM24,104v48a8,8,0,0,1-16,0V104a8,8,0,0,1,16,0Z'],
  'code': ['~M240,128l-48,40H64L16,128,64,88H192Z', 'M69.12,94.15,28.5,128l40.62,33.85a8,8,0,1,1-10.24,12.29l-48-40a8,8,0,0,1,0-12.29l48-40a8,8,0,0,1,10.24,12.3Zm176,27.7-48-40a8,8,0,1,0-10.24,12.3L227.5,128l-40.62,33.85a8,8,0,1,0,10.24,12.29l48-40a8,8,0,0,0,0-12.29ZM162.73,32.48a8,8,0,0,0-10.25,4.79l-64,176a8,8,0,0,0,4.79,10.26A8.14,8.14,0,0,0,96,224a8,8,0,0,0,7.52-5.27l64-176A8,8,0,0,0,162.73,32.48Z'],
  'moon-stars': ['~M210.69,158.18A88,88,0,1,1,97.82,45.31,96.08,96.08,0,0,0,192,160,96.78,96.78,0,0,0,210.69,158.18Z', 'M240,96a8,8,0,0,1-8,8H216v16a8,8,0,0,1-16,0V104H184a8,8,0,0,1,0-16h16V72a8,8,0,0,1,16,0V88h16A8,8,0,0,1,240,96ZM144,56h8v8a8,8,0,0,0,16,0V56h8a8,8,0,0,0,0-16h-8V32a8,8,0,0,0-16,0v8h-8a8,8,0,0,0,0,16Zm72.77,97a8,8,0,0,1,1.43,8A96,96,0,1,1,95.07,37.8a8,8,0,0,1,10.6,9.06A88.07,88.07,0,0,0,209.14,150.33,8,8,0,0,1,216.77,153Zm-19.39,14.88c-1.79.09-3.59.14-5.38.14A104.11,104.11,0,0,1,88,64c0-1.79,0-3.59.14-5.38A80,80,0,1,0,197.38,167.86Z'],
 'battery-charging': ['~M216,80v96a16,16,0,0,1-16,16H32a16,16,0,0,1-16-16V80A16,16,0,0,1,32,64H200A16,16,0,0,1,216,80Z', 'M200,56H32A24,24,0,0,0,8,80v96a24,24,0,0,0,24,24H200a24,24,0,0,0,24-24V80A24,24,0,0,0,200,56Zm8,120a8,8,0,0,1-8,8H32a8,8,0,0,1-8-8V80a8,8,0,0,1,8-8H200a8,8,0,0,1,8,8Zm48-80v64a8,8,0,0,1-16,0V96a8,8,0,0,1,16,0ZM138.81,123.79a8,8,0,0,1,.35,7.79l-16,32a8,8,0,0,1-14.32-7.16L119.06,136H100a8,8,0,0,1-7.16-11.58l16-32a8,8,0,1,1,14.32,7.16L112.94,120H132A8,8,0,0,1,138.81,123.79Z'],
  'coffee': ['~M208,88v48a88,88,0,0,1-51.3,80H83.3A88,88,0,0,1,32,136V88Z', 'M80,56V24a8,8,0,0,1,16,0V56a8,8,0,0,1-16,0Zm40,8a8,8,0,0,0,8-8V24a8,8,0,0,0-16,0V56A8,8,0,0,0,120,64Zm32,0a8,8,0,0,0,8-8V24a8,8,0,0,0-16,0V56A8,8,0,0,0,152,64Zm96,56v8a40,40,0,0,1-37.51,39.91,96.59,96.59,0,0,1-27,40.09H208a8,8,0,0,1,0,16H32a8,8,0,0,1,0-16H56.54A96.3,96.3,0,0,1,24,136V88a8,8,0,0,1,8-8H208A40,40,0,0,1,248,120ZM200,96H40v40a80.27,80.27,0,0,0,45.12,72h69.76A80.27,80.27,0,0,0,200,136Zm32,24a24,24,0,0,0-16-22.62V136a95.78,95.78,0,0,1-1.2,15A24,24,0,0,0,232,128Z'],
  'text-aa': ['~M232,164c0,15.46-14.33,28-32,28s-32-12.54-32-28,14.33-28,32-28S232,148.54,232,164ZM34.82,152h90.36L80,56Z', 'M87.24,52.59a8,8,0,0,0-14.48,0l-64,136a8,8,0,1,0,14.48,6.81L39.9,160h80.2l16.66,35.4a8,8,0,1,0,14.48-6.81ZM47.43,144,80,74.79,112.57,144ZM200,96c-12.76,0-22.73,3.47-29.63,10.32a8,8,0,0,0,11.26,11.36c3.8-3.77,10-5.68,18.37-5.68,13.23,0,24,9,24,20v3.22A42.76,42.76,0,0,0,200,128c-22.06,0-40,16.15-40,36s17.94,36,40,36a42.73,42.73,0,0,0,24-7.25,8,8,0,0,0,16-.75V132C240,112.15,222.06,96,200,96Zm0,88c-13.23,0-24-9-24-20s10.77-20,24-20,24,9,24,20S213.23,184,200,184Z'],
 'moon': ['~M227.89,147.89A96,96,0,1,1,108.11,28.11,96.09,96.09,0,0,0,227.89,147.89Z', 'M233.54,142.23a8,8,0,0,0-8-2,88.08,88.08,0,0,1-109.8-109.8,8,8,0,0,0-10-10,104.84,104.84,0,0,0-52.91,37A104,104,0,0,0,136,224a103.09,103.09,0,0,0,62.52-20.88,104.84,104.84,0,0,0,37-52.91A8,8,0,0,0,233.54,142.23ZM188.9,190.34A88,88,0,0,1,65.66,67.11a89,89,0,0,1,31.4-26A106,106,0,0,0,96,56,104.11,104.11,0,0,0,200,160a106,106,0,0,0,14.92-1.06A89,89,0,0,1,188.9,190.34Z'],
  'drop': ['~M208,144a80,80,0,0,1-160,0c0-72,80-128,80-128S208,72,208,144Z', 'M174,47.75a254.19,254.19,0,0,0-41.45-38.3,8,8,0,0,0-9.18,0A254.19,254.19,0,0,0,82,47.75C54.51,79.32,40,112.6,40,144a88,88,0,0,0,176,0C216,112.6,201.49,79.32,174,47.75ZM128,216a72.08,72.08,0,0,1-72-72c0-57.23,55.47-105,72-118,16.53,13,72,60.75,72,118A72.08,72.08,0,0,1,128,216Zm55.89-62.66a57.6,57.6,0,0,1-46.56,46.55A8.75,8.75,0,0,1,136,200a8,8,0,0,1-1.32-15.89c16.57-2.79,30.63-16.85,33.44-33.45a8,8,0,0,1,15.78,2.68Z'],
  'palette': ['~M224,127.17a96.48,96.48,0,0,1-2.39,22.18A24,24,0,0,1,198.21,168H152a24,24,0,0,0-24,24,24,24,0,0,1-32,22.61C58.73,201.44,32,169.81,32,128a96,96,0,0,1,95-96C179.84,31.47,223.55,74.35,224,127.17Z', 'M200.77,53.89A103.27,103.27,0,0,0,128,24h-1.07A104,104,0,0,0,24,128c0,43,26.58,79.06,69.36,94.17A32,32,0,0,0,136,192a16,16,0,0,1,16-16h46.21a31.81,31.81,0,0,0,31.2-24.88,104.43,104.43,0,0,0,2.59-24A103.28,103.28,0,0,0,200.77,53.89Zm13,93.71A15.89,15.89,0,0,1,198.21,160H152a32,32,0,0,0-32,32,16,16,0,0,1-21.31,15.07C62.49,194.3,40,164,40,128a88,88,0,0,1,87.09-88h.9a88.35,88.35,0,0,1,88,87.25A88.86,88.86,0,0,1,213.81,147.6ZM140,76a12,12,0,1,1-12-12A12,12,0,0,1,140,76ZM96,100A12,12,0,1,1,84,88,12,12,0,0,1,96,100Zm0,56a12,12,0,1,1-12-12A12,12,0,0,1,96,156Zm88-56a12,12,0,1,1-12-12A12,12,0,0,1,184,100Z'],
  'image': ['~M224,56V178.06l-39.72-39.72a8,8,0,0,0-11.31,0L147.31,164,97.66,114.34a8,8,0,0,0-11.32,0L32,168.69V56a8,8,0,0,1,8-8H216A8,8,0,0,1,224,56Z', 'M216,40H40A16,16,0,0,0,24,56V200a16,16,0,0,0,16,16H216a16,16,0,0,0,16-16V56A16,16,0,0,0,216,40Zm0,16V158.75l-26.07-26.06a16,16,0,0,0-22.63,0l-20,20-44-44a16,16,0,0,0-22.62,0L40,149.37V56ZM40,172l52-52,80,80H40Zm176,28H194.63l-36-36,20-20L216,181.38V200ZM144,100a12,12,0,1,1,12,12A12,12,0,0,1,144,100Z'],
  'bell': ['~M208,192H48a8,8,0,0,1-6.88-12C47.71,168.6,56,139.81,56,104a72,72,0,0,1,144,0c0,35.82,8.3,64.6,14.9,76A8,8,0,0,1,208,192Z', 'M221.8,175.94C216.25,166.38,208,139.33,208,104a80,80,0,1,0-160,0c0,35.34-8.26,62.38-13.81,71.94A16,16,0,0,0,48,200H88.81a40,40,0,0,0,78.38,0H208a16,16,0,0,0,13.8-24.06ZM128,216a24,24,0,0,1-22.62-16h45.24A24,24,0,0,1,128,216ZM48,184c7.7-13.24,16-43.92,16-80a64,64,0,1,1,128,0c0,36.05,8.28,66.73,16,80Z'],
  'lightning': ['~M96,240l16-80L48,136,160,16,144,96l64,24Z', 'M215.79,118.17a8,8,0,0,0-5-5.66L153.18,90.9l14.66-73.33a8,8,0,0,0-13.69-7l-112,120a8,8,0,0,0,3,13l57.63,21.61L88.16,238.43a8,8,0,0,0,13.69,7l112-120A8,8,0,0,0,215.79,118.17ZM109.37,214l10.47-52.38a8,8,0,0,0-5-9.06L62,132.71l84.62-90.66L136.16,94.43a8,8,0,0,0,5,9.06l52.8,19.8Z'],
  'stack': ['~M224,80l-96,56L32,80l96-56Z', 'M230.91,172A8,8,0,0,1,228,182.91l-96,56a8,8,0,0,1-8.06,0l-96-56A8,8,0,0,1,36,169.09l92,53.65,92-53.65A8,8,0,0,1,230.91,172ZM220,121.09l-92,53.65L36,121.09A8,8,0,0,0,28,134.91l96,56a8,8,0,0,0,8.06,0l96-56A8,8,0,1,0,220,121.09ZM24,80a8,8,0,0,1,4-6.91l96-56a8,8,0,0,1,8.06,0l96,56a8,8,0,0,1,0,13.82l-96,56a8,8,0,0,1-8.06,0l-96-56A8,8,0,0,1,24,80Zm23.88,0L128,126.74,208.12,80,128,33.26Z'],
  'chat-circle-dots': ['~M224,128A96,96,0,0,1,79.93,211.11h0L42.54,223.58a8,8,0,0,1-10.12-10.12l12.47-37.39h0A96,96,0,1,1,224,128Z', 'M128,24A104,104,0,0,0,36.18,176.88L24.83,210.93a16,16,0,0,0,20.24,20.24l34.05-11.35A104,104,0,1,0,128,24Zm0,192a87.87,87.87,0,0,1-44.06-11.81,8,8,0,0,0-4-1.08,7.85,7.85,0,0,0-2.53.42L40,216,52.47,178.6a8,8,0,0,0-.66-6.54A88,88,0,1,1,128,216Zm12-88a12,12,0,1,1-12-12A12,12,0,0,1,140,128Zm-44,0a12,12,0,1,1-12-12A12,12,0,0,1,96,128Zm88,0a12,12,0,1,1-12-12A12,12,0,0,1,184,128Z'],
  'plugs-connected': ['~M185,127,127,185a24,24,0,0,1-33.94,0L71,162.91A24,24,0,0,1,71,129L129,71a24,24,0,0,1,33.94,0L185,93.09A24,24,0,0,1,185,127Z', 'M237.66,18.34a8,8,0,0,0-11.32,0l-52.4,52.41-5.37-5.38a32.05,32.05,0,0,0-45.26,0L100,88.69l-6.34-6.35A8,8,0,0,0,82.34,93.66L88.69,100,65.37,123.31a32,32,0,0,0,0,45.26l5.38,5.37-52.41,52.4a8,8,0,0,0,11.32,11.32l52.4-52.41,5.37,5.38a32.06,32.06,0,0,0,45.26,0L156,167.31l6.34,6.35a8,8,0,0,0,11.32-11.32L167.31,156l23.32-23.31a32,32,0,0,0,0-45.26l-5.38-5.37,52.41-52.4A8,8,0,0,0,237.66,18.34Zm-116.29,161a16,16,0,0,1-22.62,0L76.69,157.25a16,16,0,0,1,0-22.62L100,111.31,144.69,156Zm57.94-57.94h0L156,144.69,111.31,100l23.32-23.31a16,16,0,0,1,22.62,0l22.06,22a16,16,0,0,1,0,22.63ZM88.57,35A8,8,0,0,1,103.43,29l8,20A8,8,0,0,1,96.57,55ZM24.57,93A8,8,0,0,1,35,88.57l20,8A8,8,0,0,1,49,111.43l-20-8A8,8,0,0,1,24.57,93ZM231.43,163a8,8,0,0,1-10.4,4.46l-20-8A8,8,0,1,1,207,144.57l20,8A8,8,0,0,1,231.43,163Zm-64,58.06A8,8,0,0,1,152.57,227l-8-20A8,8,0,0,1,159.43,201Z'],
  'arrow-clockwise': ['M244,56v48a12,12,0,0,1-12,12H184a12,12,0,1,1,0-24H201.1l-19-17.38c-.13-.12-.26-.24-.38-.37A76,76,0,1,0,127,204h1a75.53,75.53,0,0,0,52.15-20.72,12,12,0,0,1,16.49,17.45A99.45,99.45,0,0,1,128,228h-1.37A100,100,0,1,1,198.51,57.06L220,76.72V56a12,12,0,0,1,24,0Z'],
  'caret-left': ['M168.49,199.51a12,12,0,0,1-17,17l-80-80a12,12,0,0,1,0-17l80-80a12,12,0,0,1,17,17L97,128Z'],
  'caret-right': ['M184.49,136.49l-80,80a12,12,0,0,1-17-17L159,128,87.51,56.49a12,12,0,1,1,17-17l80,80A12,12,0,0,1,184.49,136.49Z'],
  'x': ['M208.49,191.51a12,12,0,0,1-17,17L128,145,64.49,208.49a12,12,0,0,1-17-17L111,128,47.51,64.49a12,12,0,0,1,17-17L128,111l63.51-63.52a12,12,0,0,1,17,17L145,128Z'] }
function ph(name) {
  const ns = 'http://www.w3.org/2000/svg', s = document.createElementNS(ns, 'svg'); s.setAttribute('viewBox', '0 0 256 256'); s.setAttribute('class', 'ph'); s.setAttribute('aria-hidden', 'true')
  for (const d of PH[name]) { const p = document.createElementNS(ns, 'path'); p.setAttribute('d', d.replace('~', '')); if (d[0] === '~') p.setAttribute('class', 'soft'); s.append(p) }
  return s
}
// A thick slider with a few steps: it follows the finger and settles on the nearest step.
function thick(t, steps, get, set, cls = '', pic) {
  const n = steps.length, fill = el('i'), word = el('b'), b = el('div', { className: 'hs ' + cls, tabIndex: 0 }, fill, pic ? ph(pic) : null, el('span', { textContent: t }), word); let i = steps.findIndex(s => s[0] === get()), from = null
  const say = k => { const w = steps[k]?.[1] || 'Default'; word.textContent = w; b.setAttribute('aria-valuenow', k + 1); b.setAttribute('aria-valuetext', w) }, at = p => { fill.style.setProperty('--p', p); b.classList.toggle('end', p > .995) }, draw = () => { at(i / (n - 1)); say(i) }
  for (const [k, v] of [['role', 'slider'], ['aria-label', t], ['aria-valuemin', 0], ['aria-valuemax', n]]) b.setAttribute(k, v)
  const notch = ratchet(), near = p => Math.max(0, Math.min(n - 1, Math.round(p * (n - 1)))), pos = e => { const q = b.getBoundingClientRect(); return (e.clientX - q.left) / q.width }
  b.onpointerdown = e => { b.setPointerCapture(e.pointerId); from = { x: e.clientX, p: i / (n - 1), k: i }; notch(null); b.classList.add('drag') }
  b.onpointermove = e => { if (!from) return; if (Math.abs(e.clientX - from.x) > 6) from.moved = true; if (!from.moved) return; const p = Math.max(0, Math.min(1, from.p + (e.clientX - from.x) / b.getBoundingClientRect().width)), k = near(p); at(p); if (k !== from.k) { from.k = k; buzz(SNAP); say(k) } notch(p) }
  b.onpointerup = e => { if (!from) return; const moved = from.moved, k = from.moved ? from.k : near(pos(e)), was = i; from = null; b.classList.remove('drag'); i = k; draw(); if (i !== was) { if (!moved) buzz(SNAP); set(steps[i][0]) } }
  b.onpointercancel = () => { from = null; b.classList.remove('drag'); draw() }
  b.onkeydown = e => { const d = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[e.key]; if (!d) return; e.preventDefault(); const k = Math.max(0, Math.min(n - 1, i + d)); if (k !== i) { i = k; draw(); set(steps[i][0]) } }
  draw(); return b
}
function flipTile(t, pic, cls, on, f) { const b = el('button', { className: 'bt sw1 ' + cls, onclick: () => { f(b.getAttribute('aria-checked') !== 'true') } }, ph(pic), el('b', { textContent: t })); b.title = { Saver: 'Battery saver', Awake: 'Stay awake', Black: 'Pure black' }[t] || t; b.setAttribute('aria-label', b.title); b.setAttribute('role', 'switch'); b.setAttribute('aria-checked', on); return b }
// The corner tile: it shows your background, bends around the round Dark button, and the colours lie in two arcs around that. Worked out from its size.
function cornerTile(dark) {
  const cur = LOOK.palette().key, light = !dark, shape = el('i', { className: 'shape' }), bg = part('bg', LOOK.BG), shot = isGlass() && ['image', 'color', 'glows'].includes(bg.kind)
  if (!shot) {} else if (bg.kind === 'image') shape.style.backgroundImage = document.querySelector('#bg .img')?.style.backgroundImage || ''
  else if (bg.kind === 'color') shape.style.background = bg.color
  else if (bg.kind === 'glows') shape.style.background = bg.glows.map((g, i) => `radial-gradient(circle at ${[10, 95, 55][i % 3]}% ${[5, 35, 105][i % 3]}%,${g},transparent 65%)`).join(',') + ',#101014'
  const cols = Object.entries(LOOK.COLOURS).map(([k, [n, l, d]]) => { const b = el('button', { className: 'orb', title: n, onclick: () => colourIn(k) }), i = el('i'); i.style.background = k === 'graphite' && light ? l : d; b.hex = { clay: '#ff9db0', graphite: '#ffa6bf' }[k] || d; if (k === 'clay' || k === 'graphite') b.classList.add('plain'); b.append(i); b.setAttribute('aria-label', n); b.setAttribute('aria-pressed', k === cur); return b })
  const styles = el('div', { className: 'styles' }, ...DESIGNS.map(([v, n]) => { const on = store.get('style', 'claude') === v, b = el('button', { textContent: n, onclick: () => { if (!on) design(v) } }); b.setAttribute('aria-pressed', on); return b })); styles.setAttribute('role', 'group'); styles.setAttribute('aria-label', 'Design')
  // Glass and ChatGPT are always dark, so there the round button is for pure black.
  const only = store.get('style', 'claude') !== 'claude', lit = only ? store.get('oled', false) : dark
  const moon = el('button', { className: 'moon', onclick: () => only ? look('oled', !lit, true) : look('theme', dark ? 'light' : 'dark', true) }, ph('moon'), el('b', { textContent: only ? 'Black' : 'Dark' })); moon.setAttribute('role', 'switch'); moon.setAttribute('aria-checked', lit); holds(moon, 'themes')
  const box = el('div', { className: 'corner' + (shot ? ' shot' : '') }, shape, el('button', { className: 'bgb', title: 'Background', ariaLabel: 'Background', onclick: () => goPage('background', 1) }, ph('image'), el('span', { textContent: 'Background' })), el('button', { className: 'ch', onclick: () => goPage('themes', 1) }, el('b', { textContent: 'Look' }), el('small', { className: LOOK.palette().shade ? 'mine' : '', textContent: LOOK.palette().name })), styles, ...cols, moon)
  let geo; const lay = () => {
    const W = box.offsetWidth, H = box.offsetHeight; if (!W || !H) return
    const k = Math.min(H / 296, W / 350), rad = 72 * k, x = W - rad, y = H - rad, R = rad + 10, c = 28, e = 20 * k
    shape.style.clipPath = `path("M${c} 0H${W - c}A${c} ${c} 0 0 1 ${W} ${c}V${y - R - e}A${e} ${e} 0 0 1 ${W - e} ${y - R}H${x}A${R} ${R} 0 0 0 ${x - R} ${y}V${H - e}A${e} ${e} 0 0 1 ${x - R - e} ${H}H${c}A${c} ${c} 0 0 1 0 ${H - c}V${c}A${c} ${c} 0 0 1 ${c} 0Z")`
    geo = { x, y, k, r0: R + 2 * k, r1: R + 94 * k, z: () => box.getBoundingClientRect().width / W }
    moon.style.width = moon.style.height = rad * 2 + 'px'; box.style.setProperty('--k', k)
    // Two arcs around the round button. The outer dots stand between the inner ones, all the same step apart.
    const step = 128 / 5; cols.forEach((b, i) => { const inner = i % 2, t = (161 + step * i / 2) * Math.PI / 180, d = R + (inner ? 27 : 67) * k; b.style.left = x + d * Math.cos(t) + 'px'; b.style.top = y + d * Math.sin(t) + 'px' })
  }
  new ResizeObserver(lay).observe(box); shadeBand(box, cols, () => geo, lay); return box
}
// Mixing in OKLab, where halfway between two colours looks halfway. The mix keeps most of their strength, so it does not turn grey.
const toLab = c => { const [r, g, b] = [1, 3, 5].map(i => { const v = parseInt(c.slice(i, i + 2), 16) / 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4 }), l = Math.cbrt(.4122 * r + .5363 * g + .0515 * b), m = Math.cbrt(.2119 * r + .6807 * g + .1074 * b), s = Math.cbrt(.0883 * r + .2817 * g + .6300 * b); return [.2105 * l + .7936 * m - .0041 * s, 1.9780 * l - 2.4286 * m + .4506 * s, .0259 * l + .7828 * m - .8087 * s] }
const toRgb = ([L, a, b]) => { const l = (L + .3963 * a + .2158 * b) ** 3, m = (L - .1056 * a - .0639 * b) ** 3, s = (L - .0895 * a - 1.2915 * b) ** 3; return [4.0767 * l - 3.3077 * m + .2310 * s, -1.2684 * l + 2.6098 * m - .3413 * s, -.0042 * l - .7034 * m + 1.7076 * s].map(v => { v = Math.max(0, Math.min(1, v)); return Math.round(255 * (v <= .0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - .055)) }) }
// The colours of the band. The dots lie along it at equal steps; lightness, strength and hue run through them as soft curves, so there is no seam and never a grey.
// The result gives the colour at u (0 to 1 along the band) and v (-1 at the button, 1 at the outer edge): deeper inwards, paler outwards.
function bandTones(hexes) {
  let h = 0; const P = hexes.map((x, i) => { const [L, p, q] = toLab(x), g = Math.atan2(q, p) * 180 / Math.PI; h = i ? h + ((g - h) % 360 + 540) % 360 - 180 : g; return [L, Math.hypot(p, q), h] }), N = P.length - 1
  const line = Array.from({ length: 129 }, (_, k) => { const x = k / 128 * N, o = [0, 0, 0]; let W = 0
    for (let j = -12; j <= 12; j++) { const y = Math.max(0, Math.min(N, x + j / 10)), i = Math.min(N - 1, Math.floor(y)), f = y - i, w = Math.exp(-((j / 10 / .5) ** 2) / 2); W += w; for (let c = 0; c < 3; c++) o[c] += w * (P[i][c] + (P[i + 1][c] - P[i][c]) * f) }
    return o.map(n => n / W) })
  return (u, v) => { const x = u * 128, i = Math.min(127, Math.floor(x)), f = x - i; let [L, C, H] = line[i].map((n, c) => n + (line[i + 1][c] - n) * f); const q = v * v
    if (v < 0) { L -= .17 * q; C *= 1 + .15 * q } else { L += (.965 - L) * .6 * q; C *= 1 - .45 * q }
    H *= Math.PI / 180; return toRgb([L, C * Math.cos(H), C * Math.sin(H)]) }
}
// The dots as drops of liquid. m = 0: the dots as they are. As m grows they swell, reach for each other and run together, until at 1 they fill the band.
// What does not change from frame to frame is worked out once, before the first one.
let poured = null       // the last one: the tile is made anew with every redraw, mostly at the same size and in the same colours
function liquid(W, H, g, dots, own, tone, along) {
  const S = 1.5, w = Math.ceil(W / S), h = Math.ceil(H / S), im = new ImageData(w, h), out = im.data, n = dots.length, K = 5, mid = (g.r0 + g.r1) / 2, half = (g.r1 - g.r0) / 2
  const flat = new Float32Array(257 * 3); for (let i = 0; i < 257; i++) flat.set(tone(i / 256, 0), i * 3)
  const U = 97, V = 17, grid = new Float32Array(U * V * 3); for (let v = 0; v < V; v++) for (let u = 0; u < U; u++) grid.set(tone(u / (U - 1), v / (V - 1) * 2 - 1), (v * U + u) * 3)
  const at = dots.map(([x, y]) => along(x - g.x, y - g.y)), rest = own.map((c, i) => { const k = Math.round(at[i] * 256) * 3; return [c[0] - flat[k], c[1] - flat[k + 1], c[2] - flat[k + 2]] })
  const px = [], ring = [], ang = [], full = [], near = [], dist = []; const bi = new Int32Array(K), bd = new Float64Array(K); let reach = 0; const kEnd = 20 * g.k
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const x = (i + .5) * S, y = (j + .5) * S, dx = x - g.x, dy = y - g.y, d = Math.hypot(dx, dy), e = Math.abs(d - mid) - half; if (e > S) continue
    const a = along(dx, dy), v = Math.max(-1, Math.min(1, (d - mid) / half)), gx = a * (U - 1), gy = (v + 1) / 2 * (V - 1), ix = Math.min(U - 2, gx | 0), iy = Math.min(V - 2, gy | 0), fx = gx - ix, fy = gy - iy, o = (iy * U + ix) * 3
    px.push((j * w + i) * 4); ring.push(e); ang.push(a); for (let c = 0; c < 3; c++) full.push((grid[o + c] * (1 - fx) + grid[o + 3 + c] * fx) * (1 - fy) + (grid[o + U * 3 + c] * (1 - fx) + grid[o + U * 3 + 3 + c] * fx) * fy)
    bd.fill(1e9); for (let z = 0; z < n; z++) { const p = x - dots[z][0], q = y - dots[z][1], s = p * p + q * q; let c = K; while (c && bd[c - 1] > s) { c--; if (c < K - 1) { bd[c + 1] = bd[c]; bi[c + 1] = bi[c] } } if (c < K) { bd[c] = s; bi[c] = z } }
    let sum = 0; for (let z = 0; z < K; z++) { const s = Math.sqrt(bd[z]); near.push(bi[z]); dist.push(s); sum += Math.exp(-s / kEnd) } reach = Math.max(reach, -kEnd * Math.log(sum))
  }
  const N = px.length, Px = Int32Array.from(px), Ring = Float32Array.from(ring), Ang = Float32Array.from(ang), Full = Float32Array.from(full), Near = Uint8Array.from(near), Dist = Float32Array.from(dist), r0 = 14 * g.k, big = new Float32Array(n)
  return (band, m, held = -1) => {
    if (band.width !== w || band.height !== h) { band.width = w; band.height = h }
    const soft = (a, b) => { const x = Math.max(0, Math.min(1, (m - a) / (b - a))); return x * x * (3 - 2 * x) }
    // k: how far the drops reach for each other. kc: how far their colours run into each other. grow: their size. t: from the colours of the drops to those of the band.
    const k = .8 + (kEnd - .8) * soft(0, .5), kc = 1 / (1 + 22 * g.k * soft(.08, .6)), most = 16 * g.k, grow = r0 - k * .42 * (1 - soft(.45, 1)) + most * soft(0, .8) + (reach + S - r0 - most) * soft(.55, 1), t = soft(.2, .95), left = 1 - t; for (let i = 0; i < n; i++) big[i] = i === held ? grow - r0 * .15 * Math.max(0, 1 - m * 8) : grow
    for (let p = 0, q = 0; p < N; p++, q += K) {
      let sum = 0, W = 0, a = 0, x0 = 0, x1 = 0, x2 = 0; const first = Dist[q] - big[Near[q]], o = Px[p]
      for (let z = 0; z < K; z++) { const i = Near[q + z], s = first - Dist[q + z] + big[i], e = Math.exp(s * kc), c = rest[i]; sum += Math.exp(s / k); W += e; a += e * at[i]; x0 += e * c[0]; x1 += e * c[1]; x2 += e * c[2] }
      const edge = Math.max(first - k * Math.log(sum), Ring[p]) / S, al = edge < -.5 ? 1 : edge > .5 ? 0 : .5 - edge; if (!al) { out[o + 3] = 0; continue }
      const u = a / W * left + Ang[p] * t, f = u * 256, i = Math.min(255, f | 0), y = f - i, b = i * 3, A = Ang[p] * 256, I = Math.min(255, A | 0), Y = A - I, B = I * 3, l = left / W
      out[o] = flat[b] + (flat[b + 3] - flat[b]) * y + (Full[p * 3] - flat[B] - (flat[B + 3] - flat[B]) * Y) * t + x0 * l
      out[o + 1] = flat[b + 1] + (flat[b + 4] - flat[b + 1]) * y + (Full[p * 3 + 1] - flat[B + 1] - (flat[B + 4] - flat[B + 1]) * Y) * t + x1 * l
      out[o + 2] = flat[b + 2] + (flat[b + 5] - flat[b + 2]) * y + (Full[p * 3 + 2] - flat[B + 2] - (flat[B + 5] - flat[B + 2]) * Y) * t + x2 * l
      out[o + 3] = al * 255
    }
    band.getContext('2d').putImageData(im, 0, 0)
  }
}
// Hold a colour and the dots melt into each other: every dot keeps its place and its colour, and the space between them fills with their mix.
// Clay and Graphite are not in a rainbow: the band ends in rose there, so red and pink meet as on a colour circle.
function shadeBand(box, cols, geo, lay) {
  const band = el('canvas', { className: 'band' }), knob = el('i', { className: 'knob' }), name = box.querySelector('.ch small'), moon = box.querySelector('.moon'); box.querySelector('.shape').after(band); box.append(knob)
  let t = 0, held = false, drag = null, pick = '', raf = 0, at = [0, 0], was = '', tone = null, draw = null, m = 0, run = 0, first = -1
  const along = (dx, dy) => { const g = (Math.atan2(dy, dx) * 180 / Math.PI + 360) % 360; return Math.max(0, Math.min(1, ((g < 45 ? g + 360 : g) - 161) / 128)) }
  const ready = () => {
    if (draw) return; const g = geo(), W = box.offsetWidth, H = box.offsetHeight, own = cols.map(b => b.firstChild.style.backgroundColor), key = [W, H, ...own].join(); band.style.clipPath = box.querySelector('.shape').style.clipPath
    if (poured?.key !== key) { const t = bandTones(cols.map(b => b.hex)); poured = { key, tone: t, draw: liquid(W, H, g, cols.map(b => [parseFloat(b.style.left), parseFloat(b.style.top)]), own.map(c => c.match(/[\d.]+/g).slice(0, 3).map(Number)), t, along) } }
    const mine = poured; tone = mine.tone; draw = (m, held) => mine.draw(band, m, held)
  }
  const idle = window.requestIdleCallback || (f => setTimeout(f, 1))
  setTimeout(() => idle(() => { if (box.isConnected && box.offsetWidth && geo()) ready() }), 450)
  // Run the liquid to 1 (the band) or back to 0 (the dots), from wherever it is now.
  const melt = to => {
    cancelAnimationFrame(run); const from = m, long = still() ? 0 : (to ? 420 : 360) * Math.abs(to - from); let t0 = 0
    const step = now => { t0 ||= now; const p = long ? Math.min(1, (now - t0) / long) : 1; m = from + (to - from) * (.5 - Math.cos(p * Math.PI) / 2); draw(m, to ? first : -1); if (p < 1) run = requestAnimationFrame(step); else if (!to) box.classList.remove('melt') }
    if (long) run = requestAnimationFrame(step); else step(1)
  }
  const open = () => { ready(); draw(m, first); was = name.textContent; name.textContent = 'Slide to mix'; box.classList.add('melt', 'picking'); melt(1) }
  const gather = () => { box.classList.remove('picking', 'live'); melt(0) }
  // The tile that takes this one's place starts as the full band too, and its dots form out of it while the page takes the picked colour.
  box.reform = old => { lay(); if (!geo()) return; ready(); m = 1; draw(1); knob.style.transform = old.knob[0]; knob.style.background = old.knob[1]; box.classList.add('now', 'melt', 'picking', 'live'); requestAnimationFrame(() => requestAnimationFrame(() => { box.classList.remove('now'); gather() })) }
  const shut = () => { clearTimeout(t); drag = null; name.textContent = was; moon.style.background = moon.style.color = ''; gather() }
  const move = e => {
    const { x, y, r0, r1, z } = geo(), b = box.getBoundingClientRect(), k = z(), px = (e.clientX - b.left) / k, py = (e.clientY - b.top) / k
    const a = along(px - x, py - y), far = Math.max(0, Math.min(1, (Math.hypot(px - x, py - y) - r0) / (r1 - r0)))
    const A = (161 + a * 128) * Math.PI / 180, d = r0 + 8 + far * (r1 - r0 - 16), kx = x + d * Math.cos(A), ky = y + d * Math.sin(A)
    pick = '#' + tone(a, (d - r0) / (r1 - r0) * 2 - 1).map(v => v.toString(16).padStart(2, '0')).join('')
    // Only these two are painted anew while you slide. The rest of the page takes the colour when you let go.
    at = [kx, ky]; raf ||= requestAnimationFrame(() => { raf = 0; if (!box.classList.contains('live')) return; knob.style.transform = `translate(${at[0]}px,${at[1]}px)`; knob.style.background = moon.style.background = pick; moon.style.color = LOOK.onIt(pick) })
  }
  const down = e => { drag = { x: e.clientX, y: e.clientY, on: false }; try { box.setPointerCapture(e.pointerId) } catch {} }
  const start = e => { held = true; buzz(30); open(); down(e) }
  for (const b of cols) {
    b.addEventListener('pointerdown', e => { if (e.button || box.classList.contains('picking')) return; held = false; clearTimeout(t); first = cols.indexOf(b); setTimeout(() => { if (b.at) ready() }, 60); const at = { x: e.clientX, y: e.clientY }; b.at = at; t = setTimeout(() => start(e), 280) })
    b.addEventListener('pointermove', e => { if (b.at && Math.hypot(e.clientX - b.at.x, e.clientY - b.at.y) > 12) clearTimeout(t) })
    for (const n of ['pointerup', 'pointercancel']) b.addEventListener(n, () => { clearTimeout(t); b.at = null })
  }
  // Android calls for its long-press menu a moment after the dots melt, which would end the touch.
  box.addEventListener('contextmenu', e => e.preventDefault()); box.addEventListener('pointerdown', () => { held = false }, true)
  // The release after a hold is not a tap on whatever lies under the finger.
  box.addEventListener('click', e => { if (held) { held = false; e.preventDefault(); e.stopPropagation() } }, true)
  box.addEventListener('pointermove', e => { if (!drag) return; if (!drag.on) { if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 8) return; drag.on = true; box.classList.add('live') } move(e) })
  box.addEventListener('pointerup', () => {
    if (!drag) return; if (!drag.on) return shut()       // held without sliding: nothing changes
    drag = null; const c = { ...store.get('colors', {}) }; delete c.accent; store.set('colors', c); knob.style.transform = `translate(${at[0]}px,${at[1]}px)`; box.knob = [knob.style.transform, pick]; box.classList.add('done'); buzz(SNAP); look('shade', pick, true)
  })
  box.addEventListener('pointercancel', () => { if (drag) shut() })
}
// The plan limit that is closest to full.
function usageTile() {
  const l = [...(store.get('usage', null)?.limits || [])].sort((a, b) => b.percent - a.percent)[0], p = Math.round(l?.percent || 0), ring = el('span', { className: 'ring' }, el('b', { textContent: l ? p + '%' : '–' })); ring.style.setProperty('--u', p)
  return el('button', { className: 'bt t-use' + (p >= 80 ? ' high' : ''), onclick: () => { close(); usageSheet() } }, ring, el('span', { className: 'bw' }, el('b', { textContent: 'Usage' }), el('small', { textContent: !l ? 'Not read yet' : l.resets ? 'Resets ' + clock(l.resets).split(',')[0] : l.name })))
}
// Two buttons of your own. A slot holds an action of the menu { a }, a command { c }, a switch { w } or a message { m, n, s }.
const ICON = {'Add photos or files': 'paperclip', 'Mention a file': 'at', 'Browse files': 'folder', 'New chat': 'note-pencil', 'Rewind': 'clock-counter-clockwise', 'Copy this chat': 'copy', 'Side question': 'question', 'Find in this chat': 'magnifying-glass', 'Files changed': 'git-diff', 'Bookmarks': 'bookmark-simple', 'Tasks and agents': 'list-checks', 'Copy last reply': 'clipboard-text', 'Export': 'export', 'Model and effort': 'cpu', 'Permissions': 'shield-check', 'Output style': 'pen-nib', 'Context': 'gauge', 'Compact': 'arrows-in', 'Stats': 'chart-bar', 'MCP servers': 'plugs-connected', 'Continue in VS Code': 'code', 'Instructions and memory': 'notebook', 'Permission rules and hooks': 'lock-key', 'Settings': 'gear-six', 'Notifications': 'bell'}
const SWITCH = { 'Notifications': ['bell', pushOn, v => canPush ? setPush(v) : settings('alerts')], 'Pure black': ['moon-stars', () => store.get('oled', false), v => look('oled', v, true)] }
const slots = () => { const l = store.get('slots', []); return [l[0] || null, l[1] || null, l[2] || null] }
const setSlot = (i, v) => { const l = slots(); l[i] = v; store.set('slots', l) }
const slotName = s => s.a || s.w || (s.c ? '/' + s.c : s.m)
let slot = 0
const leave = f => { close(); f() }
function runSlot(s) {
  if (s.w) return SWITCH[s.w]?.[2](!SWITCH[s.w][1]())
  if (s.a) { const a = actions().find(x => x[1] === s.a); return !a ? toast('This action is not there any more') : a[4] ? leave(a[3]) : toast('Open a chat first') }
  leave(() => {
    if (s.c) return put(`/${s.c} ` + T.value.replace(/^\/\S*\s*/, ''))
    if (!s.s) return put(T.value.trim() ? T.value.trimEnd() + '\n' + s.m : s.m)
    if (T.value.trim() || pics.length || files.length) return toast('Send or clear your message first')
    if (pending || !up) return toast('Not ready yet. Try again in a moment')
    buzz(16); go({ t: 'send', id, cwd, text: s.m, mode, model, effort, fast, think, images: [] })
  })
}
function slotButton(i) {
  const s = slots()[i], edit = () => { slot = i; goPage('action', 1) }; let t = 0, held = false
  const b = el('button', { className: 'cir own' + (s ? '' : ' none') }, !s ? ph('plus') : s.m ? el('b', { textContent: s.n || [...s.m][0].toUpperCase() }) : ph(s.w ? SWITCH[s.w]?.[0] || 'code' : ICON[s.a] || 'code'))
  b.setAttribute('aria-label', s ? slotName(s) + '. Hold to change' : 'Add a button of your own'); b.title = s ? slotName(s) : 'Add a button'
  if (s?.w) { b.classList.add('sw1'); b.setAttribute('role', 'switch'); b.setAttribute('aria-checked', !!SWITCH[s.w]?.[1]()) }
  const hold = () => { if (held) return; held = true; clearTimeout(t); buzz(22); edit() }
  b.onpointerdown = () => { held = false; if (s) t = setTimeout(hold, 480) }; b.onpointerup = b.onpointercancel = b.onpointerleave = () => clearTimeout(t)
  b.oncontextmenu = e => { e.preventDefault(); if (s) hold() }
  b.onclick = () => { if (held) { held = false; return } s ? runSlot(s) : edit() }
  return b
}
function actionPage() {
  const s = slots()[slot], save = v => { setSlot(slot, v); goPage('quick', -1) }
  const row = (pic, t, d, v, on) => { const b = el('button', { className: 'arow', onclick: () => save(v) }, ph(pic), el('span', {}, t, d ? el('small', { textContent: d }) : null)); b.setAttribute('aria-pressed', !!on); return b }
  const msg = el('textarea', { rows: 3, placeholder: 'For example: run the tests and fix what fails', value: s?.m || '' }), name = el('input', { type: 'text', maxLength: 5, placeholder: 'Test or 🧪', value: s?.n || '' }); msg.setAttribute('aria-label', 'Message'); name.setAttribute('aria-label', 'Name on the button')
  let now = s?.m ? !!s.s : true; const keep = btn('pri', 'Save message', () => save({ m: msg.value.trim(), n: name.value.trim(), s: now })); msg.oninput = () => { keep.disabled = !msg.value.trim() }; msg.oninput()
  const inp = el('input', { type: 'search', placeholder: 'Search actions and commands', autocomplete: 'off' }), box = el('div'); inp.setAttribute('aria-label', 'Search actions and commands')
  const draw = () => {
    const f = inp.value.trim().toLowerCase().replace(/^\//, ''), has = (...w) => !f || w.join(' ').toLowerCase().includes(f), kids = [], put = (h, l) => { if (l.length) kids.push(h3(h), card(...l)) }
    put('Switches', Object.entries(SWITCH).filter(([k]) => has(k)).map(([k, [pic]]) => row(pic, k, '', { w: k }, s?.w === k)))
    const A = actions().filter(a => a[1] !== 'Settings' && a[1] !== 'Notifications' && has(a[1], a[2])); for (const g of new Set(A.map(a => a[0]))) put(g, A.filter(a => a[0] === g).map(a => row(ICON[a[1]] || 'code', a[1], a[1] === 'Model and effort' ? '' : a[1] === 'Permissions' ? '' : a[2], { a: a[1] }, s?.a === a[1])))
    put('Commands', commands.filter(c => has(c.name, c.description)).map(c => row('code', '/' + c.name, c.description, { c: c.name }, s?.c === c.name)))
    box.replaceChildren(...(kids.length ? kids : [el('p', { className: 'hint', textContent: 'Nothing found' })]))
  }
  inp.oninput = draw; draw(); if (!commands.length) probe().then(() => { if (box.isConnected) draw() })
  return [s ? card(line(slotName(s).slice(0, 80), 'On this button now', btn('mini', 'Remove', () => save(null)))) : el('p', { className: 'hint', textContent: 'Pick what the button does. Hold it later to change or remove it.' }),
    h3('Your own message'), card(el('div', { className: 'amsg' }, msg, el('label', {}, el('span', { textContent: 'Name on the button' }), name), flip('Send right away', 'Off: it only goes into the message bar', () => now, v => { now = v }), keep)),
    el('div', { className: 'find afind' }, inp), box]
}
// Hold a tile to open the settings behind it; a tap still does what it did. at: the heading to start from.
function holds(b, page, at) {
  if (!b) return b
  let t = 0, from = null, held = false
  const off = () => { clearTimeout(t); from = null }
  b.addEventListener('pointerdown', e => {
    if (e.button) return; held = false; from = { x: e.clientX, y: e.clientY }; clearTimeout(t)
    t = setTimeout(() => {
      held = true; buzz(30)
      // The finger is still down: the release must not press whatever the new page puts under it.
      const eat = v => { v.preventDefault(); v.stopPropagation() }, done = () => setTimeout(() => removeEventListener('click', eat, true), 60)
      addEventListener('click', eat, true); addEventListener('pointerup', done, { once: true, capture: true }); addEventListener('pointercancel', done, { once: true, capture: true })
      goPage(page, 1)
      const pane = $('setin').querySelector('.pane'), h = at && [...pane.querySelectorAll('h3')].find(x => x.textContent === at); if (h) pane.scrollTop += h.getBoundingClientRect().top - pane.getBoundingClientRect().top - 4
    }, 420)
  })
  b.addEventListener('pointermove', e => { if (from && Math.hypot(e.clientX - from.x, e.clientY - from.y) > 10) off() })
  for (const n of ['pointerup', 'pointercancel', 'pointerleave']) b.addEventListener(n, off)
  b.addEventListener('contextmenu', e => e.preventDefault()); b.classList.add('holds')
  return b
}
function ccPage() {
  const dark = document.documentElement.dataset.theme !== 'light', small = (pic, n, f) => el('button', { onclick: f }, ph(pic), el('span', { textContent: n }))
  return [el('div', { className: 'bento' }, cornerTile(dark), usageTile(),
    holds(flipTile('Saver', 'battery-charging', 't-sav', document.documentElement.classList.contains('saver'), v => { setSaver(v ? 'on' : 'off'); redraw() }), 'motion'),
    el('div', { className: 'round' }, canBuzz ? holds(flipTile('Haptics', 'vibrate', 'cir', haptics(), v => { setBuzz(v); redraw(); if (v) toast('Haptics on. Feel nothing? Open Motion and tap Buzz') }), 'motion') : null, slotButton(0), slotButton(1), canBuzz ? null : slotButton(2)),   // iPhones cannot vibrate from a page: a third button of your own takes that place
    holds(flipTile('Glass', 'drop', 't-glass', isGlass(), v => design(v ? 'r1ytm' : store.get('plain', 'claude'))), 'background'),
    thick('Detail', DEPTH, depth, setDetail, 't-det', 'stack'),
    canWake ? flipTile('Awake', 'coffee', 't-wake', store.get('awake', false), v => { store.set('awake', v); wake(); redraw(); if (v) toast('The screen stays on while Claude works in the open chat') }) : holds(flipTile('Black', 'moon', 't-wake', store.get('oled', false), v => look('oled', v, true)), 'themes'),
    el('div', { className: 'bt t-note' }, el('button', { className: 'nl', onclick: () => goPage('alerts', 1) }, ph(level() === 'none' ? 'bell-slash' : quiet() ? 'bell' : 'bell-ringing'), el('b', { textContent: 'Alerts' })), segment('Notifications', LEVELS, level, setLevel)),
    el('nav', { className: 'strip' }, small('text-aa', 'Fonts', () => goPage('fonts', 1)), small('chat-circle-dots', 'Layout', () => goPage('layout', 1)), small('lightning', 'Motion', () => goPage('motion', 1)), small('plugs-connected', 'Connect', () => leave(mcpSheet))))]
}
let slideBy = 0
function goPage(k, way = 0) { setPage = k; slideBy = way; drawPage(false); slideBy = 0 }
// Android's back gesture asks to close the dialog: from a page it goes back to the sheet first.
$('set').addEventListener('cancel', e => { if (inCc() && setPage !== 'quick') { e.preventDefault(); goPage('quick', -1) } })
// Pull the sheet down by its top to close it.
{ let g = null; const S = $('set'), end = () => { if (!g) return; const go = g.d > 110 || g.d > 24 && g.v > .5; g = null; S.classList.remove('pull'); if (go) close(); S.style.transform = '' }
  S.addEventListener('pointerdown', e => { if (S.classList.contains('cc') && e.target.closest('.shead') && !e.target.closest('button')) { g = { y: e.clientY, d: 0, v: 0, t: e.timeStamp }; S.setPointerCapture(e.pointerId); S.classList.add('pull') } })
  S.addEventListener('pointermove', e => { if (!g) return; const d = Math.max(0, e.clientY - g.y); g.v = (d - g.d) / Math.max(1, e.timeStamp - g.t); g.d = d; g.t = e.timeStamp; S.style.transform = `translateY(${d}px)` })
  S.addEventListener('pointerup', end); S.addEventListener('pointercancel', end) }
$('gear').onclick = () => settings()
narrow.addEventListener('change', redraw)
addEventListener('pocket-look', () => { for (const n of $('setin').querySelectorAll('.note[data-slot]')) n.textContent = LOOK.status[n.dataset.slot] || '' })
$('set').onclick = e => { if (e.target === $('set')) close() }
function pickFolder() {
  const set = p => { cwd = p; store.set('cwd', p); commands = []; probe(); hello(); paint() }
  const inp = el('input', { value: short(cwd), autocapitalize: 'off', spellcheck: false }); inp.setAttribute('aria-label', 'Folder path'); inp.setAttribute('autocorrect', 'off')
  const use = btn('pri', 'Use this folder', () => { close(); set(inp.value.trim() || '~') })
  const head = el('h2', { textContent: 'Recent' }); head.style.marginTop = '20px'
  sheet('Folder', inp, use, btn('sec', 'Browse folders', () => openFiles()), head, ...[...new Set(list.map(s => short(s.cwd)))].slice(0, 12).map(p => opt(p, '', p === short(cwd), () => set(p))))
}
$('title').onclick = () => { if (!id) return pickFolder(); chatSheet(list.find(x => x.id === id) || { id, title, cwd }) }

// ---------- composer ----------
const T = $('text')
// The bar grows over the chat, so the chat only makes room for the bar at its normal size.
function foot() { if (flowing || panel === 'bar' || !$('cmds').hidden) return; document.documentElement.style.setProperty('--foot', document.querySelector('footer').offsetHeight + 'px'); if (stick) bottom(); fitHome() }
// On a wide screen the home page fits the window: the two lists give up rows instead of making it scroll a little.
function fitHome() {
  const g = document.querySelector('#homeIn .hgrid'); if (!g) return
  for (const r of g.querySelectorAll('.hrow')) r.hidden = false
  if (innerWidth < 700) return
  const s = $('scroll'), cols = [...g.children]
  while (s.scrollHeight > s.clientHeight + 1) {
    const c = cols.filter(c => c.querySelectorAll('.hrow:not([hidden])').length > 2).sort((a, b) => b.offsetHeight - a.offsetHeight)[0]
    if (!c) break
    [...c.querySelectorAll('.hrow:not([hidden])')].pop().hidden = true
  }
}
addEventListener('resize', fitHome)
function grow() { T.style.height = 'auto'; T.style.height = T.scrollHeight + 'px'; foot(); if (stick) bottom() }
T.oninput = () => { grow(); store.set('draft.' + (id || 'new'), T.value); drawCmds(); paint(); suggest() }
T.onkeydown = e => { if (ghostText && ((e.key === 'Tab' && !e.shiftKey) || (e.key === 'ArrowRight' && T.selectionStart === T.value.length))) { e.preventDefault(); takeGhost(); return }
  if (e.key === 'Tab' && !e.shiftKey) { const b = $('cmds').hidden ? null : $('cmds').querySelector('button'); if (b || !$('sug').hidden) { e.preventDefault(); (b || $('sug')).click() } return }
  if (e.key === 'Escape') { if (!$('cmds').hidden) flow(() => { $('cmds').hidden = true }); else if (st.busy && st.live) $('stop').click() }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(hover:hover) and (pointer:fine)').matches) { e.preventDefault(); $('send').click() } }
const put = t => { T.value = t; T.focus(); grow(); store.set('draft.' + (id || 'new'), t); drawCmds(); paint(); suggest() }
function drawCmds() {
  const m = slashWord(), box = $('cmds'); let kids = []
  if (m) {
    const f = m[1].toLowerCase(), names = c => [c.name, ...(c.aliases || [])].map(x => x.toLowerCase())
    const rank = c => { const ns = names(c); return ns.includes(f) ? 0 : ns.some(x => x.startsWith(f)) ? 1 : ns.some(x => x.split(/[:_-]/).some(w => w.startsWith(f))) ? 2 : ns.some(x => x.includes(f)) ? 3 : f.length > 2 && c.description.toLowerCase().includes(f) ? 4 : 9 }
    const hits = commands.map((c, i) => [rank(c), i, c]).filter(x => x[0] < 9).sort((a, b) => a[0] - b[0] || a[1] - b[1]).slice(0, 60)
    kids = hits.map(([, , c]) => el('button', { className: 'row1', onclick: () => takeCmd(c.name) }, `/${c.name} `, c.hint ? el('span', { className: 'arg', textContent: c.hint }) : null, el('small', { textContent: c.description })))
    if (!kids.length && m.index === 0) kids = [el('div', { className: 'hint', textContent: commands.length ? 'No matching command' : cmdErr || 'Loading commands…' })]   // mid-message: stay quiet for paths
  } else if (atWord()) { drawAt(); return } else { const c = commands.find(c => T.value === `/${c.name} `); if (c?.hint) kids = [el('div', { className: 'hint', textContent: c.hint })] }
  if (panel === 'bar') { if (!kids.length) return; panel = null; menuDraw = null; $('dock').hidden = true; document.body.classList.remove('docked') }
  if (box.hidden && !kids.length) return
  flow(() => { box.hidden = !kids.length; box.replaceChildren(...kids); box.scrollTop = 0 })
}
$('slash').onclick = () => fromBar('menu', menu)
$('sug').onclick = () => put(st.suggestion)
function go(m) { if (pending) return; m.n = ++n; pending = { n, m }; if (!tx(m)) m.t === 'send' ? queueSend(m) : failSend('Not connected. Your message is still here.'); paint() }
// No connection: keep the message in this browser and send it when the connection is back.
function queueSend(m) {
  const q = store.get('outbox', []); store.set('outbox', [...q, m])
  if (store.get('outbox', []).length !== q.length + 1) return failSend('Not connected, and the photos are too big to keep. Your message is still here.')
  on.sent({ n: m.n }); toast('No connection. Pocket sends it when the connection is back.')
}
const flushOutbox = () => { const q = store.get('outbox', []); store.set('outbox', []); for (const m of q) tx(m); if (q.length) toast(`Sent ${q.length} waiting message${q.length > 1 ? 's' : ''}`) }
// A typed "/model sonnet" would only change Claude Code's own session: Pocket's chip and saved choice would stay on the old model, and
// Pocket would start the chat on it again after an idle stop or a restart. So Pocket handles it like a tap on the chip.
function switchModel(text) {
  const m = /^\/model(?:\s+(\S+))?$/i.exec(text.trim()); if (!m) return false
  const w = (m[1] || '').toLowerCase().replace(/\[1m\]$/, ''); if (!w) { T.value = ''; modelSheet(); return true }
  const hit = models.find(x => [x.value, x.name, x.full].some(n => n && n.toLowerCase().replace(/\[1m\]$/, '') === w || n && n.toLowerCase().split(/[\s·]/)[0] === w && !models.some(y => y !== x && y.name?.toLowerCase().split(/[\s·]/)[0] === w)))
  if (!hit) { toast(`No model called "${m[1]}". Tap the model chip to see them.`); return true }
  T.value = ''; tune({ model: hit.value === 'default' ? '' : hit.value }, true); close(); toast(`Model: ${hit.name}`); return true
}
$('send').onclick = () => {
  const text = [T.value.trim(), ...files.map(f => `@"${f.path}"`)].filter(Boolean).join('\n'); if (!text && !pics.length) return
  if (!$('cmds').hidden) flow(() => { $('cmds').hidden = true })
  if (panel === 'bar') close()
  if (switchModel(text)) return
  if (/^\/export(\s|$)/.test(text) && !pics.length) { if (!id) return toast('Nothing to export yet'); T.value = ''; grow(); store.set('draft.' + id, ''); paint(); return exportChat() }   // Claude Code offers it only in its own interface
  go({ t: 'send', id, cwd, text, mode, model, effort, fast, think, images: pics.map(({ type, data }) => ({ type, data })) })
}
$('stop').onclick = () => tx({ t: 'stop', id })
for (const b of ['send', 'stop']) $(b).onpointerdown = e => e.preventDefault()   // keeps the keyboard open, so the button stays under the finger
// The other buttons in the box row: a tap that closes the keyboard first moves the row, and the tap misses. Close it after the tap.
for (const b of document.querySelectorAll('#box button')) if (!['send', 'stop'].includes(b.id)) { b.addEventListener('pointerdown', e => { if (document.activeElement === T) e.preventDefault() }); if (b.id !== 'slash') b.addEventListener('click', () => T.blur()) }
$('file').onchange = async e => { const fs = [...e.target.files]; e.target.value = ''; picking = 0; if (!fs.length) return toast('The picker sent back no photo'); toast(`Adding ${fs.length} photo${fs.length > 1 ? 's' : ''}…`); await addPics(fs) }
T.onpaste = e => { const f = [...e.clipboardData.files]; if (f.length) { e.preventDefault(); addAny(f) } }
async function addPics(files) {
  for (const f of files.slice(0, 8 - pics.length)) {
    const url = URL.createObjectURL(f)
    try {
      const im = new Image(); im.src = url; await im.decode()
      const k = Math.min(1, 1568 / Math.max(im.naturalWidth, im.naturalHeight)), cv = el('canvas', { width: Math.round(im.naturalWidth * k), height: Math.round(im.naturalHeight * k) }), x = cv.getContext('2d')
      x.fillStyle = '#fff'; x.fillRect(0, 0, cv.width, cv.height); x.drawImage(im, 0, 0, cv.width, cv.height)
      const d = cv.toDataURL('image/jpeg', .85); pics.push({ type: 'image/jpeg', data: d.split(',')[1], src: d })
    } catch (e) { toast(`Could not read ${f.name || 'the photo'}: ${e?.message || e}`) }
    URL.revokeObjectURL(url)
  }
  drawPics(); paint()
}
function drawPics() { $('chips').replaceChildren(...files.map(f => { const b = el('button', { textContent: f.name + '  ×', onclick: () => { files = files.filter(x => x !== f); drawPics(); paint() } }); b.setAttribute('aria-label', 'Remove ' + f.name); return b })); $('pics').replaceChildren(...pics.map(p => { const drop = () => { pics = pics.filter(x => x !== p); drawPics(); paint() }; return el('div', { className: 'pic' }, el('button', { onclick: () => sheet('Photo', el('img', { src: p.src, className: 'full', alt: 'Photo' }), btn('sec danger', 'Remove', () => { drop(); close() }), done()), ariaLabel: 'See photo' }, el('img', { src: p.src, alt: '' })), el('button', { className: 'x', onclick: drop, ariaLabel: 'Remove photo', textContent: '×' })) })); foot() }

// ---------- files in messages ----------
// A command can start anywhere in the message: "/" at the start or after a space, up to the cursor.
const slashWord = () => T.value.slice(0, T.selectionStart).match(/(?:^|[\s'"(])\/([\w:.-]*)$/)
function takeCmd(name) { const end = T.selectionStart, start = end - slashWord()[1].length - 1; T.setRangeText(`/${name} `, start, end, 'end'); T.focus(); T.oninput() }
const atWord = () => T.value.slice(0, T.selectionStart).match(/(?:^|\s)@([^\s"]*)$/)
let atN = 0
async function drawAt() {
  const m = atWord(), n = ++atN, box = $('cmds'); if (!m) return
  let r; try { r = await req('files', { cwd, q: m[1] }) } catch (e) { return toast(e.message) }
  if (n !== atN || !atWord()) return
  flow(() => {
    box.replaceChildren(...(r.length ? r.map(f => el('button', { className: 'row1', onclick: () => {
    const end = T.selectionStart, start = end - atWord()[1].length - 1, dir = f.endsWith('/'), w = /\s/.test(f) ? `@"${f}"` : '@' + f
    T.setRangeText(w + (dir ? '' : ' '), start, end, 'end'); T.focus(); T.oninput() } }, f.replace(/\/$/, '').split('/').pop() + (f.endsWith('/') ? '/' : ''), el('small', { textContent: f }))) : [el('div', { className: 'hint', textContent: 'No matching file' })]))
    box.hidden = false; box.scrollTop = 0 })
}
function mention() { close(); const p = T.selectionStart, pre = p && !/\s/.test(T.value[p - 1]) ? ' @' : '@'; T.setRangeText(pre, p, p, 'end'); T.focus(); T.oninput() }
$('add').onclick = () => fromBar('add', addSheet)
const addSheet = () => sheet('Add to your message', opt('Photos', 'From your camera or gallery', false, () => pickFile('file')), opt('Files', 'PDF, code, data. Up to 200 MB each', false, () => pickFile('any')), opt('A file on the box', 'Search the project folder', false, mention))
$('any').onchange = e => { const f = [...e.target.files]; e.target.value = ''; picking = 0; addAny(f) }
async function addAny(fs) {
  const im = fs.filter(f => /^image\/(png|jpeg|gif|webp|heic|avif)/.test(f.type)); if (im.length) await addPics(im)
  for (const f of fs.filter(f => !im.includes(f))) {
    if (f.size > UP_MAX) { toast(`${f.name} is larger than 200 MB`); continue }
    const chip = { name: f.name, path: null }
    try {
      chip.path = await sendFile(f); files.push(chip)
    } catch (e) { toast(e.message); if (e.stopped) break }
  }
  drawPics(); paint()
}

// ---------- actions on messages ----------
const icon = d => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); s.setAttribute('viewBox', '0 0 24 24'); p.setAttribute('d', d); s.append(p); return s }
// A plan limit as VS Code shows it: used %, when it resets, and how long until then.
const left = t => { const n = Math.floor(new Date(t) / 6e4) - Math.floor(Date.now() / 6e4); if (!(n >= 1)) return ''; const p = [[n / 1440 | 0, 'd'], [(n / 60 | 0) % 24, 'h'], [n % 60, 'm']], i = p.findIndex(([a]) => a > 0); return p.slice(i, i + 2).filter(([a]) => a > 0).map(([a, u]) => a + u).join(' ') }
const limRow = l => el('div', { className: 'hlim' }, el('div', {}, el('span', { textContent: l.name }), el('b', { textContent: Math.floor(l.percent) + '%' })), bar(l.percent), l.resets ? el('small', { textContent: `Resets ${clock(l.resets)}${left(l.resets) ? ' · in ' + left(l.resets) : ''}` }) : null)
const clock = t => { const d = new Date(t), same = d.toDateString() === new Date().toDateString(); return d.toLocaleString([], same ? { hour: 'numeric', minute: '2-digit' } : { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) }
const act = (label, d, f) => { const b = el('button', { onclick: f }, icon(d)); b.setAttribute('aria-label', label); b.title = label; return b }
async function copyText(t) { try { await navigator.clipboard.writeText(t); toast('Copied') } catch { toast('The browser did not allow copying') } }
function quote(t) { const q = t.trim().split('\n').map(l => '> ' + l).join('\n') + '\n\n'; put(q + T.value); T.setSelectionRange(T.value.length, T.value.length) }
const MARK = 'M18 21l-6-4-6 4V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z'
function reply1(i) {
  const m = md(i.text), box = el('div', { className: 'msg' }, m), on = marks.some(x => x.text === i.text)
  const star = act('Bookmark', MARK, async () => { try { const n = marks.findIndex(x => x.text === i.text); marks = await req('marks', n < 0 ? { id, add: { text: i.text } } : { id, del: n }); star.classList.toggle('on', n < 0); toast(n < 0 ? 'Bookmarked' : 'Bookmark removed') } catch (e) { toast(e.message) } })
  star.classList.toggle('on', on); star.mark = i.text
  box.append(el('div', { className: 'acts' }, act('Copy', 'M10 8h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2zM16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2', () => copyText(i.text)), act('Quote in your reply', 'M9 17l-5-5 5-5M20 18v-2a4 4 0 0 0-4-4H4', () => { const s = getSelection(); quote(s.toString() && m.contains(s.anchorNode) ? s.toString() : i.text) }), star, i.u ? act('Continue from here in a new chat', 'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9', () => forkAt(i.u)) : null, i.at ? el('span', { textContent: clock(i.at) }) : null))
  return box
}
async function loadMarks() { const at = id; try { const r = await req('marks', { id: at }); if (at !== id) return; marks = r; for (const b of $('log').querySelectorAll('.acts button')) if (b.mark) b.classList.toggle('on', marks.some(x => x.text === b.mark)) } catch {} }
async function forkAt(uuid) { if (st.busy) return toast('Claude is still working. Stop it first, or wait.'); try { const n = await req('fork', { id, uuid }); openChat(n); toast('This is a copy. The original chat is unchanged.') } catch (e) { toast(e.message) } }
function userSheet(i) {
  sheet('Your message', opt('Copy', '', false, () => copyText(i.text)), opt('Use this text again', 'Puts it in the message box', false, () => put(i.text)),
    ...(i.u && id ? [opt('Rewind chat to here', 'Continues in a new chat that ends before this message', false, () => rewind(i, { chat: true })), opt('Rewind files to here', 'Undoes the edits Claude made after this message', false, () => rewind(i, { code: true })), opt('Rewind chat and files', '', false, () => rewind(i, { chat: true, code: true }))] : []), shut())
}
async function rewind(i, o) {
  const a = { id, uuid: i.u, ...o }
  const go2 = async () => { close(); busyToast('Rewinding…'); try {
    const r = await req('rewind', a); $('toast').hidden = true
    if (o.chat) { if (r.fresh) { const c = r.cwd; newChat(); cwd = c; hello(); probe() } else openChat(r.id); put(i.text) }
    toast(o.code ? 'Files restored' : 'The original chat is still in your list') } catch (e) { toast(e.message) } }
  if (!o.code) return go2()
  busyToast('Checking files…')
  try {
    const { files: f } = await req('rewind', { ...a, dry: true }); $('toast').hidden = true
    if (!f.canRewind) return sheet('Files cannot be restored', el('p', { textContent: f.error || 'There is no saved copy from this point.' }), o.chat ? btn('pri', 'Rewind only the chat', () => { close(); rewind(i, { chat: true }) }) : null, shut())
    const n = f.filesChanged?.length || 0
    if (!n) return sheet('No files to restore', el('p', { textContent: 'Claude changed no files with its edit tools after this message.' }), o.chat ? btn('pri', 'Rewind only the chat', () => { close(); rewind(i, { chat: true }) }) : null, shut())
    sheet(`Restore ${n} file${n > 1 ? 's' : ''}?`, el('p', { textContent: 'These files go back to how they were before this message. Later changes to them are lost. Changes made by commands are not undone.' }), el('pre', { textContent: f.filesChanged.join('\n') }), btn('pri', 'Restore', go2), btn('sec', 'Cancel', close))
  } catch (e) { toast(e.message) }
}
const busyToast = t => { toast(t); clearTimeout(tt) }

// ---------- menu ----------
const sect = t => el('h3', { textContent: t })
let menuDraw = null
// group, name, about, what it does, whether it can be used now
function actions() {
  const c = !!id; return [
    ['Message', 'Add photos or files', 'Attach from this device', addSheet, 1], ['Message', 'Mention a file', 'Point Claude at a project file', mention, 1],
    ['Files', 'Browse files', 'See the tree, download, change folder', () => openFiles(true), 1],
    ['Chat', 'New chat', 'Start in the same folder', () => { store.set('cwd', short(cwd)); newChat() }, 1], ['Chat', 'Rewind', 'Go back to an earlier message', rewindList, c], ['Chat', 'Copy this chat', 'Continue in a copy, keep the original', () => forkAt(), c],
    ['Chat', 'Side question', 'Ask without adding to the chat', sideSheet, c], ['Chat', 'Find in this chat', '', findSheet, c], ['Chat', 'Continue in VS Code', 'Opens the folder and copies the resume command', () => toVsCode(list.find(x => x.id === id) || { id, cwd }), c], ['Chat', 'Files changed', 'Every edit Claude made in this chat', changesSheet, c], ['Chat', 'Bookmarks', '', marksSheet, c],
    ['Chat', 'Tasks and agents', 'See, stop, or move work to the background', tasksSheet, c], ['Chat', 'Copy last reply', '', () => { const l = [...$('log').querySelectorAll('.acts button')].filter(b => b.mark).pop(); l ? copyText(l.mark) : toast('No reply yet') }, c], ['Chat', 'Export', 'Save or share as a text file', exportChat, c],
    ['Model', 'Model and effort', $('model').textContent, modelSheet, 1], ['Model', 'Permissions', MODES[mode]?.[0] || mode, modeSheet, 1], ['Model', 'Output style', 'How Claude writes its replies', styleSheet, 1], ['Model', 'Context', 'What fills the context window', contextSheet, c], ['Model', 'Compact', 'Summarize older messages to free space', compact, c],
    ['Setup', 'Stats', 'Cost per day, chat and model; plan limits', usageSheet, 1], ['Setup', 'MCP servers', 'Status, on or off, reconnect', mcpSheet, 1], ['Setup', 'Instructions and memory', 'CLAUDE.md and saved notes', memorySheet, 1], ['Setup', 'Permission rules and hooks', '', rulesSheet, 1],
    ['Pocket', 'Settings', 'Themes, colours, fonts, layout', () => settings(), 1], ['Pocket', 'Notifications', pushOn() ? 'On' : 'Off', () => settings('alerts'), 1]]
}
function menu() {
  const inp = el('input', { type: 'search', placeholder: 'Search actions and commands', autocomplete: 'off' }), box = el('div'); inp.setAttribute('aria-label', 'Search actions and commands')
  const A = actions()
  menuDraw = () => {
    const f = inp.value.trim().toLowerCase().replace(/^\//, ''), kids = []; let g = ''
    for (const [s, t, d, fn, ok] of A) { if (!ok || (f && !(t + ' ' + d).toLowerCase().includes(f))) continue; if (s !== g) kids.push(sect(g = s)); kids.push(el('button', { className: 'row1', onclick: () => { close(); fn() } }, t, d ? el('small', { textContent: d }) : null)) }
    kids.push(sect('Commands'))
    const hits = commands.filter(c => !f || (c.name + ' ' + (c.aliases || []).join(' ') + ' ' + c.description).toLowerCase().includes(f)).sort((a, b) => f ? b.name.toLowerCase().startsWith(f) - a.name.toLowerCase().startsWith(f) : 0)
    for (const c of hits) kids.push(el('button', { className: 'row1', onclick: () => { close(); put(`/${c.name} ` + T.value.replace(/^\/\S*\s*/, '')) } }, '/' + c.name, el('small', { textContent: c.description })))
    if (!commands.length) kids.push(el('div', { className: 'hint', textContent: cmdErr || 'Loading commands…' }), cmdErr ? btn('sec', 'Try again', probe) : '')
    else if (!hits.length) kids.push(el('div', { className: 'hint', textContent: 'No matching command' }))
    box.replaceChildren(...kids)
  }
  inp.oninput = () => menuDraw()
  const draw = menuDraw; sheet('Menu', el('div', { className: 'find' }, inp), box); flow(() => { menuDraw = draw; draw() })
  if (matchMedia('(hover:hover) and (pointer:fine)').matches) inp.focus(); else inp.blur()
  if (!commands.length) probe()
}
// Open a sheet at once, then fill it when the server answers.
async function loadSheet(title, name, a, fill) {
  const wait = el('p', { textContent: 'Loading…' }); sheet(title, wait, shut())
  const draw = async b => { try { const d = await req(name, b); if (panel && body().contains(wait) || b !== a && panel) fill(d, draw) } catch (e) { wait.isConnected ? wait.textContent = e.message : toast(e.message) } }
  await draw(a)
}
const here = () => id ? { id } : { cwd }
const kv = (a, b) => el('div', { className: 'kv' }, el('span', { textContent: a }), el('span', { textContent: b }))
const bar = p => { const i = el('i'); i.style.width = Math.min(100, p) + '%'; return el('div', { className: 'bar' }, i) }
const num = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? Math.round(n / 1000) + 'k' : String(n)
const done = () => Object.assign(btn('pri', 'Done', close), { shut: true })
// ---------- file browser ----------
const sizeOf = n => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB` : `${(n / 1073741824).toFixed(1)} GB`
const join = (d, n) => (d === '/' ? '' : d) + '/' + n
// Tap a picture's name in Files to see it; the server shows only real picture types in place.
const PIC = /\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i
async function picView(p, back) { try { const u = await req('ticket', { path: p, view: true }); subSheet(back, base(p), el('img', { src: u, className: 'full', alt: base(p) }), btn('sec', 'Download', () => { download(p); back() }), btn('sec', 'Back', back)) } catch (e) { toast(e.message) } }
async function download(p) { try { const u = await req('ticket', { path: p }), a = el('a', { href: u, download: '' }); document.body.append(a); a.click(); a.remove(); toast(`Downloading ${base(p)}`) } catch (e) { toast(e.message) } }
function workIn(p) { close(); side(false); if (!wide.matches) showFiles(false); store.set('cwd', short(p)); newChat(); toast(`New chats start in ${short(p)}`) }
const openDirs = new Set()
// A folder's upload button: pick files on the phone and save them into that folder.
let upIn
// The file goes as a plain PUT, not through the websocket: the browser streams it from disk and the server writes it as it comes.
const UP_MAX = 200 * 2 ** 20
async function sendFile(f, dir) {
  const url = await req('upTicket', { dir, name: f.name, size: f.size }), box = $('upbar'), fill = box.querySelector('i'), x = new XMLHttpRequest()   // fetch cannot tell how far an upload is
  box.querySelector('span').textContent = f.name; box.querySelector('small').textContent = '0%'; fill.style.width = 0; box.hidden = false; onTop(box)
  try {
    return await new Promise((ok, no) => {
      box.querySelector('button').onclick = () => x.abort()
      x.upload.onprogress = e => { if (e.lengthComputable) { const p = Math.floor(100 * e.loaded / e.total) + '%'; fill.style.width = p; box.querySelector('small').textContent = p } }
      x.onload = () => x.status === 200 ? ok(x.responseText) : no(new Error(x.responseText.length < 200 && x.responseText || `Could not upload ${f.name} (${x.status})`))
      x.onerror = () => no(new Error(`Could not upload ${f.name}. The connection was lost`)); x.onabort = () => no(Object.assign(new Error('Upload stopped'), { stopped: true }))
      x.open('PUT', url); x.send(f)
    })
  } finally { box.hidden = true }
}
function uploadTo(dir, after) {
  if (!upIn) { upIn = el('input', { type: 'file', multiple: true, hidden: true }); document.body.append(upIn) }
  upIn.onchange = async () => {
    const fs = [...upIn.files]; upIn.value = ''; picking = 0; let n = 0
    for (const f of fs) {
      if (f.size > UP_MAX) { toast(`${f.name} is larger than 200 MB`); continue }
      try {
        await sendFile(f, dir); n++
      } catch (e) { toast(e.message); if (e.stopped) break }
    }
    if (n) { toast(`Uploaded ${n} file${n > 1 ? 's' : ''} to ${base(dir)}`); openDirs.add(dir); after() }
  }
  picking = Date.now(); upIn.click()
}
// Permanent delete, after a second tap: there is no bin.
function delSheet(p, dir, after) {
  subSheet(after, `Delete ${base(p)}?`, el('p', { textContent: `${short(p)}${dir ? ' and everything in it' : ''} will be deleted permanently. This cannot be undone.` }),
    btn('pri danger-fill', 'Delete permanently', async () => { try { await req('rmPath', { path: p }); openDirs.delete(p); toast(`Deleted ${base(p)}`); after() } catch (e) { toast(e.message) } }), btn('sec', 'Back', after))
}
async function filesSheet(at = cwd) {
  const pop = filesPos() === 'popup', home = pop ? $('sheetin') : $('filesin'), roll = () => pop ? $('sheet') : $('filesin').querySelector('.roll')
  const hidden = store.get('hidden', false), top = home.querySelector('.tree')?.dataset.at === at ? roll().scrollTop : 0
  if (pop && !$('sheet').open) { close(); sheet('Files', el('p', { textContent: 'Loading…' }), shut()) }
  let d; try { d = await req('dir', { path: at, hidden }) } catch (e) { toast(e.message); if (!home.querySelector('.tree')) { if (at !== '~') return filesSheet('~'); pop ? close() : showFiles(false) } return }
  if (pop ? !$('sheet').open : !filesOn) return
  filesAt = d.path; const back = () => { if (pop) return filesSheet(at); close(); filesSheet(at) }
  const rows = d => [...d.rows.map(r => node(join(d.path, r.name), r)), d.rows.length ? null : el('div', { className: 'hint', textContent: 'Empty folder' }), d.more ? el('div', { className: 'hint', textContent: `${d.more} more are not shown` }) : null].filter(Boolean)
  const node = (p, r) => {
    const name = el('span', { className: 'nm', textContent: r.name })
    if (!r.dir) { const g = el('button', { className: 'ic', onclick: () => download(p) }, icon('M12 4v11M7 11l5 5 5-5M5 20h14')); g.setAttribute('aria-label', 'Download ' + r.name); const o = el('button', { className: 'ic', onclick: () => subSheet(back, r.name, el('p', { textContent: short(p) }), r.file ? btn('sec', 'Download', () => { download(p); back() }) : null, btn('sec danger', 'Delete permanently', () => delSheet(p, false, back)), btn('sec', 'Back', back)) }, icon('M5 12h.01M12 12h.01M19 12h.01')); o.setAttribute('aria-label', 'Options for file ' + r.name); const info = [el('span', { className: 'tw' }), name, el('small', { textContent: r.file ? sizeOf(r.size) : r.link ? 'broken link' : 'special file' })]; return el('div', { className: 'node' }, r.file && PIC.test(r.name) ? el('button', { onclick: () => picView(p, back), ariaLabel: 'Show ' + r.name }, ...info) : el('div', {}, ...info), r.file ? g : null, o) }
    const kids = el('div', { className: 'kids', hidden: true }), b = el('button', {}, el('span', { className: 'tw' }, icon('M9 6l6 6-6 6')), name)
    const show = async o => { b.setAttribute('aria-expanded', o); kids.hidden = !o; o ? openDirs.add(p) : openDirs.delete(p); if (o && !kids.children.length) { kids.replaceChildren(el('div', { className: 'hint', textContent: 'Loading…' })); try { kids.replaceChildren(...rows(await req('dir', { path: p, hidden }))) } catch (e) { kids.replaceChildren(); show(false); toast(/EACCES/.test(e.message) ? 'You do not have permission to open this folder' : e.message) } } }
    b.onclick = () => show(kids.hidden); b.setAttribute('aria-expanded', 'false')
    const more = el('button', { className: 'ic', onclick: () => subSheet(back, r.name, el('p', { textContent: short(p) }), btn('pri', 'Work in this folder', () => workIn(p)), btn('sec', 'Go into this folder', () => { if (!pop) close(); filesSheet(p) }), btn('sec', 'Download as zip', () => { download(p); back() }), btn('sec danger', 'Delete permanently', () => delSheet(p, true, back)), btn('sec', 'Back', back)) }, icon('M5 12h.01M12 12h.01M19 12h.01')); more.setAttribute('aria-label', 'Options for folder ' + r.name)
    const up = el('button', { className: 'ic', onclick: () => uploadTo(p, back), ariaLabel: 'Upload files into ' + r.name }, icon('M12 20V9M7 13l5-5 5 5M5 4h14'))
    if (openDirs.has(p)) show(true)
    return el('div', {}, el('div', { className: 'node' }, b, up, more), kids)
  }
  const inHome = d.path === d.home || d.path.startsWith(d.home + '/'), parts = (inHome ? d.path.slice(d.home.length) : d.path).split('/').filter(Boolean), crumbs = el('div', { className: 'crumbs' })
  const steps = [...(inHome ? [['/', '/'], ['~', d.home]] : [['/', '/']])]; for (const x of parts) steps.push([x, join(steps.at(-1)[1], x)])
  steps.forEach(([n, p], i) => { if (i > (inHome ? 1 : 0)) crumbs.append('›'); crumbs.append(i === steps.length - 1 ? el('b', { textContent: n }) : btn('', n, () => filesSheet(p))) })
  const tree = el('div', { className: 'tree' }, ...rows(d)); tree.dataset.at = d.path
  const hid = toggle('Hidden files', 'Names that start with a dot', hidden, v => { store.set('hidden', v); filesSheet(d.path) }), work = el('button', { className: 'pri', onclick: () => workIn(d.path), textContent: 'Work here' })
  if (pop) sheet('Files', crumbs, tree, hid, el('div', { className: 'stick' }, el('button', { className: 'sec', onclick: close, textContent: 'Close' }), work))
  else { const x = el('button', { className: 'ic', onclick: () => showFiles(false) }, icon('M6 6l12 12M18 6L6 18')); x.setAttribute('aria-label', 'Close files'); home.replaceChildren(el('div', { className: 'sh' }, el('h2', { textContent: 'Files' }), x), crumbs, el('div', { className: 'roll' }, tree), hid, work) }
  roll().scrollTop = top
}
// Files sit in a sidebar on the side you choose, or in a popup.
const filesPos = () => store.get('filesPos', 'right'), wide = matchMedia('(min-width:1200px)')
let filesOn = false, filesAt = '', filesCwd = ''
function showFiles(o) { filesOn = o; document.body.classList.toggle('files', o); if (wide.matches) store.set('filesOpen', o); $('tree').setAttribute('aria-expanded', o) }
function openFiles() { if (!$('set').open) { side(false); close() } filesCwd = short(cwd); if (filesPos() === 'popup') return filesSheet(cwd); if (!$('filesin').children.length) $('filesin').replaceChildren(el('p', { className: 'hint', textContent: 'Loading…' })); showFiles(true); filesSheet(cwd) }
$('tree').onclick = () => filesOn ? showFiles(false) : openFiles()

// Server monitor, like htop: refreshed every 2 s while its panel is open and the page is in view.
const pctBar = p => { const b = bar(p); b.classList.toggle('hot', p >= 85); return b }
const gb = n => (n / 2 ** 30).toFixed(1)
// RES from top: plain KiB, or with a unit (m, g, t).
const resBytes = r => { const m = /^([\d.]+)([kmgt]?)$/i.exec(String(r)); return m ? m[1] * 1024 ** ({ '': 1, k: 1, m: 2, g: 3, t: 4 }[m[2].toLowerCase()]) : 0 }
// What a process is, in plain words. The phone works this out; the server only lists them.
const WHAT = [[/^\S*chrom(e|ium)\S*\s.*--type=renderer/, 'Test browser: a page'], [/^\S*chrom(e|ium)\S*\s.*--type=gpu/, 'Test browser: graphics'], [/^\S*chrom(e|ium)\S*\s.*--type=utility/, 'Test browser: helper'], [/^\S*chrom(e|ium)/, 'Test browser (Chromium)'], [/\.local\/bin\/claude\b|(^|\/)claude( |$)/, 'Claude Code chat'], [/server\.mjs/, 'Pocket server'], [/copilot/i, 'GitHub Copilot (VS Code)'], [/code-server.*extensionHost|type=extensionHost/, 'VS Code extensions'],
  [/agentHost/, 'VS Code agent helper'], [/code-server/, 'VS Code in the browser (code-server)'], [/\.vscode-server/, 'VS Code server (desktop app)'], [/playwright-mcp|@playwright\/mcp/, 'Browser tool for Claude (Playwright)'],
  [/^npm exec|\bnpx\b/, 'npm, starting a tool'], [/dockerd/, 'Docker engine'], [/containerd/, 'Container runtime'], [/postgres/, 'PostgreSQL database'], [/sshd/, 'SSH server (remote login)'], [/tmux/, 'tmux (keeps terminals running)'],
  [/ttyd/, 'Web terminal (ttyd)'], [/^-?(ba|z)?sh\b|\/bash\b/, 'Terminal shell'], [/systemd-journald/, 'System log (journald)'], [/systemd-logind/, 'Login manager'], [/systemd-resolved/, 'Name lookup (DNS)'],
  [/systemd-networkd/, 'Network manager'], [/systemd-udevd/, 'Device manager'], [/systemd --user|sd-pam/, 'Your login session'], [/\/sbin\/init|^\/lib\/systemd\/systemd$/, 'System start-up (init)'], [/cron/, 'Scheduled jobs (cron)'],
  [/dbus-daemon/, 'Message bus (D-Bus)'], [/rsyslogd/, 'System log (rsyslog)'], [/agetty/, 'Console login'], [/python/, 'Python program'], [/\bnode\b/, 'Node.js program']]
const whatIs = c => WHAT.find(([r]) => r.test(c))?.[1] || c.split(' ')[0].split('/').pop() || c
function procTable(procs) {
  const row = (cls, ...t) => el('div', { className: 'pr' + cls }, ...t.map(x => el('span', { textContent: x })))
  const ps = procs.map(p => ({ ...p, bytes: resBytes(p.res) })).sort((a, b) => b.bytes - a.bytes)
  const wrap = el('div', { className: 'pscroll' }, el('div', { className: 'procs' }, row(' h', 'RAM', 'CPU%', 'WHAT IT IS', 'PID', 'COMMAND'),
    ...ps.map(p => row(p.cpu >= 50 ? ' busy' : '', p.bytes ? sizeOf(p.bytes) : p.res, p.cpu.toFixed(1), whatIs(p.cmd), p.pid, `${p.user === 'root' ? '[root] ' : ''}${p.cmd}`))))
  return el('div', { className: 'ptable' }, wrap)
}
function monDraw(s) {
  const core = (n, p) => el('div', { className: 'core' }, el('span', { textContent: n }), pctBar(p), el('em', { textContent: Math.round(p) + '%' }))
  const row = (cls, ...t) => el('div', { className: 'pr' + cls, onclick: e => e.currentTarget.classList.toggle('open') }, ...t.map(x => el('span', { textContent: x })))
  const d = Math.floor(s.up / 86400), h = Math.floor(s.up % 86400 / 3600)
  return [
    el('div', { className: 'cores' }, ...s.cores.map((p, i) => core(String(i), p))),
    kv('CPU', `${Math.round(s.cpu)}% of ${s.cores.length} cores`), pctBar(s.cpu),
    // One bar for all of memory: programs, then cache (files and kernel data the kernel gives back on demand), then empty.
    ...(() => { const m = s.mem, cache = Math.max(0, m.avail - m.free), seg = (w, c) => { const i = el('i', { className: c }); i.style.width = 100 * w / m.total + '%'; return i }
      const key = (c, t, n) => el('span', {}, el('b', { className: c }), `${t} ${gb(n)}`)
      return [kv('Memory', `${gb(m.used + cache)} / ${gb(m.total)} GB with cache`), el('div', { className: 'bar mbar' }, seg(m.used, 'mu'), seg(cache, 'mc')),
        el('div', { className: 'mkey' }, key('mu', 'Programs', m.used), key('mc', 'Cache', cache), key('', 'Empty', m.free)),
        kv('Left', `${gb(m.avail)} GB (empty + cache that can be freed)`),
        m.files != null ? kv('Cache', `${gb(m.files)} GB files + ${gb(m.slab)} GB kernel data`) : null,
        kv('Shared', `${(m.shared / 2 ** 20).toFixed(1)} MB between processes`)] })(),
    s.swap.total ? kv('Swap', `${gb(s.swap.used)} / ${gb(s.swap.total)} GB`) : null,
    // Load average = programs running or waiting for a core; shown against the number of cores so it reads as "how busy".
    kv('Load', (() => { const n = s.cores.length, l = +s.load[0], w = l < n * .7 ? 'Light' : l <= n ? 'Busy' : 'Overloaded'; return `${w}: ${l.toFixed(1)} of ${n} cores in use` })()),
    kv('Running for', `${d ? d + ' days ' : ''}${h} h`), kv('Tasks', s.tasks),
    s.at ? kv('Checked', `${Math.round((Date.now() - s.at) / 60e3)} min ago (every 5 min)`) : null,
    procTable(s.procs)]
}
async function monSheet() {
  const box = el('div', { className: 'mon' }, el('p', { textContent: 'Reading the server…' }))
  const pick = segment('Server', [['', 'This box'], ['a5', 'Hub'], ['dhanush', 'Dhanush']], () => store.get('monHost', ''), v => { store.set('monHost', v); box.replaceChildren(el('p', { textContent: 'Reading the server…' })) })
  sheet('Server', el('div', { className: 'line' }, pick), box)
  while (box.isConnected) {
    if (!document.hidden) try { const host = store.get('monHost', ''), s = await req('top', host ? { host } : {}); if (host !== store.get('monHost', '')) continue; if (box.isConnected) { const x = box.querySelector('.pscroll')?.scrollLeft || 0; box.replaceChildren(...monDraw(s).filter(Boolean)); const w = box.querySelector('.pscroll'); if (w) w.scrollLeft = x } } catch (e) { box.replaceChildren(el('p', { textContent: e.message })) }
    await new Promise(r => setTimeout(r, 2000))
  }
}
$('mon').onclick = () => { side(false); monSheet() }
$('use').onclick = () => { side(false); usageSheet() }
$('find').onclick = () => { if (id) return findSheet(); roomy.matches ? fold(false) : side(true); setTimeout(() => $('search').focus(), 250) }   // home: search the chats
// The drawer's tiles: server load every 3 s and plan usage every minute, while the drawer is on screen.
let tilesOn = false, usageTry = 0
const limitPct = (u, name) => u?.limits?.find(l => l.name === name)?.percent
// Today's tokens (all chats) on a chip in the message bar. The phone asks at most every 5 minutes while you use it.
var tokTry = 0      // var: paint() can run before this line during start-up
async function loadTokens(age = 5 * 60e3) {
  if (!up || Date.now() - Math.max(tokTry, store.get('tokens', null)?.at || 0) < age) return
  tokTry = Date.now(); try { store.set('tokens', { at: Date.now(), days: await req('tokens') }); tokChip(); useTile() } catch {}
}
const tokN = n => n >= 1e8 ? Math.round(n / 1e6) + 'M' : num(n)
function tokChip() {
  const t = store.get('tokens', null)?.days?.at(-1), n = t?.day === today() ? (t.fresh || 0) + (t.cached || 0) : 0
  $('tok').hidden = !n; if (!n) return
  $('tok').lastElementChild.textContent = '$' + (t.usd >= 10 ? Math.round(t.usd) : (t.usd || 0).toFixed(2)); $('tok').title = `Today at API prices: ${usd(t.usd)} for ${n.toLocaleString()} tokens`
  // Never at the cost of cutting the model's name: first drop the icon and the padding, and hide the chip only if that is not enough.
  const cut = () => $('model').scrollWidth > $('model').clientWidth + 1
  $('tok').classList.remove('bare'); if (cut()) { $('tok').classList.add('bare'); if (cut()) $('tok').hidden = true }
}
$('tok').onclick = () => usageSheet(); addEventListener('resize', () => tokChip()); new ResizeObserver(() => tokChip()).observe($('model'))   // the model's name or the effort changed
function useTile() {
  const u = store.get('usage', null), h = limitPct(u, 'Current 5 hours'), w = limitPct(u, 'This week, all models'), f = limitPct(u, 'This week, Fable')
  $('use').lastElementChild.textContent = u ? (h == null && w == null && f == null ? 'No limits now' : [h != null ? `5 h ${Math.floor(h)}%` : '', [w != null ? `Week ${Math.floor(w)}%` : '', f != null ? `Fable ${Math.floor(f)}%` : ''].filter(Boolean).join(' · ')].filter(Boolean).join('\n')) : '…'
  const t = store.get('tokens', null)?.days?.at(-1); if (t?.day === today()) $('use').lastElementChild.textContent += `\nToday ${usd(t.usd)} · ${tokN((t.fresh || 0) + (t.cached || 0))} tok`
  $('use').classList.toggle('hot', Math.max(h || 0, w || 0, f || 0) >= 80)
}
// Hub (2nd line) and Dhanush (3rd line) on the Server tile: the server reads them every 5 minutes, the phone asks once a minute.
const far = {}; let farAt = 0
function farTiles() {
  if (Date.now() - farAt < 60e3) return; farAt = Date.now()
  for (const [k, host] of [['H', 'a5'], ['D', 'dhanush']]) req('top', { host }).then(t => { far[k] = `cpu ${Math.round(t.cpu)}%, ram ${Math.round(100 * t.mem.used / t.mem.total)}%` }, () => { far[k] = `${host}: no answer` })
}
async function tiles() {
  if (tilesOn) return; tilesOn = true
  try {
    while (document.body.classList.contains('side') || (roomy.matches && !document.documentElement.classList.contains('slim'))) {   // the drawer is on screen
      if (!document.hidden && up) {
        try { const s = await req('load').catch(() => req('top')), m = 100 * s.mem.used / s.mem.total; farTiles(); $('mon').lastElementChild.textContent = [`cpu ${Math.round(s.cpu)}%, ram ${Math.round(m)}%`, far.H, far.D].filter(Boolean).join('\n'); $('mon').classList.toggle('hot', s.cpu >= 90 || m >= 90) } catch {}
        if (Date.now() - Math.max(usageTry, store.get('usage', null)?.at || 0) > 60e3) { usageTry = Date.now(); try { const u = await req('usage', { cwd }); store.set('usage', { at: Date.now(), limits: u.limits }) } catch {} }
        await loadTokens()
        useTile(); bell()
      }
      await new Promise(r => setTimeout(r, 3000))
    }
  } finally { tilesOn = false }
}
// Terminal: the box's own terminal page (/term/ on the same host), in a popup that stays loaded, so the shell keeps its screen between openings.
const TERM = '/term/'
$('term').onclick = () => {
  const f = $('termf')
  if (!f.src) { f.onload = () => { let ok = false; try { ok = f.contentDocument?.location.href.includes(TERM) } catch {} $('termno').hidden = ok; f.hidden = !ok }; f.src = TERM + '?pocket' }   // ?pocket: the terminal page shows its key rows on a PC too
  $('termd').showModal(); f.focus()
}
$('termx').onclick = () => $('termd').close()
$('termtab').onclick = () => window.open(TERM, '_blank')
document.body.dataset.files = filesPos()
const compact = () => { T.value.trim() ? toast('Send or clear your message first') : go({ t: 'send', id, cwd, text: '/compact', mode, model, effort, fast, think, images: [] }) }
const contextSheet = () => loadSheet('Context', 'context', { id, model: st.live ? undefined : st.last?.model }, c => { if (id && !st.live) store.set(maxKey(), c.max); const now = ctxNow() || { used: c.total, percent: c.percent }; return sheet('Context', el('p', { textContent: `${num(now.used)} of ${num(c.max)} tokens (${Math.round(now.percent)}%)` }), bar(now.percent), now.used !== c.total ? el('p', { className: 'hint', textContent: `Measured from the last request. The parts below are Claude Code's estimate (${num(c.total)} in all).` }) : null, ...c.parts.map(p => kv(p.name, num(p.tokens))), c.auto ? el('p', { className: 'hint', textContent: `Older messages are summarized automatically near ${num(c.auto)}.` }) : null, id ? btn('pri', 'Compact now', () => { close(); compact() }) : null, done()) })
const usd = n => '$' + (n >= 100 ? Math.round(n) : (n || 0).toFixed(2))
const today = () => new Date().toLocaleDateString('sv')
// Stats (from R1ftzy/pocket): what the chats would cost at API prices, per day, chat and model. The server reads it in a separate process.
let statRange = '14'
function statsSheet() {
  const box = el('div', { className: 'stats' }, el('p', { className: 'hint', textContent: 'Reading your chats…' })), acct = el('div')
  sheet('Stats', box, acct, done())
  $('sheet').classList.add('wide')   // on a wide screen Stats is a page the width of the chat
  let stat = null, u = null
  const money = n => n >= 1000 ? '$' + Math.round(n).toLocaleString('en') : n >= 100 ? '$' + n.toFixed(0) : '$' + n.toFixed(2), tk = n => n >= 1e9 ? (n / 1e9).toFixed(1) + 'B' : num(n)
  const nice = m => { const x = m.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-|$)/); return x ? `${x[1][0].toUpperCase() + x[1].slice(1)} ${x[2]}${x[3] ? '.' + x[3] : ''}` : m }
  const iso = d => d.toLocaleDateString('sv'), name = id => list.find(s => s.id === id)?.title || 'Another chat'
  const tile = (n, v, s) => el('div', { className: 'stile' }, el('small', { textContent: n }), el('b', { textContent: v }), s ? el('small', { textContent: s }) : null)
  const days = n => { const out = [], d = new Date(stat.today + 'T12:00'); d.setDate(d.getDate() - n + 1); for (let i = 0; i < n; i++, d.setDate(d.getDate() + 1)) { const m = stat.days[iso(d)] || {}; out.push({ k: iso(d), m, v: Object.values(m).reduce((a, b) => a + b, 0), d: new Date(d) }) } return out }
  const sum = n => days(n).reduce((a, x) => a + x.v, 0)
  function chart() {
    const l = days(+statRange), top = Math.max(...l.map(x => x.v), .01), tip = el('div', { className: 'ctip' })
    const say = x => tip.replaceChildren(el('b', { textContent: money(x.v) }), ` ${x.d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}`, el('small', { textContent: Object.entries(x.m).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([m, v]) => `${nice(m)} ${money(v)}`).join(' · ') }))
    const bars = el('div', { className: 'cbars' }, ...l.map((x, i) => { const f = el('i'); f.style.height = Math.max(x.v ? 2 : 0, x.v / top * 100) + '%'; const b = el('button', { onclick: () => pick(i), onpointerenter: e => e.pointerType === 'mouse' && pick(i) }, f); b.setAttribute('aria-label', `${x.k}: ${money(x.v)}`); return b }))
    const pick = i => { [...bars.children].forEach((b, n) => b.classList.toggle('on', n === i)); say(l[i]) }; pick(l.length - 1)
    return el('div', { className: 'chart' }, tip, bars, el('div', { className: 'cax' }, el('span', { textContent: l[0].d.toLocaleDateString([], { day: 'numeric', month: 'short' }) }), el('span', { textContent: 'Today' })))
  }
  let all = false
  function draw() {
    if (!stat || !box.isConnected) return
    const chats = Object.entries(stat.chats).sort((a, b) => b[1].hour - a[1].hour || b[1].today - a[1].today || b[1].cost - a[1].cost), some = all ? chats : chats.slice(0, 8), max = Math.max(...some.map(c => c[1].cost), .01)
    const lim = (u?.limits || store.get('usage', null)?.limits || []).map(limRow)
    const rows = el('div', { className: 'hcard schats' }, ...some.map(([cid, c]) => { const w = el('i'); w.style.width = c.cost / max * 100 + '%'; return el('button', { className: 'hrow', onclick: () => { close(); openChat(cid) } }, el('span', { className: 'ht' }, el('b', { textContent: name(cid) }), el('small', { textContent: [c.hour ? `${money(c.hour)} in the last hour` : '', c.today ? `${money(c.today)} today` : '', `${tk(c.tokens)} tokens`].filter(Boolean).join(' · ') }), el('span', { className: 'sbar' }, w)), el('b', { className: 'num', textContent: money(c.cost) })) }),
      !all && chats.length > 8 ? el('button', { className: 'hrow smore', onclick: () => { all = true; draw() }, textContent: `Show all ${chats.length}` }) : null)
    const models = Object.entries(stat.models).sort((a, b) => b[1].month - a[1].month).filter(m => m[1].cost > 0 || m[1].out)
    box.replaceChildren(...[lim.length ? el('div', { className: 'hcard slim2' }, ...lim) : null,
      el('div', { className: 'stiles' }, tile('Today', money(sum(1))), tile('7 days', money(sum(7))), tile('30 days', money(sum(30))), tile('All time', money(stat.total.cost), `${tk(stat.total.in + stat.total.out + stat.total.read)} tokens`)),
      el('div', { className: 'hcard sch' }, el('div', { className: 'line' }, el('span', { className: 'lbl', textContent: 'Cost per day' }), segment('Days', [['14', '14 d'], ['30', '30 d'], ['90', '90 d']], () => statRange, v => { statRange = v; draw() })), chart()),
      h3('Chats'), rows, h3('Models, 30 days'), el('div', { className: 'hcard' }, ...models.map(([m, x]) => el('div', { className: 'srow' }, el('span', { className: 'ht' }, el('b', { textContent: nice(m) }), el('small', { textContent: `${tk(x.out)} written · ${tk(x.in + x.read)} read, all time` })), el('b', { className: 'num', textContent: money(x.month) })))),
      el('p', { className: 'hint', textContent: 'What this would cost at API prices. A Claude plan is a fixed price.' })].filter(Boolean))
  }
  // Account details, as the old Usage sheet showed them.
  req('usage', here()).then(x => { u = x; store.set('usage', { at: Date.now(), limits: x.limits }); if (!acct.isConnected) return; draw()
    acct.replaceChildren(...[h3('Account'), x.email ? kv('Account', x.email) : null, x.plan ? kv('Plan', x.plan) : null, x.lines ? kv('Lines changed in this run', `+${x.lines[0]} −${x.lines[1]}`) : null, kv('Claude Code', x.version || ''), kv('Folder', short(cwd)), id ? kv('Chat ID', id) : null].filter(Boolean)) }).catch(() => {})
  ;(async () => { while (box.isConnected) {      // fresh numbers every 30 s while the sheet is open
    if (!document.hidden) try { stat = await req('stats'); draw() } catch (e) { if (!stat) box.replaceChildren(el('p', { className: 'hint', textContent: e.message })) }
    await new Promise(r => setTimeout(r, 30e3)) } })()
}
const usageSheet = statsSheet
function mcpSheet() {
  const names = { connected: 'Connected', failed: 'Failed', 'needs-auth': 'Needs sign-in. Do this in a terminal with /mcp', pending: 'Still connecting', disabled: 'Off' }
  loadSheet('MCP servers', 'mcp', here(), function fill(s, draw) {
    const go = a => { busyToast('Working…'); draw({ ...here(), ...a }).then(() => { if ($('toast').textContent === 'Working…') $('toast').hidden = true }) }
    sheet('MCP servers', ...(s.length ? s.flatMap(x => [toggle(x.name, (names[x.status] || x.status) + (x.tools.length ? ` · ${x.tools.length} tools` : '') + (x.error ? ` · ${x.error}` : ''), x.status !== 'disabled', v => go({ name: x.name, act: v ? 'on' : 'off' })), x.status === 'failed' ? btn('sec', `Reconnect ${x.name}`, () => go({ name: x.name, act: 'reconnect' })) : null]) : [el('p', { textContent: 'No MCP servers are set up.' })]), done())
  })
}
const styleSheet = () => loadSheet('Output style', 'style', here(), function fill(s, draw) { sheet('Output style', ...s.all.map(n => keepOpen(n === 'default' ? 'Default' : n, '', n === s.now, () => draw({ ...here(), set: n }))), el('p', { className: 'hint', textContent: 'Saved for this folder. It applies to new chats and to chats you reopen.' }), done()) })
// ---------- agents and background commands of this chat ----------
let jobs = [], jobsBox = null
const jobLive = j => j.status === 'running', jobKind = j => j.type === 'local_agent' ? j.agent || 'Agent' : j.type === 'local_bash' ? 'Command' : String(j.type || 'Task').replace(/^local_/, '').replaceAll('_', ' ')
const span = ms => { const t = Math.max(0, Math.round(ms / 1000)); return t < 60 ? `${t} s` : t < 3600 ? `${Math.floor(t / 60)} min ${t % 60} s` : `${Math.floor(t / 3600)} h ${Math.floor(t % 3600 / 60)} min` }
const tokens = n => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M tokens` : n >= 1000 ? `${Math.round(n / 1000)}k tokens` : `${n} tokens`
const jobFacts = j => [jobKind(j), jobLive(j) ? span(Date.now() - j.started) : { completed: 'Done', failed: 'Failed', stopped: 'Stopped' }[j.status] + (j.ended > j.started ? ` after ${span(j.ended - j.started)}` : ''), j.uses ? `${j.uses} step${j.uses > 1 ? 's' : ''}` : '', j.tokens ? tokens(j.tokens) : ''].filter(Boolean).join(' · ')
function drawJobs() {
  const on = jobs.filter(jobLive), a = on.filter(j => j.type === 'local_agent').length, c = on.length - a, n = (k, w) => k ? `${k} ${w}${k > 1 ? 's' : ''}` : ''
  if ($('jobs').hidden !== !on.length) { $('jobs').hidden = !on.length; foot() }
  $('jobs').children[0].textContent = on.length; $('jobs').children[1].textContent = `${[n(a, 'agent'), n(c, a ? 'command' : 'background task')].filter(Boolean).join(' and ')} running`
  for (const j of jobs) { const d = j.tool && tools.get(j.tool); if (!d) continue; d.agent ||= j.type === 'local_agent' ? j.id : null
    let t = d.querySelector('summary .prog'); if (jobLive(j) && j.type === 'local_agent') { if (!t) d.firstChild.append(t = el('em', { className: 'prog' })); t.textContent = j.now || 'Starting…' } else t?.remove() }
  if (jobsBox?.isConnected) fillJobs()
}
function fillJobs() {
  const rows = jobsBox.rows, part = (t, l) => l.length ? [jobsBox.heads[t] ??= el('h3', { textContent: t }), ...l.map(j => {
    let r = rows.get(j.id)
    if (!r) { r = el('div', { className: 'x job' }, el('button', { className: 'opt', onclick: () => jobView(j.id, j.about) }, el('span'), el('small', { className: 'now' }), el('small', { className: 'facts' }))); rows.set(j.id, r) }
    const [name, now, facts] = r.firstChild.children, txt = (n, v) => { if (n.textContent !== v) n.textContent = v; n.hidden = !v }
    txt(name, j.about || jobKind(j)); txt(now, jobLive(j) ? j.now || '' : ''); txt(facts, jobFacts(j))
    r.classList.toggle('bad', j.status === 'failed')
    const want = jobLive(j) && st.live, stop = r.querySelector('.sec'); if (want && !stop) r.append(btn('sec', 'Stop', e => stopJob(j.id, e.target))); else if (!want) stop?.remove()
    return r })] : []
  const kids = [...part('Running', jobs.filter(jobLive)), ...part('Finished', jobs.filter(j => !jobLive(j)))]
  if (!kids.length) kids.push(jobsBox.none ??= el('p', { textContent: 'No agents or background commands in this chat yet.' }))
  if (kids.length !== jobsBox.children.length || kids.some((k, i) => k !== jobsBox.children[i])) jobsBox.replaceChildren(...kids)
}
async function stopJob(job, b) { b.disabled = true; b.textContent = 'Stopping…'; try { await req('tasks', { id, stop: job }) } catch (e) { toast(e.message); b.disabled = false; b.textContent = 'Stop' } }
function tasksSheet() {
  jobsBox = Object.assign(el('div', { className: 'jobs' }), { rows: new Map(), heads: {} }); fillJobs()
  sheet('Tasks and agents', jobsBox, st.busy && st.live ? btn('sec', 'Move current work to the background', async () => { try { await req('tasks', { id, background: true }); toast('Moved to the background') } catch (e) { toast(e.message) } }) : null, done())
}
// One agent's transcript or one command's output, followed live while it runs.
function jobView(job, about) {
  const chat = id, find = () => jobs.find(j => j.id === job), out = el('div', { className: 'jobout' }), facts = el('p', { className: 'facts' }), agent = find()?.type !== 'local_bash', kids = []
  let seen = 0, last = null, busy = false
  const stop = find() && jobLive(find()) && st.live ? btn('sec', 'Stop', e => stopJob(job, e.target)) : null
  out.append(el('p', { className: 'hint', textContent: 'Loading…' }))
  sheet(about || 'Task', facts, out, el('div', { className: 'btns' }, btn('sec', 'All tasks', tasksSheet), stop), done())
  const step = async () => {
    if (!out.isConnected || id !== chat) return clearInterval(timer)
    const j = find(); facts.textContent = j ? [jobFacts(j), jobLive(j) ? j.now : ''].filter(Boolean).join(' · ') : ''; if (!j || !jobLive(j)) stop?.remove()
    if (busy || !up || (last === 'over' )) return
    busy = true; const over = !j || !jobLive(j)
    try {
      const d = await req(agent ? 'agent' : 'output', agent ? { id: chat, agent: job } : { id: chat, job }), s = scroller(), low = s.scrollHeight - s.scrollTop - s.clientHeight < 60
      if (!out.isConnected) return
      if (agent) { if (d.length < seen || d.length === 400 || !seen) { out.replaceChildren(); seen = 0 } if (d.length) renderInto(out, d.slice(seen)); else out.replaceChildren(el('p', { className: 'hint', textContent: over ? 'This transcript is not available.' : 'Nothing to show yet.' })); seen = d.length }
      else { const t = d?.text || ''; if (out.was !== t || !out.was) { out.was = t; out.replaceChildren(...(d?.cut ? [el('p', { className: 'hint', textContent: 'Only the end is shown.' })] : []), t ? el('pre', { textContent: t }) : el('p', { className: 'hint', textContent: d ? 'No output yet.' : 'The output is not available.' })) } }
      if (low && !over) s.scrollTop = s.scrollHeight
      if (over) last = 'over'
    } catch (e) { if (!seen && !out.was) out.replaceChildren(el('p', { className: 'hint', textContent: e.message })) } finally { busy = false }
  }
  const timer = setInterval(step, 1500); step()
}
$('jobs').onclick = tasksSheet
setInterval(() => { if (!document.hidden && jobsBox?.isConnected && jobs.some(jobLive)) fillJobs() }, 1000)
function renderInto(box, items) { for (const i of items) if (i.k === 'text') box.append(md(i.text)); else if (i.k === 'user') box.append(el('p', { textContent: i.text })); else if (i.k === 'tool') { const [a, b] = label(i.name, i.input), d = el('details', {}, el('summary', {}, el('b', { textContent: a }), el('span', { textContent: b || '' }))); d.ontoggle = () => { if (d.open && d.children.length < 2) d.append(detail(i.name, i.input)) }; box.append(d) } return box }
const changesSheet = () => loadSheet('Files changed', 'changes', { id }, fs => sheet('Files changed', ...(fs.length ? fs.map(f => { const d = el('details', {}, el('summary', {}, el('b', { textContent: base(f.file) }), el('span', { textContent: `${f.edits.length} edit${f.edits.length > 1 ? 's' : ''}` }))); d.ontoggle = () => { if (d.open && d.children.length < 2) d.append(btn('sec', 'Open file', () => fileSheet(f.file)), ...f.edits.map(e => detail(e.name, e.input))) }; return d }) : [el('p', { textContent: 'Claude has not edited files in this chat. Changes made by commands are not listed.' })]), done()))
const marksSheet = () => loadSheet('Bookmarks', 'marks', { id }, function fill(l, draw) { marks = l; sheet('Bookmarks', ...(l.length ? l.map((m, i) => { const d = el('details', {}, el('summary', {}, el('span', { textContent: m.text.slice(0, 90) }))); d.ontoggle = () => { if (d.open && d.children.length < 2) d.append(md(m.text), btn('sec', 'Remove bookmark', () => draw({ id, del: i }))) }; return d }) : [el('p', { textContent: 'Use the bookmark button under a reply to keep it here.' })]), done()) })
function rewindList() {
  const us = [...$('log').querySelectorAll('.user')].reverse()
  sheet('Rewind', el('p', { textContent: 'Choose the message to go back to.' }), ...(us.length ? us.slice(0, 60).map(u => opt(u.textContent.slice(0, 140) || 'Photo', '', false, () => { u.classList.remove('long'); u.click() })) : [el('p', { textContent: 'No messages yet.' })]), shut())
}
function findSheet() {
  const inp = el('input', { type: 'search', placeholder: 'Words to find' }), box = el('div'); inp.setAttribute('aria-label', 'Words to find'); let t
  inp.oninput = () => { clearTimeout(t); t = setTimeout(async () => { const q = inp.value.trim(); if (!q) return box.replaceChildren(); try { const r = await req('find', { id, q }); if (inp.value.trim() !== q) return
    box.replaceChildren(...(r.length ? r.map(h => opt(h.who === 'user' ? 'You' : 'Claude', h.text, false, () => jump(h, q))) : [el('p', { textContent: 'No matches' })])) } catch (e) { toast(e.message) } }, 250) }
  sheet('Find in this chat', el('div', { className: 'find' }, inp), box); inp.focus()
}
let after = null
function jump(h, q) {
  const look = () => { const s = q.toLowerCase(), want = h.text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '').slice(0, 60), all = [...$('log').querySelectorAll(h.who === 'user' ? '.user' : '.msg')].filter(n => n.textContent.toLowerCase().includes(s)); const n = all.find(n => n.textContent.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '').includes(want)) || all[0]; if (!n) return toast('Could not scroll to that message'); stick = false; n.classList.remove('long'); n.scrollIntoView({ block: 'center' }); n.classList.add('hit') }
  if (h.back <= loaded) return look()
  after = look; stick = false; tx({ t: 'open', id, limit: h.back + 50 })
}
function sideSheet() {
  const q = el('textarea', { className: 'small', placeholder: 'Your question' }), out = el('div'); q.setAttribute('aria-label', 'Your question'); const chat = id
  const ask = btn('pri', 'Ask', async () => { if (!q.value.trim()) return; ask.disabled = true; out.replaceChildren(el('p', { textContent: 'Thinking…' })); try { out.replaceChildren(md(await req('side', { id: chat, text: q.value.trim() }))) } catch (e) { out.replaceChildren(el('p', { textContent: e.message })) } ask.disabled = false })
  sheet('Side question', el('p', { textContent: 'Claude sees this chat, but the question and answer are not added to it.' }), q, ask, out, shut()); q.focus()
}
async function exportChat() {
  sheet('Export', el('p', { textContent: 'Loading…' }), shut())
  try { const r = await req('export', { id }); if (!panel) return; const name = r.title.replace(/[^\p{L}\p{N} _-]+/gu, '').trim().slice(0, 60) || 'chat', f = new File([r.text], name + '.md', { type: 'text/markdown' })
    sheet('Export', el('p', { textContent: `${num(r.text.length)} characters. Tool output is left out.` }), btn('pri', 'Save file', () => { const a = el('a', { href: URL.createObjectURL(f), download: f.name }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); close() }), navigator.canShare?.({ files: [f] }) ? btn('sec', 'Share', () => navigator.share({ files: [f] }).catch(() => {})) : null, btn('sec', 'Copy', () => { copyText(r.text); close() }), btn('sec', 'Cancel', close))
  } catch (e) { toast(e.message) }
}
const memorySheet = () => loadSheet('Instructions and memory', 'memory', here(), l => sheet('Instructions and memory', ...l.map(m => opt(m.name, m.about, false, () => fileSheet(m.path, false, true))), shut()))
async function fileSheet(p, quiet, edit) {
  let f; try { f = await req('read', { ...here(), path: p }) } catch (e) { return toast(e.message) }
  if (f.missing && !edit) return quiet ? undefined : toast('The file is no longer there')
  const name = base(f.path), where = el('p', { textContent: short(f.path) })
  if (f.image) { const im = el('img', { src: f.image, alt: name }); return sheet(name, where, im, done()) }
  const editor = () => { const t = el('textarea', { value: f.text, spellcheck: false }); t.setAttribute('aria-label', 'File text'); const s = btn('pri', 'Save', async () => { s.disabled = true; try { f.mtime = await req('write', { path: f.path, text: t.value, mtime: f.mtime }); f.text = t.value; close(); toast('Saved') } catch (e) { toast(e.message) } s.disabled = false }); sheet(name, where, t, s, btn('sec', 'Cancel', close)) }
  if (f.missing || edit) return editor()
  const code = el('code'), l = name.split('.').pop().toLowerCase(), body = /^(md|markdown)$/.test(l) ? md(f.text) : el('pre', {}, code)
  if (code.isConnected || body.contains(code)) { if (hljs.getLanguage(l) && f.text.length < 200000) code.innerHTML = hljs.highlight(f.text, { language: l }).value; else code.textContent = f.text }
  sheet(name, where, body, btn('pri', 'Edit', editor), btn('sec', 'Copy', () => copyText(f.text)), shut())
}
const WHERE = { user: 'All projects', project: 'This folder, shared', local: 'This folder, only you' }, KIND = { allow: 'Allow', ask: 'Ask', deny: 'Deny' }
const rulesSheet = () => loadSheet('Permission rules', 'rules', here(), r => {
  sheet('Permission rules', ...(r.rules.length ? r.rules.map(x => el('div', { className: 'x' }, el('div', { className: 'opt' }, `${KIND[x.kind]} ${x.rule}`, el('small', { textContent: WHERE[x.where] })), btn('sec', 'Remove', async () => { try { await req('dropRule', { ...here(), ...x }); rulesSheet() } catch (e) { toast(e.message) } }))) : [el('p', { textContent: 'No rules are saved.' })]), btn('sec', 'Add a rule', addRule),
    sect('Hooks'), ...(r.hooks.length ? r.hooks.map(h => el('div', { className: 'opt' }, h.event + (h.matcher ? ` · ${h.matcher}` : ''), el('small', { textContent: `${WHERE[h.where]}: ${h.run}` }))) : [el('p', { textContent: 'No hooks are set up.' })]), done())
})
function addRule() {
  let kind = 'allow', where = 'local'; const inp = el('input', { placeholder: 'Bash(npm test:*)', autocapitalize: 'off', spellcheck: false }); inp.setAttribute('aria-label', 'Rule')
  const seg = (o, get, set) => { const d = el('div', { className: 'seg' }), draw = () => d.replaceChildren(...Object.entries(o).map(([k, n]) => keepOpen(n, '', get() === k, () => { set(k); draw() }))); draw(); return d }
  sheet('Add a rule', inp, sect('What happens'), seg(KIND, () => kind, v => { kind = v }), sect('Where it applies'), seg(WHERE, () => where, v => { where = v }), btn('pri', 'Add', async () => { try { await req('addRule', { ...here(), kind, where, rule: inp.value }); rulesSheet() } catch (e) { toast(e.message) } }), btn('sec', 'Cancel', rulesSheet))
}
const pinChat = chat => { const p = store.get('pins', []); store.set('pins', p.includes(chat) ? p.filter(x => x !== chat) : [chat, ...p]); drawList() }
// VS Code here is code-server: open the chat's folder there and copy the command that resumes this chat in its terminal.
async function toVsCode(s) {
  const code = location.pathname.includes('/proxy/') ? location.pathname.split('/proxy/')[0] + '/' : ''
  await copyText(`claude --resume ${s.id}`); toast('Resume command copied. Paste it in the VS Code terminal.')
  if (code) open(`${code}?folder=${encodeURIComponent(s.cwd)}`, '_blank', 'noopener')
}
function chatSheet(s) {
  const inp = el('input', { value: s.title }); inp.setAttribute('aria-label', 'Chat name'); const call = (n, a) => req(n, { id: s.id, ...a }).catch(e => toast(e.message))
  sheet('Chat', el('p', { textContent: short(s.cwd) }), inp, btn('pri', 'Rename', () => { close(); const t = inp.value.trim(); if (t) { if (s.id === id) { title = t; paint() } tx({ t: 'rename', id: s.id, title: t }) } }),
    btn('sec', store.get('pins', []).includes(s.id) ? 'Unpin' : 'Pin to the top', () => { close(); pinChat(s.id) }), btn('sec', 'Continue in VS Code', () => { close(); toVsCode(s) }),
    btn('sec', s.unread ? 'Mark as read' : 'Mark as unread', () => { close(); call('unread', { on: !s.unread }) }), btn('sec', s.archived ? 'Move out of archive' : 'Archive', () => { close(); call('archive', { on: !s.archived }) }), btn('sec', 'Copy chat ID', () => { close(); copyText(s.id) }),
    btn('sec danger', 'Delete', () => sheet('Delete this chat?', el('p', { textContent: `“${s.title}” is deleted from the box. This cannot be undone.` }), btn('sec danger', 'Delete', async () => { close(); try { await req('remove', { id: s.id }); if (s.id === id) newChat() } catch (e) { toast(e.message) } }), btn('pri', 'Keep it', close))))
}

function paintWork() {
  $('work').hidden = !st.busy || asks.length > 0 || (partial?.k === 'text' && partial.text)
  const q = where && !st.live && st.queued || 0; $('queued').hidden = !q; $('queued').textContent = q ? `${q} message${q > 1 ? 's' : ''} queued in ${where}. The text shows here when Claude picks ${q > 1 ? 'them' : 'it'} up.` : ''
  $('work').classList.toggle('thinking', partial?.k === 'think'); const pose = partial?.k === 'think' ? 'stand' : 'type', c = $('work').querySelector('.clawd')
  if (!c.classList.contains(pose)) c.replaceWith(clawd(pose))
  const cur = [...tools.values()].reverse().find(d => d.classList.contains('run')), secs = turnAt ? Math.max(0, (Date.now() - turnAt) / 1000 | 0) : 0
  const took = secs ? ` · ${secs >= 60 ? (secs / 60 | 0) + 'm ' : ''}${secs % 60}s` : '', step = cur ? ' · ' + cur.querySelector('summary').textContent.trim().slice(0, 90) : ''
  $('work').querySelector('em').textContent = (where && !st.live ? `Working in ${where}` : partial?.k === 'think' ? 'Thinking' : 'Working') + took + step
}
setInterval(() => { if (!$('work').hidden) paintWork() }, 1000)   // the clock in the working line
// Claude finished in the chat you are looking at: two short ticks.
let beat = []
function pulse() { const [i, b] = beat; beat = [id, !!st.busy]; if (b && !st.busy && i === id && !document.hidden) buzz([12, 80, 24]) }
function paint() {
  queueMicrotask(() => { wake(); pulse() })
  loadTokens(); queueMicrotask(tokChip)
  queueMicrotask(suggest); queueMicrotask(ctxChip)   // after this script has finished loading
  const has = T.value.trim() || pics.length || files.length
  document.querySelector('main>header').classList.toggle('chat', !!id)
  $('title').children[0].textContent = id ? title || 'Chat' : 'New chat'
  $('title').children[1].textContent = (id && where ? `Open in ${where} · ` : st.tasks ? `${st.tasks} in background · ` : (ctxNow()?.percent ?? st.percent) >= 50 ? `${Math.round(ctxNow()?.percent ?? st.percent)}% of context used · ` : '') + short(cwd)
  $('sug').hidden = !(st.suggestion && st.live && !st.busy && !has && !asks.length); if ($('sug').lastElementChild.textContent !== (st.suggestion || '')) $('sug').lastElementChild.textContent = st.suggestion || ''
  $('mode').textContent = MODES[mode]?.[0] || mode; $('mode').classList.toggle('danger', mode === 'bypassPermissions')
  const cur = info(model); $('model').textContent = [cur?.value === 'default' ? cur.description.split(' · ')[0] || 'Default' : cur?.name || model || 'Default', effort && cur?.efforts?.includes(effort) ? SHORT[effort] : '', fast && cur?.fast ? '⚡' : ''].filter(Boolean).join('·')
  $('send').disabled = !up || !has || !!pending
  $('stop').hidden = !(st.busy && st.live); $('send').hidden = !$('stop').hidden && !has
  paintWork()
  if (filesOn && filesCwd !== short(cwd)) { filesCwd = short(cwd); filesSheet(cwd) }
}
// iOS does not shrink the page for its keyboard; follow the visible area instead.
const vv = window.visualViewport
// The keyboard is open when the visible height drops well below the tallest seen at this width (rotation resets it).
// Second check for phones where the height never drops while the page watches (full screen): a focused text field on a touch screen with much less height than the screen.
let tallest = 0, wide0 = 0, touch = matchMedia('(pointer:coarse)')
const vk = navigator.virtualKeyboard
// Installed full-screen app on Android: the window is the whole screen (911 px on the test phone), but with the keyboard open Android can
// take the strip under the keyboard (48 px) out of the window. The keyboard still reports its height with that strip (336 px), so the
// strip must not be subtracted a second time. Measured on the phone: window 863, keyboard 336, real keyboard top at 575 = 863 - (336 - 48).
const fullApp = matchMedia('(display-mode:fullscreen)')
const navLost = kh => { const lost = outerHeight - innerHeight; return fullApp.matches && !document.fullscreenElement && lost >= 2 && lost < Math.min(120, kh / 2) ? Math.floor(lost) : 0 }
const fit = () => { if (vv.scale > 1.01) return; const k = vk?.overlaysContent ? vk.boundingRect : null, kh = k?.height > 0 ? k.height - navLost(k.height) : 0, h = kh ? innerHeight - kh : vv.height; if (vv.width !== wide0) { wide0 = vv.width; tallest = 0 } tallest = Math.max(tallest, vv.height); document.documentElement.classList.toggle('kb', k?.height > 0 || vv.height < tallest - 150 || (touch.matches && /^(TEXTAREA|INPUT)$/.test(document.activeElement?.tagName) && vv.height < screen.height * 0.72)); document.documentElement.style.setProperty('--vh', h + 'px'); document.documentElement.style.setProperty('--kb', kh + 'px'); scrollTo(0, 0); if (stick) bottom(); queueMicrotask(() => { foot(); suggest() }) }
// Chrome on Android can measure its keyboard (VirtualKeyboard API): the page then ends exactly at the keyboard's top.
// If it reports nothing while a text field has focus, give the resizing back to the browser.
if (vk) { vk.overlaysContent = true; vk.addEventListener('geometrychange', fit); document.addEventListener('focusin', e => { if (touch.matches && /^(TEXTAREA|INPUT)$/.test(e.target.tagName)) setTimeout(() => { if (vk.overlaysContent && document.activeElement === e.target && !vk.boundingRect.height) { vk.overlaysContent = false; fit() } }, 900) }) }
if (vv) { vv.addEventListener('resize', fit); addEventListener('resize', fit); for (const e of ['focusin', 'focusout']) document.addEventListener(e, () => setTimeout(fit, 350)) }   // the keyboard takes a moment to open

$('log').addEventListener('click', e => { const a = e.target.closest('.md code'); if (a && !a.closest('pre') && /^[~.\w/-]*[\w-]+\.\w{1,8}(:\d+)?$/.test(a.textContent) && !getSelection().toString()) fileSheet(a.textContent.replace(/:\d+$/, ''), true) })
window.pocketStarted = true
// Full screen (Settings, Layout): browsers allow it only from a tap, so after opening or leaving it, the next tap enters it again.
// The phone's picker and a full-screen request in the same tap fight, and the picker loses: leave full screen first, come back on a later tap.
let picking = 0
function pickFile(input) {
  picking = Date.now(); $(input).click()
  // Shortcut: tells you when the picker returns nothing, until the cause on the phone is known.
  const back = () => { if (document.hidden) return; document.removeEventListener('visibilitychange', back); setTimeout(() => { if (picking && Date.now() - picking > 1500) { picking = 0; toast('No photo came back from the picker') } }, 1500) }
  document.addEventListener('visibilitychange', back)
}
// Chrome shows its "swipe to exit full screen" notice on every requestFullscreen, and the photo picker ends full screen.
// So: never when the installed app is already full screen by itself, and at most once per opening otherwise.
let wentFull = false
const nativeFull = () => !document.fullscreenElement && matchMedia('(display-mode: fullscreen)').matches
function goFull() { if (Date.now() - picking < 2000) return armFull(); if (store.get('full', false) && !document.fullscreenElement && !nativeFull()) { wentFull = true; document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => {}) } }
const armFull = () => { if (store.get('full', false) && !document.fullscreenElement && !wentFull && !nativeFull()) addEventListener('click', goFull, { once: true }) }
document.addEventListener('fullscreenchange', () => { armFull(); if (vv) for (const t of [300, 800, 2500]) setTimeout(fit, t) }); armFull()   // the full-screen notice moves the page for a moment
// Autosuggest: grey text after what you typed. Empty box: Claude's suggested next prompt; "/…": a command; otherwise your latest
// earlier prompt that starts the same way. Slide right on the box, or press Tab or →, to take it.
const ghost = el('div', { id: 'ghost' }); ghost.setAttribute('aria-hidden', 'true'); T.before(ghost)
let prompts = store.get('prompts', []), ghostText = '', slide = null
const loadPrompts = () => Date.now() - store.get('promptsAt', 0) < 30 * 60e3 ? null : req('prompts').then(p => { prompts = p; store.set('prompts', p); store.set('promptsAt', Date.now()) }, () => {})   // the phone keeps them: no scan on every reconnect
function suggest() {
  const v = T.value; let g = ''
  if (document.activeElement === T && T.selectionStart === v.length && T.selectionEnd === v.length) {
    if (/^\/[\w:.-]*$/.test(v)) { const f = v.slice(1).toLowerCase(), c = commands.find(c => c.name.toLowerCase().startsWith(f)); g = c ? c.name.slice(f.length) + ' ' : '' }
    else if (v.trim().length >= 2) { const lv = v.toLowerCase(), p = prompts.find(p => p.length > v.length && p.toLowerCase().startsWith(lv)); g = p ? p.slice(v.length) : '' }
  }
  ghostText = g; ghost.hidden = !g; if (!g) return
  const cs = getComputedStyle(T)
  Object.assign(ghost.style, { top: T.offsetTop + 'px', left: T.offsetLeft + 'px', width: T.offsetWidth + 'px', height: T.offsetHeight + 'px', font: cs.font, padding: cs.padding, letterSpacing: cs.letterSpacing })
  ghost.replaceChildren(el('span', { textContent: v }), el('i', { textContent: g })); ghost.scrollTop = T.scrollTop
}
function takeGhost() { if (ghostText) put(T.value + ghostText) }
T.addEventListener('focus', suggest); T.addEventListener('blur', () => { ghost.hidden = true }); T.addEventListener('scroll', () => { ghost.scrollTop = T.scrollTop })
document.addEventListener('selectionchange', () => { if (document.activeElement === T) suggest() })
T.addEventListener('pointerdown', e => { slide = e.pointerType === 'touch' ? { x: e.clientX, y: e.clientY } : null })
T.addEventListener('pointerup', e => { if (slide && ghostText && e.clientX - slide.x > 50 && Math.abs(e.clientY - slide.y) < 40) takeGhost(); slide = null })
// Context chip in the message box: how full this chat's context is. Read when a chat opens and each time Claude finishes; tap for the breakdown.
let ctxFor = null
// Live chats and VS Code chats report the tokens of their last request (st.used); the size of the window comes from Claude Code once per chat.
const maxKey = () => 'ctxmax.' + (st.last?.model || id)   // the window size belongs to the model
const ctxNow = () => { const max = st.max || (id ? store.get(maxKey(), 0) : 0); return st.used && max ? { used: st.used, max, percent: 100 * st.used / max } : null }
function ctxChip() {
  const c = $('ctx'), now = ctxNow(), v = now ? now.percent : st.percent ?? (id ? store.get('ctx.' + id, null) : null)
  c.hidden = !id; c.textContent = v == null ? 'Context' : Math.round(v) + '%'; c.classList.toggle('danger', v >= 80)
  if (!id || !up || st.max || ctxFor === id || (st.busy && st.live) || (now && !st.live)) return
  ctxFor = id; const chat = id, key = maxKey()
  req('context', { id: chat, model: st.last?.model }).then(r => { store.set(key, r.max); store.set('ctx.' + chat, r.percent); if (chat === id) ctxChip() }, () => {})
}
$('ctx').onclick = contextSheet

// Start last, so every function and value above is defined.
if (vv) fit()
hello(); paint(); foot(); bell(); useTile(); tokChip(); if (roomy.matches) tiles()
const h = location.hash.slice(1); if (h) openChat(h, false); else { T.value = store.get('draft.new', ''); grow(); paint() }
connect()
if (wide.matches && filesPos() !== 'popup' && store.get('filesOpen', false)) { const go = setInterval(() => { if (up) { clearInterval(go); openFiles() } }, 100) }
