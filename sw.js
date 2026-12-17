// Service worker mínimo: sin esto, Android/Chrome instalan la app solo como un acceso
// directo del navegador (con su logo superpuesto), no como una app de verdad con su propio
// ícono. Además deja cargar el escudo de la app (no el escaneo en sí) aunque no haya señal.
const CACHE_NAME = 'escaner-launion-v1';
const APP_SHELL = [
  './',
  'index.html',
  'app.js',
  'manifest.json',
  'logo.png',
  'icon-192.png',
  'icon-512.png',
  'apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((names) => Promise.all(
      names.filter((n) => n !== CACHE_NAME).map((n) => caches.delete(n))
    )).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  // el shell propio: primero el cache (rapido y funciona sin señal), con la red como respaldo
  // y para actualizarlo; lo de afuera (Tesseract, jsPDF por CDN): directo a la red, tal cual
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    caches.match(event.request).then((cached) => {
      const network = fetch(event.request).then((resp) => {
        if (resp && resp.ok) {
          const copy = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return resp;
      }).catch(() => cached);
      return cached || network;
    })
  );
});
