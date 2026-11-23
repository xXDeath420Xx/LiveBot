/*
 * Installable dashboard app: registers the service worker (/sw.js: offline page and push only), keeps the install
 * prompt for the Notifications page's "Install app" button, and re-sends this device's push subscription when the
 * browser changed it (so a renewed subscription keeps working). Loaded on every page; does nothing without support.
 * window.cfPwa = { canInstall(), install(), isStandalone(), isIos(), onInstallChange(fn) }
 */
(function () {
    'use strict';
    if (!('serviceWorker' in navigator) || location.protocol !== 'https:' && location.hostname !== '127.0.0.1') return;
    var deferred = null;
    var listeners = [];
    function changed() { for (var i = 0; i < listeners.length; i++) { try { listeners[i](!!deferred); } catch (e) { /* ignore */ } } }
    window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); deferred = e; changed(); });
    window.addEventListener('appinstalled', function () { deferred = null; changed(); });
    window.cfPwa = {
        canInstall: function () { return !!deferred; },
        install: function () {
            if (!deferred) return Promise.resolve(false);
            var p = deferred; deferred = null; changed();
            p.prompt();
            return p.userChoice.then(function (c) { return c && c.outcome === 'accepted'; });
        },
        isStandalone: function () { return (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true; },
        isIos: function () { return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); },
        onInstallChange: function (fn) { listeners.push(fn); },
    };
    window.addEventListener('load', function () {
        navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(function (reg) {
            if (!reg.pushManager || !window.Notification || Notification.permission !== 'granted') return;
            var signedIn = document.querySelector('meta[name="csrf-token"]') && document.querySelector('meta[name="csrf-token"]').getAttribute('content');
            if (!signedIn) return;
            return reg.pushManager.getSubscription().then(function (sub) {
                if (!sub) return;
                var known = null;
                try { known = localStorage.getItem('cf-push-endpoint'); } catch (e) { known = null; }
                if (known === sub.endpoint) return;
                return fetch('/api/push/subscribe', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subscription: sub.toJSON(), renew: true }) })
                    .then(function (r) { if (r.ok) { try { localStorage.setItem('cf-push-endpoint', sub.endpoint); } catch (e) { /* private mode */ } } });
            });
        }).catch(function () { /* not supported here */ });
    });
})();
