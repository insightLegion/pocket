// Runs before the page is drawn, so the right colours and fonts show at once.
(() => {
  const get = (k, d) => { try { return JSON.parse(localStorage.getItem('pocket.' + k)) ?? d } catch { return d } }
  const put = (k, v) => { try { localStorage.setItem('pocket.' + k, JSON.stringify(v)) } catch {} }
  // The single font choice of earlier versions becomes the font of each part of the page.
  const old = get('font', null)
  if (old && !get('fonts', null)) {
    const B = { inter: 'Inter', manrope: 'Manrope', grotesk: 'Space Grotesk', mono: 'JetBrains Mono' }, f = {}
    if (B[old]) f.ui = f.read = { kind: 'google', name: B[old] }
    if (old === 'news') f.read = { kind: 'google', name: 'Newsreader' }
    put('fonts', f)
  }
  try { localStorage.removeItem('pocket.font') } catch {}

  // name, accent on light, accent on dark, tint, page colour and glow colours of the r1ytm style
  // A pastel rainbow in its own order, between Clay and Graphite. On light the accent is deeper, so that text in it can be read.
  const COLOURS = {
    clay: ['Clay', '#b9522f', '#d97a55', '', '#100d0b', ['#b9522f', '#7a4a2e', '#d97a55', '#5c4a6e']],
    coral: ['r1ytm coral', '#b83a44', '#ff9c9c', '#fa586a', '#0c0a0c', ['#fa586a', '#5856d6', '#7d2f4e', '#30405c']],
    ember: ['Ember', '#a8541c', '#ffc08a', '#ff5e3a', '#0a0303', ['#ff5e3a', '#ff2d55', '#ff9500', '#7a1f12']],
    sunset: ['Sunset', '#80651a', '#fae48c', '#ff9500', '#120814', ['#ff9500', '#ff2d55', '#af52de', '#ffcc00']],
    forest: ['Forest', '#2f7a48', '#a3e6b0', '#3f9a63', '#060d09', ['#34a860', '#1f7a6a', '#7a9c3a', '#1e4a3a']],
    aurora: ['Aurora', '#1f757f', '#95e2ea', '#00c7be', '#04060d', ['#00c7be', '#34c759', '#5856d6', '#30b0ff']],
    ocean: ['Ocean', '#2f69b5', '#9ccaff', '#3d7bd9', '#060b16', ['#3d7bd9', '#30b0ff', '#5856d6', '#1b4f72']],
    violet: ['Violet', '#5f55c4', '#b7b3ff', '#7a5cff', '#0a0814', ['#7a5cff', '#b05cff', '#4456d6', '#3c2a78']],
    nebula: ['Nebula', '#8a45ac', '#dbb0fa', '#c45cd6', '#04030c', ['#5856d6', '#ff6ec7', '#007aff', '#af52de']],
    candy: ['Candy', '#b03a72', '#ffb0d5', '#ff6ec7', '#1a0f1f', ['#ff6ec7', '#ff2d55', '#ff8fab', '#d6214f']],
    graphite: ['Graphite', '#3f4148', '#d3d5dc', '#808592', '#0a0a0c', ['#4a4d57', '#33363f', '#5b5f6b', '#26282f']],
  }
  const SIZES = { text: { s: '.94', m: '1', l: '1.15', x: '1.3' }, code: { s: '.9', m: '1', l: '1.15', x: '1.3' }, ui: { s: '.9', m: '1', l: '1.15', x: '1.3' }, width: { n: '680px', m: '820px', w: '1040px', f: '2400px' } }
  const GLASS = { alpha: 50, blur: 28, sat: 200, rim: 8, radius: 22 }
  const BG = { kind: 'theme', color: '#101014', glows: ['#00c7be', '#5856d6', '#ff2d55'], dim: 35, blur: 0, name: '' }
  const UI = 'system-ui,-apple-system,Roboto,sans-serif', MONO = 'Cascadia,ui-monospace,"Roboto Mono",Menlo,monospace'
  const LOCAL = { Inter: 'Inter', Manrope: 'Manrope', 'Space Grotesk': 'Grotesk', Newsreader: 'News', 'JetBrains Mono': 'Jet', 'Cascadia Mono': 'Cascadia' }    // shipped with Pocket
  const GOOGLE = ['Inter', 'Manrope', 'Space Grotesk', 'Newsreader', 'Geist', 'Roboto', 'Poppins', 'Montserrat', 'DM Sans', 'Outfit', 'Plus Jakarta Sans', 'Figtree', 'Urbanist', 'Sora', 'Lexend', 'Bricolage Grotesque',
    'Rubik', 'Nunito', 'Work Sans', 'Lato', 'Open Sans', 'Syne', 'Lora', 'Merriweather', 'Fraunces', 'Source Serif 4', 'Literata', 'EB Garamond', 'Atkinson Hyperlegible', 'Pixelify Sans', 'Comfortaa']
  const GOOGLE_CODE = ['Cascadia Mono', 'JetBrains Mono', 'Cascadia Code', 'Victor Mono', 'Martian Mono', 'Red Hat Mono', 'Ubuntu Mono', 'Fragment Mono', 'Intel One Mono', 'Azeret Mono', 'Sometype Mono', 'Spline Sans Mono', 'Reddit Mono', 'Chivo Mono', 'Kode Mono', 'Noto Sans Mono', 'Cousine', 'Anonymous Pro', 'Overpass Mono', 'Courier Prime', 'Share Tech Mono', 'Sono', 'Fira Code', 'Source Code Pro', 'IBM Plex Mono', 'Space Mono', 'Roboto Mono', 'Inconsolata', 'Geist Mono', 'DM Mono']
  const sys = matchMedia('(prefers-color-scheme: dark)'), less = matchMedia('(prefers-reduced-motion:reduce)')
  const mix = (c, n, b) => `color-mix(in oklab,${c} ${n}%,${b})`
  const lum = c => { const n = parseInt(c.slice(1), 16), f = v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4 }; return .2126 * f(n >> 16) + .7152 * f(n >> 8 & 255) + .0722 * f(n & 255) }
  // Colour arithmetic for a shade of your own: h 0-360, s and l 0-1.
  const hsl = (h, s, l) => { const a = s * Math.min(l, 1 - l), f = n => { const k = (n + h / 30) % 12; return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))).toString(16).padStart(2, '0') }; return '#' + f(0) + f(8) + f(4) }
  const hue = c => { const [r, g, b] = [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16) / 255), M = Math.max(r, g, b), d = M - Math.min(r, g, b); return d ? ((M === r ? (g - b) / d : M === g ? 2 + (b - r) / d : 4 + (r - g) / d) * 60 + 360) % 360 : 0 }
  const onIt = c => lum(c) > .19 ? '#141013' : '#fff'
  const ok = c => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c)

  // Pictures and font files are kept in the browser's own database.
  let dbp
  const db = () => dbp ??= new Promise((y, n) => { const r = indexedDB.open('pocket', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => y(r.result); r.onerror = () => n(r.error) })
  const idb = {
    get: async k => { const d = await db(); return new Promise((y, n) => { const q = d.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => y(q.result); q.onerror = () => n(q.error) }) },
    set: async (k, v) => { const d = await db(); return new Promise((y, n) => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = y; t.onerror = () => n(t.error) }) },
  }

  // Every colour of the page, for a colour theme. own: with the colours the user picked.
  function palette(key, own = true) {
    const style = get('style', 'claude'), glass = style === 'r1ytm', gpt = style === 'gpt', t = get('theme', 'auto'), dark = glass || gpt || (t === 'auto' ? sys.matches : t === 'dark'), oled = dark && get('oled', false)
    const mine = get('colour', null), white = gpt && !key && !mine, shade = own && !key && ok(get('shade', null)) ? get('shade') : ''   // ChatGPT has white buttons until you pick a colour
    key = key || mine || (glass ? 'coral' : 'clay')
    const h = shade && hue(shade), [name, light, bright, tint0, base0, glow0] = shade ? ['Your shade', shade, shade, shade, hsl(h, .4, .045), [shade, hsl((h + 40) % 360, .7, .5), hsl((h + 320) % 360, .6, .42), hsl(h, .45, .26)]] : COLOURS[key] || COLOURS.clay, c = own ? get('colors', {}) : {}
    const accent = ok(c.accent) ? c.accent : white && !shade ? '#ffffff' : dark ? bright : light, tint = ok(c.tint) ? c.tint : tint0
    const p = { key: shade || white ? '' : key, shade, name: white && !shade ? 'White' : name, glass, gpt, dark, oled, accent, on: onIt(accent), custom: c }
    p.text = ok(c.text) ? c.text : gpt ? '#ececec' : glass ? '#f5f5f7' : dark ? '#f3f1ea' : '#1f1e1c'
    if (glass) {
      p.base = oled ? '#000000' : ok(c.base) ? c.base : base0; p.glow = oled ? [] : glow0; p.tint = ok(c.tint) ? c.tint : '#282828'
      p.bg = p.base; p.card = mix(p.tint, 60, 'transparent'); p.user = 'rgb(255 255 255/.1)'
    } else {
      const S = oled ? { bg: '#000000', side: '#000000', card: '#0f0f0e', user: '#1b1b19', line: '#2e2d2a' }
        : gpt ? { bg: '#212121', side: '#171717', card: '#2f2f2f', user: '#303030', line: '#3d3d3d' }   // the ChatGPT look: neutral greys, white accent, no tint
        : tint ? (dark ? { bg: mix(tint, 9, '#1f1f21'), side: mix(tint, 8, '#18181a'), card: mix(tint, 10, '#2a2a2d'), user: mix(tint, 9, '#121214'), line: mix(tint, 16, '#434348') }
          : { bg: mix(tint, 4, '#fcfcfc'), side: mix(tint, 8, '#f6f6f6'), card: mix(tint, 1, '#fff'), user: mix(tint, 13, '#efefef'), line: mix(tint, 16, '#dcdcdc') })
        : dark ? { bg: '#262624', side: '#1f1e1d', card: '#30302e', user: '#171716', line: '#45443f' } : { bg: '#faf9f5', side: '#f2f0e8', card: '#ffffff', user: '#ece9de', line: '#dedbd0' }
      Object.assign(p, S); if (ok(c.base) && !oled) p.bg = c.base; p.tint = tint || (dark ? '#30302e' : '#ffffff'); p.base = p.bg; p.glow = []
    }
    return p
  }

  // ---------- fonts: ui is the interface, read is Claude's replies, code is code ----------
  const status = { ui: '', read: '', code: '' }, links = {}, faces = {}
  const tell = () => dispatchEvent(new Event('pocket-look'))
  const installed = n => { const c = document.createElement('canvas').getContext('2d'), t = 'mmmmmmmmmlli1WQ@#&'; return ['monospace', 'serif', 'sans-serif'].some(b => { c.font = `72px ${b}`; const w = c.measureText(t).width; c.font = `72px "${n}", ${b}`; return c.measureText(t).width !== w }) }
  const fontDefaults = gpt => ({ ui: gpt ? UI : MONO, read: UI, code: MONO })
  function family(slot, f, def) {
    const name = String(f?.name || '').replace(/["\\]/g, '').trim()
    if (links[slot] && (f?.kind !== 'google' || links[slot].dataset.name !== name)) { links[slot].remove(); delete links[slot] }
    if (!f || f.kind === 'default' || (!name && f.kind !== 'file')) { status[slot] = ''; return def }
    if (f.kind === 'google') {
      if (LOCAL[name]) { status[slot] = 'Shipped with Pocket'; return `${LOCAL[name]},${def}` }
      if (!links[slot]) {
        const l = links[slot] = document.createElement('link'); l.rel = 'stylesheet'; l.dataset.name = name; l.href = 'gfont.css?family=' + encodeURIComponent(name)
        status[slot] = 'Loading from Google Fonts…'
        l.onload = () => { status[slot] = 'Loaded from Google Fonts'; tell() }
        l.onerror = () => { status[slot] = navigator.onLine ? 'Not found on Google Fonts. Check the spelling' : 'Could not reach Google Fonts'; tell() }
        document.head.append(l)
      }
      return `"${name}",${def}`
    }
    if (f.kind === 'device') { status[slot] = installed(name) ? '' : 'Not found on this device'; return `"${name}",${def}` }
    if (f.kind === 'file') {
      const fam = 'Pocket file ' + slot
      if (!faces[slot]) {
        faces[slot] = idb.get('font-' + slot).then(async buf => { if (!buf) throw 0; const x = new FontFace(fam, buf); await x.load(); document.fonts.add(x); status[slot] = ''; tell(); return x })
          .catch(() => { status[slot] = 'The saved font file is gone. Choose it again'; delete faces[slot]; tell() })
      }
      return `"${fam}",${def}`
    }
    return def
  }
  async function setFont(slot, file) {
    const buf = await file.arrayBuffer(), x = new FontFace('Pocket test', buf); await x.load()     // fails when it is not a font
    await idb.set('font-' + slot, buf); delete faces[slot]
    for (const f of document.fonts) if (f.family.replace(/"/g, '') === 'Pocket file ' + slot) document.fonts.delete(f)
    const fs = get('fonts', {}); fs[slot] = { kind: 'file', name: file.name.slice(0, 60) }; put('fonts', fs); applyTheme()
  }

  // ---------- background: one fixed layer behind the page, for the r1ytm style ----------
  let layer, pic, dim, imgUrl = '', imgRun = 0
  async function applyBg(p) {
    if (!document.body) return addEventListener('DOMContentLoaded', () => applyBg(palette()), { once: true })
    if (!layer) { layer = document.createElement('div'); layer.id = 'bg'; pic = document.createElement('i'); dim = document.createElement('i'); dim.className = 'dim'; layer.append(pic, dim); document.body.prepend(layer) }
    const b = { ...BG, ...get('bg', {}) }, run = ++imgRun
    dim.style.opacity = b.kind === 'image' ? b.dim / 100 : 0
    pic.className = b.kind === 'image' ? 'img' : 'glow'
    pic.style.filter = b.kind === 'image' && b.blur ? `blur(${b.blur}px)` : ''
    pic.style.inset = b.kind === 'image' && b.blur ? `-${b.blur * 2}px` : ''
    const g = b.kind === 'glows' ? b.glows : b.kind === 'theme' ? p.glow : []
    if (b.kind === 'color') layer.style.background = b.color; else layer.style.background = ''
    if (b.kind !== 'image') { pic.style.backgroundImage = g.length ? [[12, 8, 60, 50], [95, 30, 55, 50], [70, 105, 60, 45], [5, 95, 45, 40]].slice(0, g.length).map(([x, y, w, h], i) => `radial-gradient(${w}vmax ${h}vmax at ${x}% ${y}%,${g[i]},transparent 70%)`).join(',') : 'none'; return }
    if (!imgUrl) { let blob; try { blob = await idb.get('bg-image') } catch {} if (run !== imgRun) return; if (!blob) { pic.style.backgroundImage = 'none'; return } imgUrl = URL.createObjectURL(blob) }
    pic.style.backgroundImage = `url("${imgUrl}")`
  }
  async function setImage(file) {
    const u = URL.createObjectURL(file), im = new Image(); im.src = u
    try { await im.decode() } finally { URL.revokeObjectURL(u) }       // fails when it is not a picture
    await idb.set('bg-image', file); if (imgUrl) URL.revokeObjectURL(imgUrl); imgUrl = ''
    put('bg', { ...BG, ...get('bg', {}), kind: 'image', name: file.name.slice(0, 60) }); applyTheme()
  }

  const VARS = ['--acc', '--on', '--ink', '--dim', '--bg', '--side', '--card', '--user', '--line', '--base', '--gt', '--ga', '--gb', '--gs', '--gr', '--R', '--sans', '--serif', '--mono']
  window.applyTheme = () => {
    const r = document.documentElement, p = palette(), c = p.custom, v = { '--acc': p.accent, '--on': p.on }
    if (ok(c.text)) { v['--ink'] = c.text; v['--dim'] = mix(c.text, 66, p.dark ? '#000' : '#fff') }
    if (p.glass) {
      const g = { ...GLASS, ...get('glass', {}) }
      Object.assign(v, { '--base': p.base, '--gt': p.tint, '--ga': g.alpha + '%', '--gb': g.blur + 'px', '--gs': g.sat + '%', '--gr': g.rim + '%', '--R': g.radius + 'px' })
    } else for (const k of ['bg', 'side', 'card', 'user', 'line']) v['--' + k] = p[k]
    const fs = get('fonts', {}), d = fontDefaults(p.gpt)
    for (const [slot, css] of [['ui', '--sans'], ['read', '--serif'], ['code', '--mono']]) v[css] = family(slot, fs[slot], d[slot])
    for (const k of VARS) r.style.removeProperty(k)
    for (const k in v) r.style.setProperty(k, v[k])
    r.dataset.theme = p.oled ? 'oled' : p.dark ? 'dark' : 'light'; r.dataset.style = p.glass ? 'r1ytm' : p.gpt ? 'gpt' : 'claude'; r.dataset.head = get('header', 'bar')
    r.classList.toggle('focus', get('focus', false)); r.classList.toggle('all', ['all', 'edits'].includes(get('detail', ''))); r.classList.toggle('still', still()); r.classList.toggle('centre', get('centre', false)); r.classList.toggle('compact', get('compact', true)); r.classList.toggle('camrow', get('camrow', true)); r.classList.toggle('slim', get('slim', false)); r.classList.toggle('nopin', get('pinPrompt', false) === false)
    document.querySelector('meta[name=theme-color]').content = p.oled ? '#000000' : ok(p.base) ? p.base : p.dark ? '#262624' : '#faf9f5'
    if (p.glass) applyBg(p)
    tell()
  }
  window.still = () => { const m = get('motion', 'auto'); return m === 'off' || m === 'auto' && less.matches }
  window.LOOK = { COLOURS, GLASS, BG, GOOGLE, GOOGLE_CODE, status, palette, onIt, setFont, setImage, idb }
  sys.addEventListener('change', window.applyTheme); less.addEventListener('change', window.applyTheme); window.applyTheme()
})()
// If the main script cannot start, say so instead of leaving buttons that do nothing.
addEventListener('error', e => {
  if (window.pocketStarted) return
  const n = document.getElementById('net'); if (n) { n.hidden = false; n.textContent = 'Pocket could not start. Reload the page. ' + (e.message || '') }
}, true)
