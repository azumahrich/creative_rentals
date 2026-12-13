/*
 * Service worker — UPLINK CREATIVE MEDIA
 * Needed for the Android (Play Store) app and "Add to home screen".
 *  • Pages: always fetched fresh from the server; if there is no internet, a friendly offline page shows.
 *  • Logo, icons, manifest: kept on the phone so they load instantly.
 *  • /api (your data): never stored on the phone — always live from the server.
 */
const VERSION = 'ucm-v1';
const SHELL = ['/offline.html', '/logo.png', '/icon-192.png', '/icon-512.png', '/manifest.json'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/')) return;                      // live data only

  if (req.mode === 'navigate') {                                       // app pages: network first
    e.respondWith(fetch(req).catch(() => caches.match('/offline.html')));
    return;
  }
  if (SHELL.includes(url.pathname) || /\.(png|jpg|jpeg|svg|webp|ico|woff2?)$/.test(url.pathname)) {
    e.respondWith(caches.open(VERSION).then(async c => {               // images: cached, refreshed in background
      const hit = await c.match(req);
      const fresh = fetch(req).then(r => { if (r.ok) c.put(req, r.clone()); return r; }).catch(() => hit);
      return hit || fresh;
    }));
  }
});
