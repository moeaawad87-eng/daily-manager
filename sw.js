// Offline support for Daily Manager.
// - The app page: always try the internet first (so updates show up), fall back to the saved copy.
// - The sync library and fonts: use the saved copy at once, refresh it in the background.
// - Everything else (Google, Gemini, weather, the cloud database) is left alone.
const CACHE = 'dm-v2';
const SHELL = ['./', 'index.html', 'manifest.json', 'icon-192-v2.png', 'icon-512-v2.png', 'apple-touch-icon-v2.png'];
const LIBS = /^https:\/\/(www\.gstatic\.com\/firebasejs\/|unpkg\.com\/leaflet@|fonts\.googleapis\.com\/|fonts\.gstatic\.com\/)/;

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === location.origin) {
    // Network first, saved copy when offline.
    e.respondWith(fetch(req, { cache: 'no-store' }).then(res => {
      if (res.ok && !url.search) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: true })
      .then(r => r || (req.mode === 'navigate' ? caches.match('index.html') : Response.error()))));
    return;
  }

  if (LIBS.test(req.url)) {
    // Saved copy first, refresh in the background.
    e.respondWith(caches.open(CACHE).then(c => c.match(req).then(hit => {
      const fresh = fetch(req).then(res => { if (res.ok || res.type === 'opaque') c.put(req, res.clone()); return res; })
        .catch(() => hit || Response.error());
      return hit || fresh;
    })));
  }
});

// Phone reminders sent by the Cloudflare reminder sender (works while the app is closed).
self.addEventListener('push', e => {
  let m = {};
  try { m = e.data ? e.data.json() : {}; } catch (err) { m = { title: 'Reminder', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(m.title || 'Daily Manager', {
    body: m.body || '', tag: m.tag || undefined, renotify: true,
    icon: 'icon-192-v2.png', badge: 'icon-192-v2.png', data: { url: m.url || '#today' }
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const target = new URL('./' + ((e.notification.data && e.notification.data.url) || '#today'), self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) { if (c.url.startsWith(self.registration.scope)) { c.navigate(target).catch(() => {}); return c.focus(); } }
    return self.clients.openWindow(target);
  }));
});
