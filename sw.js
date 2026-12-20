/* global self, caches, fetch, clients */
const CACHE_NAME = 'homewise-v39-jc-app-navigation';
const ASSETS = [
  './',
  './index.html',
  './parent.html',
  './admin.html',
  './manifest.webmanifest',
  './assets/css/styles.css',
  './assets/js/storage.js',
  './assets/js/self-heal.js',
  './assets/js/charts.js',
  './assets/js/app.js',
  './assets/js/parent.js',
  './assets/js/admin.js',
  './command-center.html',
  './assets/css/command-center.css',
  './assets/js/cloud-auth.js',
  './assets/js/command-center.js',
  './assets/icons/icon-192.svg',
  './assets/icons/icon-512.svg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;

  if (new URL(request.url).pathname.includes('/api/')) {
    event.respondWith(fetch(request));
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(() => caches.match(request)));
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => cached || fetch(request))
  );
});

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (_) {}
  event.waitUntil(
    self.registration.showNotification(data.title || 'HomeWise', {
      body: data.body || 'Nouvelle alerte budgétaire.',
      icon: './assets/icons/icon-192.svg',
      badge: './assets/icons/icon-192.svg',
      data: data.url || './index.html'
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(clients.openWindow(event.notification.data || './index.html'));
});
