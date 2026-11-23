/* /settings/notifications: this device's push switch, the install button, the settings form and the device list.
 * Subscribing needs a tap (iOS requires the permission request to come from one). CSRF: /js/csrf.js. */
(function () {
    'use strict';
    var dataEl = document.getElementById('pn-data');
    if (!dataEl) return;
    var cfg = {};
    try { cfg = JSON.parse(dataEl.textContent || '{}'); } catch (e) { cfg = {}; }
    var $ = function (id) { return document.getElementById(id); };
    var sw = $('pn-this-device');
    var status = $('pn-status');
    function say(el, text, bad) { if (!el) return; el.textContent = text || ''; el.classList.toggle('is-bad', !!bad); }
    function call(method, url, body) {
        return fetch(url, { method: method, credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
            .then(function (r) { return r.json().catch(function () { return { ok: false, error: 'Unexpected answer (' + r.status + ')' }; }); });
    }
    function keyBytes(b64) {
        var pad = '='.repeat((4 - (b64.length % 4)) % 4);
        var raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
        var out = new Uint8Array(raw.length);
        for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
        return out;
    }
    var pwa = window.cfPwa || null;
    var supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

    // Install: Android Chrome and desktop browsers offer a prompt; iOS needs Share > Add to Home Screen.
    function showInstall() {
        var row = $('pn-install-row');
        if (row) row.hidden = !(pwa && pwa.canInstall() && !pwa.isStandalone());
    }
    if (pwa) { pwa.onInstallChange(showInstall); showInstall(); }
    if (pwa && pwa.isIos() && !pwa.isStandalone()) { var hint = $('pn-ios-hint'); if (hint) hint.hidden = false; }
    var inst = $('pn-install');
    if (inst) inst.addEventListener('click', function () { pwa.install().then(function (ok) { say(status, ok ? 'Installed.' : ''); showInstall(); }); });

    function registration() { return navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(function () { return navigator.serviceWorker.ready; }); }

    function refresh() {
        if (!supported || !cfg.publicKey) {
            say(status, pwa && pwa.isIos() && !pwa.isStandalone() ? 'Add CertiFried to your Home Screen first (see above).' : 'This browser cannot show notifications.', true);
            return;
        }
        if (Notification.permission === 'denied') { sw.disabled = true; say(status, 'Notifications are blocked for this site in the browser settings.', true); return; }
        registration().then(function (reg) { return reg.pushManager.getSubscription(); }).then(function (sub) {
            sw.checked = !!sub; sw.disabled = false;
        }).catch(function () { sw.disabled = true; say(status, 'This browser cannot show notifications here.', true); });
    }

    function turnOn() {
        return Notification.requestPermission().then(function (p) {
            if (p !== 'granted') throw new Error('Permission was not given.');
            return registration();
        }).then(function (reg) {
            return reg.pushManager.getSubscription().then(function (old) {
                return old || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(cfg.publicKey) });
            });
        }).then(function (sub) {
            return call('POST', '/api/push/subscribe', { subscription: sub.toJSON(), label: ($('pn-label') || {}).value || null }).then(function (d) {
                if (!d.ok) { sub.unsubscribe().catch(function () {}); throw new Error(d.error || 'Not saved.'); }
                try { localStorage.setItem('cf-push-endpoint', sub.endpoint); } catch (e) { /* private mode */ }
            });
        });
    }
    function turnOff() {
        return registration().then(function (reg) { return reg.pushManager.getSubscription(); }).then(function (sub) {
            if (!sub) return null;
            return call('POST', '/api/push/unsubscribe', { endpoint: sub.endpoint }).then(function () { return sub.unsubscribe(); });
        }).then(function () { try { localStorage.removeItem('cf-push-endpoint'); } catch (e) { /* ignore */ } });
    }
    if (sw) sw.addEventListener('change', function () {
        var on = sw.checked;
        sw.disabled = true;
        say(status, on ? 'Turning on…' : 'Turning off…');
        (on ? turnOn() : turnOff()).then(function () {
            sw.disabled = false;
            say(status, on ? 'On for this device. Reload to see it in the list.' : 'Off for this device.');
        }).catch(function (err) { sw.checked = !on; sw.disabled = false; say(status, err && err.message ? err.message : 'That did not work.', true); });
    });

    var test = $('pn-test');
    if (test) test.addEventListener('click', function () {
        test.disabled = true;
        call('POST', '/api/push/test').then(function (d) { test.disabled = false; say(status, d.ok ? 'Sent to ' + d.sent + ' device' + (d.sent === 1 ? '' : 's') + '.' : d.error, !d.ok); })
            .catch(function () { test.disabled = false; say(status, 'No connection.', true); });
    });

    var form = $('pn-prefs');
    if (form) form.addEventListener('submit', function (e) {
        e.preventDefault();
        var categories = {};
        form.querySelectorAll('[data-cat]').forEach(function (el) { categories[el.getAttribute('data-cat')] = el.checked; });
        var guilds = {};
        form.querySelectorAll('[data-guild]').forEach(function (el) {
            if (!el.checked) return;
            var id = el.getAttribute('data-guild');
            guilds[id] = guilds[id] || {};
            guilds[id][el.getAttribute('data-guild-cat')] = true;
        });
        var st = $('pn-prefs-status');
        say(st, 'Saving…');
        call('POST', '/api/push/prefs', { categories: categories, guilds: guilds }).then(function (d) { say(st, d.ok ? 'Saved.' : d.error, !d.ok); })
            .catch(function () { say(st, 'No connection.', true); });
    });

    document.addEventListener('click', function (e) {
        var b = e.target.closest && e.target.closest('[data-pn-remove]');
        if (!b) return;
        b.disabled = true;
        call('DELETE', '/api/push/devices/' + encodeURIComponent(b.getAttribute('data-pn-remove'))).then(function (d) {
            if (d.ok) { var tr = b.closest('tr'); if (tr) tr.remove(); } else { b.disabled = false; say(status, d.error, true); }
        });
    });

    refresh();
})();
