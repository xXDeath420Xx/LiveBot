/*
 * Timer groups on the Timers page (views/partials/timer-groups.ejs; wave A): /stream/bot/api/basics/timers and /timer-groups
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

    /** Under each timer of the page that is in a group: the group decides when it posts, and nothing of its own does. */
    function noteRows() {
        document.querySelectorAll('[data-group-note]').forEach(function (n) { n.remove(); });
        data.groups.forEach(function (g) {
            g.timerIds.forEach(function (id) {
                var edit = document.querySelector('[data-edit-timer="' + Number(id) + '"]');
                var main = edit && edit.closest('.cf-list-item').querySelector('.cf-list-main');
                if (!main) return;
                var n = S.el(g.enabled ? 'p' : 'div', g.enabled ? 'cf-list-body' : 'cf-status-line is-warn', g.enabled
                    ? 'In the group "' + g.name + '": it takes its turn there, and the interval and options of the group count.'
                    : 'In the group "' + g.name + '", which is switched off, so this timer does not post.');
                n.setAttribute('data-group-note', '');
                main.appendChild(n);
            });
        });
    }

    function drawList() {
        var box = document.getElementById('swg-list');
        box.textContent = '';
        noteRows();
        if (data.ready === false) { S.state(box, 'Timer groups start after the next CertiFried update.'); return; }
        if (!data.groups.length) { S.state(box, 'No groups yet.', data.timers.length ? 'Make one and pick the timers that should take turns.' : 'Make some timers first.'); return; }
        var list = S.el('div', 'cf-list');
        box.appendChild(list);
        data.groups.forEach(function (g) {
            var r = S.el('div', 'cf-list-item cf-list-item--multi');
            var t = S.el('div', 'cf-list-main');
            t.appendChild(S.el('p', 'cf-list-title', g.name + (g.enabled ? '' : ' (off)')));
            var mine = g.timerIds.map(function (id) { return data.timers.find(function (y) { return y.id === id; }); }).filter(Boolean);
            var names = mine.map(timerName);
            t.appendChild(S.el('p', 'cf-list-body', 'One every ' + g.intervalMin + ' min' + (g.onlyLive ? ' while live' : '') + (g.minChatLines ? ', after ' + g.minChatLines + ' chat lines' : '') + ', ' + (data.where[g.platforms] || g.platforms) + '. ' + (names.length ? names.length + (names.length === 1 ? ' timer: ' : ' timers: ') + names.join(', ') : 'No timers in it.')));
            mine.forEach(function (x) { if (x.enabled && x.problem) t.appendChild(S.el('p', 'cf-list-body', 'Left out of the turns: ' + timerName(x) + '. ' + x.problem)); });
            r.appendChild(t);
            var c = S.el('div', 'cf-list-actions');
            var ed = S.el('button', 'btn btn-secondary btn-sm', 'Edit'); ed.type = 'button'; ed.addEventListener('click', function () { open(g); });
            var rm = S.el('button', 'btn btn-secondary btn-sm', 'Remove'); rm.type = 'button';
            rm.addEventListener('click', async function () {
                if (!await CFDialog.ask('Remove this group?', 'Remove the group', 'Its timers run on their own again.')) return;
                S.call('DELETE', '/stream/bot/api/basics/timer-groups/' + g.id).then(function (res) { S.status('swg-said', res.ok ? res.data.message : S.errorOf(res, 'Not removed.'), res.ok ? 'ok' : 'bad'); if (res.ok) { data.groups = res.data.groups; data.timers = res.data.timers; drawList(); } });
            });
            c.appendChild(ed); c.appendChild(rm); r.appendChild(c);
            list.appendChild(r);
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
            lab.appendChild(S.el('span', null, timerName(t) + (t.enabled ? (t.problem ? ' (cannot post)' : '') : ' (off)') + (inOther ? ' (moves from another group)' : '')));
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
            S.status('swg-said', r.data.message, 'ok');
            drawList();
        });
    });
    load();
})();
