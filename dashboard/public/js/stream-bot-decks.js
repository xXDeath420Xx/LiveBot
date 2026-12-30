/*
 * Phone decks on the dashboard (views/stream-bot/decks.ejs; dashboard/routes/stream-bot-wave4b.js): add a deck, the grid
 * editor (pick a square, set what its button does, save) and the deck's keys (make one with an optional button list, change a
 * key's buttons, revoke). /js/csrf.js adds the CSRF header to every write. Everything is built with createElement and
 * textContent; nothing a person typed is ever inserted as markup.
 */
(function () {
    'use strict';
    var main = document.getElementById('main-content');
    var page = main ? main.getAttribute('data-sb-page') : '';
    if (page !== 'decks' && page !== 'deck-edit') return;
    function $(id) { return document.getElementById(id); }
    function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null && text !== '') n.textContent = String(text); return n; }
    function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
    function call(method, url, body) {
        var headers = { Accept: 'application/json' };
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        return fetch(url, { method: method, credentials: 'same-origin', headers: headers, body: body === undefined ? undefined : JSON.stringify(body) })
            .then(function (res) { return res.json().catch(function () { return {}; }).then(function (d) { return { ok: res.ok && d && d.ok !== false, status: res.status, data: d || {} }; }); })
            .catch(function () { return { ok: false, status: 0, data: { error: 'Could not reach CertiFried. Check your connection and try again.' } }; });
    }
    function errorOf(r, fallback) { return r.status === 401 ? 'You are signed out. Sign in again and retry.' : (r.data && (r.data.error || r.data.message)) || fallback; }
    function notice(text, tone) {
        var box = $('sbd-msg');
        if (!box) return;
        $('sbd-msg-text').textContent = text;
        box.classList.remove('is-ok', 'is-bad', 'is-warn');
        if (tone) box.classList.add('is-' + tone);
        box.hidden = false;
    }
    function say(id, text, tone) { var n = $(id); if (!n) return; n.textContent = text || ''; n.classList.remove('is-ok', 'is-bad'); if (tone) n.classList.add('is-' + tone); }

    if (page === 'decks') {
        var f = $('sbd-new');
        if (f) f.addEventListener('submit', function (e) {
            e.preventDefault();
            call('POST', '/stream/bot/api/decks', { name: $('sbd-new-name').value.trim() }).then(function (r) {
                if (!r.ok) { notice(errorOf(r, 'Could not add the deck.'), 'bad'); return; }
                window.location.href = '/stream/bot/decks/' + r.data.id;
            });
        });
        return;
    }

    var D = null;
    try { D = JSON.parse($('sbd-data').textContent); } catch (e) { D = null; }
    if (!D) return;
    var deck = D.deck;
    var api = '/stream/bot/api/decks/' + encodeURIComponent(deck.id);
    var layout = { cols: deck.layout.cols, rows: deck.layout.rows, buttons: (deck.layout.buttons || []).slice() };
    var selected = null;   // slot number
    var dirty = false;
    var color = D.colors[0];
    var kindLabel = {};
    D.kinds.forEach(function (k) { kindLabel[k.value] = k.label; });

    function bySlot(slot) { for (var i = 0; i < layout.buttons.length; i++) if (layout.buttons[i].slot === slot) return layout.buttons[i]; return null; }
    function newId() { var a = new Uint8Array(4); crypto.getRandomValues(a); return 'b' + Array.prototype.map.call(a, function (x) { return ('0' + x.toString(16)).slice(-2); }).join(''); }
    function mark() { dirty = true; say('sbd-save-status', 'Not saved yet.'); }

    function drawGrid() {
        var g = $('sbd-grid');
        clear(g);
        g.style.setProperty('--sbd-cols', layout.cols);
        for (var s = 0; s < layout.cols * layout.rows; s++) {
            var b = bySlot(s);
            var cell = el('button', 'sbd-cell' + (b ? ' has-button' : '') + (selected === s ? ' is-selected' : ''));
            cell.type = 'button';
            cell.setAttribute('data-slot', String(s));
            cell.setAttribute('role', 'gridcell');
            if (b) {
                cell.style.setProperty('--sbd-color', b.color);
                cell.appendChild(el('span', 'sbd-cell-label', b.label));
                cell.appendChild(el('span', 'sbd-cell-kind', kindLabel[b.kind] || b.kind));
                cell.setAttribute('aria-label', b.label + ', ' + (kindLabel[b.kind] || b.kind) + ', square ' + (s + 1));
            } else {
                cell.appendChild(el('span', 'sbd-cell-add', '+'));
                cell.setAttribute('aria-label', 'Empty square ' + (s + 1) + ': add a button');
            }
            cell.addEventListener('click', (function (slot) { return function () { open(slot); }; })(s));
            g.appendChild(cell);
        }
        // buttons beyond a smaller grid stay in the layout until the grid grows again or they are removed
        var off = layout.buttons.filter(function (b) { return b.slot >= layout.cols * layout.rows; }).length;
        say('sbd-save-status', off ? off + ' button' + (off === 1 ? ' does' : 's do') + ' not fit the grid and will be dropped on save.' : (dirty ? 'Not saved yet.' : ''));
        drawAllowed($('sbd-key-buttons'), null);
    }

    function showKind(kind) {
        Array.prototype.forEach.call(document.querySelectorAll('#sbd-panel [data-kind]'), function (n) { n.hidden = n.getAttribute('data-kind').split(' ').indexOf(kind) < 0; });
    }
    function drawColors() {
        var box = $('sbd-b-colors');
        clear(box);
        D.colors.forEach(function (c) {
            var b = el('button', 'sbd-swatch' + (c === color ? ' is-on' : ''));
            b.type = 'button';
            b.style.setProperty('--sbd-color', c);
            b.setAttribute('aria-label', 'Colour ' + c);
            b.setAttribute('aria-pressed', c === color ? 'true' : 'false');
            b.addEventListener('click', function () { color = c; drawColors(); });
            box.appendChild(b);
        });
    }
    function open(slot) {
        selected = slot;
        var b = bySlot(slot) || { kind: 'automation', label: '', color: D.colors[0] };
        $('sbd-panel').hidden = false;
        $('sbd-panel-title').textContent = bySlot(slot) ? 'Square ' + (slot + 1) : 'New button, square ' + (slot + 1);
        $('sbd-b-label').value = b.label || '';
        $('sbd-b-kind').value = b.kind;
        $('sbd-b-automation').value = b.automationId ? String(b.automationId) : ($('sbd-b-automation').options[0] ? $('sbd-b-automation').options[0].value : '');
        $('sbd-b-scene').value = b.scene || '';
        $('sbd-b-sound').value = b.sound || '';
        $('sbd-b-volume').value = b.volume == null ? 80 : b.volume;
        $('sbd-b-overlay').value = b.overlayId ? String(b.overlayId) : ($('sbd-b-overlay').options[0] ? $('sbd-b-overlay').options[0].value : '');
        $('sbd-b-source').value = b.source || '';
        $('sbd-b-visible').value = b.visible || 'toggle';
        $('sbd-b-input').value = b.input || '';
        $('sbd-b-state').value = b.state || 'toggle';
        $('sbd-b-remove').hidden = !bySlot(slot);
        color = b.color || D.colors[0];
        drawColors();
        showKind(b.kind);
        drawGrid();
        $('sbd-b-label').focus();
    }
    function closePanel() { selected = null; $('sbd-panel').hidden = true; drawGrid(); }

    $('sbd-b-kind').addEventListener('change', function () { showKind(this.value); });
    $('sbd-b-cancel').addEventListener('click', closePanel);
    $('sbd-b-remove').addEventListener('click', function () {
        layout.buttons = layout.buttons.filter(function (x) { return x.slot !== selected; });
        mark(); closePanel();
    });
    $('sbd-panel').addEventListener('submit', function (e) {
        e.preventDefault();
        var kind = $('sbd-b-kind').value;
        var prev = bySlot(selected);
        var b = { id: prev ? prev.id : newId(), slot: selected, label: $('sbd-b-label').value.trim(), kind: kind, color: color };
        if (kind === 'automation') { b.automationId = Number($('sbd-b-automation').value) || null; if (!b.automationId) { notice('Add an automation first, on the Automations tab.', 'bad'); return; } if (!b.label) b.label = $('sbd-b-automation').selectedOptions[0].textContent.replace(/ \(off\)$/, '').slice(0, 40); }
        if (kind === 'scene') { b.scene = $('sbd-b-scene').value.trim(); if (!b.scene) { notice('Enter the scene name.', 'bad'); return; } }
        if (kind === 'sound') { b.sound = $('sbd-b-sound').value.trim(); b.volume = Number($('sbd-b-volume').value); if (!b.sound) { notice('Enter the sound name.', 'bad'); return; } }
        if (kind === 'overlay') { b.overlayId = Number($('sbd-b-overlay').value) || null; b.source = $('sbd-b-source').value.trim(); b.scene = $('sbd-b-scene').value.trim(); if (!b.overlayId) { notice('Add an overlay first, on the Overlays tab.', 'bad'); return; } if (!b.label) b.label = $('sbd-b-overlay').selectedOptions[0].textContent.slice(0, 40); }
        if (kind === 'source') { b.source = $('sbd-b-source').value.trim(); b.scene = $('sbd-b-scene').value.trim(); b.visible = $('sbd-b-visible').value; if (!b.source) { notice('Enter the source name.', 'bad'); return; } }
        if (kind === 'mute') { b.input = $('sbd-b-input').value.trim(); b.state = $('sbd-b-state').value; if (!b.input) { notice('Enter the audio source name.', 'bad'); return; } }
        layout.buttons = layout.buttons.filter(function (x) { return x.slot !== selected; });
        layout.buttons.push(b);
        mark(); closePanel();
    });
    function setGrid() {
        var c = Math.max(D.limits.cols[0], Math.min(D.limits.cols[1], Number($('sbd-cols').value) || 4));
        var r = Math.max(D.limits.rows[0], Math.min(D.limits.rows[1], Number($('sbd-rows').value) || 3));
        if (c === layout.cols && r === layout.rows) return;
        // keep each button's row and column when the width changes
        layout.buttons.forEach(function (b) { var row = Math.floor(b.slot / layout.cols); var col = b.slot % layout.cols; b.slot = col < c ? row * c + col : 1e6 + b.slot; });
        layout.cols = c; layout.rows = r;
        mark(); drawGrid();
    }
    $('sbd-cols').addEventListener('change', setGrid);
    $('sbd-rows').addEventListener('change', setGrid);
    $('sbd-name').addEventListener('input', mark);

    $('sbd-save').addEventListener('click', function () {
        var fit = layout.buttons.filter(function (b) { return b.slot < layout.cols * layout.rows; });
        say('sbd-save-status', 'Saving…');
        call('PUT', api, { name: $('sbd-name').value.trim(), layout: { cols: layout.cols, rows: layout.rows, buttons: fit } }).then(function (r) {
            if (!r.ok) { say('sbd-save-status', errorOf(r, 'Could not save.'), 'bad'); return; }
            layout = { cols: r.data.layout.cols, rows: r.data.layout.rows, buttons: r.data.layout.buttons.slice() };
            dirty = false;
            drawGrid();
            say('sbd-save-status', 'Saved. Phones show it the next time they refresh (every 15 seconds).', 'ok');
            drawKeys();
        });
    });
    window.addEventListener('beforeunload', function (e) { if (dirty) { e.preventDefault(); e.returnValue = ''; } });

    // ── keys ──
    function drawAllowed(box, allowed) {
        if (!box) return;
        clear(box);
        if (!layout.buttons.length) { box.appendChild(el('span', 'cf-muted', 'No buttons yet: the key will get the buttons you add.')); return; }
        layout.buttons.slice().sort(function (a, b) { return a.slot - b.slot; }).forEach(function (b) {
            var lab = el('label', 'sb-check');
            var cb = el('input');
            cb.type = 'checkbox';
            cb.value = b.id;
            cb.checked = !allowed || allowed.indexOf(b.id) >= 0;
            lab.appendChild(cb);
            lab.appendChild(document.createTextNode(' ' + b.label));
            box.appendChild(lab);
        });
    }
    function picked(box) {
        var all = box.querySelectorAll('input[type=checkbox]');
        var on = Array.prototype.filter.call(all, function (n) { return n.checked; }).map(function (n) { return n.value; });
        return on.length === all.length ? null : on;
    }
    function when(iso) { return iso ? iso.slice(0, 16).replace('T', ' ') + ' UTC' : ''; }
    function drawKeys() {
        var list = $('sbd-keys');
        clear(list);
        if (!deck.keys.length) { list.appendChild(el('p', 'cf-row-desc', 'No keys yet.')); return; }
        deck.keys.forEach(function (k) {
            var item = el('div', 'cf-list-item cf-list-item--multi');
            var mainCol = el('div', 'cf-list-main');
            mainCol.appendChild(el('p', 'cf-list-title', k.label));
            var meta = el('p', 'cf-list-meta');
            meta.appendChild(el('span', '', k.revoked ? 'Revoked' : (Array.isArray(k.allowed) ? k.allowed.length + ' button' + (k.allowed.length === 1 ? '' : 's') : 'Every button')));
            meta.appendChild(el('span', '', 'Ends ' + (k.hint || '')));
            meta.appendChild(el('span', '', k.lastUsedAt ? 'Last used ' + when(k.lastUsedAt) : 'Not used yet'));
            mainCol.appendChild(meta);
            item.appendChild(mainCol);
            if (!k.revoked) {
                var actions = el('div', 'cf-list-actions');
                var edit = el('button', 'btn btn-secondary btn-sm', 'Buttons');
                edit.type = 'button';
                var rev = el('button', 'btn btn-secondary btn-sm', 'Revoke');
                rev.type = 'button';
                actions.appendChild(edit); actions.appendChild(rev);
                item.appendChild(actions);
                var box = el('div', 'sbd-key-edit');
                box.hidden = true;
                var checks = el('div', 'sb-checks');
                box.appendChild(checks);
                var save = el('button', 'btn btn-primary btn-sm', 'Save buttons');
                save.type = 'button';
                box.appendChild(save);
                item.appendChild(box);
                edit.addEventListener('click', function () { box.hidden = !box.hidden; if (!box.hidden) drawAllowed(checks, k.allowed); });
                save.addEventListener('click', function () {
                    call('PUT', api + '/keys/' + k.deviceId, { allowed: picked(checks) }).then(function (r) {
                        if (!r.ok) { say('sbd-key-status', errorOf(r, 'Could not save.'), 'bad'); return; }
                        k.allowed = r.data.allowed; drawKeys(); say('sbd-key-status', 'Saved. That phone shows it within 15 seconds.', 'ok');
                    });
                });
                rev.addEventListener('click', async function () {
                    if (!await CFDialog.ask('Revoke the key of ' + k.label + '?', 'Revoke the key', 'That phone stops working at once.')) return;
                    call('POST', api + '/keys/' + k.deviceId + '/revoke').then(function (r) {
                        if (!r.ok) { say('sbd-key-status', errorOf(r, 'Could not revoke it.'), 'bad'); return; }
                        k.revoked = true; drawKeys(); say('sbd-key-status', 'Revoked.', 'ok');
                    });
                });
            }
            list.appendChild(item);
        });
    }
    $('sbd-newkey').addEventListener('submit', function (e) {
        e.preventDefault();
        if (dirty) { say('sbd-key-status', 'Save the deck first, so the key gets the buttons you see.', 'bad'); return; }
        var label = $('sbd-key-label').value.trim();
        if (!label) { say('sbd-key-status', 'Name the phone first.', 'bad'); return; }
        call('POST', api + '/keys', { label: label, allowed: picked($('sbd-key-buttons')) }).then(function (r) {
            if (!r.ok) { say('sbd-key-status', errorOf(r, 'Could not make the key.'), 'bad'); return; }
            $('sbd-newkey-out').hidden = false;
            $('sbd-newkey-url').value = r.data.url;
            $('sbd-newkey-url').select();
            deck.keys.unshift({ deviceId: r.data.deviceId, label: label, allowed: picked($('sbd-key-buttons')), hint: r.data.url.slice(-4), lastUsedAt: null, revoked: false });
            drawKeys();
            say('sbd-key-status', 'Key made. Copy the link now: it is not shown again.', 'ok');
        });
    });
    $('sbd-newkey-copy').addEventListener('click', function () {
        var v = $('sbd-newkey-url').value;
        (navigator.clipboard ? navigator.clipboard.writeText(v) : Promise.reject()).then(function () { say('sbd-key-status', 'Copied.', 'ok'); }, function () { $('sbd-newkey-url').select(); });
    });
    $('sbd-delete').addEventListener('click', async function () {
        if (!await CFDialog.ask('Delete ' + this.getAttribute('data-name') + '?', 'Delete the deck', 'Its keys stop working at once.')) return;
        call('DELETE', api).then(function (r) { if (r.ok) window.location.href = '/stream/bot/decks'; else notice(errorOf(r, 'Could not delete it.'), 'bad'); });
    });

    drawGrid();
    drawKeys();
})();
