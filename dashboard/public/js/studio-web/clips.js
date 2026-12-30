/*
 * Studio Web, Clips (views/studio-web-clips.ejs; Wave D, gaps #3 and #51): the clip browser, shoutout clips, automatic clips and
 * pasted clips through /stream/bot/api/media* (dashboard/routes/studio-web-media.js). Server text only via textContent. The preview
 * is Twitch's own clip player (clips.twitch.tv/embed, this page's host as its parent), shown only when asked for.
 */
(function () {
    'use strict';
    var S = window.SW;
    if (!S || !document.getElementById('cl-form')) return;
    var $ = function (id) { return document.getElementById(id); };
    var data = null;
    var cursor = null;
    var CLIP = /^[A-Za-z0-9_-]{6,128}$/;

    function secs(n) { n = Math.round(Number(n) || 0); return n < 60 ? n + ' s' : Math.floor(n / 60) + ':' + (n % 60 < 10 ? '0' : '') + (n % 60); }
    function fill() {
        var s = data.settings;
        $('cl-so-on').checked = !!s.shoutout.enabled;
        $('cl-so-pick').value = s.shoutout.pick;
        $('cl-so-days').value = s.shoutout.days;
        $('cl-so-max').value = s.shoutout.maxSec;
        $('cl-so-feat').checked = !!s.shoutout.featuredFirst;
        $('cl-ac-on').checked = !!s.autoClip.enabled;
        $('cl-ac-emotes').value = (s.autoClip.emotes || []).join(' ');
        $('cl-ac-count').value = s.autoClip.count;
        $('cl-ac-window').value = s.autoClip.windowSec;
        $('cl-ac-people').value = s.autoClip.people;
        $('cl-ac-cool').value = s.autoClip.cooldownMin;
        $('cl-ac-say').checked = !!s.autoClip.announce;
        $('cl-ac-msg').value = s.autoClip.message;
        $('cl-ac-replay').checked = !!s.autoClip.replay;
        $('cl-pasted').value = s.pasted;
    }
    function drawState() {
        var players = data.overlays.filter(function (o) { return o.type === 'clips'; });
        $('cl-overlay-note').hidden = players.length > 0;
        var perm = data.permissions.autoClip;
        $('cl-auto-perm').hidden = perm.ok;
        if (!perm.ok) { $('cl-auto-perm-text').textContent = perm.message; $('cl-auto-perm-link').href = perm.reconnectHref || '/stream/bot/connections'; }
        $('cl-auto-pill').textContent = data.settings.autoClip.enabled ? 'On' : 'Off';
        $('cl-auto-pill').className = 'cf-pill ' + (data.settings.autoClip.enabled ? 'is-ok' : '');
        var box = $('cl-auto-list');
        box.textContent = '';
        var a = data.autoClips || {};
        if (a.error) { var e = S.el('div', 'cf-row'); var t = S.el('div', 'cf-row-text'); t.appendChild(S.el('p', 'cf-row-label', 'The last try did not work')); t.appendChild(S.el('p', 'cf-row-desc', a.error)); e.appendChild(t); box.appendChild(e); }
        (a.recent || []).forEach(function (c) {
            var r = S.el('div', 'cf-row');
            var t = S.el('div', 'cf-row-text');
            t.appendChild(S.el('p', 'cf-row-label', (c.title || 'Automatic clip') + ' · ' + S.when(c.at)));
            t.appendChild(S.el('p', 'cf-row-desc', S.num(c.count) + ' messages from ' + S.num(c.people) + ' viewers'));
            r.appendChild(t);
            var ctl = S.el('div', 'cf-row-control');
            if (/^https:\/\/(clips\.twitch\.tv\/|(www\.)?twitch\.tv\/[A-Za-z0-9_]{1,25}\/clip\/)/.test(String(c.url || ''))) { var l = S.el('a', 'btn btn-secondary btn-sm', 'Open on Twitch'); l.href = c.url; l.target = '_blank'; l.rel = 'noopener noreferrer'; ctl.appendChild(l); }
            r.appendChild(ctl);
            box.appendChild(r);
        });
    }
    function load() {
        S.call('GET', '/stream/bot/api/media').then(function (r) {
            if (!r.ok) { S.notice(S.errorOf(r, 'Could not load your clip settings.')); return; }
            data = r.data;
            fill();
            drawState();
            if (!data.twitch) S.state($('cl-state'), 'Link your Twitch channel first', 'Clips come from your Twitch channel. Link it on Connections.');
            else browse(false);
        });
    }

    function preview(clip) {
        var box = $('cl-preview');
        box.textContent = '';
        if (!clip || !CLIP.test(String(clip.id))) { box.hidden = true; return; }
        var f = document.createElement('iframe');
        f.className = 'mw-preview-frame';
        f.setAttribute('allow', 'autoplay; encrypted-media');
        f.setAttribute('allowfullscreen', '');
        f.setAttribute('title', clip.title || 'Clip preview');
        f.src = 'https://clips.twitch.tv/embed?clip=' + encodeURIComponent(clip.id) + '&parent=' + encodeURIComponent(window.location.hostname) + '&autoplay=true&muted=false';
        box.appendChild(f);
        var close = S.el('button', 'btn btn-secondary btn-sm', 'Close the preview');
        close.type = 'button';
        close.addEventListener('click', function () { preview(null); });
        box.appendChild(close);
        box.hidden = false;
        box.scrollIntoView({ block: 'nearest' });
    }
    function play(clip, btn) {
        btn.disabled = true;
        S.status('cl-status', 'Sending…');
        S.call('POST', '/stream/bot/api/media/clips/play', { id: clip.id }).then(function (r) {
            btn.disabled = false;
            S.status('cl-status', r.ok ? r.data.message : S.errorOf(r, 'Could not play it.'), r.ok && r.data.sent ? 'ok' : 'bad');
        });
    }
    function row(c) {
        var tr = S.el('tr');
        var td = S.el('td');
        td.appendChild(S.el('span', 'mw-clip-title', c.title || '(no title)'));
        td.appendChild(S.el('span', 'mw-clip-sub', (c.creator ? 'Clipped by ' + c.creator : '') + (c.featured ? (c.creator ? ' · ' : '') + 'Featured' : '')));
        tr.appendChild(td);
        var cell = function (label, cls, text) { var x = S.el('td', cls, text); x.setAttribute('data-label', label); tr.appendChild(x); };
        cell('Views', 'mw-num', S.num(c.views));
        cell('Length', 'mw-num', secs(c.durationSec));
        cell('Made', null, S.when(c.createdAt));
        var act = S.el('td', 'mw-actions');
        var pv = S.el('button', 'btn btn-secondary btn-sm', 'Preview'); pv.type = 'button';
        pv.addEventListener('click', function () { preview(c); });
        var pl = S.el('button', 'btn btn-secondary btn-sm', 'Play on stream'); pl.type = 'button';
        pl.addEventListener('click', function () { play(c, pl); });
        act.appendChild(pv); act.appendChild(pl);
        if (CLIP.test(String(c.id))) { var up = S.el('a', 'btn btn-secondary btn-sm', 'Download upright'); up.href = '/stream/bot/api/media/clips/file?shape=upright&id=' + encodeURIComponent(c.id); up.target = '_blank'; up.rel = 'noopener'; act.appendChild(up); }
        if (/^https:\/\/(clips\.twitch\.tv\/|(www\.)?twitch\.tv\/[A-Za-z0-9_]{1,25}\/clip\/)/.test(String(c.url || ''))) { var a = S.el('a', 'btn btn-secondary btn-sm', 'Open'); a.href = c.url; a.target = '_blank'; a.rel = 'noopener noreferrer'; act.appendChild(a); }
        tr.appendChild(act);
        return tr;
    }
    function browse(more) {
        var q = new URLSearchParams();
        if ($('cl-from').value) q.set('from', $('cl-from').value);
        if ($('cl-to').value) q.set('to', $('cl-to').value);
        if ($('cl-featured').checked) q.set('featured', '1');
        q.set('sort', $('cl-sort').value);
        if (more && cursor) q.set('after', cursor);
        if (!more) { $('cl-rows').textContent = ''; cursor = null; }
        S.status('cl-status', 'Asking Twitch…');
        S.call('GET', '/stream/bot/api/media/clips?' + q.toString()).then(function (r) {
            S.status('cl-status', '');
            if (!r.ok) { S.state($('cl-state'), 'Clips could not be loaded', S.errorOf(r, 'Try again in a minute.')); $('cl-wrap').hidden = true; return; }
            var list = r.data.clips || [];
            list.forEach(function (c) { $('cl-rows').appendChild(row(c)); });
            cursor = r.data.cursor || null;
            $('cl-more').hidden = !cursor;
            var any = $('cl-rows').childElementCount > 0;
            $('cl-wrap').hidden = !any;
            $('cl-state').textContent = '';
            if (!any) S.state($('cl-state'), 'No clips here', 'No clips of your channel in that time. Widen the dates, or untick Featured only.');
        });
    }
    $('cl-filter').addEventListener('submit', function (e) { e.preventDefault(); browse(false); });
    $('cl-more').addEventListener('click', function () { browse(true); });

    $('cl-try-go').addEventListener('click', function () {
        var ch = $('cl-try').value.trim();
        if (!ch) { S.notice('Type a channel name.'); return; }
        S.call('POST', '/stream/bot/api/media/clips/channel', { channel: ch }).then(function (r) { S.notice(r.ok ? r.data.message : S.errorOf(r, 'Could not play a clip.')); });
    });

    $('cl-form').addEventListener('submit', function (e) {
        e.preventDefault();
        S.status('cl-save-status', 'Saving…');
        var body = {
            shoutout: { enabled: $('cl-so-on').checked, pick: $('cl-so-pick').value, days: Number($('cl-so-days').value), maxSec: Number($('cl-so-max').value), featuredFirst: $('cl-so-feat').checked },
            autoClip: { enabled: $('cl-ac-on').checked, emotes: $('cl-ac-emotes').value, count: Number($('cl-ac-count').value), windowSec: Number($('cl-ac-window').value), people: Number($('cl-ac-people').value),
                cooldownMin: Number($('cl-ac-cool').value), announce: $('cl-ac-say').checked, message: $('cl-ac-msg').value, replay: $('cl-ac-replay').checked },
            pasted: $('cl-pasted').value,
        };
        S.call('PUT', '/stream/bot/api/media', body).then(function (r) {
            if (!r.ok) { S.status('cl-save-status', S.errorOf(r, 'Could not save.'), 'bad'); return; }
            data.settings = r.data.settings;
            fill();
            drawState();
            S.status('cl-save-status', 'Saved.', 'ok');
        });
    });
    load();
})();
