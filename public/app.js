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

// ---------- haptics: off until you turn them on ----------
const canBuzz = !!navigator.vibrate && matchMedia('(pointer:coarse)').matches
// Small motors need longer pulses before you feel them, so the strength stretches each pulse, not the pauses.
const FORCE = { l: 1, m: 1.9, s: 3.2 }, SNAP = 42    // SNAP: where a switch clicks into place
let buzzEnd = 0
// soft: a notch of a slider. It never cuts off a stronger tick that is still going.
const buzz = (p, soft) => { const t = performance.now(); if (!canBuzz || soft && t < buzzEnd || !store.get('haptics', false)) return; const k = FORCE[store.get('force', 'm')] || 1, l = [p].flat().map((x, i) => i % 2 ? x : Math.round(x * k)); navigator.vibrate(l); buzzEnd = t + l.reduce((a, b) => a + b, 0) + 14 }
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
  ask(m) { if (m.id === id) { if (panel === 'bar') close(); asks.push(m.ask); drawAsks(); navigator.vibrate?.(60) } },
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
async function homeUsage() {
  if (usageBusy || !up || !$('homeIn') || Date.now() - (store.get('usage', null)?.at || 0) < 5 * 60e3) return
  usageBusy = true; try { const u = await req('usage', { cwd }); store.set('usage', { at: Date.now(), limits: u.limits }); drawHome() } catch {} usageBusy = false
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
  const drag = e => { bar.classList.remove('auto'); const p = from(e), v = all[Math.round(p * n)]; if (v !== cur) { cur = v; words(); navigator.vibrate?.(8) } at(p) }
  bar.onpointerdown = e => { if (e.button) return; bar.setPointerCapture(e.pointerId); bar.down = { x: e.clientX, moved: false } }
  bar.onpointermove = e => { if (!bar.down) return; if (!bar.down.moved && Math.abs(e.clientX - bar.down.x) < 5) return; bar.down.moved = true; bar.classList.add('drag'); drag(e) }
  bar.onpointerup = e => { if (!bar.down) return; bar.classList.remove('drag'); bar.down = null; set(all[Math.round(from(e) * n)]); save() }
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
  const n = options.length, bs = options.map(([v, t]) => el('button', { textContent: t, onclick: () => { if (slid) { slid = false; return } set(v); draw(v) } })), d = el('div', { className: 'segm' }, ...bs); d.style.setProperty('--n', n); d.setAttribute('role', 'group'); d.setAttribute('aria-label', name)
  const mark = i => bs.forEach((b, k) => b.setAttribute('aria-pressed', k === i)), at = () => Math.max(0, bs.findIndex(b => b.getAttribute('aria-pressed') === 'true'))
  const draw = (v = get()) => { const i = Math.max(0, options.findIndex(o => o[0] === v)); d.style.setProperty('--i', i); mark(i) }
  // The highlight can also be dragged. It follows the finger, clicks at each choice, and counts when you let go.
  d.addEventListener('pointerdown', e => { if (e.button) return; slid = false; from = { x: e.clientX, i: at(), k: at(), on: false } })
  d.addEventListener('pointermove', e => {
    if (!from) return; const dx = e.clientX - from.x
    if (!from.on) { if (Math.abs(dx) < 7) return; from.on = true; d.setPointerCapture(e.pointerId); d.classList.add('drag') }
    const p = Math.max(0, Math.min(n - 1, from.i + dx / (d.getBoundingClientRect().width / n))), k = Math.round(p); d.style.setProperty('--i', p); if (k !== from.k) { from.k = k; mark(k); buzz(SNAP) }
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
const look = (k, v, again) => { const go = () => { store.set(k, v); applyTheme(); if (again) redraw() }; document.startViewTransition && !still() ? document.startViewTransition(go) : go() }
const part = (k, d) => ({ ...d, ...store.get(k, {}) })
const glassOnly = () => isGlass() ? null : card(line('These settings are for the r1ytm design', 'The Claude design has no glass or background picture', btn('mini', 'Use r1ytm', () => { store.set('colour', null); look('style', 'r1ytm', true) })))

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
// The three designs. The same choice shows in Themes and in Layout.
const designLine = () => line('Design', { claude: 'Claude’s own look: warm, solid panels', r1ytm: 'Dark frosted glass over a soft glow', gpt: 'Like the ChatGPT app: neutral greys, pill shapes' }[store.get('style', 'claude')] || '',
  segment('Design', [['claude', 'Claude'], ['r1ytm', 'Glass'], ['gpt', 'ChatGPT']], () => store.get('style', 'claude'), v => { store.set('colour', null); look('style', v, true) }))
function themesPage() {
  const glass = isGlass(), cur = LOOK.palette().key, tiles = el('div', { className: 'tiles' })
  for (const [k, [n]] of Object.entries(LOOK.COLOURS)) {
    const t = el('button', { className: 'tile' + (k === cur ? ' on' : ''), onclick: () => { for (const x of tiles.children) x.classList.toggle('on', x === t); look('colour', k, true) } }, preview(k), el('span', { className: 'nm', textContent: n }))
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
    canBuzz ? h3('Haptics') : null, canBuzz ? card(flip('Haptic feedback', 'Small vibrations when you tap, slide, and when Claude finishes', () => store.get('haptics', false), v => { store.set('haptics', v); buzz([18, 60, 18]) }),
      line('Strength', 'If you feel nothing, turn off Do Not Disturb and turn on touch feedback in the phone’s settings', segment('Haptic strength', [['l', 'Light'], ['m', 'Medium'], ['s', 'Strong']], () => store.get('force', 'm'), v => { store.set('force', v); buzz([18, 60, 18]) }))) : null,
    h3('Chat'), card(flip('Hide the chat list', 'On a laptop. Ctrl+B does the same', () => store.get('slim', false), v => set('slim', v)), flip('Always centre the message bar', 'Keeps it in the middle of the screen when sidebars are open', () => store.get('centre', false), v => set('centre', v)), flip('Keep the prompt in view', 'The prompt being answered stays at the top while you scroll', () => store.get('pinPrompt', false), v => { set('pinPrompt', v); pin() }), line('Detail', 'How much of Claude’s work you see: replies only, a line for each step, file changes opened, or everything opened', segment('Detail', DEPTH, depth, setDetail)),
      line('Animations', '', segment('Animations', [['auto', 'System'], ['on', 'On'], ['off', 'Off']], () => store.get('motion', 'auto'), v => set('motion', v)))),
    h3('Model'), card(flip('Match VS Code', 'New chats start with the model and effort set in VS Code. Opened chats keep the one they used last', matching, v => { store.set('follow', v); if (v) { picked = false; matchVs() } else if (!st.live) { store.set('model', model); store.set('effort', effort); store.set('fast', fast); store.set('think', think) } paint() }))]
}
const PAGES = [['themes', 'Themes', themesPage], ['glass', 'Glass', glassPage], ['fonts', 'Fonts', fontsPage], ['background', 'Background', bgPage], ['layout', 'Layout', layoutPage], ['alerts', 'Alerts', alerts]]
let setPage = 'themes'
function redraw() { if ($('set').open) drawPage(true) }
function drawPage(keep) {
  const pane = $('setin').querySelector('.pane'), y = pane.scrollTop, [k, n, f] = PAGES.find(p => p[0] === setPage)
  for (const b of $('setin').querySelectorAll('.snav button')) { b.classList.toggle('on', b.dataset.k === k); b.setAttribute('aria-current', b.dataset.k === k ? 'page' : 'false'); if (b.dataset.k === k) b.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }
  pane.replaceChildren(el('h2', { textContent: n }), ...f().filter(Boolean))
  pane.scrollTop = keep ? y : 0; if (!keep) { pane.classList.remove('in'); void pane.offsetWidth; pane.classList.add('in') }
}
function settings(page = setPage) {
  if (page === 'look') page = 'themes'
  const fresh = !$('set').open; setPage = page
  if (fresh) { close(); side(false) }
  if (fresh || !$('setin').querySelector('.snav')) {
    const x = el('button', { className: 'ic', onclick: close }, icon('M6 6l12 12M18 6L6 18')); x.setAttribute('aria-label', 'Close settings')
    const logo = icon('M3 17v2h6v-2H3zM3 5v2h10V5H3zm10 16v-2h8v-2h-8v-2h-2v6h2zM7 9v2H3v2h4v2h2V9H7zm14 4v-2H11v2h10zm-6-4h2V7h4V5h-4V3h-2v6z'); logo.classList.add('solid')
    let sure = 0; const rs = btn('mini plain', 'Reset look', () => {
      if (!sure) { rs.textContent = 'Tap again to reset'; sure = setTimeout(() => { sure = 0; rs.textContent = 'Reset look' }, 3000); return }
      clearTimeout(sure); sure = 0; rs.textContent = 'Reset look'
      const go = () => { for (const k of ['style', 'theme', 'oled', 'colour', 'colors', 'glass', 'fonts', 'bg']) localStorage.removeItem('pocket.' + k); applyTheme(); redraw() }
      document.startViewTransition && !still() ? document.startViewTransition(go) : go(); toast('Look reset. Your picture and font files are kept')
    })
    $('setin').replaceChildren(el('div', { className: 'shead' }, logo, el('div', { className: 'ttl' }, 'Settings', el('small', { textContent: 'Pocket, for the Claude Code on this box' })), x),
      el('nav', { className: 'snav' }, ...PAGES.map(([k, n]) => el('button', { textContent: n, onclick: () => { setPage = k; drawPage(false) } }, ))), el('div', { className: 'pane' }), el('div', { className: 'sfoot' }, rs, btn('pri', 'Done', close)))
    $('setin').querySelectorAll('.snav button').forEach((b, i) => { b.dataset.k = PAGES[i][0] })
  }
  drawPage(false)
  if (fresh) { $('set').showModal(); document.activeElement?.blur() }
}
$('gear').onclick = () => settings()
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
function menu() {
  const inp = el('input', { type: 'search', placeholder: 'Search actions and commands', autocomplete: 'off' }), box = el('div'); inp.setAttribute('aria-label', 'Search actions and commands')
  const c = !!id, A = [
    ['Message', 'Add photos or files', 'Attach from this device', addSheet, 1], ['Message', 'Mention a file', 'Point Claude at a project file', mention, 1],
    ['Files', 'Browse files', 'See the tree, download, change folder', () => openFiles(true), 1],
    ['Chat', 'New chat', 'Start in the same folder', () => { store.set('cwd', short(cwd)); newChat() }, 1], ['Chat', 'Rewind', 'Go back to an earlier message', rewindList, c], ['Chat', 'Copy this chat', 'Continue in a copy, keep the original', () => forkAt(), c],
    ['Chat', 'Side question', 'Ask without adding to the chat', sideSheet, c], ['Chat', 'Find in this chat', '', findSheet, c], ['Chat', 'Continue in VS Code', 'Opens the folder and copies the resume command', () => toVsCode(list.find(x => x.id === id) || { id, cwd }), c], ['Chat', 'Files changed', 'Every edit Claude made in this chat', changesSheet, c], ['Chat', 'Bookmarks', '', marksSheet, c],
    ['Chat', 'Tasks and agents', 'See, stop, or move work to the background', tasksSheet, c], ['Chat', 'Copy last reply', '', () => { const l = [...$('log').querySelectorAll('.acts button')].filter(b => b.mark).pop(); l ? copyText(l.mark) : toast('No reply yet') }, c], ['Chat', 'Export', 'Save or share as a text file', exportChat, c],
    ['Model', 'Model and effort', $('model').textContent, modelSheet, 1], ['Model', 'Permissions', MODES[mode]?.[0] || mode, modeSheet, 1], ['Model', 'Output style', 'How Claude writes its replies', styleSheet, 1], ['Model', 'Context', 'What fills the context window', contextSheet, c], ['Model', 'Compact', 'Summarize older messages to free space', compact, c],
    ['Setup', 'Stats', 'Cost per day, chat and model; plan limits', usageSheet, 1], ['Setup', 'MCP servers', 'Status, on or off, reconnect', mcpSheet, 1], ['Setup', 'Instructions and memory', 'CLAUDE.md and saved notes', memorySheet, 1], ['Setup', 'Permission rules and hooks', '', rulesSheet, 1],
    ['Pocket', 'Settings', 'Themes, colours, fonts, layout', () => settings('look'), 1], ['Pocket', 'Notifications', pushOn() ? 'On' : 'Off', () => settings('alerts'), 1]]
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
