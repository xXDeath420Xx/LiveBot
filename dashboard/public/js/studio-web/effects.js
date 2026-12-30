/*
 * Studio Web, Effect board (views/studio-web-effects.ejs; Wave C): the board's state and controls, the queue with refunds, the
 * effect list editor, board settings and the 72-hour log, through /stream/bot/api/effects* (dashboard/routes/studio-web-effects.js).
 * Server text is only written with textContent. The state refreshes every 5 seconds while the tab is visible.
 */
(function () {
    'use strict';
    var S = window.SW;
    if (!S || !document.getElementById('fx-effects')) return;
    var $ = function (id) { return document.getElementById(id); };
    var data = null;
    var editing = null;   // effect id or 'new'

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
    function payWord(q) { return q.payment === 'points' ? S.num(q.price) + ' points' : q.payment === 'channel_points' ? 'channel points' : 'free'; }
    var STATUS = { queued: 'Waiting', running: 'Running', done: 'Ran', refunded: 'Refunded', failed: 'Refund failed' };

    function drawState() {
        var b = data.board;
        var pill = $('fx-pill');
        pill.textContent = !b.on ? 'Closed' : b.paused ? 'Paused' : 'Open';
        pill.className = 'cf-pill ' + (!b.on ? '' : b.paused ? 'is-warn' : 'is-ok');
        var live = data.live;
        var waiting = live.queue.length;
        $('fx-state-desc').textContent = (!b.on ? 'Requests are turned away.' : b.paused ? 'New requests are turned away; the queue waits.' : (b.when === 'live' ? 'Takes requests while you are live.' : 'Takes requests.'))
            + ' ' + (live.running ? 'Running: ' + live.running.effect + '. ' : '') + (waiting ? waiting + ' waiting.' : 'Nothing waiting.');
        $('fx-open').textContent = b.on ? 'Close the board' : 'Open the board';
        $('fx-open').disabled = false;
        $('fx-pause').textContent = b.paused ? 'Resume' : 'Pause';
        $('fx-pause').disabled = !b.on;
        $('fx-clear').disabled = !waiting;
        var box = $('fx-queue');
        box.textContent = '';
        if (live.running) box.appendChild(row('Running: ' + live.running.effect + (live.running.option ? ' (' + live.running.option + ')' : '') + (live.running.quantity > 1 ? ' x' + live.running.quantity : ''), live.running.who + ' · ' + payWord(live.running)));
        live.queue.forEach(function (q, i) {
            box.appendChild(row((i + 1) + '. ' + q.effect + (q.option ? ' (' + q.option + ')' : '') + (q.quantity > 1 ? ' x' + q.quantity : ''), q.who + ' on ' + q.platform + ' · ' + payWord(q),
                [btn('Refund', 'btn-secondary', function () { refund(q.id); })]));
        });
        $('fx-public').hidden = !data.publicUrl || !b.publicBoard;
        if (data.publicUrl) { $('fx-public-link').href = data.publicUrl; $('fx-public-link').textContent = data.publicUrl; }
        $('fx-studio-note').hidden = !!(data.studio && data.studio.connected);
        Array.prototype.forEach.call(document.querySelectorAll('.fx-cmd'), function (n) { n.textContent = b.command; });
    }

    function drawEffects() {
        var box = $('fx-effects');
        box.textContent = '';
        if (!data.effects.length) { S.state(box, 'No effects yet', 'Add one: name it, give it a chat word and a price, and pick the automation it runs.'); return; }
        var liveById = {};
        data.live.effects.forEach(function (e) { liveById[e.id] = e; });
        data.effects.forEach(function (e) {
            var l = liveById[e.id] || {};
            var auto = data.automations.find(function (a) { return a.id === e.automationId; });
            var bits = ['!' + data.board.command + ' ' + e.key];
            bits.push(e.pointsOn ? S.num(l.price != null ? l.price : e.price) + ' points' + (l.price != null && l.price !== e.price ? ' (now; base ' + S.num(e.price) + ')' : '') : 'reward only');
            if (e.twitchRewardId) bits.push('Twitch reward linked');
            if (e.kickRewardId) bits.push('Kick reward linked');
            if (e.cooldownSeconds) bits.push(e.cooldownSeconds + ' s cooldown');
            if (e.sessionMax) bits.push((l.usedThisStream || 0) + ' of ' + e.sessionMax + ' this stream');
            if (l.visible === false || l.selectable === false) bits.push('the game says not now');
            bits.push('runs ' + (auto ? auto.name + (auto.enabled ? '' : ' (off, still runs from the board)') : 'a missing automation'));
            var controls = [btn('Test', 'btn-secondary', function () { test(e); }), btn('Edit', 'btn-secondary', function () { edit(e.id); })];
            if (!e.twitchRewardId) controls.push(btn('Make Twitch reward', 'btn-secondary', function () { makeReward(e, 'twitch'); }));
            if (!e.kickRewardId) controls.push(btn('Make Kick reward', 'btn-secondary', function () { makeReward(e, 'kick'); }));
            controls.push(btn('Remove', 'btn-danger', function () { remove(e); }));
            box.appendChild(row(e.name + (e.enabled ? '' : ' (off)'), bits.join(' · '), controls));
        });
    }

    function drawSettings() {
        var b = data.board;
        $('fx-command').value = b.command; $('fx-when').value = b.when; $('fx-gap').value = b.gapSeconds; $('fx-uwait').value = b.userCooldownSeconds;
        $('fx-maxq').value = b.maxQueue; $('fx-replies').checked = b.replies; $('fx-surprise').checked = b.surprise.on; $('fx-surprise-price').value = b.surprise.price;
        $('fx-publicboard').checked = b.publicBoard;
        $('fx-yt-note').textContent = data.youtubeNote || '';
        var sel = $('fx-automation');
        sel.textContent = '';
        data.automations.forEach(function (a) { var o = S.el('option', null, a.name + (a.enabled ? '' : ' (off)')); o.value = String(a.id); sel.appendChild(o); });
    }

    function load(all) {
        return S.call('GET', '/stream/bot/api/effects').then(function (r) {
            if (!r.ok) { S.notice(S.errorOf(r, 'The Effect board could not be loaded.')); return; }
            data = r.data;
            drawState();
            if (all) { drawEffects(); drawSettings(); }
            else drawEffects();
        });
    }

    async function control(what, question) {
        if (question && !await CFDialog.ask(...question)) return;
        S.status('fx-control-status', 'Working…');
        S.call('POST', '/stream/bot/api/effects/control', { what: what }).then(function (r) {
            S.status('fx-control-status', r.ok ? r.data.message : S.errorOf(r, 'That did not work.'), r.ok ? 'ok' : 'bad');
            load(false);
        });
    }
    $('fx-open').addEventListener('click', function () { if (data.board.on) control('close', ['Close the board?', 'Close the board', { text: 'Requests still waiting are refunded.', keep: 'Keep it open' }]); else control('open'); });
    $('fx-pause').addEventListener('click', function () { control(data.board.paused ? 'resume' : 'pause'); });
    $('fx-clear').addEventListener('click', function () { control('clear', ['Refund every request that is waiting?', 'Refund them all']); });

    function refund(id) {
        S.call('POST', '/stream/bot/api/effects/requests/' + encodeURIComponent(id) + '/refund', {}).then(function (r) {
            S.notice(r.ok ? 'Refunded.' : S.errorOf(r, 'It could not be refunded.'));
            load(false); loadLog();
        });
    }
    function replay(id) {
        S.call('POST', '/stream/bot/api/effects/requests/' + encodeURIComponent(id) + '/replay', {}).then(function (r) {
            S.notice(r.ok ? 'Queued again, free.' : S.errorOf(r, 'It could not be run again.'));
            load(false);
        });
    }
    async function test(e) {
        var option = e.options.length ? await CFDialog.field('Test ' + e.name, 'Run the test', { label: 'Choice', options: e.options.map(function (o) { return [o, o]; }) }) : '';
        if (option === null) return;
        S.call('POST', '/stream/bot/api/effects/test/' + e.id, { option: option, quantity: 1 }).then(function (r) {
            S.notice(r.ok ? e.name + ' is queued as a test (free).' : S.errorOf(r, 'The test did not start.'));
            load(false);
        });
    }
    async function makeReward(e, platform) {
        var cost = await CFDialog.field('A reward for ' + e.name + ' on ' + (platform === 'kick' ? 'Kick' : 'Twitch'), 'Make the reward', { label: 'Channel points it costs', type: 'number', min: 1, value: Math.max(1, e.price || 100) });
        if (cost === null) return;
        S.call('POST', '/stream/bot/api/effects/' + e.id + '/reward/' + platform, { cost: Number(cost) }).then(function (r) {
            S.notice(r.ok ? 'Reward made and linked. It is on; manage it on Channel point rewards.' : S.errorOf(r, 'The reward could not be made.'));
            load(true);
        });
    }
    function saveList(list, status) {
        return S.call('PUT', '/stream/bot/api/effects/list', { effects: list }).then(function (r) {
            if (status) S.status(status, r.ok ? 'Saved.' : S.errorOf(r, 'Not saved.'), r.ok ? 'ok' : 'bad');
            else if (!r.ok) S.notice(S.errorOf(r, 'Not saved.'));
            if (r.ok) load(true);
            return r.ok;
        });
    }
    async function remove(e) {
        if (!await CFDialog.ask('Remove ' + e.name + '?', 'Remove the effect', 'Its automation and any linked reward stay.')) return;
        saveList(data.effects.filter(function (x) { return x.id !== e.id; }));
    }

    // ── the form ──
    var F = { name: 'fx-name', key: 'fx-key', description: 'fx-desc', automationId: 'fx-automation', price: 'fx-price', risePct: 'fx-rise', decayMinutes: 'fx-decay',
        cooldownSeconds: 'fx-cooldown', userCooldownSeconds: 'fx-ucooldown', sessionMax: 'fx-session', maxQuantity: 'fx-qty', durationSeconds: 'fx-hold', connectorCode: 'fx-code' };
    function edit(id) {
        editing = id;
        var e = id === 'new' ? { name: '', key: '', description: '', automationId: data.automations[0] ? data.automations[0].id : '', price: 100, risePct: 0, decayMinutes: 10, cooldownSeconds: 0,
            userCooldownSeconds: 0, sessionMax: 0, maxQuantity: 1, durationSeconds: 0, connectorCode: '', options: [], enabled: true, pointsOn: true } : data.effects.find(function (x) { return x.id === id; });
        if (!e) return;
        if (!data.automations.length) { S.notice('Make an automation first (Automations); the effect runs it.'); return; }
        Object.keys(F).forEach(function (k) { $(F[k]).value = e[k] == null ? '' : String(e[k]); });
        $('fx-options').value = (e.options || []).join('\n');
        $('fx-enabled').checked = e.enabled !== false;
        $('fx-points-on').checked = e.pointsOn !== false;
        $('fx-form-title').textContent = id === 'new' ? 'New effect' : 'Change ' + e.name;
        $('fx-form').hidden = false;
        S.status('fx-form-status', '');
        $('fx-name').focus();
    }
    $('fx-add').addEventListener('click', function () { edit('new'); });
    $('fx-cancel').addEventListener('click', function () { $('fx-form').hidden = true; editing = null; });
    $('fx-form').addEventListener('submit', function (ev) {
        ev.preventDefault();
        var e = editing === 'new' ? {} : Object.assign({}, data.effects.find(function (x) { return x.id === editing; }));
        Object.keys(F).forEach(function (k) { e[k] = $(F[k]).value; });
        e.automationId = Number(e.automationId);
        e.options = $('fx-options').value.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
        e.enabled = $('fx-enabled').checked;
        e.pointsOn = $('fx-points-on').checked;
        var list = editing === 'new' ? data.effects.concat([e]) : data.effects.map(function (x) { return x.id === editing ? e : x; });
        S.status('fx-form-status', 'Saving…');
        saveList(list, 'fx-form-status').then(function (ok) { if (ok) { $('fx-form').hidden = true; editing = null; } });
    });

    $('fx-set-save').addEventListener('click', function () {
        var body = { on: data.board.on, paused: data.board.paused, command: $('fx-command').value, when: $('fx-when').value, gapSeconds: $('fx-gap').value, userCooldownSeconds: $('fx-uwait').value,
            maxQueue: $('fx-maxq').value, replies: $('fx-replies').checked, surprise: { on: $('fx-surprise').checked, price: $('fx-surprise-price').value }, publicBoard: $('fx-publicboard').checked };
        S.status('fx-set-status', 'Saving…');
        S.call('PUT', '/stream/bot/api/effects/board', body).then(function (r) {
            S.status('fx-set-status', r.ok ? 'Saved.' : S.errorOf(r, 'Not saved.'), r.ok ? 'ok' : 'bad');
            if (r.ok) load(true);
        });
    });

    function loadLog() {
        S.call('GET', '/stream/bot/api/effects/log').then(function (r) {
            var box = $('fx-log');
            box.textContent = '';
            if (!r.ok) { S.state(box, 'The log could not be loaded', S.errorOf(r, '')); return; }
            var list = r.data.requests || [];
            if (!list.length) { S.state(box, 'No requests in the last 72 hours'); return; }
            list.forEach(function (q) {
                var who = q.user ? (q.user.name || q.user.login) : (q.source === 'studio' ? 'You (test)' : 'someone');
                var controls = [];
                if (q.status === 'queued' || (q.status === 'done' && q.payment.kind === 'points' && q.price > 0)) controls.push(btn('Refund', 'btn-secondary', function () { refund(q.id); }));
                if (q.status !== 'queued' && q.status !== 'running') controls.push(btn('Run again', 'btn-secondary', function () { replay(q.id); }));
                box.appendChild(row(q.effectName + (q.option ? ' (' + q.option + ')' : '') + (q.quantity > 1 ? ' x' + q.quantity : '') + ' · ' + (STATUS[q.status] || q.status),
                    S.when(q.at) + ' · ' + who + ' on ' + q.platform + ' · ' + payWord({ payment: q.payment.kind, price: q.price }) + (q.detail ? ' · ' + q.detail : ''), controls));
            });
        });
    }
    $('fx-log-refresh').addEventListener('click', loadLog);

    load(true);
    loadLog();
    setInterval(function () { if (document.visibilityState === 'visible' && $('fx-form').hidden) load(false); }, 5000);
})();
