/*
 * Studio Web, Chat filters (views/studio-web-filters.ejs): reads GET /stream/bot/api/chat-filters, saves with
 * PUT /stream/bot/api/chat-filters/:channelId and tries a message with POST …/try (dashboard/routes/studio-web-tools.js).
 * Every rule control has data-f="<automod key>", each "skip" switch data-ex="<role>".
 * Part 3: each punishment row is data-p="<rule>" with data-pf="action|seconds|windowMin" (automod.punish). When the channel's
 * `timeouts` says CertiFried cannot time out, the page says why with the Connections link and offers only "Delete". A caught
 * message that could not be removed (`trouble`), or a sign-in that may not remove any (`removal`), is said above the rules.
 */
(function () {
    'use strict';
    var S = window.SW;
    var form = document.getElementById('swf-form');
    if (!form || !S) return;
    var pick = document.getElementById('swf-channel');
    var channels = [];
    var cur = null;

    var punRows = form.querySelectorAll('[data-p]');
    function showPunish(row) {
        var act = row.querySelector('[data-pf="action"]').value;
        row.querySelectorAll('[data-show]').forEach(function (n) { n.hidden = n.getAttribute('data-show').split(' ').indexOf(act) < 0; });
    }
    function fillTimeouts(t) {
        var ok = !!(t && t.ok);
        var pill = document.getElementById('swf-to-pill');
        var note = document.getElementById('swf-to-note');
        pill.hidden = false;
        pill.textContent = ok ? 'Timeouts ready' : 'Timeouts need Twitch';
        pill.className = 'cf-pill ' + (ok ? 'is-ok' : 'is-warn');
        note.hidden = ok;
        document.getElementById('swf-to-text').textContent = ok ? '' : (t && t.message) || 'CertiFried cannot time viewers out on this channel yet.';
        if (t && t.reconnectHref) document.getElementById('swf-to-link').href = t.reconnectHref;
        punRows.forEach(function (row) {
            var sel = row.querySelector('[data-pf="action"]');
            sel.querySelectorAll('option').forEach(function (o) { if (o.value !== 'delete') o.disabled = !ok && sel.value !== o.value; });
        });
    }
    function fillRemoval(c) {
        var why = c.trouble ? 'A message a filter caught could not be removed (' + S.when(c.trouble.at) + '). ' + c.trouble.why
            : c.removal && !c.removal.ok ? c.removal.message + ' Until then messages are removed only where CertiFried\'s bot is a moderator in your channel.' : '';
        document.getElementById('swf-rm-note').hidden = !why;
        document.getElementById('swf-rm-text').textContent = why;
        if (c.removal && c.removal.reconnectHref) document.getElementById('swf-rm-link').href = c.removal.reconnectHref;
    }
    function fill(c) {
        cur = c;
        fillRemoval(c);
        var a = c.automod || {};
        var pun = a.punish || {};
        punRows.forEach(function (row) {
            var p = pun[row.getAttribute('data-p')] || {};
            row.querySelector('[data-pf="action"]').value = p.action || 'delete';
            row.querySelector('[data-pf="seconds"]').value = p.seconds || 600;
            row.querySelector('[data-pf="windowMin"]').value = p.windowMin || 10;
            showPunish(row);
        });
        fillTimeouts(c.timeouts);
        form.querySelectorAll('[data-f]').forEach(function (n) {
            var v = a[n.getAttribute('data-f')];
            if (n.type === 'checkbox') n.checked = !!v; else if (v != null) n.value = v;
        });
        form.querySelectorAll('[data-ex]').forEach(function (n) { n.checked = !!(a.exempt && a.exempt[n.getAttribute('data-ex')]); });
        document.getElementById('swf-emotes').checked = c.emoteFilter !== false;
        S.status('swf-status', '');
    }
    function collect() {
        var a = { exempt: {} };
        form.querySelectorAll('[data-f]').forEach(function (n) {
            a[n.getAttribute('data-f')] = n.type === 'checkbox' ? n.checked : n.type === 'number' ? (n.value === '' ? '' : Number(n.value)) : n.value;
        });
        form.querySelectorAll('[data-ex]').forEach(function (n) { a.exempt[n.getAttribute('data-ex')] = n.checked; });
        a.punish = {};
        punRows.forEach(function (row) {
            var act = row.querySelector('[data-pf="action"]').value;
            if (act === 'delete') return;
            a.punish[row.getAttribute('data-p')] = { action: act, seconds: Number(row.querySelector('[data-pf="seconds"]').value), windowMin: Number(row.querySelector('[data-pf="windowMin"]').value) };
        });
        return a;
    }

    S.call('GET', '/stream/bot/api/chat-filters').then(function (r) {
        var empty = document.getElementById('swf-empty');
        if (!r.ok) { S.state(empty, 'Your filters could not be loaded.', S.errorOf(r, 'Try again in a minute.')); return; }
        channels = r.data.channels || [];
        if (!channels.length) {
            empty.textContent = '';
            var s = S.el('div', 'cf-state cf-state--compact');
            var t = S.el('p', 'cf-state-title', 'CertiFried\'s chat bot is not in a Twitch channel of yours yet. ');
            var a = S.el('a', null, 'Link your channel on Connections');
            a.href = '/stream/bot/connections';
            t.appendChild(a);
            s.appendChild(t);
            empty.appendChild(s);
            return;
        }
        empty.hidden = true;
        form.hidden = false;
        channels.forEach(function (c, i) { var o = S.el('option', null, c.name); o.value = String(i); pick.appendChild(o); });
        document.getElementById('swf-pick').hidden = channels.length < 2;
        fill(channels[0]);
    });
    pick.addEventListener('change', function () { fill(channels[Number(pick.value)] || channels[0]); });
    punRows.forEach(function (row) { row.querySelector('[data-pf="action"]').addEventListener('change', function () { showPunish(row); }); });

    form.addEventListener('submit', function (e) {
        e.preventDefault();
        if (!cur) return;
        S.status('swf-status', 'Saving…');
        var body = { automod: collect(), emoteFilter: document.getElementById('swf-emotes').checked };
        S.call('PUT', '/stream/bot/api/chat-filters/' + encodeURIComponent(cur.channelId), body).then(function (r) {
            if (!r.ok) {
                if (r.data && r.data.timeouts) { cur.timeouts = r.data.timeouts; fillTimeouts(cur.timeouts); }
                S.status('swf-status', S.errorOf(r, 'Could not save.'), 'bad');
                return;
            }
            cur.automod = r.data.automod; cur.emoteFilter = r.data.emoteFilter;
            fill(cur);
            S.status('swf-status', r.data.message || 'Saved.', 'ok');
        });
    });

    document.getElementById('swf-try').addEventListener('click', function () {
        if (!cur) return;
        var out = document.getElementById('swf-try-out');
        out.textContent = 'Trying…';
        S.call('POST', '/stream/bot/api/chat-filters/' + encodeURIComponent(cur.channelId) + '/try', {
            text: document.getElementById('swf-try-text').value, role: document.getElementById('swf-try-role').value, automod: collect(),
            repeat: document.getElementById('swf-try-repeat').checked,
        }).then(function (r) {
            out.textContent = r.ok ? r.data.message : S.errorOf(r, 'Could not try it.');
            out.classList.toggle('is-bad', r.ok && r.data.result === 'removed');
            out.classList.toggle('is-ok', r.ok && r.data.result !== 'removed');
        });
    });
})();
