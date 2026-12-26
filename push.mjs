// Web Push: the payload is encrypted for the phone, so the push service (Google, Apple, Mozilla) cannot read it.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as webpush from 'web-push'

const DIR = process.env.POCKET_STATE || path.join(os.homedir(), '.local/state/pocket')
const FILE = path.join(DIR, 'push.json')
let db
try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch (e) {
  if (e.code !== 'ENOENT') throw e      // never replace a damaged key file silently: that would break every phone
  db = { keys: webpush.generateVAPIDKeys(), subs: [] }
}
function save() {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 })
  fs.writeFileSync(FILE + '.tmp', JSON.stringify(db), { mode: 0o600 }); fs.renameSync(FILE + '.tmp', FILE)
}
save()
const vapidDetails = { subject: 'mailto:pocket@example.com', ...db.keys }
export const publicKey = db.keys.publicKey
export const wants = kind => db.subs.some(s => s.prefs[kind])

export function subscribe(sub, prefs) {
  if (!/^https:\/\//.test(sub?.endpoint) || typeof sub.keys?.p256dh !== 'string' || typeof sub.keys?.auth !== 'string') throw new Error('Bad push subscription')
  db.subs = db.subs.filter(s => s.sub.endpoint !== sub.endpoint)
  db.subs.push({ sub: { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } }, prefs: { ask: !!prefs?.ask, done: !!prefs?.done, other: !!prefs?.other } })
  db.subs = db.subs.slice(-10); save()
}
export function unsubscribe(endpoint) { db.subs = db.subs.filter(s => s.sub.endpoint !== endpoint); save() }

async function deliver(s, msg) {
  try { await webpush.sendNotification(s.sub, JSON.stringify(msg), { vapidDetails, TTL: 6 * 3600, urgency: 'high', timeout: 15000 }) }
  catch (e) {
    if (e.statusCode === 404 || e.statusCode === 410) unsubscribe(s.sub.endpoint)
    else console.warn('push failed', e.statusCode || e.message)
    throw new Error(`The push service refused the message (${e.statusCode || e.code || 'no answer'})`)
  }
}
export const test = endpoint => {
  const s = db.subs.find(s => s.sub.endpoint === endpoint); if (!s) throw new Error('Notifications are not set up on this device')
  return deliver(s, { title: 'Pocket', body: 'Notifications work on this device.', tag: 'test', at: Date.now() })
}
// every kind listed must be switched on for that device
export const notify = (kinds, msg) => Promise.allSettled(db.subs.filter(s => kinds.every(k => s.prefs[k])).map(s => deliver(s, msg)))
