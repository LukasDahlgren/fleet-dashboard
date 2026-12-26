self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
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
  const title = data.title || 'Home Fleet';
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
