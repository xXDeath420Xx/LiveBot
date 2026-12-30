/*
 * Studio Web, Channel point rewards (views/studio-web-rewards.ejs; Wave C, gap #9): the Twitch and Kick reward lists with create,
 * change, switch on/off and delete for the rewards CertiFried made, the reconnect prompt when a permission is missing, and the
 * rules and groups, through /stream/bot/api/rewards* (dashboard/routes/studio-web-effects.js). Server text only via textContent.
 */
(function () {
    'use strict';
    var S = window.SW;
    if (!S || !document.getElementById('rw-tw')) return;
    var $ = function (id) { return document.getElementById(id); };
    var data = null;
    var form = null;   // { platform, id|null }
    var rules = [];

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
    function note(platform, text) {
        var n = $('rw-' + platform + '-note');
        n.hidden = !text;
        $('rw-' + platform + '-note-text').textContent = text || '';
    }

    function drawList(platform) {
        var key = platform === 'twitch' ? 'tw' : 'kick';
        var box = $('rw-' + key);
        var add = $('rw-' + key + '-add');
        var list = data[platform];
        var ab = data.abilities[platform];
        box.textContent = '';
        add.disabled = true;
        if (!ab) { S.state(box, 'No ' + (platform === 'kick' ? 'Kick' : 'Twitch') + ' channel linked', 'Link one on Connections.'); note(key, ''); return; }
        note(key, !ab.ok ? ab.message : list && !list.ok ? list.message : '');
        if (!list || !list.ok) { S.state(box, 'Rewards could not be read', (list && list.message) || ''); return; }
        add.disabled = !ab.ok;
        if (!list.rewards.length) { S.state(box, 'No rewards yet'); return; }
        list.rewards.forEach(function (r) {
            var bits = [S.num(r.cost) + ' points', r.enabled ? 'on' : 'off'];
            if (r.paused) bits.push('paused');
            if (r.cooldownSeconds) bits.push(r.cooldownSeconds + ' s cooldown');
            if (r.maxPerStream) bits.push(r.maxPerStream + ' per stream');
            if (r.skipQueue) bits.push('skips the queue');
            if (r.manageable === false) bits.push('made by another app (locked)');
            var controls = [];
            if (r.manageable !== false) {
                controls.push(btn(r.enabled ? 'Switch off' : 'Switch on', 'btn-secondary', function () { save(platform, r.id, Object.assign({}, r, { enabled: !r.enabled })); }));
                controls.push(btn('Edit', 'btn-secondary', function () { open(platform, r); }));
                controls.push(btn('Delete', 'btn-danger', function () { del(platform, r); }));
                controls.push(btn('Add a rule', 'btn-secondary', function () { addRule(platform, r); }));
            } else controls.push(btn('Make a CertiFried copy', 'btn-secondary', function () { copy(platform, r); }));
            box.appendChild(row(r.title, bits.join(' · ') + (r.prompt ? ' · ' + r.prompt : ''), controls));
        });
    }

    function load() {
        return S.call('GET', '/stream/bot/api/rewards').then(function (r) {
            if (!r.ok) { S.notice(S.errorOf(r, 'Rewards could not be loaded.')); return; }
            data = r.data;
            drawList('twitch');
            drawList('kick');
            rules = (data.rules.rules || []).slice();
            $('rw-chat').checked = data.rules.chatToggle !== false;
            drawRules();
        });
    }

    function open(platform, r) {
        form = { platform: platform, id: r ? r.id : null };
        $('rw-form-title').textContent = (r ? 'Change ' + r.title : 'New reward') + ' (' + (platform === 'kick' ? 'Kick' : 'Twitch') + ')';
        $('rw-title').maxLength = platform === 'kick' ? 50 : 45;
        $('rw-title').value = r ? r.title : ''; $('rw-cost').value = r ? r.cost : 100; $('rw-prompt').value = r ? r.prompt : '';
        $('rw-input').checked = !!(r && r.userInput); $('rw-skip').checked = !!(r && r.skipQueue); $('rw-color').value = (r && r.color) || '#9146ff';
        $('rw-cooldown').value = r ? r.cooldownSeconds : 0; $('rw-max').value = r ? r.maxPerStream : 0; $('rw-maxuser').value = r ? r.maxPerUserPerStream : 0;
        $('rw-enabled').checked = r ? r.enabled : true;
        Array.prototype.forEach.call(document.querySelectorAll('.rw-tw-only'), function (n) { n.hidden = platform === 'kick'; });
        $('rw-form-box').hidden = false;
        S.status('rw-form-status', '');
        $('rw-title').focus();
    }
    $('rw-tw-add').addEventListener('click', function () { open('twitch', null); });
    $('rw-kick-add').addEventListener('click', function () { open('kick', null); });
    $('rw-cancel').addEventListener('click', function () { $('rw-form-box').hidden = true; form = null; });

    function save(platform, id, body) {
        var url = '/stream/bot/api/rewards/' + platform + (id ? '/' + encodeURIComponent(id) : '');
        return S.call(id ? 'PATCH' : 'POST', url, body).then(function (r) {
            if (!r.ok) S.notice(S.errorOf(r, 'Not saved.'));
            else load();
            return r;
        });
    }
    $('rw-form').addEventListener('submit', function (ev) {
        ev.preventDefault();
        if (!form) return;
        var body = { title: $('rw-title').value, cost: Number($('rw-cost').value), prompt: $('rw-prompt').value, userInput: $('rw-input').checked, skipQueue: $('rw-skip').checked,
            color: $('rw-color').value, cooldownSeconds: Number($('rw-cooldown').value) || 0, maxPerStream: Number($('rw-max').value) || 0, maxPerUserPerStream: Number($('rw-maxuser').value) || 0, enabled: $('rw-enabled').checked };
        S.status('rw-form-status', 'Saving…');
        save(form.platform, form.id, body).then(function (r) {
            S.status('rw-form-status', r.ok ? 'Saved.' : S.errorOf(r, 'Not saved.'), r.ok ? 'ok' : 'bad');
            if (r.ok) { $('rw-form-box').hidden = true; form = null; }
        });
    });
    async function del(platform, r) {
        if (!await CFDialog.ask('Delete "' + r.title + '" from ' + (platform === 'kick' ? 'Kick' : 'Twitch') + '?', 'Delete the reward', 'Redemptions waiting in its queue go with it.')) return;
        S.call('DELETE', '/stream/bot/api/rewards/' + platform + '/' + encodeURIComponent(r.id)).then(function (x) {
            S.notice(x.ok ? 'Deleted.' : S.errorOf(x, 'Not deleted.'));
            load();
        });
    }

    /** Another app's reward: the same one made by CertiFried, which it can then change, switch, mark done and refund. */
    async function copy(platform, r) {
        var on = platform === 'kick' ? 'Kick' : 'Twitch';
        if (!await CFDialog.ask('Make a copy of "' + r.title + '" that CertiFried can change?', 'Make the copy', 'It gets the same settings and the name "' + r.title + ' (copy)", because two rewards cannot share a name. It is switched off until you switch it on.')) return;
        S.call('POST', '/stream/bot/api/rewards/' + platform + '/' + encodeURIComponent(r.id) + '/copy').then(function (x) {
            if (!x.ok) { S.notice(S.errorOf(x, 'The copy was not made.')); return; }
            var n = x.data.automations || 0, tied = x.data.tied || 0;
            S.notice('Made "' + x.data.reward.title + '", switched off.' + (n ? ' ' + n + ' automation' + (n === 1 ? ' that waited for the first one answers' : 's that waited for the first one answer') + ' to both.' : '')
                + ' To swap them: delete or rename the first one on ' + on + ', then use Edit here to give the copy its name and switch it on.'
                + (tied ? ' ' + tied + ' automation' + (tied === 1 ? ' has' : 's have') + ' the first one in the trigger: choose the copy there then.' : ''));
            load();
        });
    }

    // ── rules ──
    var MODES = [['live', 'Only while live'], ['offline', 'Only while offline'], ['category', 'While the category is'], ['title', 'While the title has the word'], ['group', 'In the group']];
    function addRule(platform, r) {
        rules.push({ platform: platform, rewardId: r.id, title: r.title, mode: 'live', value: '', group: '' });
        drawRules();
    }
    function drawRules() {
        var box = $('rw-rules');
        box.textContent = '';
        if (!rules.length) { S.state(box, 'No rules', 'Use "Add a rule" next to a reward.'); }
        rules.forEach(function (rule, i) {
            var r = S.el('div', 'cf-row fx-rule-row');
            var t = S.el('div', 'cf-row-text');
            t.appendChild(S.el('p', 'cf-row-label', (rule.title || 'Reward') + ' (' + (rule.platform === 'kick' ? 'Kick' : 'Twitch') + ')'));
            r.appendChild(t);
            var c = S.el('div', 'cf-row-control sw-inline-tools');
            var sel = S.el('select');
            sel.setAttribute('aria-label', 'When');
            MODES.forEach(function (m) { var o = S.el('option', null, m[1]); o.value = m[0]; sel.appendChild(o); });
            sel.value = rule.mode;
            var val = S.el('input');
            val.maxLength = 100;
            val.setAttribute('aria-label', 'Category, word or group');
            val.value = rule.mode === 'group' ? rule.group : rule.value;
            val.hidden = rule.mode === 'live' || rule.mode === 'offline';
            val.placeholder = rule.mode === 'category' ? 'Just Chatting, Minecraft' : rule.mode === 'group' ? 'boss' : 'word';
            sel.addEventListener('change', function () { rule.mode = sel.value; drawRules(); });
            val.addEventListener('input', function () { if (rule.mode === 'group') rule.group = val.value.trim().toLowerCase(); else rule.value = val.value; });
            c.appendChild(sel); c.appendChild(val);
            c.appendChild(btn('Remove', 'btn-secondary', function () { rules.splice(i, 1); drawRules(); }));
            r.appendChild(c);
            box.appendChild(r);
        });
        var groups = {};
        rules.forEach(function (x) { if (x.mode === 'group' && x.group) groups[x.group] = true; });
        var gbox = $('rw-groups');
        gbox.textContent = '';
        Object.keys(groups).forEach(function (g) {
            var on = data && data.rules.groups && data.rules.groups[g];
            gbox.appendChild(row('Group ' + g, on === undefined ? 'Not switched yet' : on ? 'On' : 'Off', [
                btn('Switch on', 'btn-secondary', function () { setGroup(g, true); }), btn('Switch off', 'btn-secondary', function () { setGroup(g, false); })]));
        });
    }
    function setGroup(g, on) {
        S.call('POST', '/stream/bot/api/rewards-groups/' + encodeURIComponent(g), { on: on }).then(function (r) {
            S.notice(r.ok ? r.data.message : S.errorOf(r, 'That did not work. Save the rules first.'));
            load();
        });
    }
    $('rw-rules-save').addEventListener('click', function () {
        S.status('rw-rules-status', 'Saving…');
        S.call('PUT', '/stream/bot/api/rewards-rules', { rules: rules, groups: (data && data.rules.groups) || {}, chatToggle: $('rw-chat').checked }).then(function (r) {
            S.status('rw-rules-status', r.ok ? 'Saved.' : S.errorOf(r, 'Not saved.'), r.ok ? 'ok' : 'bad');
            if (r.ok) load();
        });
    });

    load();
})();
