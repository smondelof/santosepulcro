// Service worker: guarda la aplicación para que abra al instante y funcione con mala cobertura.
const CACHE = 'ss-v9';
const SHELL = ['./', 'index.html', 'app.css', 'app.js', 'push.js', 'manifest.webmanifest', 'img/escudo.png', 'img/icon-192.png',
  'vendor/leaflet/leaflet.js', 'vendor/leaflet/leaflet.css', 'vendor/qrcode.js'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  // La API siempre en red (datos en directo).
  if (url.origin === location.origin && url.pathname.includes('/api/')) return;
  // Teselas del mapa: caché primero, para que el mapa ya visto cargue sin red.
  if (url.hostname === 'tile.openstreetmap.org') {
    e.respondWith(caches.open('ss-tiles-osm').then(async (c) => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const r = await fetch(e.request);
      if (r.ok) await c.put(e.request, r.clone());
      return r;
    }));
    return;
  }
  if (url.origin !== location.origin) return;
  // Aplicación: red primero (para recibir actualizaciones), caché si no hay conexión.
  e.respondWith(fetch(e.request).then((r) => {
    if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
    return r;
  }).catch(() => caches.match(e.request).then((m) => m || caches.match('index.html'))));
});

// Notificaciones: siempre hay que mostrar algo, o el navegador retira el permiso.
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data.json(); } catch {}
  e.waitUntil(self.registration.showNotification(d.title || 'Santo Sepulcro', {
    body: d.body || 'Hay novedades de la procesión.',
    icon: 'img/icon-192.png',
    tag: d.tag || 'ss',
    renotify: true,
    data: { p: d.p || null },
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const p = e.notification.data?.p;
  const url = new URL(p ? `./?p=${encodeURIComponent(p)}` : './', self.registration.scope).href;
  e.waitUntil((async () => {
    const wins = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).filter((c) => !/\/(admin|qr)/.test(new URL(c.url).pathname));
    const same = wins.find((c) => new URL(c.url).searchParams.get('p') === p);
    if (same) return same.focus();
    if (wins[0]) {
      try { return await (await wins[0].navigate(url) || wins[0]).focus(); } catch {}
    }
    return self.clients.openWindow(url);
  })());
});
