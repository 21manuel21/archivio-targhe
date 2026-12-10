// Service worker: l'app si apre all'istante anche senza Internet.
// Quando pubblichi una nuova versione dei file, aumenta VERSION.
const VERSION = 'targhe-v1.4.0';
const FILES = [
  './', 'index.html', 'styles.css', 'manifest.webmanifest', 'comuni.json',
  'js/app.js', 'js/core.js', 'js/db.js', 'js/sync.js', 'js/export.js', 'js/location.js', 'js/lock.js',
  'js/vehicles.js', 'js/map.js', 'vendor/leaflet.js', 'vendor/leaflet.css',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  // Ogni file viene scaricato fresco (senza cache del browser né del CDN di GitHub Pages),
  // così la copia offline non mescola mai file di versioni diverse.
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    await Promise.all(FILES.map(async (f) => {
      const res = await fetch(new Request(`${f}${f.includes('?') ? '&' : '?'}v=${VERSION}`, { cache: 'reload' }));
      if (!res.ok) throw new Error(`${f}: ${res.status}`);
      await cache.put(f, res);
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // Solo i file dell'app: le chiamate a GitHub (sincronizzazione) non passano mai dalla cache.
  if (event.request.method !== 'GET' || url.origin !== location.origin) return;
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then(hit => hit || fetch(event.request).catch(() =>
      event.request.mode === 'navigate' ? caches.match('index.html') : Response.error()))
  );
});
