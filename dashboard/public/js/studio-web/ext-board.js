/*
 * Studio Web: Extension leaderboard (Wave H, gap #60; views/studio-web-ext-board.ejs). Reads and saves /stream/bot/api/ext-board.
 * Text from the server is only written with textContent (window.SW from common.js).
 */
(function () {
    'use strict';
    var $ = function (id) { return document.getElementById(id); };
    var labels = { kinds: {} };

    function fmtValue(kind, n, currency) {
        if (kind === 'watch') {
            var m = Number(n) || 0;
            var h = Math.floor(m / 60);
            return h ? h + 'h ' + (m % 60) + 'm' : m + 'm';
        }
        return SW.num(n) + ' ' + (currency || 'points');
    }
    function fill(d) {
        var s = d.settings || {};
        labels = d.labels || labels;
        $('xb-on').checked = !!s.enabled;
        $('xb-warn').checked = !!s.showWarnings;
        $('xb-size').value = s.size || 10;
        document.querySelectorAll('input[name="period"]').forEach(function (b) { b.checked = (s.periods || []).indexOf(b.value) >= 0; });
        document.querySelectorAll('input[name="kind"]').forEach(function (b) { b.checked = (s.kinds || []).indexOf(b.value) >= 0; });
        $('xb-twitch').hidden = !!d.twitchLinked;
        if (d.release && d.release.parts) $('xb-when').textContent = 'What you switch on here shows the next time somebody opens the panel. You can also switch it on in the extension\'s settings on Twitch.';
        var box = $('xb-preview');
        var kind = (s.kinds || ['points'])[0];
        if (!d.preview || !d.preview.length) { SW.state(box, 'Nobody to list yet', 'Viewers appear once loyalty tracking has seen them on Twitch or Kick.'); return; }
        box.textContent = '';
        var ol = SW.el('ol', 'sw-list');
        d.preview.forEach(function (r) {
            var li = SW.el('li', null, r.place + '. ' + r.name + ' (' + r.platform + '): ' + fmtValue(kind, r.value, d.currency));
            ol.appendChild(li);
        });
        box.appendChild(ol);
    }
    function load() {
        SW.call('GET', '/stream/bot/api/ext-board').then(function (r) {
            if (!r.ok) { SW.status('xb-status', SW.errorOf(r, 'Could not load the settings.'), 'bad'); return; }
            fill(r.data);
        });
    }
    $('xb-form').addEventListener('submit', function (e) {
        e.preventDefault();
        var pick = function (name) { return Array.prototype.slice.call(document.querySelectorAll('input[name="' + name + '"]:checked')).map(function (b) { return b.value; }); };
        var body = { enabled: $('xb-on').checked, showWarnings: $('xb-warn').checked, size: Number($('xb-size').value), periods: pick('period'), kinds: pick('kind') };
        $('xb-save').disabled = true;
        SW.call('PUT', '/stream/bot/api/ext-board', body).then(function (r) {
            $('xb-save').disabled = false;
            if (!r.ok) { SW.status('xb-status', SW.errorOf(r, 'Could not save.'), 'bad'); return; }
            fill(r.data);
            SW.status('xb-status', 'Saved.', 'ok');
        });
    });
    load();
})();
