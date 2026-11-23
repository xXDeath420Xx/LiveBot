/*
 * CertiFried dashboard service worker (scope /). Two jobs only:
 *   1. Offline shell: when a page cannot load because the device is offline, show /offline.html. Only the offline page and
 *      its icon are cached. No dashboard page, API answer or other private data is ever cached or stored here.
 *   2. Web Push: show the notification the server sent (a title, one short sentence, a same-site link) and open that
 *      link when it is tapped. Payloads carry no message content.
 */
'use strict';
const SHELL = 'cf-shell-v1';
const SHELL_FILES = ['/offline.html', '/icons/icon-192.png'];

self.addEventListener('install', (event) => {
    event.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
    event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== SHELL).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.mode !== 'navigate' || req.method !== 'GET') return;   // everything else goes to the network untouched
    event.respondWith(fetch(req).catch(() => caches.match('/offline.html', { cacheName: SHELL }).then((r) => r || Response.error())));
});

function sameSite(url) {
    try {
        const u = new URL(url || '/', self.location.origin);
        return u.origin === self.location.origin ? u.href : self.location.origin + '/';
    } catch (e) { return self.location.origin + '/'; }
}

self.addEventListener('push', (event) => {
    let d = {};
    try { d = event.data ? event.data.json() : {}; } catch (e) { d = {}; }
    const title = String(d.t || 'CertiFried').slice(0, 60);
    const options = {
        body: String(d.b || 'Something needs your attention.').slice(0, 140),
        icon: '/icons/icon-192.png',
        badge: '/icons/badge-96.png',
        tag: d.g ? String(d.g).slice(0, 64) : undefined,
        renotify: !!d.g,
        data: { url: sameSite(d.u) },
        timestamp: Number(d.ts) || Date.now(),
    };
    event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    const url = sameSite(event.notification.data && event.notification.data.url);
    event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
        for (const c of list) {
            if (c.url.startsWith(self.location.origin) && 'focus' in c) {
                return c.focus().then((w) => (w && 'navigate' in w ? w.navigate(url) : w)).catch(() => self.clients.openWindow(url));
            }
        }
        return self.clients.openWindow(url);
    }));
});
