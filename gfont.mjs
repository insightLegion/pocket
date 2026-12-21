// Google fonts, fetched by the box and served from Pocket itself: the page may load fonts only from its own address.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

const DIR = path.join(process.env.POCKET_STATE || path.join(os.homedir(), '.local/state/pocket'), 'fonts')
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36'   // asks Google for woff2
const NAME = /^[A-Za-z0-9][A-Za-z0-9 ]{0,48}$/
const FILE = /^s\/[a-z0-9]+\/v\d+\/[\w-]+\.woff2$/
const busy = new Map()
const key = s => createHash('sha256').update(s).digest('hex').slice(0, 24)
const send = (res, code, type, body, cache) => { res.writeHead(code, { 'content-type': type, 'cache-control': cache || 'no-store', 'x-content-type-options': 'nosniff' }); res.end(body) }

async function css(name) {
  const f = path.join(DIR, key(name) + '.css')
  try { return fs.readFileSync(f, 'utf8') } catch {}
  const fam = encodeURIComponent(name).replace(/%20/g, '+')
  for (const w of [':ital,wght@0,400;0,500;0,600;0,700;1,400', ':wght@400;500;600;700', ':wght@400;700', '']) {      // a font without these weights is refused: ask for fewer
    const r = await fetch(`https://fonts.googleapis.com/css2?family=${fam}${w}&display=swap`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(10e3) })
    if (r.status === 400) continue
    if (!r.ok) throw new Error('Google Fonts answered ' + r.status)
    const text = (await r.text()).replace(/url\(https:\/\/fonts\.gstatic\.com\/(s\/[^)]+\.woff2)\)/g, (m, p) => FILE.test(p) ? `url(gfont/${p})` : 'url(about:invalid)')
    fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(f, text)
    return text
  }
  return null
}
async function file(p) {
  const f = path.join(DIR, key(p) + '.woff2')
  try { return fs.readFileSync(f) } catch {}
  const r = await fetch('https://fonts.gstatic.com/' + p, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(20e3) })
  if (!r.ok) throw new Error('Google Fonts answered ' + r.status)
  const b = Buffer.from(await r.arrayBuffer()); if (b.length > 4 << 20) throw new Error('font too large')
  fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(f, b)
  return b
}
const once = (k, f) => { if (!busy.has(k)) busy.set(k, f().finally(() => busy.delete(k))); return busy.get(k) }

export async function serveFont(req, res) {
  const u = new URL(req.url, 'http://x')
  try {
    if (u.pathname === '/gfont.css') {
      const name = String(u.searchParams.get('family') || '').trim()
      if (!NAME.test(name)) return send(res, 400, 'text/plain', 'bad font name')
      const t = await once('c' + name, () => css(name))
      return t ? send(res, 200, 'text/css; charset=utf-8', t, 'private, max-age=86400') : send(res, 404, 'text/plain', 'not on Google Fonts')
    }
    const p = u.pathname.slice('/gfont/'.length)
    if (!FILE.test(p)) return send(res, 404, 'text/plain', 'not found')
    send(res, 200, 'font/woff2', await once('f' + p, () => file(p)), 'private, max-age=31536000, immutable')
  } catch (e) { console.warn('font fetch failed:', e.message); send(res, 502, 'text/plain', 'could not reach Google Fonts') }
}
