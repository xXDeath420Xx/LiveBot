/*
 * The phone deck (views/stream-bot/deck-app.ejs). The deck key arrives as #k=sbp_… (the fragment is never sent to the server);
 * it is kept in this phone's localStorage with the deck's name, so the installed app opens it again, and several decks can be
 * kept. State and presses go to /stream/bot/hook/api/deck/* with the key in X-Dock-Key. The deck refreshes every 15 seconds
 * and when the phone comes back to it. Everything is built with createElement and textContent.
 */
(function () {
    'use strict';
    var STORE = 'cf-deck-keys';
    var THEME = 'cf-deck-theme';
    var KEY_RE = /^sbp_[A-Za-z0-9_-]{22}$/;
    function $(id) { return document.getElementById(id); }
    function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null && text !== '') n.textContent = String(text); return n; }
    function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
    function load() { try { var v = JSON.parse(localStorage.getItem(STORE) || '[]'); return Array.isArray(v) ? v.filter(function (x) { return x && KEY_RE.test(x.key); }) : []; } catch (e) { return []; } }
    function save(list) { try { localStorage.setItem(STORE, JSON.stringify(list.slice(0, 10))); } catch (e) { /* private mode: this visit only */ } }

    var keys = load();
    var current = null;
    var hashKey = String(location.hash || '').match(/(?:^|[#&])k=([^&]+)/);
    if (hashKey) {
        var k = '';
        try { k = decodeURIComponent(hashKey[1]); } catch (e) { k = ''; }
        if (KEY_RE.test(k)) {
            current = k;
            if (!keys.some(function (x) { return x.key === k; })) { keys.unshift({ key: k, name: 'Deck' }); save(keys); }
        }
    }
    if (!current && keys.length) current = keys[0].key;
    // The key stays in the address on purpose: "Add to Home Screen" keeps the address it was added from.

    try { var th = localStorage.getItem(THEME); if (th && /^(dark|light|sand)$/.test(th) && !/[?&]theme=/.test(location.search)) document.documentElement.setAttribute('data-theme', th); } catch (e) { /* default */ }
    $('deck-theme').value = document.documentElement.getAttribute('data-theme') || 'dark';
    $('deck-theme').addEventListener('change', function () { document.documentElement.setAttribute('data-theme', this.value); try { localStorage.setItem(THEME, this.value); } catch (e) { /* ignore */ } });
    $('deck-menu-btn').addEventListener('click', function () { var menu = $('deck-menu'); menu.hidden = !menu.hidden; this.setAttribute('aria-expanded', menu.hidden ? 'false' : 'true'); });
    $('deck-forget').addEventListener('click', async function () {
        if (!current || !await CFDialog.ask('Forget this deck on this phone?', 'Forget it', 'You need the link again to open it.')) return;
        keys = keys.filter(function (x) { return x.key !== current; }); save(keys);
        current = keys.length ? keys[0].key : null;
        history.replaceState(null, '', location.pathname + location.search);
        $('deck-menu').hidden = true;
        refresh(true);
    });
    $('deck-pick').addEventListener('change', function () { current = this.value; history.replaceState(null, '', location.pathname + location.search + '#k=' + encodeURIComponent(current)); refresh(true); });

    function drawPicker() {
        var pick = $('deck-pick');
        clear(pick);
        pick.hidden = keys.length < 2;
        keys.forEach(function (x) { var o = el('option', '', x.name || 'Deck'); o.value = x.key; o.selected = x.key === current; pick.appendChild(o); });
    }
    function state(title, text, paste) {
        clear($('deck-grid'));
        $('deck-state').hidden = false;
        $('deck-state-title').textContent = title;
        $('deck-state-text').textContent = text || '';
        $('deck-paste').hidden = !paste;
    }
    $('deck-paste').addEventListener('submit', function (e) {
        e.preventDefault();
        var found = $('deck-paste-input').value.trim().match(/sbp_[A-Za-z0-9_-]{22}/);
        if (!found) { toast('That is not a deck link.', true); return; }
        current = found[0];
        if (!keys.some(function (x) { return x.key === current; })) { keys.unshift({ key: current, name: 'Deck' }); save(keys); }
        history.replaceState(null, '', location.pathname + location.search + '#k=' + encodeURIComponent(current));
        $('deck-paste-input').value = '';
        refresh(true);
    });
    var toastTimer = null;
    function toast(text, bad) {
        var t = $('deck-toast');
        t.textContent = text;
        t.classList.toggle('is-bad', !!bad);
        t.hidden = false;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { t.hidden = true; }, 2600);
    }
    function api(method, path, body) {
        var headers = { Accept: 'application/json', 'X-Dock-Key': current };
        if (body) headers['Content-Type'] = 'application/json';
        return fetch('/stream/bot/hook/api/deck/' + path, { method: method, headers: headers, credentials: 'omit', cache: 'no-store', body: body ? JSON.stringify(body) : undefined })
            .then(function (res) { return res.json().catch(function () { return {}; }).then(function (d) { return { ok: res.ok && d.ok !== false, status: res.status, data: d || {} }; }); })
            .catch(function () { return { ok: false, status: 0, data: { message: 'No connection. Check the phone is online.' } }; });
    }

    var last = '', siteEnd = document.title.slice(document.title.lastIndexOf(' · '));   // the site's name, as the page has it
    function draw(d) {
        $('deck-state').hidden = true;
        $('deck-title').textContent = d.deck.name;
        document.title = d.deck.name + siteEnd;
        var s = d.studio.connected ? (d.studio.obs ? 'Studio and OBS connected' + (d.studio.scene ? ': ' + d.studio.scene : '') : 'Studio connected, OBS is not') : 'CertiFried Studio is not connected';
        $('deck-sub').textContent = s + (d.key.limited ? ' · ' + d.key.label : '');
        var entry = keys.filter(function (x) { return x.key === current; })[0];
        if (entry && entry.name !== d.deck.name) { entry.name = d.deck.name; save(keys); drawPicker(); }
        var sig = JSON.stringify([d.deck.cols, d.deck.rows, d.buttons]);
        if (sig === last) return;
        last = sig;
        var g = $('deck-grid');
        clear(g);
        g.style.setProperty('--deck-cols', d.deck.cols);
        g.style.setProperty('--deck-rows', d.deck.rows);
        var bySlot = {};
        d.buttons.forEach(function (b) { bySlot[b.slot] = b; });
        if (!d.buttons.length) { state('No buttons yet', d.key.limited ? 'The streamer has not given this phone any buttons.' : 'Add buttons to this deck on the CertiFried dashboard.'); return; }
        for (var i = 0; i < d.deck.cols * d.deck.rows; i++) {
            var b = bySlot[i];
            if (!b) { g.appendChild(el('span', 'deck-gap')); continue; }
            var btn = el('button', 'deck-btn' + (b.active ? ' is-active' : ''));
            btn.type = 'button';
            btn.style.setProperty('--deck-color', b.color);
            btn.appendChild(el('span', 'deck-btn-label', b.label));
            btn.addEventListener('click', (function (b, btn) { return function () { press(b, btn); }; })(b, btn));
            g.appendChild(btn);
        }
    }
    function press(b, btn) {
        if (btn.disabled) return;
        btn.disabled = true;
        btn.classList.add('is-busy');
        try { if (navigator.vibrate) navigator.vibrate(12); } catch (e) { /* ignore */ }
        api('POST', 'press', { button: b.id }).then(function (r) {
            btn.disabled = false;
            btn.classList.remove('is-busy');
            btn.classList.add(r.ok ? 'is-ok' : 'is-bad');
            setTimeout(function () { btn.classList.remove('is-ok', 'is-bad'); }, 700);
            if (r.status === 401) { refresh(true); return; }
            toast((r.data && r.data.message) || (r.ok ? 'Done.' : 'That did not work.'), !r.ok);
            if (b.kind === 'scene' && r.ok) setTimeout(function () { refresh(false); }, 1200);
        });
    }
    var busy = false;
    function refresh(force) {
        drawPicker();
        if (!current) { $('deck-title').textContent = 'Deck'; $('deck-sub').textContent = ''; state('Open your deck link', 'Ask the streamer for this deck\'s link and open it on this phone. They make it on the CertiFried dashboard, under Devices, Phone decks.', true); return; }
        if (busy) return;
        busy = true;
        if (force) last = '';
        api('GET', 'state').then(function (r) {
            busy = false;
            if (r.status === 401) {
                keys = keys.filter(function (x) { return x.key !== current; }); save(keys);
                state('This deck key no longer works', 'It was revoked or the deck was deleted. Ask the streamer for a new link.', true);
                $('deck-sub').textContent = '';
                current = keys.length ? keys[0].key : null;
                drawPicker();
                return;
            }
            if (!r.ok) { $('deck-sub').textContent = (r.data && r.data.message) || 'Could not load the deck. Trying again…'; return; }
            draw(r.data);
        });
    }
    setInterval(function () { if (!document.hidden) refresh(false); }, 15000);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) refresh(false); });
    refresh(true);
})();
