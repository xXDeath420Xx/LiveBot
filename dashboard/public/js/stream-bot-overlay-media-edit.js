/*
 * Wave D: the Weather and time overlay's place finder on its settings page (views/stream-bot/_wave-d-overlay-settings.ejs). Find asks
 * GET /stream/bot/api/media/places?q= (Open-Meteo's free geocoding, read on the server) and fills the hidden place, latitude,
 * longitude and time zone fields that /js/stream-bot-overlays.js saves with the rest. Text only; nothing is saved until Save.
 */
(function () {
    'use strict';
    var $ = function (id) { return document.getElementById(id); };
    var find = $('sbm-w-find'), go = $('sbm-w-go'), pick = $('sbm-w-pick'), status = $('sbm-w-status');
    if (!find || !go || !pick) return;
    var found = [];
    function say(text) { if (status) status.textContent = text || ''; }
    function choose(i) {
        var p = found[i];
        if (!p) return;
        $('sbm-w-place').value = p.label;
        $('sbm-w-lat').value = String(p.lat);
        $('sbm-w-lon').value = String(p.lon);
        $('sbm-w-tz').value = p.timeZone || '';
        find.value = p.label;
        say('Picked ' + p.label + '. Save to use it.');
    }
    function search() {
        var q = find.value.trim();
        if (q.length < 2) { say('Type at least two letters.'); return; }
        say('Looking…');
        fetch('/stream/bot/api/media/places?q=' + encodeURIComponent(q), { credentials: 'same-origin', headers: { Accept: 'application/json' } })
            .then(function (r) { return r.json().catch(function () { return {}; }); })
            .then(function (body) {
                found = Array.isArray(body.places) ? body.places : [];
                while (pick.firstChild) pick.removeChild(pick.firstChild);
                if (!found.length) { pick.hidden = true; say(body.message || 'Nothing found. Try the nearest larger town.'); return; }
                found.forEach(function (p, i) { var o = document.createElement('option'); o.value = String(i); o.textContent = p.label; pick.appendChild(o); });
                pick.hidden = found.length < 2;
                choose(0);
                if (found.length > 1) say('Picked ' + found[0].label + '. Not the right one? Choose from the list.');
            })
            .catch(function () { say('Could not look it up. Try again.'); });
    }
    go.addEventListener('click', search);
    find.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); search(); } });
    pick.addEventListener('change', function () { choose(Number(pick.value)); });
})();
