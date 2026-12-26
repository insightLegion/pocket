self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()))
const pages = async () => (await self.clients.matchAll({ type: 'window' })).filter(c => c.url.startsWith(self.registration.scope))
// Apple wants a system notification for every push, so only other browsers may show it inside the page.
const apple = /iPhone|iPad|Macintosh/.test(self.navigator.userAgent) && !/Chrome|Firefox/.test(self.navigator.userAgent)
// Whether this device wants notifications without a sound; the page keeps it in the browser's database.
const quiet = () => new Promise(y => { try { const r = indexedDB.open('pocket', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onerror = () => y(false); r.onsuccess = () => { try { const q = r.result.transaction('kv').objectStore('kv').get('quiet'); q.onsuccess = () => { r.result.close(); y(q.result === true) }; q.onerror = () => { r.result.close(); y(false) } } catch { r.result.close(); y(false) } } } catch { y(false) } })
self.addEventListener('push', e => {
  let m = {}; try { m = e.data.json() } catch {}
  e.waitUntil((async () => {
    // With Pocket in front of you, a banner in the page is enough. Server alerts and tests have no chat to open, so they stay real notifications.
    const here = !apple && m.id && (await pages()).find(c => c.focused && c.visibilityState === 'visible')
    if (here) return here.postMessage({ note: m })
    await self.registration.showNotification(m.title || 'Pocket', { body: m.body || '', tag: m.tag || m.id || 'pocket', renotify: true, silent: await quiet(), icon: 'icon.png?v=4', badge: 'badge.png', timestamp: m.at || Date.now(), requireInteraction: m.kind === 'ask', data: { id: m.id || '' } })
  })())
})
self.addEventListener('notificationclick', e => {
  e.notification.close()
  const id = e.notification.data?.id || ''
  e.waitUntil((async () => {
    const all = await pages(), open = all.find(c => id && c.url.endsWith('#' + id)) || all[0]
    if (open) { await open.focus(); open.postMessage({ open: id }) } else await self.clients.openWindow(self.registration.scope + (id ? '#' + id : ''))
  })())
})
