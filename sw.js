// Service Worker for Papa Radio PWA
// Version is used to trigger updates - increment this when deploying changes
const CACHE_VERSION = 'v6';
const CACHE_NAME = `papa-radio-${CACHE_VERSION}`;

// On this computer the worker clears itself, unless it was registered as /sw.js?test=1 to try
// the offline copy locally (see index.html).
const isPreviewOrDevHost =
  ['localhost', '127.0.0.1'].includes(self.location.hostname) && !self.location.search.includes('test=1');

if (isPreviewOrDevHost) {
  self.addEventListener('install', event => {
    event.waitUntil(self.skipWaiting());
  });

  self.addEventListener('activate', event => {
    event.waitUntil(
      caches.keys()
        .then(cacheNames => Promise.all(cacheNames.map(cacheName => caches.delete(cacheName))))
        .then(() => self.registration.unregister())
        .then(() => self.clients.matchAll({ type: 'window' }))
        .then(clients => Promise.all(clients.map(client => client.navigate(client.url))))
    );
  });

  self.addEventListener('fetch', () => undefined);
} else {

// Static assets to cache
const STATIC_ASSETS = [
  '/manifest.json',
  '/images/papa-radio-logo.png'
];

// Install event - cache static assets and activate immediately
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => {
        return cache.addAll(STATIC_ASSETS);
      })
      .then(() => {
        // Force the waiting service worker to become active
        return self.skipWaiting();
      })
  );
});

// Activate event - clean up old caches and take control immediately
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(cacheNames => {
        return Promise.all(
          cacheNames
            .filter(cacheName => cacheName.startsWith('papa-radio-') && cacheName !== CACHE_NAME)
            .map(cacheName => {
              return caches.delete(cacheName);
            })
        );
      })
      .then(() => {
        // Take control of all clients immediately
        return self.clients.claim();
      })
  );
});

// The app opens from the device, like an installed app: pages and their code come from the
// cache at once, and the network only refreshes that copy in the background for the next
// launch. Waiting for the network on every launch kept slow connections on the launch screen,
// and a dropped request fell back to an old build that then reloaded itself.

const isAppFile = url => url.pathname.startsWith('/assets/');
// One cached copy per page address; the query (?app=tv, ?station=...) does not change the page.
const pageKey = url => new Request(url.origin + url.pathname);

