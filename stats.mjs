// What Claude Code used, read from its own transcripts (from R1ftzy/pocket).
// Run as a program it does the reading, so the server stays quick and small: node stats.mjs <claude config> <cache file>
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'

import { cost } from './items.mjs'   // the same prices as the $ chip
const RATES = 2   // raise when items.mjs prices change, so old numbers are worked out again
const day = t => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }

function scan(config, cacheFile) {
  let old = {}; try { const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); if (c.v === RATES && c.tz === new Date().getTimezoneOffset()) old = c.files } catch {}
  const files = {}, root = path.join(config, 'projects'), names = d => { try { return fs.readdirSync(d) } catch { return [] } }
  const read = (file, chat) => {
    let st; try { st = fs.statSync(file) } catch { return }
    let f = old[file]; if (!f || f.off > st.size) f = { chat, off: 0, msgs: {} }
    if (f.off < st.size) {
      const fd = fs.openSync(file, 'r'); let rest = Buffer.alloc(0); const b = Buffer.alloc(4 << 20)
      try {
        for (let at = f.off, n; (n = fs.readSync(fd, b, 0, b.length, at)); at += n) {
          let s = Buffer.concat([rest, b.subarray(0, n)]), nl = s.lastIndexOf(10); if (nl < 0) { rest = s; continue }
          rest = Buffer.from(s.subarray(nl + 1)); f.off += nl + 1
          for (const l of s.subarray(0, nl).toString('utf8').split('\n')) {
            if (!l.includes('"usage"') || !l.includes('"type":"assistant"')) continue
            let m; try { m = JSON.parse(l) } catch { continue }
            const u = m.message?.usage; if (m.type !== 'assistant' || !u || !m.message.id || m.message.model === '<synthetic>') continue
            // A reply is saved once per part with the same id; the last one has the full count.
            f.msgs[m.message.id] = [Date.parse(m.timestamp) || 0, m.message.model, cost(m.message.model, u), (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0), u.output_tokens || 0, u.cache_read_input_tokens || 0]
          }
        }
      } finally { fs.closeSync(fd) }
    }
    files[file] = f
  }
  for (const p of names(root)) for (const n of names(path.join(root, p))) {
    if (n.endsWith('.jsonl')) read(path.join(root, p, n), n.slice(0, -6))
    else for (const a of names(path.join(root, p, n, 'subagents'))) if (/^agent-.*\.jsonl$/.test(a)) read(path.join(root, p, n, 'subagents', a), n)
  }
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true, mode: 0o700 }); fs.writeFileSync(cacheFile + '.tmp', JSON.stringify({ v: RATES, tz: new Date().getTimezoneOffset(), files }), { mode: 0o600 }); fs.renameSync(cacheFile + '.tmp', cacheFile)
  // A copied chat repeats the replies of the original: each reply counts once, for the oldest chat that has it.
  const seen = new Set(), days = {}, tok = {}, models = {}, chats = {}, now = Date.now(), today = day(now), unknown = new Set(), total = { cost: 0, in: 0, out: 0, read: 0 }
  const first = f => { for (const k in f.msgs) return f.msgs[k][0]; return Infinity }
  for (const f of Object.values(files).sort((a, b) => first(a) - first(b))) for (const [id, [t, model, c, i, o, r]] of Object.entries(f.msgs)) {
    if (seen.has(id)) continue; seen.add(id); if (c == null) unknown.add(model)
    const d = days[day(t)] ??= {}; d[model] = (d[model] || 0) + (c || 0)
    const k = tok[day(t)] ??= [0, 0]; k[0] += i + o; k[1] += r
    const m = models[model] ??= { cost: 0, in: 0, out: 0, read: 0, month: 0 }, ch = chats[f.chat] ??= { cost: 0, today: 0, hour: 0, out: 0, tokens: 0, at: 0 }
    for (const x of [m, total]) { x.cost += c || 0; x.in += i; x.out += o; x.read += r } if (now - t < 30 * 864e5) m.month += c || 0
    ch.cost += c || 0; ch.out += o; ch.tokens += i + o + r; ch.at = Math.max(ch.at, t); if (day(t) === today) ch.today += c || 0; if (now - t < 3600e3) ch.hour += c || 0
  }
  return { at: now, today, days, tok, models, chats, total, unknown: [...unknown] }
}
if (process.argv[1] === import.meta.filename) process.stdout.write(JSON.stringify(scan(process.argv[2], process.argv[3])))

let going, last
export function usage(config, cacheFile) {
  if (last && Date.now() - last.at < 15e3) return Promise.resolve(last)
  return going ??= new Promise((y, n) => execFile(process.execPath, [import.meta.filename, config, cacheFile], { maxBuffer: 64 << 20, timeout: 120e3 }, (e, out) => { going = null; if (e) return n(new Error('The usage could not be read')); try { y(last = JSON.parse(out)) } catch (x) { n(x) } }))
}
