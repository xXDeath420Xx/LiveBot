/*
 * Stream bot wave 3 pages: Community, More games (views/stream-bot/community-more.ejs) and the overlay editor's Ready-made
 * looks and Stream Boss reset (overlay-edit.ejs). Builds nothing from viewer text; only textContent is set.
 */
(function () {
    'use strict';
    function csrf() {
        var m = document.querySelector('meta[name="csrf-token"]');
        return (m && m.getAttribute('content')) || (window.CSRF_TOKEN || '');
    }
    function call(method, url, body) {
        var opts = { method: method, credentials: 'same-origin', headers: { 'X-CSRF-Token': csrf() } };
        if (body !== undefined) { opts.body = JSON.stringify(body); opts.headers['Content-Type'] = 'application/json'; }
        return fetch(url, opts).then(function (r) {
            return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok && d.ok !== false, status: r.status, data: d }; });
        }).catch(function () { return { ok: false, status: 0, data: { error: 'The connection failed. Try again.' } }; });
    }
    function say(n, text, kind) {
        if (!n) return;
        n.textContent = text || '';
        n.className = 'cf-status-line' + (kind ? ' is-' + kind : '');
    }
    function errorOf(r, fallback) { return (r.data && (r.data.error || (r.data.errors && r.data.errors.join(' ')))) || fallback; }
    var $ = function (id) { return document.getElementById(id); };
    var num = function (id) { var n = $(id); return n && n.value !== '' ? Number(n.value) : ''; };
    var on = function (id) { var n = $(id); return !!(n && n.checked); };

    // ── More games ──
    var form = $('sbx-form');
    if (form) {
        form.addEventListener('submit', function (e) {
            e.preventDefault();
            var currencies = [];
            Array.prototype.forEach.call(form.querySelectorAll('[data-currency-row]'), function (row) {
                var get = function (k) { return row.querySelector('[data-cur="' + k + '"]'); };
                var name = get('name').value.trim();
                if (!name) return;
                currencies.push({ name: name, key: get('key').value.trim().toLowerCase().replace(/^!/, ''), perMessage: get('perMessage').value === '' ? 0 : Number(get('perMessage').value), enabled: get('enabled').checked });
            });
            var body = {
                auction: { enabled: on('sbx-auction-on'), minBid: num('sbx-auction-min'), durationSec: num('sbx-auction-sec') },
                bingo: { enabled: on('sbx-bingo-on'), emotes: $('sbx-bingo-emotes').value, prize: num('sbx-bingo-prize'), durationSec: num('sbx-bingo-sec') },
                votekick: { enabled: on('sbx-vk-on'), votes: num('sbx-vk-votes'), windowSec: num('sbx-vk-window'), timeoutSec: num('sbx-vk-timeout') },
                currencies: currencies,
                combo: { announce: on('sbx-combo-on'), min: num('sbx-combo-min') },
            };
            var errBox = $('sbx-errors');
            var errList = $('sbx-errors-list');
            errBox.hidden = true;
            say($('sbx-save-status'), 'Saving');
            call('POST', '/stream/bot/api/extras/settings', body).then(function (r) {
                if (r.ok) { say($('sbx-save-status'), 'Saved', 'ok'); return; }
                say($('sbx-save-status'), '');
                while (errList.firstChild) errList.removeChild(errList.firstChild);
                (r.data.errors || [errorOf(r, 'Could not save.')]).forEach(function (m) { var li = document.createElement('li'); li.textContent = m; errList.appendChild(li); });
                errBox.hidden = false;
                errBox.focus();
            });
        });
    }
    Array.prototype.forEach.call(document.querySelectorAll('[data-add-commands="more"]'), function (b) {
        b.addEventListener('click', function () {
            var status = document.querySelector('[data-commands-status="more"]');
            b.disabled = true;
            say(status, 'Adding');
            call('POST', '/stream/bot/api/extras/commands').then(function (r) {
                if (r.ok) { window.location.reload(); return; }
                b.disabled = false;
                say(status, errorOf(r, 'Could not add them.'), 'bad');
            });
        });
    });
    var closeBtn = $('sbx-auction-close');
    if (closeBtn) closeBtn.addEventListener('click', function () {
        if (!window.confirm('Close the auction now? The highest bid that can still pay wins.')) return;
        closeBtn.disabled = true;
        call('POST', '/stream/bot/api/extras/auction/close').then(function (r) {
            closeBtn.disabled = false;
            if (!r.ok) { say($('sbx-live-status'), errorOf(r, 'Could not close it.'), 'bad'); return; }
            say($('sbx-live-status'), r.data.message || 'Closed.', 'ok');
            $('sbx-auction-state').textContent = 'No auction is open.';
            closeBtn.hidden = true;
        });
    });

    // ── overlay editor: looks and the Stream Boss ──
    Array.prototype.forEach.call(document.querySelectorAll('[data-sbx-look]'), function (b) {
        b.addEventListener('click', function () {
            var box = b.closest('[data-sbx-overlay]');
            var status = $('sbx-looks-status');
            if (!window.confirm('Use the ' + b.getAttribute('aria-label').replace(/^Use the | look$/g, '') + ' look? Unsaved changes on this page are lost.')) return;
            b.disabled = true;
            say(status, 'Applying');
            call('POST', '/stream/bot/api/overlays/' + encodeURIComponent(box.getAttribute('data-sbx-overlay')) + '/look', { look: b.getAttribute('data-sbx-look') }).then(function (r) {
                b.disabled = false;
                if (r.ok) { window.location.reload(); return; }
                say(status, errorOf(r, 'Could not apply it.'), 'bad');
            });
        });
    });
    var resetBtn = document.querySelector('[data-sbx-boss-reset]');
    if (resetBtn) resetBtn.addEventListener('click', function () {
        var box = resetBtn.closest('[data-sbx-overlay]');
        if (!window.confirm('Start again with the first boss at full health?')) return;
        resetBtn.disabled = true;
        call('POST', '/stream/bot/api/overlays/' + encodeURIComponent(box.getAttribute('data-sbx-overlay')) + '/boss', { action: 'reset' }).then(function (r) {
            resetBtn.disabled = false;
            say($('sbx-boss-status'), r.ok ? 'Done' : errorOf(r, 'Could not do it.'), r.ok ? 'ok' : 'bad');
        });
    });
})();
