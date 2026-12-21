/* VenomRep service worker (generated at build time by pwa/serviceWorkerPlugin.ts).
 *
 * - Precaches the app shell, every built asset and the Stockfish WASM engine, so drilling and analysis
 *   work offline after the first visit.
 * - Navigations are network-first (a fresh deploy shows up on the next load) with a 3 s fallback to the
 *   cached app shell; same-origin assets are cache-first.
 * - Cross-origin requests (Lichess, Chess.com) are never touched.
 * - Caches from the two previous versions are kept, so a page that is still open on an older version can
 *   lazy-load its chunks after a new deploy.
 */
const CACHE_PREFIX = 'venomrep-';
const CACHE_NAME = '__CACHE_NAME__';
const PRECACHE = __PRECACHE__;
const KEEP_OLD_CACHES = 2;
const NAV_TIMEOUT_MS = 3000;

const scopeUrl = (path) => new URL(path, self.registration.scope).href;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE.map(scopeUrl)))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const ours = (await caches.keys()).filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME);
      // caches.keys() returns caches in creation order: drop all but the newest KEEP_OLD_CACHES.
      const stale = ours.slice(0, Math.max(0, ours.length - KEEP_OLD_CACHES));
      await Promise.all(stale.map((k) => caches.delete(k)));
      await self.clients.claim();
    })(),
  );
});

// `ignoreVary`: precached entries were fetched without the headers a module/worker request carries
// (e.g. `Origin`), so a `Vary` response header would otherwise make every lookup miss.
const MATCH = { ignoreVary: true };

async function fromCache(request) {
  const own = await caches.open(CACHE_NAME);
  return (await own.match(request, MATCH)) ?? (await caches.match(request, MATCH));
}

async function navigate(request) {
  const shell = scopeUrl('index.html');
  const network = fetch(request).then(async (response) => {
    if (response.ok) {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(shell, response.clone());
    }
    return response;
  });
  // Prevent unhandledRejection if the timeout wins and the background fetch fails later.
  network.catch(() => {});
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), NAV_TIMEOUT_MS));
  try {
    const first = await Promise.race([network, timeout]);
    if (first) return first;
    return (await fromCache(shell)) ?? (await network);
  } catch {
    const cached = await fromCache(shell);
    if (cached) return cached;
    throw new Error('offline and no cached app shell');
  }
}

async function cacheFirst(request) {
  const cached = await fromCache(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok && response.type === 'basic') {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(request, response.clone());
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (!url.href.startsWith(self.registration.scope)) return;
  if (url.pathname.includes('/api/')) return;
  if (request.mode === 'navigate') {
    event.respondWith(navigate(request));
    return;
  }
  event.respondWith(cacheFirst(request));
});
