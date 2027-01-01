const APP_VERSION = '0.3.4';
const CACHE_NAME = `ai-team-tower-v${APP_VERSION}-r3`;

const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './data/real-snapshot.json',
  './src/styles/tokens.css',
  './src/styles/base.css',
  './src/styles/tower.css',
  './src/data/statusRules.js',
  './src/data/quotaRegistry.js',
  './src/data/sanitizer.js',
  './src/data/whitelist.js',
  './src/data/pollingController.js',
  './src/data/relayLifecycle.js',
  './src/data/relayWorkbench.js',
  './src/data/dotMonitor.js',
  './src/data/centralStatus.js',
  './src/data/mockData.js',
  './src/data/provider.js',
  './src/renderers/sceneAdapter.js',
  './src/components/towerRenderer.js',
  './src/components/floorModal.js',
  './src/components/views.js',
  './src/main.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key.startsWith('ai-team-tower-') && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
  if (event.data && event.data.type === 'GET_VERSION') {
    event.ports[0]?.postMessage({ version: APP_VERSION, cacheName: CACHE_NAME });
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('/data/central-status.json') || url.pathname.endsWith('/data/central-status-candidate.json')) return;

  // Navigation and real-snapshot.json: network-first with offline cache fallback
  if (request.mode === 'navigate' || url.pathname.endsWith('/data/real-snapshot.json')) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.status === 200) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
          }
          return response;
        })
        .catch(() => caches.match(request).then((m) => m || caches.match('./index.html')))
    );
    return;
  }

  // Static assets: stale-while-revalidate
  event.respondWith(
    caches.match(request).then((cached) => {
      const networkFetch = fetch(request)
        .then((response) => {
          if (response && response.status === 200) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
          }
          return response;
        })
        .catch(() => cached);

      return cached || networkFetch;
    })
  );
});
