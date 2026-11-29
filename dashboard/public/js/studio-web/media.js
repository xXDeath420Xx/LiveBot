/*
 * Studio Web, GIFs and word votes (views/studio-web-media.ejs; Wave D, gaps #29, #55 and #37): !gif, the word vote and !gameinfo
 * through /stream/bot/api/media* (dashboard/routes/studio-web-media.js). Server text only via textContent. The word vote refreshes
 * every 5 s while the page is open.
 */
(function () {
    'use strict';
    var S = window.SW;
    if (!S || !document.getElementById('mw-form')) return;
    var $ = function (id) { return document.getElementById(id); };
    var data = null;

    function fill() {
        var s = data.settings;
        $('mw-g-on').checked = !!s.gif.enabled;
        $('mw-g-cmd').value = s.gif.command;
        $('mw-g-cmd-show').textContent = s.gif.command;
        $('mw-g-who').value = s.gif.who;
        $('mw-g-ucool').value = s.gif.userCooldownSec;
        $('mw-g-cool').value = s.gif.cooldownSec;
        Array.prototype.forEach.call(document.querySelectorAll('input[name="mw-g-pl"]'), function (n) { n.checked = s.gif.platforms.indexOf(n.value) >= 0; });
        $('mw-g-blocked').value = (s.gif.blocked || []).join(', ');
        $('mw-w-cmd').value = s.topWords.command;
        $('mw-w-cmd-show').textContent = s.topWords.command;
        $('mw-w-mode').value = s.topWords.mode;
        $('mw-w-one').checked = !!s.topWords.onePerViewer;
        $('mw-w-min').value = s.topWords.minLength;
        $('mw-w-ignore').value = (s.topWords.ignore || []).join(', ');
        $('mw-w-auto').value = s.topWords.autoEndSec;
        $('mw-gi-on').checked = !!s.gameInfo.enabled;
        $('mw-gi-cmd').value = s.gameInfo.command;
        $('mw-gi-cmd-show').textContent = s.gameInfo.command;
        var gifOn = data.settings.gif.enabled;
        $('mw-g-pill').textContent = !data.available.gifs ? 'Not set up on this server' : (gifOn ? 'On' : 'Off');
        $('mw-g-pill').className = 'cf-pill ' + (!data.available.gifs ? 'is-warn' : gifOn ? 'is-ok' : '');
    }
    function drawWords(v) {
        $('mw-w-pill').textContent = v.open ? 'Open' : (v.words && v.words.length ? 'Ended' : 'No vote');
        $('mw-w-pill').className = 'cf-pill ' + (v.open ? 'is-ok' : '');
        $('mw-w-start').textContent = v.open ? 'Start again' : 'Start the vote';
        $('mw-w-stop').disabled = !v.open;
        $('mw-w-clear').disabled = !v.open && !(v.words && v.words.length);
        var box = $('mw-w-live');
        box.textContent = '';
        if (!v.words || !v.words.length) {
            if (v.open) { var e = S.el('div', 'cf-row'); var et = S.el('div', 'cf-row-text'); et.appendChild(S.el('p', 'cf-row-label', 'Waiting for the first word')); e.appendChild(et); box.appendChild(e); }
            return;
        }
        var max = v.words.reduce(function (m, w) { return Math.max(m, w.count); }, 1);
        v.words.forEach(function (w, i) {
            var r = S.el('div', 'cf-row');
            var t = S.el('div', 'cf-row-text');
            t.appendChild(S.el('p', 'cf-row-label', (i + 1) + '. ' + w.word + ' · ' + S.num(w.count)));
            var bar = S.el('div', 'mw-bar');
            var f = S.el('span');
            f.style.width = Math.round(w.count * 100 / max) + '%';
            bar.appendChild(f);
            t.appendChild(bar);
            r.appendChild(t);
            box.appendChild(r);
        });
        var foot = S.el('div', 'cf-row');
        var ft = S.el('div', 'cf-row-text');
        ft.appendChild(S.el('p', 'cf-row-desc', S.num(v.voters) + ' viewers voted' + (v.open && v.endsAt ? ' · ends ' + S.when(v.endsAt) : '')));
        foot.appendChild(ft);
        box.appendChild(foot);
    }
    function load() {
        return S.call('GET', '/stream/bot/api/media').then(function (r) {
            if (!r.ok) { S.notice(S.errorOf(r, 'Could not load the settings.')); return; }
            var first = !data;
            data = r.data;
            if (first) fill();
            drawWords(data.words || { open: false, words: [] });
        });
    }
    function words(what) {
        S.status('mw-w-status', '…');
        S.call('POST', '/stream/bot/api/media/words', { what: what, seconds: Number($('mw-w-secs').value) || 0 }).then(function (r) {
            S.status('mw-w-status', r.ok ? r.data.message : S.errorOf(r, 'Could not do that.'), r.ok ? 'ok' : 'bad');
            if (r.ok && r.data.words) drawWords(r.data.words);
        });
    }
    $('mw-w-start').addEventListener('click', function () { words('start'); });
    $('mw-w-stop').addEventListener('click', function () { words('stop'); });
    $('mw-w-clear').addEventListener('click', function () { words('clear'); });
    $('mw-g-try-go').addEventListener('click', function () {
        var w = $('mw-g-try').value.trim();
        if (!w) { S.notice('Type something to search for.'); return; }
        S.call('POST', '/stream/bot/api/media/gif', { words: w }).then(function (r) { S.notice(r.ok ? r.data.message : S.errorOf(r, 'Could not show a GIF.')); });
    });
    $('mw-form').addEventListener('submit', function (e) {
        e.preventDefault();
        S.status('mw-save-status', 'Saving…');
        var pl = Array.prototype.filter.call(document.querySelectorAll('input[name="mw-g-pl"]'), function (n) { return n.checked; }).map(function (n) { return n.value; });
        var body = {
            gif: { enabled: $('mw-g-on').checked, command: $('mw-g-cmd').value, who: $('mw-g-who').value, userCooldownSec: Number($('mw-g-ucool').value), cooldownSec: Number($('mw-g-cool').value),
                platforms: pl, blocked: $('mw-g-blocked').value },
            topWords: { command: $('mw-w-cmd').value, mode: $('mw-w-mode').value, onePerViewer: $('mw-w-one').checked, minLength: Number($('mw-w-min').value), ignore: $('mw-w-ignore').value,
                autoEndSec: Number($('mw-w-auto').value) },
            gameInfo: { enabled: $('mw-gi-on').checked, command: $('mw-gi-cmd').value },
        };
        S.call('PUT', '/stream/bot/api/media', body).then(function (r) {
            if (!r.ok) { S.status('mw-save-status', S.errorOf(r, 'Could not save.'), 'bad'); return; }
            data.settings = r.data.settings;
            fill();
            S.status('mw-save-status', 'Saved.', 'ok');
        });
    });
    load();
    setInterval(function () { if (!document.hidden) load(); }, 5000);
})();
