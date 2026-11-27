/*
 * Service worker: guarda la app en el dispositivo para que abra al instante
 * y funcione sin conexión.
 *
 * Cómo se actualiza:
 *  1. Al publicar cambios, sube VERSION (cuentas-v4, cuentas-v5...).
 *  2. El navegador detecta que sw.js ha cambiado y descarga la versión nueva
 *     en segundo plano, en una caché aparte.
 *  3. La app muestra "Hay una versión nueva" y, al pulsar Actualizar,
 *     se activa y la página se recarga.
 */
const VERSION = 'cuentas-v4';
const FILES = [
  './',
  'index.html',
  'styles.css',
  'calculos.js',
  'app.js',
  'manifest.webmanifest',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'vendor/xlsx.mini.min.js',
];

self.addEventListener('install', event => {
  // cache: 'reload' evita coger archivos viejos de la caché HTTP del navegador.
  event.waitUntil(
    caches.open(VERSION).then(cache => cache.addAll(FILES.map(f => new Request(f, { cache: 'reload' }))))
  );
  // No se llama a skipWaiting aquí: la versión nueva espera a que el usuario pulse "Actualizar".
});

self.addEventListener('message', event => {
  if (event.data === 'skipWaiting') self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Primero la caché (rápido y sin conexión); si algo no está guardado, se pide a la red.
self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;

  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then(cached => {
      if (cached) return cached;
      return fetch(request).then(response => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(VERSION).then(cache => cache.put(request, copy));
        }
        return response;
      });
    })
  );
});
