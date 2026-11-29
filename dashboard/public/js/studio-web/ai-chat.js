/*
 * Studio Web, AI replies and the spoiler and backseat guard (views/studio-web-ai-chat.ejs and studio-web-chat-guard.ejs; Wave E,
 * gaps #4 and #22). Every control with data-k="a.b.c" is bound to that path of the `aiChat` settings (GET and PUT
 * /stream/bot/api/ai-chat); data-list: a comma list; data-pct: a share shown as a percentage; data-games: game names. The guard
 * page also edits the per-game spoiler topics. Server text is only ever written with textContent.
 */
(function () {
    'use strict';
    var S = window.SW;
    var form = document.getElementById('ai-form') || document.getElementById('ag-form');
    if (!S || !form) return;
    var guardPage = form.id === 'ag-form';
    var $ = function (id) { return document.getElementById(id); };
    var data = null;
    var games = [];
    var PLAT = { twitch: 'Twitch', kick: 'Kick', youtube: 'YouTube', bot: 'Test' };
    var KIND = { spoilers: 'Spoiler', backseat: 'Backseating', harassment: 'Harassment' };
    var ACT = { log: 'noted', delete: 'removed', warn: 'removed and reminded', timeout: 'timed out', escalate: 'removed' };

    function get(o, path) { return path.split('.').reduce(function (a, k) { return a == null ? undefined : a[k]; }, o); }
    function set(o, path, v) { var ks = path.split('.'); var last = ks.pop(); var t = ks.reduce(function (a, k) { if (a[k] == null || typeof a[k] !== 'object') a[k] = {}; return a[k]; }, o); t[last] = v; }

    function fill(s) {
        form.querySelectorAll('[data-k]').forEach(function (n) {
            var v = get(s, n.getAttribute('data-k'));
            if (n.type === 'checkbox') n.checked = !!v;
            else if (n.hasAttribute('data-list')) n.value = (v || []).join(', ');
            else if (n.hasAttribute('data-pct')) n.value = Math.round((Number(v) || 0) * 100);
            else n.value = v == null ? '' : v;
        });
        form.querySelectorAll('[data-games]').forEach(function (n) { n.value = (get(s, n.getAttribute('data-games')) || []).map(function (g) { return g.game; }).join(', '); });
        document.querySelectorAll('[data-show]').forEach(function (n) { n.textContent = get(s, n.getAttribute('data-show')) || ''; });
        if (guardPage) { games = (s.guard.spoilers.games || []).map(function (g) { return { game: g.game, topics: g.topics }; }); drawGames(); }
    }
    function collect() {
        var s = {};
        form.querySelectorAll('[data-k]').forEach(function (n) {
            var k = n.getAttribute('data-k');
            var v;
            if (n.type === 'checkbox') v = n.checked;
            else if (n.hasAttribute('data-list')) v = n.value.split(/[\n,]+/).map(function (x) { return x.trim(); }).filter(Boolean);
            else if (n.hasAttribute('data-pct')) v = n.value === '' ? '' : Number(n.value) / 100;
            else if (n.type === 'number') v = n.value === '' ? '' : Number(n.value);
            else v = n.value;
            set(s, k, v);
        });
        form.querySelectorAll('[data-games]').forEach(function (n) {
            set(s, n.getAttribute('data-games'), n.value.split(/[\n,]+/).map(function (x) { return x.trim(); }).filter(Boolean).map(function (g) { return { game: g }; }));
        });
        if (guardPage) set(s, 'guard.spoilers.games', games.filter(function (g) { return g.game.trim(); }));
        return s;
    }

    function drawGames() {
        var box = $('ag-games');
        if (!box) return;
        box.textContent = '';
        games.forEach(function (g, i) {
            var row = S.el('div', 'cf-row ai-game');
            var t = S.el('div', 'cf-row-text');
            var name = S.el('input');
            name.maxLength = 80; name.value = g.game; name.placeholder = 'Game, as in your category';
            name.setAttribute('aria-label', 'Game ' + (i + 1));
            name.addEventListener('input', function () { g.game = name.value; });
            t.appendChild(name);
            var c = S.el('div', 'cf-row-control');
            var topics = S.el('textarea');
            topics.rows = 3; topics.maxLength = 1500; topics.value = g.topics || ''; topics.placeholder = 'One topic per line';
            topics.setAttribute('aria-label', 'Spoiler topics for game ' + (i + 1));
            topics.addEventListener('input', function () { g.topics = topics.value; });
            var rm = S.el('button', 'btn btn-secondary btn-sm', 'Remove');
            rm.type = 'button';
            rm.addEventListener('click', function () { games.splice(i, 1); drawGames(); });
            c.appendChild(topics); c.appendChild(rm);
            row.appendChild(t); row.appendChild(c);
            box.appendChild(row);
        });
        var add = $('ag-game-add');
        if (add) add.disabled = games.length >= 30;
    }

    function drawState() {
        var st = data.state;
        var s = data.settings;
        var on = guardPage ? s.guard.enabled : s.reply.enabled;
        var pill = guardPage ? $('ag-pill') : $('ai-pill');
        pill.textContent = st.off ? 'Switched off' : st.paused ? 'Paused' : on ? 'On' : 'Off';
        pill.className = 'cf-pill ' + (st.off || st.paused ? 'is-warn' : on ? 'is-ok' : '');
        if (!guardPage) {
            $('ai-state-line').textContent = st.off ? 'A moderator switched the AI off' + (st.by ? ' (' + st.by + ')' : '') + '.'
                : st.paused ? 'Paused until ' + S.when(st.until) + (st.by ? ' by ' + st.by : '') + '.'
                    : on ? 'Answering questions.' : 'AI replies are off. Switch them on below.';
            var c = data.counters;
            $('ai-counts').textContent = 'Today (UTC): ' + S.num(c.answered) + ' answered, ' + S.num(c.blocked) + ' held back by the checks, ' + S.num(c.limited) + ' skipped by the limits, ' + S.num(c.noModel) + ' with no model free.';
            $('ai-pause').disabled = !!st.off; $('ai-resume').disabled = !st.paused; $('ai-off').disabled = !!st.off; $('ai-on').disabled = !st.off;
            var ul = $('ai-models');
            ul.textContent = '';
            (data.status.local || []).forEach(function (m, i) {
                ul.appendChild(S.el('li', '', (i + 1) + '. ' + (m.url.indexOf(':11435') >= 0 ? 'Second server' : 'Main') + ' (' + m.model + '): ' + (m.lastError ? 'not answering lately' : m.lastOkAt ? 'answered ' + S.when(m.lastOkAt) : 'waiting for a first question')));
            });
            ul.appendChild(S.el('li', '', (data.status.local.length + 1) + '. Gemini: ' + (!data.status.gemini ? 'not set up on this server' : s.reply.cloud ? 'allowed by you' : 'not allowed (the default)')));
        }
        var ytNote = $(guardPage ? 'ag-yt-note' : 'ai-yt-note');
        var yt = $(guardPage ? 'ag-yt' : 'ai-yt');
        if (!data.status.youtube) {
            yt.disabled = true; yt.checked = false;
            ytNote.textContent = 'YouTube is not available: CertiFried promises Google that YouTube chat is never sent to an AI model.';
        } else ytNote.textContent = 'YouTube answers stop while the daily YouTube allowance is past 60%.';
    }
    function drawPerms() {
        var box = $('ag-perms');
        if (!box) return;
        box.textContent = '';
        ['guardDelete', 'guardTimeout'].forEach(function (k) {
            var p = data.permissions[k];
            if (!p || p.ok) return;
            var row = S.el('div', 'cf-row');
            var t = S.el('div', 'cf-row-text');
            t.appendChild(S.el('p', 'cf-row-label', p.message));
            var a = S.el('a', '', 'Open Connections');
            a.href = p.reconnectHref;
            var d = S.el('p', 'cf-row-desc');
            d.appendChild(a);
            t.appendChild(d);
            row.appendChild(t);
            box.appendChild(row);
        });
    }
    function drawRecent() {
        var box = $(guardPage ? 'ag-recent' : 'ai-recent');
        var list = guardPage ? data.guardRecent : data.recent;
        if (!list.length) { S.state(box, guardPage ? 'Nothing yet' : 'No answers yet', guardPage ? 'Actions show here as they happen.' : 'Answers show here as they happen.'); return; }
        box.textContent = '';
        list.forEach(function (r) {
            var row = S.el('div', 'cf-row');
            var t = S.el('div', 'cf-row-text');
            if (guardPage) {
                t.appendChild(S.el('p', 'cf-row-label', (KIND[r.kind] || r.kind) + ' from ' + (r.viewer || 'a viewer') + ': ' + (r.done && r.done.length ? r.done.join(', ') : (ACT[r.action] || r.action))));
                t.appendChild(S.el('p', 'cf-row-desc', '"' + (r.excerpt || '') + '"'));
                t.appendChild(S.el('p', 'cf-row-desc', (PLAT[r.platform] || r.platform) + ' · ' + S.when(r.at) + ' · ' + Math.round(r.confidence * 100) + '% sure' + (r.reason ? ' · ' + r.reason : '') + (r.error ? ' · ' + r.error : '')));
            } else {
                t.appendChild(S.el('p', 'cf-row-label', (r.viewer || 'Someone') + ': ' + r.question));
                t.appendChild(S.el('p', 'cf-row-desc', r.blocked ? 'Held back (' + (r.reason || 'the checks') + ')' + (r.said ? '; said: ' + r.said : '') : 'Answer: ' + (r.answer || '')));
                t.appendChild(S.el('p', 'cf-row-desc', (PLAT[r.platform] || r.platform) + ' · ' + S.when(r.at) + ' · ' + (r.model || '') + (r.provider === 'gemini' ? ' (Gemini)' : '') + (r.sent ? '' : ' · not posted')));
            }
            row.appendChild(t);
            box.appendChild(row);
        });
    }
    function load() {
        return S.call('GET', '/stream/bot/api/ai-chat').then(function (r) {
            if (!r.ok) { S.notice(S.errorOf(r, 'Could not load the settings.')); return; }
            var first = !data;
            data = r.data;
            if (first) { fill(data.settings); form.hidden = false; }
            drawState(); drawPerms(); drawRecent();
        });
    }

    form.addEventListener('submit', function (e) {
        e.preventDefault();
        var st = guardPage ? 'ag-save-status' : 'ai-save-status';
        S.status(st, 'Saving…');
        var body = collect();
        S.call('PUT', '/stream/bot/api/ai-chat', guardPage ? { guard: body.guard } : { reply: body.reply }).then(function (r) {
            if (!r.ok) { S.status(st, S.errorOf(r, 'Could not save.'), 'bad'); return; }
            data.settings = r.data.settings;
            fill(data.settings); drawState();
            S.status(st, 'Saved.', 'ok');
        });
    });
    function setState(what) {
        S.status('ai-state-status', '…');
        S.call('POST', '/stream/bot/api/ai-chat/state', { what: what, minutes: 15 }).then(function (r) {
            S.status('ai-state-status', r.ok ? r.data.message : S.errorOf(r, 'Could not do that.'), r.ok ? 'ok' : 'bad');
            if (r.ok) { data.state = r.data.state; drawState(); }
        });
    }
    if (!guardPage) {
        $('ai-pause').addEventListener('click', function () { setState('pause'); });
        $('ai-resume').addEventListener('click', function () { setState('resume'); });
        $('ai-off').addEventListener('click', function () { setState('off'); });
        $('ai-on').addEventListener('click', function () { setState('on'); });
        $('ai-try-go').addEventListener('click', function () {
            var q = $('ai-try').value.trim();
            if (!q) { S.notice('Type a question.'); return; }
            $('ai-try-go').disabled = true;
            $('ai-try-said').textContent = 'Asking…'; $('ai-try-meta').textContent = ''; $('ai-try-out').hidden = false;
            S.call('POST', '/stream/bot/api/ai-chat/try', { question: q }).then(function (r) {
                $('ai-try-go').disabled = false;
                if (!r.ok) { $('ai-try-said').textContent = S.errorOf(r, 'Could not ask.'); return; }
                var d = r.data;
                $('ai-try-said').textContent = d.blocked ? 'Held back: ' + (d.reason || 'the checks') + (d.said ? '. It would say: ' + d.said : '. Nothing would be said.') : (d.said || d.reason || 'No answer.');
                var who = (d.tried || []).map(function (t) { return t.model + (t.ok ? ' answered' : ' (' + (t.error || 'no answer') + ')'); }).join(' · ');
                $('ai-try-meta').textContent = who || 'No model was asked.';
            });
        });
    } else {
        $('ag-game-add').addEventListener('click', function () { if (games.length < 30) { games.push({ game: '', topics: '' }); drawGames(); } });
        $('ag-try-go').addEventListener('click', function () {
            var t = $('ag-try').value.trim();
            if (!t) { S.notice('Type a chat message.'); return; }
            $('ag-try-go').disabled = true;
            $('ag-try-said').textContent = 'Checking…'; $('ag-try-meta').textContent = ''; $('ag-try-out').hidden = false;
            S.call('POST', '/stream/bot/api/ai-chat/guard/try', { text: t, game: $('ag-try-game').value.trim() }).then(function (r) {
                $('ag-try-go').disabled = false;
                if (!r.ok) { $('ag-try-said').textContent = S.errorOf(r, 'Could not check.'); return; }
                var d = r.data;
                $('ag-try-said').textContent = d.kind ? (KIND[d.kind] || d.kind) + ': ' + (ACT[d.action] || d.action) + '.' : d.detail;
                $('ag-try-meta').textContent = (d.confidence != null ? Math.round(d.confidence * 100) + '% sure' : '') + (d.reason ? ' · ' + d.reason : '');
            });
        });
    }
    load();
    setInterval(function () { if (!document.hidden) S.call('GET', '/stream/bot/api/ai-chat').then(function (r) { if (r.ok) { data.state = r.data.state; data.counters = r.data.counters; data.recent = r.data.recent; data.guardRecent = r.data.guardRecent; data.status = r.data.status; drawState(); drawRecent(); } }); }, 15000);
})();
