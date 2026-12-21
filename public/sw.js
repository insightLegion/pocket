self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()))
self.addEventListener('push', e => {
  let m = {}; try { m = e.data.json() } catch {}
  e.waitUntil(self.registration.showNotification(m.title || 'Pocket', { body: m.body || '', tag: m.tag || m.id || 'pocket', renotify: true, icon: 'icon.png', data: { id: m.id || '' } }))
})
self.addEventListener('notificationclick', e => {
  e.notification.close()
  const id = e.notification.data?.id || ''
  e.waitUntil((async () => {
    const open = (await self.clients.matchAll({ type: 'window' })).find(c => c.url.startsWith(self.registration.scope))
    if (open) { await open.focus(); open.postMessage({ open: id }) } else await self.clients.openWindow(self.registration.scope + (id ? '#' + id : ''))
  })())
})
