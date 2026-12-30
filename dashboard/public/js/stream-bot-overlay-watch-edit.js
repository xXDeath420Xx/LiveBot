/*
 * Game watcher settings (views/stream-bot/_watch-overlay-settings.ejs): the address for OBS with the OBS WebSocket password after
 * # (#obs=…). Built only in this browser; the password is never saved or sent (the field has no data-cfg).
 * Below it: the pictures each moment was learned from, with Remove and "Start this moment again" (/stream/bot/api/watch/examples).
 */
(function () {
    'use strict';
    var pw = document.getElementById('sbw-pw');
    var out = document.getElementById('sbw-url');
    var copy = document.getElementById('sbw-copy');
    var status = document.getElementById('sbw-copy-status');
    if (!pw || !out) return;
    function build() {
        var base = out.getAttribute('data-base') || '';
        out.value = pw.value ? base + '#obs=' + encodeURIComponent(pw.value) : base;
    }
    pw.addEventListener('input', build);
    if (copy) copy.addEventListener('click', function () {
        build();
        var done = function (ok) { if (status) status.textContent = ok ? 'Copied.' : 'Select the address and copy it.'; };
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(out.value).then(function () { done(true); }, function () { done(false); });
        else { out.select(); done(false); }
    });

    // ── Saved pictures ──
    var box = document.getElementById('sbw-examples');
    if (!box) return;
    var API = '/stream/bot/api/watch/examples';
    var PAGE = 24;
    function say(text, tone) { var n = document.getElementById('sbw-ex-status'); n.textContent = text || ''; n.className = 'cf-status-line' + (tone ? ' is-' + tone : ''); }
    function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
    function button(text, fn) { var b = el('button', 'btn btn-secondary btn-sm', text); b.type = 'button'; b.addEventListener('click', function () { fn(b); }); return b; }
    function call(method, url) {
        return fetch(url, { method: method, credentials: 'same-origin' }).then(function (r) { return r.json().then(function (d) { return { ok: r.ok && d.ok !== false, data: d }; }); })
            .catch(function () { return { ok: false, data: { error: 'The connection failed. Try again.' } }; });
    }
    function count(n) { return n + ' picture' + (n === 1 ? '' : 's'); }

    function moment(m, needs) {
        var row = el('div', 'cf-row cf-row--stack');
        var text = el('div', 'cf-row-text');
        var desc = el('p', 'cf-row-desc');
        var normal = m.label === '_normal';
        var least = normal ? needs.normal : m.label.indexOf('not_') === 0 ? 0 : needs.moment;
        function tell() { desc.textContent = count(m.count) + '.' + (m.count < least ? ' It needs at least ' + least + ' before it can spot anything.' : ''); }
        tell();
        text.appendChild(el('p', 'cf-row-label', m.name));
        text.appendChild(desc);
        var tools = el('div', 'cf-row-control cf-input-group');
        var list = el('ul', 'sbw-pics');
        list.hidden = true;
        var files = null;
        function more() {
            files.splice(0, PAGE).forEach(function (f) {
                var li = el('li');
                var src = API + '/' + encodeURIComponent(m.label) + '/' + encodeURIComponent(f);
                var img = el('img');
                img.src = src;
                img.loading = 'lazy';
                img.alt = m.name + ', ' + new Date(Number(f.slice(0, 13))).toLocaleString();
                img.title = img.alt;
                li.appendChild(img);
                li.appendChild(button('Remove', function (b) {
                    b.disabled = true;
                    call('DELETE', src).then(function (r) {
                        if (!r.ok) { b.disabled = false; say(r.data.error, 'bad'); return; }
                        list.removeChild(li);
                        m.count -= 1;
                        tell();
                        say('Removed. It learns from the rest within a few seconds.', 'ok');
                    });
                }));
                list.insertBefore(li, moreItem);
            });
            moreItem.hidden = !files.length;
        }
        var moreItem = el('li', 'sbw-pics-more');
        moreItem.appendChild(button('Show more', more));
        list.appendChild(moreItem);
        tools.appendChild(button('Show pictures', function (b) {
            if (!list.hidden) { list.hidden = true; b.textContent = 'Show pictures'; return; }
            var open = function () { list.hidden = false; b.textContent = 'Hide pictures'; };
            if (files) { open(); return; }
            call('GET', API + '/' + encodeURIComponent(m.label)).then(function (r) {
                if (!r.ok) { say(r.data.error, 'bad'); return; }
                files = r.data.files;
                more();
                open();
            });
        }));
        tools.appendChild(button(normal ? 'Start ordinary play again' : 'Start this moment again', async function () {
            if (!await CFDialog.ask('Remove all ' + count(m.count) + ' of ' + m.name + '?', 'Remove them', { text: 'It then has to learn it again from new ones.', keep: 'Keep them' })) return;
            call('DELETE', API + '/' + encodeURIComponent(m.label)).then(function (r) {
                say(r.ok ? 'Removed. Save new pictures to teach it again.' : r.data.error, r.ok ? 'ok' : 'bad');
                if (r.ok) load();
            });
        }));
        row.appendChild(text); row.appendChild(tools); row.appendChild(list);
        return row;
    }
    function load() {
        call('GET', API).then(function (r) {
            box.textContent = '';
            if (r.ok && r.data.moments.length) { r.data.moments.forEach(function (m) { box.appendChild(moment(m, r.data.needs)); }); return; }
            var state = el('div', 'cf-state cf-state--compact');
            state.appendChild(el('p', 'cf-state-title', r.ok ? 'No pictures saved yet.' : r.data.error));
            if (r.ok) state.appendChild(el('p', 'cf-state-text', 'An automation with the step "Game watcher: save the last seconds as examples" saves them, such as a !hit command for your moderators.'));
            box.appendChild(state);
        });
    }
    load();
})();
