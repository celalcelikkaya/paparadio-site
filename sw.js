// Service Worker for Papa Radio PWA
// Version is used to trigger updates - increment this when deploying changes
const CACHE_VERSION = 'v5';
const CACHE_NAME = `papa-radio-${CACHE_VERSION}`;

const isPreviewOrDevHost = ['localhost', '127.0.0.1'].includes(self.location.hostname);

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
  console.log('[SW] Installing new version:', CACHE_VERSION);
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => {
        console.log('[SW] Caching static assets');
        return cache.addAll(STATIC_ASSETS);
      })
      .then(() => {
        // Force the waiting service worker to become active
        console.log('[SW] Skip waiting');
        return self.skipWaiting();
      })
  );
});

// Activate event - clean up old caches and take control immediately
self.addEventListener('activate', event => {
  console.log('[SW] Activating new version:', CACHE_VERSION);
  event.waitUntil(
    caches.keys()
      .then(cacheNames => {
        return Promise.all(
          cacheNames
            .filter(cacheName => cacheName.startsWith('papa-radio-') && cacheName !== CACHE_NAME)
            .map(cacheName => {
              console.log('[SW] Deleting old cache:', cacheName);
              return caches.delete(cacheName);
            })
        );
      })
      .then(() => {
        // Take control of all clients immediately
        console.log('[SW] Claiming clients');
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
    if (await cache.match(file)) return;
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

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);

  if (event.request.method !== 'GET') return;
  if (!url.protocol.startsWith('http')) return;
  // Other sites (station streams, the database, ads) go straight to the network.
  if (url.hostname !== self.location.hostname) return;
  // App downloads are never cached; the deploy check must always see the live build.
  if (url.pathname.endsWith('.apk') || url.pathname === '/version.json') return;

  if (event.request.mode === 'navigate') {
    event.respondWith((async () => {
      const cached = await caches.match(pageKey(url));
      const update = refreshPage(url);
      if (cached) {
        event.waitUntil(update.catch(() => undefined));
        return cached;
      }
      try {
        return await update;
      } catch (e) {
        // Offline on a page never opened before: the home page's copy runs the app.
        return (await caches.match(new Request(url.origin + '/'))) || Response.error();
      }
    })());
    return;
  }

  // Built code and styles have the content in their names and never change: cache first.
  if (isAppFile(url)) {
    event.respondWith(
      caches.match(event.request).then(cached => cached || fetch(event.request).then(response => {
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
    caches.match(event.request).then(cached => {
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
    console.log('[SW] Received skip waiting message');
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
