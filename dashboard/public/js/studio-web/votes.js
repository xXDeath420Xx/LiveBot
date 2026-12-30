/*
 * Studio Web, Votes (views/studio-web-votes.ejs; Wave C, gaps #36 and #39): the game vote and native YouTube polls through
 * /stream/bot/api/votes* (dashboard/routes/studio-web-effects.js). Server text only via textContent. Refreshes every 10 s.
 */
(function () {
    'use strict';
    var S = window.SW;
    if (!S || !document.getElementById('gv-form')) return;
    var $ = function (id) { return document.getElementById(id); };
    var data = null;
    var lines = function (id) { return $(id).value.split('\n').map(function (s) { return s.trim(); }).filter(Boolean); };

    function draw() {
        var g = data.game;
        $('gv-pill').textContent = g.open ? 'Open' : 'No vote';
        $('gv-pill').className = 'cf-pill ' + (g.open ? 'is-ok' : '');
        $('gv-start').hidden = !!g.open;
        $('gv-end').hidden = !g.open;
        $('gv-cancel').hidden = !g.open;
        var box = $('gv-live');
        box.textContent = '';
        var show = g.open ? g : g.last;
        if (show && show.choices && show.choices.length) {
            var total = show.choices.reduce(function (s, c) { return s + c.votes; }, 0);
            var head = S.el('div', 'cf-row');
            var t = S.el('div', 'cf-row-text');
            t.appendChild(S.el('p', 'cf-row-label', (g.open ? '' : 'Last vote: ') + show.title));
            t.appendChild(S.el('p', 'cf-row-desc', g.open ? S.num(total) + ' votes · ends ' + S.when(g.endsAt) + ' · !' + g.command : (show.winner ? 'Winner: ' + show.winner : 'Nobody voted') + (show.endedAt ? ' · ended ' + S.when(show.endedAt) : '')));
            head.appendChild(t);
            box.appendChild(head);
            show.choices.forEach(function (c, i) {
                var r = S.el('div', 'cf-row');
                var tt = S.el('div', 'cf-row-text');
                tt.appendChild(S.el('p', 'cf-row-label', (i + 1) + '. ' + c.title + ' · ' + S.num(c.votes)));
                var bar = S.el('div', 'fx-bar');
                var fill = S.el('span');
                fill.style.width = (total ? Math.round(c.votes * 100 / total) : 0) + '%';
                bar.appendChild(fill);
                tt.appendChild(bar);
                r.appendChild(tt);
                box.appendChild(r);
            });
        }
        if (g.open) $('gv-cmd-show').textContent = g.command;
        var y = data.youtube;
        $('yp-pill').textContent = y.poll ? 'Poll open' : y.live ? 'Live' : 'Not live';
        $('yp-pill').className = 'cf-pill ' + (y.poll ? 'is-ok' : '');
        $('yp-start').disabled = !y.live || !!y.poll;
        $('yp-end').disabled = !y.poll;
        var n = y.off ? 'YouTube is not set up on this server.' : !y.linked ? 'Link a YouTube channel on Connections first.' : !y.live ? 'Polls can only start while you are live on YouTube.' : '';
        $('yp-note').hidden = !n;
        $('yp-note').textContent = n;
    }
    function load() {
        return S.call('GET', '/stream/bot/api/votes').then(function (r) {
            if (!r.ok) { S.notice(S.errorOf(r, 'Votes could not be loaded.')); return; }
            data = r.data;
            draw();
        });
    }
    $('gv-form').addEventListener('submit', function (ev) {
        ev.preventDefault();
        S.status('gv-status', 'Starting…');
        S.call('POST', '/stream/bot/api/votes/game', { title: $('gv-question').value, games: lines('gv-games'), blacklist: lines('gv-never'), minutes: Number($('gv-minutes').value), command: $('gv-command').value })
            .then(function (r) { S.status('gv-status', r.ok ? 'Started. It was announced in chat.' : S.errorOf(r, 'Not started.'), r.ok ? 'ok' : 'bad'); load(); });
    });
    async function end(status) {
        if (status === 'canceled' && !await CFDialog.ask('Cancel the vote?', 'Cancel the vote', { text: 'It ends without a winner.', keep: 'Let it run', danger: true })) return;
        S.call('POST', '/stream/bot/api/votes/game/end', { status: status }).then(function (r) {
            S.status('gv-status', r.ok ? (r.data.winner ? 'Winner: ' + r.data.winner : 'Ended.') : S.errorOf(r, 'That did not work.'), r.ok ? 'ok' : 'bad');
            load();
        });
    }
    $('gv-end').addEventListener('click', function () { end('completed'); });
    $('gv-cancel').addEventListener('click', function () { end('canceled'); });
    $('yp-start').addEventListener('click', function () {
        S.status('yp-status', 'Starting…');
        S.call('POST', '/stream/bot/api/votes/youtube', { question: $('yp-question').value, choices: lines('yp-choices') }).then(function (r) {
            S.status('yp-status', r.ok ? 'The poll is in your YouTube chat.' : S.errorOf(r, 'Not started.'), r.ok ? 'ok' : 'bad');
            load();
        });
    });
    $('yp-end').addEventListener('click', function () {
        S.call('POST', '/stream/bot/api/votes/youtube/end', {}).then(function (r) {
            S.status('yp-status', r.ok ? 'Poll ended.' : S.errorOf(r, 'That did not work.'), r.ok ? 'ok' : 'bad');
            load();
        });
    });
    load();
    setInterval(function () { if (document.visibilityState === 'visible') load(); }, 10000);
})();
