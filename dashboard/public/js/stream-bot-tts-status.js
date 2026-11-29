/*
 * The text to speech status widget (views/stream-bot/tts-status-overlay.ejs; Wave F). Connects to the Media Share page's events
 * as a preview client (…/events?preview=1), so it is never sent speech to play and never counts as the reading page, and shows
 * the 'ttsstate' frames: { paused, muted, waiting, review }. "Off" while the connection is down. Text only via textContent.
 */
(function () {
    'use strict';
    var base = location.pathname.replace(/\/+$/, '').replace(/\/status$/, '');
    var pill = document.getElementById('sbts-pill');
    var text = document.getElementById('sbts-text');
    var wait = 3000;
    function show(state, line) { pill.setAttribute('data-state', state); text.textContent = line; }
    function connect() {
        var es = new EventSource(base + '/events?preview=1');
        es.addEventListener('open', function () { wait = 3000; show('on', 'Text to speech on'); });
        es.addEventListener('ttsstate', function (e) {
            var d = {}; try { d = JSON.parse(e.data || '{}'); } catch (x) { return; }
            var n = (Number(d.waiting) || 0) + (Number(d.review) || 0);
            var more = n ? ' · ' + n + ' waiting' : '';
            if (d.paused) show('paused', 'Text to speech paused' + more);
            else if (d.muted) show('muted', 'Text to speech muted' + more);
            else show('on', 'Text to speech on' + more);
        });
        es.addEventListener('gone', function () { try { es.close(); } catch (x) { /* closed */ } show('off', 'Text to speech off'); });
        es.onerror = function () {
            if (es.readyState !== 2) return;
            show('off', 'Text to speech off');
            setTimeout(connect, wait);
            wait = Math.min(30000, wait * 2);
        };
    }
    connect();
})();
