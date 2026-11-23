/*
 * Studio Web, Giveaways (views/studio-web-giveaways.ejs): GET /stream/bot/api/giveaways?channel=, then open, close and draw
 * through POST /stream/bot/api/giveaways/:channelId/… (dashboard/routes/studio-web-tools.js). While a giveaway is open the
 * entry count refreshes every 5 seconds.
 * Part 3: "Followers only" (rules.followersOnly, minFollowDays). The GET's followGate says whether CertiFried may check follows
 * on this channel; without it the switch is off and disabled, with the reason and the Connections link.
 */
(function () {
    'use strict';
    var S = window.SW;
    var openForm = document.getElementById('swg-open');
    if (!openForm || !S) return;
    var pick = document.getElementById('swg-channel');
    var channel = null;
    var current = null;
    var timer = null;
    var STATE = { active: 'Open', closed: 'Entries closed', drawn: 'Drawn' };

    function base() { return '/stream/bot/api/giveaways/' + encodeURIComponent(channel); }
    function text(id, v) { var n = document.getElementById(id); if (n) n.textContent = v; }

    function drawCurrent(g) {
        current = g;
        var box = document.getElementById('swg-now');
        // A drawn giveaway stays on show until a new one opens; a closed one without a winner can still be drawn.
        box.hidden = !g;
        openForm.hidden = !!(g && g.status === 'active');
        if (!g) return;
        text('swg-now-title', g.title);
        var rules = g.rules || {};
        var who = rules.eligible === 'subscribers' ? 'Subscribers, VIPs and moderators' : 'Everyone';
        text('swg-now-desc', 'Viewers type !' + g.keyword + '. ' + who + ' may enter' + (rules.subLuck > 1 ? ', subscribers with ' + rules.subLuck + ' tickets' : '') +
            (rules.skipWinnersDays ? '; winners of the last ' + rules.skipWinnersDays + ' days are skipped' : '') +
            (rules.followersOnly ? '; followers only' + (rules.minFollowDays ? ' (followed for ' + rules.minFollowDays + ' days or more)' : '') : '') + '. Opened ' + S.when(g.createdAt) + '.');
        text('swg-now-state', STATE[g.status] || g.status);
        text('swg-n-entries', S.num(g.entries));
        text('swg-n-tickets', S.num(g.tickets));
        text('swg-n-subs', S.num(g.subscribers));
        text('swg-n-winners', S.num((g.winners || []).length));
        text('swg-winners', (g.winners || []).length ? g.winners.map(function (w) { return w.name; }).join(', ') : 'None yet.');
        document.getElementById('swg-close').hidden = g.status !== 'active';
        document.getElementById('swg-draw').textContent = (g.winners || []).length ? 'Draw again' : 'Draw a winner';
        var list = document.getElementById('swg-entrants');
        list.textContent = '';
        if (!(g.entrants || []).length) list.appendChild(S.el('li', 'sw-muted', 'Nobody yet.'));
        (g.entrants || []).forEach(function (e) {
            var li = S.el('li', null, e.name);
            var tags = [];
            if (e.sub) tags.push('subscriber');
            if (e.tickets > 1) tags.push(e.tickets + ' tickets');
            if (e.won) tags.push('won');
            if (tags.length) li.appendChild(S.el('span', 'sw-muted', ' · ' + tags.join(', ')));
            list.appendChild(li);
        });
        clearInterval(timer);
        if (g.status === 'active') timer = setInterval(function () { load(true); }, 5000);
    }
    function drawHistory(rows) {
        var box = document.getElementById('swg-history-box');
        var body = document.getElementById('swg-history');
        body.textContent = '';
        box.hidden = !rows.length;
        rows.forEach(function (g) {
            var tr = S.el('tr');
            tr.appendChild(S.el('td', null, g.title));
            tr.appendChild(S.el('td', null, '!' + g.keyword));
            tr.appendChild(S.el('td', 'is-num', S.num(g.entries)));
            tr.appendChild(S.el('td', null, g.winners.length ? g.winners.join(', ') : (g.status === 'active' ? 'Open now' : 'No winner')));
            tr.appendChild(S.el('td', 'sw-muted', S.when(g.createdAt)));
            body.appendChild(tr);
        });
    }
    function gate(fg) {
        var ok = !!(fg && fg.ok);
        var box = document.getElementById('swg-follow');
        box.disabled = !ok;
        if (!ok) box.checked = false;
        document.getElementById('swg-follow-days').disabled = !ok;
        document.getElementById('swg-follow-note').hidden = ok;
        document.getElementById('swg-follow-text').textContent = ok ? '' : (fg && fg.message) || 'CertiFried cannot check follows on this channel yet.';
        if (fg && fg.reconnectHref) document.getElementById('swg-follow-link').href = fg.reconnectHref;
    }
    function load(quiet) {
        return S.call('GET', '/stream/bot/api/giveaways' + (channel ? '?channel=' + encodeURIComponent(channel) : '')).then(function (r) {
            var empty = document.getElementById('swg-empty');
            if (!r.ok) { if (!quiet) S.state(empty, 'Your giveaways could not be loaded.', S.errorOf(r, 'Try again in a minute.')); return; }
            var d = r.data;
            if (!d.channels.length) {
                empty.textContent = '';
                var s = S.el('div', 'cf-state cf-state--compact');
                var t = S.el('p', 'cf-state-title', 'CertiFried\'s chat bot is not in a Twitch channel of yours yet. ');
                var a = S.el('a', null, 'Link your channel on Connections');
                a.href = '/stream/bot/connections';
                t.appendChild(a); s.appendChild(t); empty.appendChild(s);
                return;
            }
            empty.hidden = true;
            if (!pick.options.length) {
                d.channels.forEach(function (c) { var o = S.el('option', null, c.name); o.value = c.channelId; pick.appendChild(o); });
                document.getElementById('swg-pick').hidden = d.channels.length < 2;
            }
            channel = d.channel;
            pick.value = channel;
            if (!quiet) gate(d.followGate);
            if (!quiet || !current || !d.current || d.current.id !== current.id || d.current.entries !== current.entries || d.current.status !== current.status) drawCurrent(d.current);
            if (!d.current || d.current.status !== 'active') openForm.hidden = false;
            drawHistory(d.history || []);
        });
    }
    pick.addEventListener('change', function () { channel = pick.value; current = null; load(); });

    openForm.addEventListener('submit', function (e) {
        e.preventDefault();
        S.status('swg-open-status', 'Opening…');
        S.call('POST', base() + '/open', {
            title: document.getElementById('swg-title').value, keyword: document.getElementById('swg-keyword').value,
            rules: { eligible: document.getElementById('swg-eligible').value, subLuck: Number(document.getElementById('swg-luck').value), skipWinnersDays: Number(document.getElementById('swg-skip').value),
                followersOnly: document.getElementById('swg-follow').checked, minFollowDays: Number(document.getElementById('swg-follow-days').value) || 0 },
        }).then(function (r) {
            if (!r.ok) {
                if (r.data && r.data.followGate) gate(r.data.followGate);
                S.status('swg-open-status', S.errorOf(r, 'Could not open it.'), 'bad');
                return;
            }
            S.status('swg-open-status', '');
            document.getElementById('swg-title').value = '';
            S.notice(r.data.message);
            load();
        });
    });
    document.getElementById('swg-close').addEventListener('click', function () {
        if (!current) return;
        S.call('POST', base() + '/' + current.id + '/close').then(function (r) {
            S.status('swg-status', r.ok ? r.data.message : S.errorOf(r, 'Could not close it.'), r.ok ? 'ok' : 'bad');
            load();
        });
    });
    document.getElementById('swg-draw').addEventListener('click', function () {
        if (!current) return;
        var btn = this;
        btn.disabled = true;
        S.status('swg-status', 'Drawing…');
        S.call('POST', base() + '/' + current.id + '/draw', { announce: document.getElementById('swg-announce').checked }).then(function (r) {
            btn.disabled = false;
            S.status('swg-status', r.ok ? r.data.message : S.errorOf(r, 'Could not draw.'), r.ok ? 'ok' : 'bad');
            load();
        });
    });
    load();
})();
