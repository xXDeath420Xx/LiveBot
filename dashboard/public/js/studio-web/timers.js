/*
 * Studio Web, Timer groups (views/studio-web-timers.ejs; wave A): /stream/bot/api/basics/timers and /timer-groups
 * (dashboard/routes/studio-web-basics.js). Server text is only written with textContent.
 */
(function () {
    'use strict';
    var S = window.SW;
    var form = document.getElementById('swg-form');
    if (!S || !form) return;
    var data = { timers: [], groups: [], where: {} };
    var editing = null;

    function timerName(t) { return t.name || (t.messages && t.messages[0] ? t.messages[0].slice(0, 60) : (t.automationId ? 'Runs automation ' + t.automationId : 'Timer ' + t.id)); }

    function drawList() {
        var box = document.getElementById('swg-list');
        box.textContent = '';
        if (data.ready === false) { S.state(box, 'Timer groups start after the next CertiFried update.'); return; }
        if (!data.groups.length) { S.state(box, 'No groups yet.', data.timers.length ? 'Make one and pick the timers that should take turns.' : 'Make some timers first.'); return; }
        data.groups.forEach(function (g) {
            var r = S.el('div', 'cf-row');
            var t = S.el('div', 'cf-row-text');
            t.appendChild(S.el('p', 'cf-row-label', g.name + (g.enabled ? '' : ' (off)')));
            var names = g.timerIds.map(function (id) { var x = data.timers.find(function (y) { return y.id === id; }); return x ? timerName(x) : null; }).filter(Boolean);
            t.appendChild(S.el('p', 'cf-row-desc', 'One every ' + g.intervalMin + ' min' + (g.onlyLive ? ' while live' : '') + (g.minChatLines ? ', after ' + g.minChatLines + ' chat lines' : '') + ', ' + (data.where[g.platforms] || g.platforms) + '. ' + (names.length ? names.length + ' timers: ' + names.join(', ') : 'No timers in it.')));
            r.appendChild(t);
            var c = S.el('div', 'cf-row-control');
            var ed = S.el('button', 'btn btn-secondary btn-sm', 'Edit'); ed.type = 'button'; ed.addEventListener('click', function () { open(g); });
            var rm = S.el('button', 'btn btn-secondary btn-sm', 'Remove'); rm.type = 'button';
            rm.addEventListener('click', function () {
                if (!window.confirm('Remove this group? Its timers run on their own again.')) return;
                S.call('DELETE', '/stream/bot/api/basics/timer-groups/' + g.id).then(function (res) { S.notice(res.ok ? res.data.message : S.errorOf(res, 'Not removed.')); if (res.ok) { data.groups = res.data.groups; data.timers = res.data.timers; drawList(); } });
            });
            c.appendChild(ed); c.appendChild(rm); r.appendChild(c);
            box.appendChild(r);
        });
    }

    function open(g) {
        editing = g || null;
        document.getElementById('swg-f-title').textContent = g ? 'Edit ' + g.name : 'New group';
        document.getElementById('swg-name').value = g ? g.name : '';
        document.getElementById('swg-every').value = g ? g.intervalMin : 15;
        document.getElementById('swg-lines').value = g ? g.minChatLines : 0;
        var where = document.getElementById('swg-where');
        if (!where.options.length) Object.keys(data.where).forEach(function (k) { var o = S.el('option', null, data.where[k]); o.value = k; where.appendChild(o); });
        where.value = g ? g.platforms : 'all';
        document.getElementById('swg-order').value = g ? g.rotation : 'rotate';
        document.getElementById('swg-live').value = g && !g.onlyLive ? 'false' : 'true';
        document.getElementById('swg-on').checked = g ? g.enabled : true;
        var box = document.getElementById('swg-timers');
        box.textContent = '';
        if (!data.timers.length) box.appendChild(S.el('p', 'cf-row-desc', 'You have no timers yet.'));
        data.timers.forEach(function (t) {
            var inOther = t.groupId && (!g || t.groupId !== g.id);
            var lab = S.el('label', 'swb-check');
            var cb = S.el('input'); cb.type = 'checkbox'; cb.value = t.id; cb.checked = !!(g && t.groupId === g.id);
            lab.appendChild(cb);
            lab.appendChild(S.el('span', null, timerName(t) + (t.enabled ? '' : ' (off)') + (inOther ? ' (moves from another group)' : '')));
            box.appendChild(lab);
        });
        form.hidden = false;
        S.status('swg-status', '');
        document.getElementById('swg-name').focus();
    }

    function load() {
        S.call('GET', '/stream/bot/api/basics/timers').then(function (r) {
            if (!r.ok) { S.state(document.getElementById('swg-list'), 'Your timers could not be loaded.', S.errorOf(r, 'Try again in a minute.')); return; }
            data = r.data;
            drawList();
        });
    }
    document.getElementById('swg-new').addEventListener('click', function () { open(null); });
    document.getElementById('swg-cancel').addEventListener('click', function () { form.hidden = true; editing = null; });
    form.addEventListener('submit', function (e) {
        e.preventDefault();
        var ids = [];
        document.querySelectorAll('#swg-timers input:checked').forEach(function (cb) { ids.push(Number(cb.value)); });
        var body = { name: document.getElementById('swg-name').value, intervalMin: document.getElementById('swg-every').value, minChatLines: document.getElementById('swg-lines').value,
            platforms: document.getElementById('swg-where').value, rotation: document.getElementById('swg-order').value, onlyLive: document.getElementById('swg-live').value === 'true',
            enabled: document.getElementById('swg-on').checked, timerIds: ids };
        S.status('swg-status', 'Saving…');
        S.call(editing ? 'PUT' : 'POST', '/stream/bot/api/basics/timer-groups' + (editing ? '/' + editing.id : ''), body).then(function (r) {
            if (!r.ok) { S.status('swg-status', S.errorOf(r, 'Not saved.'), 'bad'); return; }
            data.groups = r.data.groups; data.timers = r.data.timers;
            form.hidden = true; editing = null;
            S.notice(r.data.message);
            drawList();
        });
    });
    load();
})();