/** Caches a page and the code and styles it starts with, so the next launch needs no network. */
async function refreshPage(url) {
  const response = await fetch(url.origin + url.pathname, { cache: 'no-cache', credentials: 'same-origin' });
  if (!response.ok || !(response.headers.get('content-type') || '').includes('text/html')) return response;
  const cache = await caches.open(CACHE_NAME);
  const html = await response.clone().text();
  const files = [...new Set(html.match(/\/assets\/[^"'\s)]+\.(?:js|css)/g) || [])];
  await Promise.all(files.map(async file => {
    if (await cache.match(file, { ignoreVary: true })) return;
    try {
      const res = await fetch(file);
      if (res.ok) await cache.put(file, res);
    } catch (e) {
      // Fetched on demand next time.
    }
  }));
  await cache.put(pageKey(url), response.clone());
  return response;
}

// --- The full offline copy -------------------------------------------------------------------
// After a launch the app asks for every screen's code (dist/app-files.json, about 0.5 MB
// compressed), one file at a time, so every screen opens at once and works without a
// connection. Files of older builds are dropped, so the copy never grows.
let warming = null;
const PREVIOUS_FILES = '/__papa-warmed-files';
async function warmApp() {
  const conn = self.navigator && self.navigator.connection;
  if (conn && conn.saveData) return;
  const res = await fetch('/app-files.json', { cache: 'no-cache' });
  if (!res.ok) return;
  const files = await res.json();
  const keep = new Set(files);
  const cache = await caches.open(CACHE_NAME);
  // The previous build's screens stay too: an app still open on that build (updates wait while
  // the radio plays) loads them when it changes screen, and without them it had to reload.
  const previous = await cache.match(PREVIOUS_FILES);
  if (previous) for (const file of await previous.json().catch(() => [])) keep.add(file);
  // A page kept on the device still starts with its own build's files until it is refreshed;
  // those stay too, so an older copy never opens to a blank screen.
  for (const request of await cache.keys()) {
    const page = await cache.match(request, { ignoreVary: true });
    if (!page || !(page.headers.get('content-type') || '').includes('text/html')) continue;
    const html = await page.text();
    for (const file of html.match(/\/assets\/[^"'\s)]+\.(?:js|css)/g) || []) keep.add(file);
  }
  for (const request of await cache.keys()) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/assets/') && !keep.has(path)) await cache.delete(request);
  }
  for (const file of files) {
    if (await cache.match(file, { ignoreVary: true })) continue;
    try {
      const r = await fetch(file);
      if (r.ok) await cache.put(file, r);
    } catch (e) {
      return; // The connection dropped; the next launch carries on.
    }
  }
  await cache.put(PREVIOUS_FILES, new Response(JSON.stringify(files), { headers: { 'content-type': 'application/json' } }));
}

// The last station lists (countries, genres, search) and station logos, kept on the device
// with a fixed limit, so the screens show what they showed last time when offline.
const DATA_CACHE = 'papa-data-v1';
const LOGO_CACHE = 'papa-logos-v1';
const DATA_LIMIT = 150;
const LOGO_LIMIT = 600;
const isStationData = url =>
  url.hostname.endsWith('api.radio-browser.info') && /^\/json\/(stations|countries|tags)(\/|$)/.test(url.pathname);
const isLogo = url => url.hostname === 'wsrv.nl';

let puts = 0;
async function putLimited(name, key, response, limit) {
  const cache = await caches.open(name);
  await cache.put(key, response);
  if (++puts % 25 !== 0) return;
  const keys = await cache.keys();
  for (const old of keys.slice(0, Math.max(0, keys.length - limit))) await cache.delete(old);
}

/** Fresh lists when online (any mirror answers for all of them); the last copy when not. */
async function stationData(request) {
  const url = new URL(request.url);
  const key = 'https://radio-browser.cache' + url.pathname + url.search;
  try {
    const response = await fetch(request);
    if (response.ok) {
      const copy = response.clone();
      putLimited(DATA_CACHE, key, copy, DATA_LIMIT).catch(() => undefined);
    }
    return response;
  } catch (e) {
    const cached = await caches.match(key, { cacheName: DATA_CACHE, ignoreVary: true });
    if (cached) return cached;
    throw e;
  }
}

/** Logos come resized from wsrv.nl, which allows reading them, so a small copy is kept. */
async function stationLogo(request) {
  const cached = await caches.match(request.url, { cacheName: LOGO_CACHE, ignoreVary: true });
  if (cached) return cached;
  let response;
  try {
    response = await fetch(new Request(request.url, { mode: 'cors', credentials: 'omit' }));
  } catch (e) {
    return fetch(request);
  }
  if (response.ok) {
    const copy = response.clone();
    putLimited(LOGO_CACHE, request.url, copy, LOGO_LIMIT).catch(() => undefined);
  }
  return response;
}

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);

  if (event.request.method === 'GET' && isStationData(url)) {
    event.respondWith(stationData(event.request));
    return;
  }
  if (event.request.method === 'GET' && isLogo(url)) {
    event.respondWith(stationLogo(event.request));
    return;
  }

  if (event.request.method !== 'GET') return;
  if (!url.protocol.startsWith('http')) return;
  // Other sites (station streams, the database, ads) go straight to the network.
  if (url.hostname !== self.location.hostname) return;
  // App downloads are never cached; the deploy check must always see the live build.
  if (url.pathname.endsWith('.apk') || url.pathname === '/version.json') return;

  if (event.request.mode === 'navigate') {
    event.respondWith((async () => {
      const cached = await caches.match(pageKey(url), { ignoreVary: true });
      const update = refreshPage(url);
      if (cached) {
        event.waitUntil(update.catch(() => undefined));
        return cached;
      }
      try {
        return await update;
      } catch (e) {
        // Offline on a page never opened before: the home page's copy runs the app.
        return (await caches.match(new Request(url.origin + '/'), { ignoreVary: true })) || Response.error();
      }
    })());
    return;
  }

  // Built code and styles have the content in their names and never change: cache first.
  if (isAppFile(url)) {
    event.respondWith(
      caches.match(event.request, { ignoreVary: true }).then(cached => cached || fetch(event.request).then(response => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
        }
        return response;
      }))
    );
    return;
  }

  // Everything else on the site (images, logos, data): the cached copy, refreshed in the background.
  event.respondWith(
    caches.match(event.request, { ignoreVary: true }).then(cached => {
      const network = fetch(event.request).then(response => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
        }
        return response;
      });
      if (cached) {
        event.waitUntil(network.catch(() => undefined));
        return cached;
      }
      return network;
    })
  );
});

// Listen for messages from the app
self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
  
  // Before the app reloads into a new build: fetch that build's page and code first, so the
  // reload opens it from the cache instead of the old copy.
  if (event.data && event.data.type === 'REFRESH_PAGE') {
    const url = new URL(event.data.url);
    event.waitUntil(
      refreshPage(url)
        .catch(() => undefined)
        .then(() => event.ports[0] && event.ports[0].postMessage({ done: true }))
    );
  }

  if (event.data && event.data.type === 'WARM_APP') {
    warming = warming || warmApp().catch(() => undefined).finally(() => { warming = null; });
    event.waitUntil(warming);
  }

  if (event.data && event.data.type === 'GET_VERSION') {
    event.ports[0].postMessage({ version: CACHE_VERSION });
  }
});
}

// Background sync for favorites
self.addEventListener('sync', event => {
  if (event.tag === 'background-sync') {
    event.waitUntil(doBackgroundSync());
  }
});

function doBackgroundSync() {
  return Promise.resolve();
}

// Push notifications (for station updates)
self.addEventListener('push', event => {
  const options = {
    body: event.data ? event.data.text() : 'New station update!',
    icon: '/images/papa-radio-logo.png',
    badge: '/images/papa-radio-logo.png',
    vibrate: [100, 50, 100],
    data: {
      dateOfArrival: Date.now(),
      primaryKey: 1
    },
    actions: [
      {
        action: 'explore',
        title: 'Explore Stations'
      },
      {
        action: 'close',
        title: 'Close'
      }
    ]
  };

  event.waitUntil(
    self.registration.showNotification('Papa Radio', options)
  );
});

// Handle notification clicks
self.addEventListener('notificationclick', event => {
  event.notification.close();

  if (event.action === 'explore') {
    event.waitUntil(
      clients.openWindow('/')
    );
  }
});
