/*
 * Studio Web, Overlay remote (views/studio-web-overlay-remote.ejs; Wave F, gap #69). Lists the streamer's overlays with how many
 * pages are open in OBS and whether each is hidden (GET /stream/bot/api/overlay-remote, every 5 s while visible); Hide, Show and
 * Reload post to /stream/bot/api/overlay-remote; the TTS buttons post to /stream/bot/api/tts/control. Text only via textContent.
 */
(function () {
    'use strict';
    var S = window.SW;
    var list = document.getElementById('or-list');
    if (!S || !list) return;
    var TYPE = { alerts: 'Alerts', chat: 'Chat', events: 'Event list', goal: 'Goal', counter: 'Counter', nowplaying: 'Now playing', canvas: 'Canvas', scene: 'Scene screen' };

    function drawTts(q) {
        if (!q) return;
        var pill = document.getElementById('or-pill');
        pill.textContent = q.paused ? 'Paused' : q.muted ? 'Muted' : 'Running';
        pill.className = 'cf-pill' + (q.paused || q.muted ? ' cf-pill--warn' : ' cf-pill--ok');
        var waiting = (q.waiting || []).length + (q.held || []).length;
        document.getElementById('or-tts-line').textContent = waiting + ' waiting, ' + (q.review || []).length + ' for a moderator.';
    }
    function send(overlay, action) {
        S.call('POST', '/stream/bot/api/overlay-remote', { overlay: overlay.id, action: action }).then(function (r) {
            S.status('or-status', r.ok ? overlay.name + ': ' + (r.data.action === 'reload' ? 'reloaded' : r.data.hidden ? 'hidden' : 'shown') + ' (' + r.data.pages + ' page' + (r.data.pages === 1 ? '' : 's') + ' open).' : S.errorOf(r, 'That did not work.'), r.ok ? 'ok' : 'bad');
            load();
        });
    }
    function draw(overlays) {
        list.textContent = '';
        if (!overlays.length) { S.state(list, 'No overlays yet.', 'Make one on Overlays and widgets.'); return; }
        overlays.forEach(function (o) {
            var row = S.el('div', 'cf-row tts-item');
            var t = S.el('div', 'cf-row-text');
            t.appendChild(S.el('p', 'cf-row-label', o.name + (o.hidden ? ' · hidden' : '')));
            t.appendChild(S.el('p', 'cf-row-desc', (TYPE[o.type] || o.type) + ' · ' + (o.online ? o.online + ' page' + (o.online === 1 ? '' : 's') + ' open in OBS' : 'not open in OBS')));
            row.appendChild(t);
            var c = S.el('div', 'cf-row-control sw-inline-tools');
            [[o.hidden ? 'show' : 'hide', o.hidden ? 'Show' : 'Hide'], ['reload', 'Reload']].forEach(function (a) {
                var b = S.el('button', 'btn btn-secondary btn-sm', a[1]);
                b.type = 'button';
                b.addEventListener('click', function () { send(o, a[0]); });
                c.appendChild(b);
            });
            row.appendChild(c);
            list.appendChild(row);
        });
    }
    function load() {
        S.call('GET', '/stream/bot/api/overlay-remote').then(function (r) {
            if (!r.ok) { S.state(list, S.errorOf(r, 'The overlays could not be loaded.')); return; }
            draw(r.data.overlays || []);
            drawTts(r.data.queue);
        });
    }
    document.querySelectorAll('[data-act]').forEach(function (b) {
        b.addEventListener('click', function () {
            S.call('POST', '/stream/bot/api/tts/control', { action: b.getAttribute('data-act') }).then(function (r) {
                S.status('or-tts-status', r.ok ? r.data.message : S.errorOf(r, 'That did not work.'), r.ok ? 'ok' : 'bad');
                if (r.ok) drawTts(r.data.queue);
            });
        });
    });
    load();
    setInterval(function () { if (!document.hidden) load(); }, 5000);
})();
