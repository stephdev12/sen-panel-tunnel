// Service worker of the client status page: shows the data alerts sent by the panel
// (cron/pushAlerts.js) and opens the status page when the notification is tapped.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (e) { d = { title: 'Mon forfait', body: event.data && event.data.text() }; }
  event.waitUntil(self.registration.showNotification(d.title || 'Mon forfait', {
    body: d.body || '',
    icon: '/img/forfait-icon.svg',
    badge: '/img/forfait-icon.svg',
    tag: d.tag || 'data',
    renotify: true,
    data: { url: d.url || '/' }
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || '/', self.location.origin).href;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) { if (c.url === url && 'focus' in c) return c.focus(); }
    return self.clients.openWindow(url);
  }));
});
