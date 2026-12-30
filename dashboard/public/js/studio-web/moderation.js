/*
 * Studio Web, Moderation (views/studio-web-moderation.ejs; Wave B): Lockdown, Sweep, the AutoMod queue, unban requests, pings
 * and shared-ban matches through /stream/bot/api/moderation/* (dashboard/routes/studio-web-moderation.js). Server text is only
 * written with textContent. The held queue and pings refresh every 10 seconds while the tab is visible.
 */
(function () {
    'use strict';
    var S = window.SW;
    if (!S || !document.getElementById('swm-lock-btn')) return;
    var $ = function (id) { return document.getElementById(id); };
    var state = { lockdown: { on: false }, abilities: {}, settings: null };

    function btn(label, cls, fn) { var b = S.el('button', 'btn ' + (cls || 'btn-secondary') + ' btn-sm', label); b.type = 'button'; b.addEventListener('click', fn); return b; }
    function row(label, desc, controls) {
        var r = S.el('div', 'cf-row');
        var t = S.el('div', 'cf-row-text');
        t.appendChild(S.el('p', 'cf-row-label', label));
        if (desc) t.appendChild(S.el('p', 'cf-row-desc', desc));
        r.appendChild(t);
        if (controls && controls.length) { var c = S.el('div', 'cf-row-control sw-inline-tools'); controls.forEach(function (x) { c.appendChild(x); }); r.appendChild(c); }
        return r;
    }
    function note(id, ability) {
        var n = $(id);
        if (!n) return;
        n.hidden = !ability || ability.ok;
        if (ability && !ability.ok) $(id + '-text').textContent = ability.message || 'CertiFried needs another Twitch permission for this.';
    }

    // How the lockdown that is on will end, and what will start one (Moderation settings: lockdown, lockdown.offline).
    function lockEnds(l) {
        var c = state.settings && state.settings.lockdown;
        if (l.mode === 'offline') return c && c.offline.liftOnLive ? 'The stream is offline; it ends when you go live.' : 'The stream is offline; it stays on until you or a moderator end it.';
        if (c && !c.autoEnd) return c.offline.liftOnLive ? 'It stays on until you go live or someone ends it.' : 'It stays on until you or a moderator end it.';
        return 'It ends by itself once chat is quiet.';
    }
    function lockStarts(l) {
        var c = state.settings && state.settings.lockdown;
        if (!c) return 'Starts only when you or a moderator start it.';
        var bits = [];
        if (c.auto) bits.push(c.autoWhen === 'live' ? 'Starts by itself when a wave arrives while you are live.' : c.autoWhen === 'offline' ? 'Starts by itself when a wave arrives while you are offline.' : 'Starts by itself when a wave arrives.');
        else bits.push('Starts only when you or a moderator start it.');
        if (l.pendingAt) bits.push('Chat locks at ' + S.when(l.pendingAt) + ' because the stream ended.');
        else if (c.offline.lockOnEnd) bits.push('Chat locks by itself when your stream ends.');
        return bits.join(' ');
    }

    function drawLock() {
        var l = state.lockdown || { on: false };
        var pill = $('swm-lock-pill');
        pill.textContent = l.on ? 'On' : 'Off';
        pill.className = 'cf-pill ' + (l.on ? 'is-warn' : '');
        $('swm-lock-state').textContent = l.on ? 'Chat is locked down' : 'Chat is open';
        $('swm-lock-desc').textContent = l.on ? 'Since ' + S.when(l.since) + (l.applied && l.applied.length ? ': ' + l.applied.join(', ') : '') + '. ' + lockEnds(l)
            : lockStarts(l);
        var b = $('swm-lock-btn');
        b.disabled = false;
        b.textContent = l.on ? 'End the lockdown' : 'Start a lockdown';
        var a = state.abilities || {};
        var warn = [a.lockdownModes, a.shield].filter(function (x) { return x && !x.ok; }).map(function (x) { return x.message; });
        $('swm-lock-warn').hidden = !warn.length;
        $('swm-lock-warn').textContent = warn.length ? warn[0] : '';
    }

    function drawPings(list) {
        var box = $('swm-pings');
        $('swm-pings-box').hidden = !list.length;
        box.textContent = '';
        list.forEach(function (p) { box.appendChild(row(p.from + ' · ' + S.when(p.at), p.text)); });
    }

    function load() {
        S.call('GET', '/stream/bot/api/moderation').then(function (r) {
            if (!r.ok) { S.notice(S.errorOf(r, 'Moderation could not be loaded.')); $('swm-lock-state').textContent = 'Not available'; return; }
            state = r.data;
            var sw = state.settings.sweep;
            $('swm-look').value = sw.lookbackSeconds; $('swm-action').value = sw.action; $('swm-secs').value = sw.seconds; $('swm-keep').value = sw.keepSeconds; $('swm-block').checked = sw.blockTerm;
            syncAction();
            drawLock();
            drawPings(state.pings || []);
            drawActive(state.sweeps || []);
        });
    }

    $('swm-lock-btn').addEventListener('click', async function () {
        var on = !(state.lockdown && state.lockdown.on);
        if (on && !await CFDialog.ask('Start a lockdown now?', 'Start the lockdown', 'The protections on Moderation settings switch on, and chat is told if you chose that.')) return;
        var b = $('swm-lock-btn'); b.disabled = true;
        S.call('POST', '/stream/bot/api/moderation/lockdown', { on: on }).then(function (r) {
            S.notice(r.ok ? r.data.message : S.errorOf(r, 'That did not work.'));
            if (r.ok) state.lockdown = r.data.state;
            drawLock();
        });
    });

    // ── sweep ──
    function syncAction() { $('swm-secs-box').hidden = $('swm-action').value !== 'timeout'; }
    $('swm-action').addEventListener('change', syncAction);
    function sweepBody() {
        return { pattern: $('swm-pattern').value, regex: $('swm-regex').checked, lookbackSeconds: Number($('swm-look').value), action: $('swm-action').value,
            seconds: Number($('swm-secs').value), keepSeconds: Number($('swm-keep').value), blockTerm: $('swm-block').checked };
    }
    $('swm-preview').addEventListener('click', function () {
        S.status('swm-sweep-status', 'Looking…');
        S.call('POST', '/stream/bot/api/moderation/sweep/preview', sweepBody()).then(function (r) {
            var box = $('swm-preview-list');
            box.textContent = '';
            if (!r.ok) { S.status('swm-sweep-status', S.errorOf(r, 'Could not preview.'), 'bad'); box.hidden = true; return; }
            var sk = r.data.skipped || {};
            var left = [sk.mod ? sk.mod + ' moderator lines' : '', sk.vip ? sk.vip + ' VIP' : '', sk.sub ? sk.sub + ' subscriber' : '', sk.trusted ? sk.trusted + ' trusted' : '', sk.watch ? sk.watch + ' regulars' : ''].filter(Boolean);
            S.status('swm-sweep-status', r.data.message + (left.length ? ' Left alone: ' + left.join(', ') + '.' : '') + ' (' + r.data.scanned + ' recent lines read.)', 'ok');
            (r.data.sample || []).slice().reverse().forEach(function (l) { box.appendChild(row(l.user + ' · ' + l.platform + ' · ' + S.when(l.at), l.text)); });
            box.hidden = !box.childNodes.length;
        });
    });
    $('swm-run').addEventListener('click', async function () {
        var b = sweepBody();
        if (!await CFDialog.ask('Sweep "' + b.pattern + '" from the last ' + b.lookbackSeconds + ' seconds?', b.action === 'timeout' ? 'Time them out' : 'Remove the messages')) return;
        S.status('swm-sweep-status', 'Sweeping…');
        S.call('POST', '/stream/bot/api/moderation/sweep', b).then(function (r) {
            S.status('swm-sweep-status', r.ok ? r.data.message : S.errorOf(r, 'The sweep did not run.'), r.ok ? 'ok' : 'bad');
            if (r.ok && r.data.sweep && r.data.sweep.id && r.data.sweep.timedOut) {
                var box = $('swm-active');
                box.hidden = false;
                box.appendChild(row('Sweep of ' + r.data.sweep.pattern, r.data.sweep.timedOut + ' timed out', [btn('Undo', 'btn-secondary', function () { undo(r.data.sweep.id); })]));
            }
            $('swm-preview-list').hidden = true;
        });
    });
    async function undo(id) {
        if (!await CFDialog.ask('Undo this sweep?', 'Undo the sweep', { text: 'Its timeouts are lifted and its blocked term is removed. Removed messages cannot come back.', keep: 'Leave it' })) return;
        S.call('POST', '/stream/bot/api/moderation/sweep/' + encodeURIComponent(id) + '/undo').then(function (r) { S.notice(r.ok ? r.data.message : S.errorOf(r, 'Not undone.')); });
    }
    function drawActive(list) {
        var box = $('swm-active');
        box.textContent = '';
        list.forEach(function (k) { box.appendChild(row('Still sweeping "' + k.pattern + '"', 'Until ' + S.when(k.until) + ' · ' + (k.deleted || 0) + ' removed, ' + (k.timedOut || 0) + ' timed out since', [btn('Undo', 'btn-secondary', function () { undo(k.id); })])); });
        box.hidden = !list.length;
    }

    // ── AutoMod queue ──
    function loadHeld() {
        S.call('GET', '/stream/bot/api/moderation/automod').then(function (r) {
            var box = $('swm-held');
            if (!r.ok) { S.state(box, S.errorOf(r, 'The held messages could not be loaded.')); return; }
            note('swm-held-note', r.data.ability);
            var list = r.data.held || [];
            $('swm-held-count').textContent = list.length ? '(' + list.length + ')' : '';
            box.textContent = '';
            if (!list.length) { S.state(box, 'Nothing is waiting.', r.data.autoDeny ? 'Auto-deny is on: held messages your own filters would remove are denied at once.' : null); return; }
            list.forEach(function (h) {
                var who = (h.user && (h.user.name || h.user.login)) || 'someone';
                var why = [h.category, h.level != null ? 'level ' + h.level : null].filter(Boolean).join(', ');
                var r2 = row(who + (why ? ' · ' + why : ''), h.text + (h.autoDenyError ? ' (auto-deny failed: ' + h.autoDenyError + ')' : ''), [
                    btn('Allow', 'btn-secondary', function () { decide(h.messageId, true); }),
                    btn('Deny', 'btn-primary', function () { decide(h.messageId, false); }),
                ]);
                box.appendChild(r2);
            });
        });
    }
    function decide(id, allow) {
        S.call('POST', '/stream/bot/api/moderation/automod/' + encodeURIComponent(id), { allow: allow }).then(function (r) { S.notice(r.ok ? r.data.message : S.errorOf(r, 'Twitch refused that.')); loadHeld(); });
    }
    $('swm-held-refresh').addEventListener('click', loadHeld);

    // ── unban requests ──
    function loadUnban() {
        var st = $('swm-unban-status').value;
        S.call('GET', '/stream/bot/api/moderation/unban-requests?status=' + encodeURIComponent(st)).then(function (r) {
            var box = $('swm-unban');
            if (!r.ok) { S.state(box, S.errorOf(r, 'Unban requests could not be loaded.')); return; }
            note('swm-unban-note', r.data.ability && !r.data.ability.ok ? r.data.ability : r.data.canResolve);
            box.textContent = '';
            var list = r.data.requests || [];
            if (!list.length) { S.state(box, r.data.ability && !r.data.ability.ok ? 'Reconnect Twitch to see unban requests.' : 'No requests here.'); return; }
            list.forEach(function (q) {
                var controls = [];
                if (q.status === 'pending' && r.data.canResolve && r.data.canResolve.ok) {
                    var t = S.el('input'); t.type = 'text'; t.maxLength = 500; t.placeholder = 'Note to the viewer (optional)'; t.setAttribute('aria-label', 'Note to ' + q.user.name);
                    controls.push(t, btn('Approve', 'btn-secondary', function () { resolve(q, true, t.value); }), btn('Deny', 'btn-primary', function () { resolve(q, false, t.value); }));
                }
                box.appendChild(row(q.user.name + ' · ' + S.when(q.createdAt) + (q.status !== 'pending' ? ' · ' + q.status + (q.moderator ? ' by ' + q.moderator : '') : ''), q.text || '(no message)', controls));
            });
        });
    }
    async function resolve(q, approve, text) {
        if (!await CFDialog.ask((approve ? 'Approve' : 'Deny') + ' the request from ' + q.user.name + '?', approve ? 'Approve it' : 'Deny it')) return;
        S.call('POST', '/stream/bot/api/moderation/unban-requests/' + encodeURIComponent(q.id), { approve: approve, text: text }).then(function (r) { S.notice(r.ok ? r.data.message : S.errorOf(r, 'Twitch refused that.')); loadUnban(); });
    }
    $('swm-unban-status').addEventListener('change', loadUnban);

    // ── shared-ban matches ──
    function loadMatches() {
        S.call('GET', '/stream/bot/api/moderation/shared').then(function (r) {
            if (!r.ok || !r.data.ready) return;
            var list = r.data.matches || [];
            $('swm-match-box').hidden = !list.length;
            var box = $('swm-matches');
            box.textContent = '';
            list.forEach(function (m) {
                box.appendChild(row(m.login + ' · ' + m.platform, (m.reason ? '"' + m.reason + '"' : 'No reason given') + ' · shared by ' + (m.source || 'another channel'), [
                    btn('Ignore', 'btn-secondary', function () { match(m.id, 'ignore'); }), btn('Ban', 'btn-primary', function () { match(m.id, 'ban'); }),
                ]));
            });
        });
    }
    function match(id, decision) {
        S.call('POST', '/stream/bot/api/moderation/shared/matches/' + encodeURIComponent(id), { decision: decision }).then(function (r) { S.notice(r.ok ? r.data.message : S.errorOf(r, 'That did not work.')); loadMatches(); });
    }

    load(); loadHeld(); loadUnban(); loadMatches();
    setInterval(function () {
        if (document.hidden) return;
        loadHeld();
        S.call('GET', '/stream/bot/api/moderation').then(function (r) { if (r.ok) { state = r.data; drawLock(); drawPings(state.pings || []); drawActive(state.sweeps || []); } });
    }, 10000);
})();
