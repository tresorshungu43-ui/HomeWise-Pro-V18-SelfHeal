/* global self, caches, fetch, clients, URL */
const CACHE_NAME = 'homewise-v52';
const APP_VERSION = 'v18.1.9';
const ASSETS = [
  './',
  './index.html',
  './parent.html',
  './admin.html',
  './manifest.webmanifest',
  './assets/css/styles.css',
  './assets/js/api-config.js',
  './assets/js/storage.js',
  './assets/js/self-heal.js',
  './assets/js/charts.js',
  './prime-merit.js',
  './assets/js/app.js',
  './assets/js/parent.js',
  './assets/js/admin.js',
  './assets/icons/icon-192.svg',
  './assets/icons/icon-512.svg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      const results = await Promise.allSettled(
        ASSETS.map(async (asset) => {
          const res = await fetch(asset, { cache: 'no-store' });
          if (!res.ok) throw new Error(`${asset} -> HTTP ${res.status}`);
          await cache.put(asset, res);
        })
      );
      const failed = results
        .filter((r) => r.status === 'rejected')
        .map((r) => r.reason?.message || r.reason);
      if (failed.length) {
        console.warn('[HomeWise SW] Assets ignorés à l’installation :', failed);
      }
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
      .then(async () => {
        const clientList = await self.clients.matchAll({ type: 'window' });
        for (const client of clientList) {
          client.postMessage({ type: 'HW_SW_UPDATED', version: APP_VERSION, cacheName: CACHE_NAME });
        }
      })
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

function resolveNavigationFallback(pathname) {
  if (pathname.endsWith('/parent.html')) return './parent.html';
  if (pathname.endsWith('/admin.html')) return './admin.html';
  return './index.html';
}

async function networkFirst(request) {
  const url = new URL(request.url);
  try {
    const response = await fetch(request);
    if (response.ok && response.type === 'basic') {
      const cache = await caches.open(CACHE_NAME);
      const cacheKey = request.mode === 'navigate' ? url.pathname : request;
      await cache.put(cacheKey, response.clone());
    }
    return response;
  } catch (error) {
    const cached = await caches.match(request, { ignoreSearch: request.mode === 'navigate' });
    if (cached) return cached;
    if (request.mode === 'navigate') {
      const fallbackUrl = resolveNavigationFallback(url.pathname);
      const fallback = await caches.match(fallbackUrl) || await caches.match('./index.html');
      if (fallback) return fallback;
    }
    throw error;
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.includes('/api/')) {
    return;
  }
  event.respondWith(networkFirst(request));
});

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (_) {}
  event.waitUntil(
    self.registration.showNotification(data.title || 'HomeWise', {
      body: data.body || 'Nouvelle alerte budgétaire ou mise à jour.',
      icon: './assets/icons/icon-192.svg',
      badge: './assets/icons/icon-192.svg',
      data: { url: data.url || './index.html' }
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || './index.html';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client.url.includes(targetUrl.replace(/^\.\//, '')) && 'focus' in client) {
          return client.focus();
        }
      }
      return clients.openWindow(targetUrl);
    })
  );
});
