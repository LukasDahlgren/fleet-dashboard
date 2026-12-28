const SHELL_CACHE = 'fleet-shell-v6';
const MEDIA_CACHE = 'fleet-media-v1';
const ACTIVE_CACHES = new Set([SHELL_CACHE, MEDIA_CACHE]);
const MAX_MEDIA_ENTRIES = 60;
const MAX_MEDIA_BYTES = 15 * 1024 * 1024;
const PRECACHE_URLS = [
  '/',
  '/launch',
  '/manifest.json',
  '/icon.svg',
  '/apple-touch-icon.png',
  '/lumex-icon.png',
];
const SHELL_STATIC_SET = new Set([
  '/manifest.json',
  '/icon.svg',
  '/apple-touch-icon.png',
  '/lumex-icon.png',
]);
const DROP_FILE_RE = /^\/api\/drop\/[^/]+\/file$/;

async function trimCache(cache, maxEntries) {
  try {
    const keys = await cache.keys();
    if (keys.length <= maxEntries) return;
    const excess = keys.length - maxEntries;
    for (let i = 0; i < excess; i += 1) {
      await cache.delete(keys[i]);
    }
  } catch {}
}

function staleWhileRevalidate(event, cacheName, cacheKey, fetchReq, fallbackKey = null) {
  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    const cached = await cache.match(cacheKey);
    const networkPromise = fetch(fetchReq).then(async (res) => {
      if (res && res.ok && res.status === 200 && !res.redirected) {
        try { await cache.put(cacheKey, res.clone()); } catch {}
      }
      return res;
    }).catch(() => null);

    if (cached) {
      event.waitUntil(networkPromise);
      return cached;
    }
    const net = await networkPromise;
    if (net) return net;
    if (fallbackKey) {
      const fb = await cache.match(fallbackKey);
      if (fb) return fb;
    }
    return new Response('Offline', { status: 503, statusText: 'Offline' });
  })());
}

function cacheFirstMedia(event, request) {
  event.respondWith((async () => {
    const cache = await caches.open(MEDIA_CACHE);
    const cached = await cache.match(request);
    if (cached) return cached;
    const res = await fetch(request);
    if (res && res.ok && res.status === 200 && !res.redirected) {
      const len = Number(res.headers.get('content-length') || 0);
      if (!len || len <= MAX_MEDIA_BYTES) {
        event.waitUntil((async () => {
          try {
            await cache.put(request, res.clone());
            await trimCache(cache, MAX_MEDIA_ENTRIES);
          } catch {}
        })());
      }
    }
    return res;
  })());
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(SHELL_CACHE);
      await Promise.allSettled(PRECACHE_URLS.map(async (url) => {
        const res = await fetch(url, { cache: 'reload' });
        if (res && res.ok && res.status === 200 && !res.redirected) {
          await cache.put(url, res);
        }
      }));
    } catch {}
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith('fleet-') && !ACTIVE_CACHES.has(key))
          .map((key) => caches.delete(key)),
      );
    } catch {}
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Drop media files (thumbnails & inline images/files): Cache-First; skip Range requests for video streaming.
  if (DROP_FILE_RE.test(url.pathname)) {
    if (request.headers.has('range')) return;
    cacheFirstMedia(event, request);
    return;
  }

  // Account logos: Stale-While-Revalidate.
  if (url.pathname.startsWith('/api/accounts/logo/')) {
    staleWhileRevalidate(event, SHELL_CACHE, request, request);
    return;
  }

  // All live API JSON & SSE requests go directly to network.
  if (url.pathname.startsWith('/api/')) return;

  // HTML navigations (/, /launch): Stale-While-Revalidate with offline fallback to /.
  if (request.mode === 'navigate' || url.pathname === '/' || url.pathname === '/launch') {
    const cacheKey = url.pathname === '/launch' ? '/launch'
      : url.pathname === '/' ? '/'
      : request;
    staleWhileRevalidate(event, SHELL_CACHE, cacheKey, request, '/');
    return;
  }

  // Static app-shell assets and /icons/*: Stale-While-Revalidate.
  if (SHELL_STATIC_SET.has(url.pathname) || url.pathname.startsWith('/icons/')) {
    staleWhileRevalidate(event, SHELL_CACHE, url.pathname, request);
  }
});

self.addEventListener('push', (event) => {
  let data = {};
  if (event.data) {
    try {
      data = event.data.json();
    } catch {
      data = { body: event.data.text() };
    }
  }
  const title = data.title || 'Fleet';
  const body = data.body || 'New item in Drop.';
  const url = data.url || '/#/drop';
  const itemId = data.itemId || 'fleet-drop';

  const tasks = [
    self.registration.showNotification(title, {
      body,
      icon: '/apple-touch-icon.png',
      badge: '/apple-touch-icon.png',
      tag: itemId,
      renotify: true,
      data: { url, itemId },
    }),
  ];

  if (typeof data.badge === 'number' && self.navigator && typeof self.navigator.setAppBadge === 'function') {
    tasks.push(self.navigator.setAppBadge(data.badge).catch(() => {}));
  }

  event.waitUntil(Promise.all(tasks));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/#/drop';
  const itemId = event.notification.data && event.notification.data.itemId;

  const openTask = (async () => {
    if (self.navigator && typeof self.navigator.clearAppBadge === 'function') {
      await self.navigator.clearAppBadge().catch(() => {});
    }
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of list) {
      if ('focus' in client) {
        try {
          client.postMessage({ type: 'open-drop', itemId, url: targetUrl });
          await client.focus();
          return;
        } catch {
          // fall through to openWindow
        }
      }
    }
    if (self.clients.openWindow) {
      await self.clients.openWindow(targetUrl);
    }
  })();

  event.waitUntil(openTask);
});
