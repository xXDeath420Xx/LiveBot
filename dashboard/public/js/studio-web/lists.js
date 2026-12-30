/*
 * Studio Web hub, Alerts and Layout editor lists (views/studio-web-list.ejs). GET /stream/bot/api/overlays gives the
 * overlays with whether each is open in OBS now; New makes one with POST /stream/bot/api/overlays and opens its editor.
 * Text from the server is written with textContent only. CSRF: /js/csrf.js.
 */
(function () {
    'use strict';
    var list = document.getElementById('swls-list');
    if (!list) return;
    var kind = list.getAttribute('data-kind') === 'layout' ? 'layout' : 'alerts';
    function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = String(text); return n; }
    function notice(text) { var b = document.getElementById('swls-msg'); document.getElementById('swls-msg-text').textContent = text || ''; b.hidden = !text; }
    function call(method, url, body) {
        var o = { method: method, credentials: 'same-origin', headers: { Accept: 'application/json' } };
        if (body) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); }
        return fetch(url, o).then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok && d.ok !== false, data: d }; }); })
            .catch(function () { return { ok: false, data: { error: 'The connection failed. Try again.' } }; });
    }
    function state(title, desc) {
        list.textContent = '';
        var s = el('div', 'cf-state cf-state--compact');
        s.appendChild(el('p', 'cf-state-title', title));
        if (desc) s.appendChild(el('p', 'cf-state-desc', desc));
        list.appendChild(s);
    }
    function draw(overlays) {
        var mine = overlays.filter(function (o) { return o.type === kind; });
        if (!mine.length && window.swReadySets) window.swReadySets();
        if (!mine.length) { state(kind === 'alerts' ? 'No alert box yet.' : 'No layout yet.', kind === 'alerts' ? 'New alert box makes one with every alert switched on.' : 'New layout makes an empty canvas to place your overlays on.'); return; }
        list.textContent = '';
        mine.forEach(function (o) {
            var row = el('div', 'cf-row');
            var t = el('div', 'cf-row-text');
            var a = el('a', 'cf-row-label', o.name);
            a.href = '/studio/web/' + kind + '/' + encodeURIComponent(o.id);
            t.appendChild(a);
            t.appendChild(el('p', 'cf-row-desc', o.summary + '. ' + (o.online ? 'Open in OBS now.' : 'Not open in OBS.')));
            row.appendChild(t);
            var c = el('div', 'cf-row-control');
            var edit = el('a', 'btn btn-secondary btn-sm', 'Edit');
            edit.href = a.href;
            edit.setAttribute('aria-label', 'Edit ' + o.name);
            c.appendChild(edit);
            row.appendChild(c);
            list.appendChild(row);
        });
    }
    call('GET', '/stream/bot/api/overlays').then(function (r) {
        if (!r.ok) { state('Your overlays could not be loaded.', (r.data && r.data.error) || 'Try again in a minute.'); return; }
        draw(r.data.overlays || []);
    });
    var btn = document.getElementById('swls-new');
    if (btn) btn.addEventListener('click', function () {
        btn.disabled = true;
        call('POST', '/stream/bot/api/overlays', { type: kind, name: kind === 'alerts' ? 'Alerts' : 'Layout' }).then(function (r) {
            btn.disabled = false;
            if (!r.ok) { notice((r.data && r.data.error) || 'Could not make it.'); return; }
            window.location.href = '/studio/web/' + kind + '/' + encodeURIComponent(r.data.id);
        });
    });
})();
