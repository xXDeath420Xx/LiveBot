/*
 * Studio Web, Chat history and log (views/studio-web-chat-history.ejs; Wave B): GET /stream/bot/api/moderation/history (search,
 * …/:id/around to jump to a moment), DELETE …/history, GET …/log, POST …/sweep/:id/undo, and the chat dock's own moderation
 * (POST /stream/bot/api/chat/moderate) for Remove / Time out on a line. Server text is only written with textContent.
 */
(function () {
    'use strict';
    var S = window.SW;
    if (!S || !document.getElementById('swh-lines')) return;
    var $ = function (id) { return document.getElementById(id); };
    var lastId = null;
    var logLast = null;
    var KIND = { twitch: 'Twitch moderator', sweep: 'Sweep', lockdown: 'Lockdown', automod: 'AutoMod queue', shared_ban: 'Shared ban list', unban_request: 'Unban request', trusted: 'Trusted viewer', ping: 'Ping', ai_guard: 'AI chat guard' };

    function btn(label, fn) { var b = S.el('button', 'btn btn-secondary btn-sm', label); b.type = 'button'; b.addEventListener('click', fn); return b; }
    function lineRow(l, focus) {
        var r = S.el('div', 'cf-row' + (focus ? ' is-focus' : ''));
        var t = S.el('div', 'cf-row-text');
        t.appendChild(S.el('p', 'cf-row-label', (l.user.name || l.user.login || 'someone') + ' · ' + l.platform + ' · ' + S.when(l.at) + (l.removed ? ' · removed (' + l.removed + ')' : '')));
        t.appendChild(S.el('p', 'cf-row-desc', l.text));
        r.appendChild(t);
        var c = S.el('div', 'cf-row-control sw-inline-tools');
        c.appendChild(btn('Around this', function () { around(l.id); }));
        if (!l.removed && (l.platform === 'twitch' || l.platform === 'kick')) {
            if (l.messageId) c.appendChild(btn('Remove', function () { moderate(l, 'delete'); }));
            if (l.user.id && (l.user.roles || []).indexOf('moderator') < 0 && (l.user.roles || []).indexOf('broadcaster') < 0) c.appendChild(btn('Time out 10 min', function () { moderate(l, 'timeout'); }));
        }
        r.appendChild(c);
        return r;
    }
    async function moderate(l, action) {
        if (!await CFDialog.ask(action === 'delete' ? 'Remove this message?' : 'Time ' + (l.user.name || l.user.login) + ' out for 10 minutes?', action === 'delete' ? 'Remove it' : 'Time them out')) return;
        S.call('POST', '/stream/bot/api/chat/moderate', { platform: l.platform, action: action, messageId: l.messageId, userId: l.user.id, seconds: 600 }).then(function (r) {
            S.notice(r.ok ? 'Done.' : S.errorOf(r, 'That did not work (a message older than a few hours may be gone from the platform).'));
        });
    }
    function search(more) {
        var qs = new URLSearchParams();
        if ($('swh-q').value) qs.set('q', $('swh-q').value);
        if ($('swh-user').value) qs.set('user', $('swh-user').value);
        if ($('swh-plat').value) qs.set('platform', $('swh-plat').value);
        if ($('swh-from').value) qs.set('from', new Date($('swh-from').value).toISOString());
        if (more && lastId) qs.set('before', String(lastId));
        S.call('GET', '/stream/bot/api/moderation/history?' + qs.toString()).then(function (r) {
            var box = $('swh-lines');
            if (!more) box.textContent = '';
            if (!r.ok) { S.state(box, S.errorOf(r, 'The history could not be loaded.')); return; }
            $('swh-desc').textContent = r.data.on ? 'Kept ' + (r.data.days || 14) + ' days, newest first.' : 'The chat history is off. Switch it on under Moderation settings to start keeping it.';
            $('swh-clear').hidden = !r.data.on;
            var lines = r.data.lines || [];
            if (!lines.length && !more) S.state(box, r.data.on ? 'No lines match.' : 'Nothing kept yet.');
            lines.forEach(function (l) { box.appendChild(lineRow(l)); });
            lastId = lines.length ? lines[lines.length - 1].id : lastId;
            $('swh-more').hidden = !r.data.more;
        });
    }
    function around(id) {
        S.call('GET', '/stream/bot/api/moderation/history/' + encodeURIComponent(id) + '/around').then(function (r) {
            if (!r.ok) { S.notice(S.errorOf(r, 'Could not jump there.')); return; }
            var box = $('swh-lines');
            box.textContent = '';
            r.data.lines.forEach(function (l) { box.appendChild(lineRow(l, l.id === r.data.focus)); });
            $('swh-more').hidden = true;
            var f = box.querySelector('.is-focus');
            if (f) f.scrollIntoView({ block: 'center' });
        });
    }
    $('swh-go').addEventListener('click', function () { lastId = null; search(false); });
    $('swh-q').addEventListener('keydown', function (e) { if (e.key === 'Enter') { lastId = null; search(false); } });
    $('swh-more').addEventListener('click', function () { search(true); });
    $('swh-clear').addEventListener('click', async function () {
        if (!await CFDialog.ask('Delete the whole chat history now?', 'Delete all of it', 'It cannot be brought back.')) return;
        S.call('DELETE', '/stream/bot/api/moderation/history').then(function (r) { S.notice(r.ok ? r.data.message : S.errorOf(r, 'Not cleared.')); search(false); });
    });

    function logText(row) {
        var d = row.detail || {};
        switch (row.kind) {
            case 'sweep': return 'Swept ' + (d.pattern || '') + ': ' + (d.matched || 0) + ' matched, ' + (d.deleted || 0) + ' removed, ' + (d.timedOut || 0) + ' timed out' + (d.term && d.term.id ? ', blocked term added' : '') + (row.undoneAt ? ' · undone' : '');
            case 'lockdown': return row.action === 'start' ? 'Lockdown started (' + (d.reasonText || d.reason || '') + ')' + (d.applied && d.applied.length ? ': ' + d.applied.join(', ') : '') + (d.failed && d.failed.length ? ' · not done: ' + d.failed.map(function (f) { return f.what; }).join(', ') : '') : 'Lockdown ended (' + (d.reason || '') + ') after ' + (d.minutes || 0) + ' min';
            case 'automod': return (row.action === 'allow' ? 'Allowed' : 'Denied') + ' a held message' + (row.target && row.target.login ? ' from ' + row.target.login : '') + (d.rule ? ' (your filter: ' + d.rule + ')' : '') + ': ' + (d.text || '');
            case 'shared_ban': return (row.action === 'ban' ? 'Banned ' : 'Could not ban ') + ((row.target && row.target.login) || 'a viewer') + ' from the shared list' + (d.source ? ' (shared by ' + d.source + ')' : '') + (d.error ? ': ' + d.error : '');
            case 'unban_request': return (row.action === 'approve' ? 'Approved' : 'Denied') + ' an unban request';
            case 'trusted': return 'Timed out ' + ((row.target && row.target.login) || 'a viewer') + ' for ' + (d.seconds || 0) + ' s' + (d.error ? ' (failed: ' + d.error + ')' : '');
            case 'ping': return 'Ping: ' + (d.text || '');
            case 'ai_guard': return ({ spoilers: 'Spoiler', backseat: 'Backseating', harassment: 'Harassment' }[d.kind] || 'AI guard') + ' from ' + ((row.target && row.target.login) || 'a viewer') + ': ' + String(row.action || '').replace(/_/g, ' ') + (d.seconds ? ' (' + d.seconds + ' s)' : '') + (d.confidence ? ', ' + Math.round(d.confidence * 100) + '% sure' : '') + (d.excerpt ? ' "' + d.excerpt + '"' : '') + (d.error ? ' (' + d.error + ')' : '');
            case 'twitch': return String(row.action || '').replace(/_/g, ' ') + (row.target && row.target.login ? ' ' + row.target.login : '') + (d.seconds ? ' (' + d.seconds + ' s)' : '') + (d.reason ? ': ' + d.reason : '') + (d.message ? ' "' + d.message + '"' : '') + (d.terms ? ' ' + d.terms.join(', ') : '');
            default: return row.action;
        }
    }
    function loadLog(more) {
        var qs = new URLSearchParams();
        if ($('swl-kind').value) qs.set('kind', $('swl-kind').value);
        if (more && logLast) qs.set('before', String(logLast));
        S.call('GET', '/stream/bot/api/moderation/log?' + qs.toString()).then(function (r) {
            var box = $('swl-rows');
            if (!more) box.textContent = '';
            if (!r.ok) { S.state(box, S.errorOf(r, 'The log could not be loaded.')); return; }
            var rows = r.data.rows || [];
            if (!rows.length && !more) S.state(box, 'Nothing yet.');
            rows.forEach(function (row) {
                var x = S.el('div', 'cf-row');
                var t = S.el('div', 'cf-row-text');
                t.appendChild(S.el('p', 'cf-row-label', (KIND[row.kind] || row.kind) + ' · ' + S.when(row.createdAt) + (row.actor ? ' · ' + row.actor : '')));
                t.appendChild(S.el('p', 'cf-row-desc', logText(row)));
                x.appendChild(t);
                if (row.kind === 'sweep' && !row.undoneAt && row.undo && ((row.undo.timeouts || []).length || row.undo.termId)) {
                    var c = S.el('div', 'cf-row-control');
                    c.appendChild(btn('Undo', async function () {
                        if (!await CFDialog.ask('Undo this sweep?', 'Undo the sweep', { text: 'Its timeouts are lifted and its blocked term is removed.', keep: 'Leave it' })) return;
                        S.call('POST', '/stream/bot/api/moderation/sweep/' + encodeURIComponent(row.id) + '/undo').then(function (u) { S.notice(u.ok ? u.data.message : S.errorOf(u, 'Not undone.')); loadLog(false); });
                    }));
                    x.appendChild(c);
                }
                box.appendChild(x);
            });
            logLast = rows.length ? rows[rows.length - 1].id : logLast;
            $('swl-more').hidden = rows.length < 50;
        });
    }
    $('swl-kind').addEventListener('change', function () { logLast = null; loadLog(false); });
    $('swl-more').addEventListener('click', function () { loadLog(true); });
    search(false);
    loadLog(false);
})();
