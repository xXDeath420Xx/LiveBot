/*
 * Studio Web: Editors and activity (Wave H, gap #54). Reads /stream/bot/api/activity and /stream/bot/api/editors*. Text from the
 * server is only written with textContent.
 */
(function () {
    'use strict';
    var $ = function (id) { return document.getElementById(id); };
    var el = function (t, c, x) { return SW.el(t, c, x); };
    var AREA_LABELS = {};
    Array.prototype.forEach.call(document.querySelectorAll('input[name="swe-area"]'), function (i) { AREA_LABELS[i.value] = i.getAttribute('data-label'); });
    var KIND = { owner: 'You', editor: 'Editor', chat: 'Chat', import: 'Import', pack: 'Pack', api: 'Developer key', mcp: 'Studio AI tools', system: 'CertiFried' };
    var ACTION = { add: 'added', edit: 'changed', delete: 'deleted', on: 'switched on', off: 'switched off', import: 'imported', export: 'exported', invite: 'invited', accept: 'accepted',
        revoke: 'removed', run: 'ran', send: 'sent', set: 'set', give: 'gave', take: 'took' };
    var oldest = null;

    function change(d) {
        if (!d) return '';
        var parts = [];
        var side = function (v) { if (v == null) return ''; if (typeof v !== 'object') return String(v); return Object.keys(v).map(function (k) { var x = v[k]; return k + ': ' + (x != null && typeof x === 'object' ? JSON.stringify(x) : String(x)); }).join('; '); };
        if (d.before !== undefined) parts.push('Before: ' + side(d.before));
        if (d.after !== undefined) parts.push('After: ' + side(d.after));
        if (d.note) parts.push(d.note);
        return parts.join('  ');
    }
    function loadLog(more) {
        var q = '?area=' + encodeURIComponent($('swe-f-area').value) + '&kind=' + encodeURIComponent($('swe-f-kind').value) + (more && oldest ? '&before=' + oldest : '');
        SW.call('GET', '/stream/bot/api/activity' + q).then(function (r) {
            var body = $('swe-log');
            if (!more) body.textContent = '';
            $('swe-log-state').textContent = '';
            if (!r.ok) { SW.state($('swe-log-state'), 'The log could not be loaded.', SW.errorOf(r, 'Try again in a minute.')); return; }
            if (r.data.notReady) { SW.state($('swe-log-state'), 'The log starts after the next CertiFried update.'); return; }
            var list = r.data.entries || [];
            if (!list.length && !more) SW.state($('swe-log-state'), 'Nothing yet.', 'Changes show here as they happen.');
            list.forEach(function (e) {
                var tr = el('tr');
                tr.appendChild(el('td', null, SW.when(e.at)));
                tr.appendChild(el('td', null, (KIND[e.kind] || e.kind) + (e.actor && e.kind !== 'owner' ? ': ' + e.actor : '')));
                tr.appendChild(el('td', null, (ACTION[e.action] || e.action) + ' ' + (e.target || '') + ' (' + e.area + ')'));
                tr.appendChild(el('td', 'swe-change', change(e.detail)));
                body.appendChild(tr);
                oldest = e.id;
            });
            $('swe-more').hidden = !r.data.more;
        });
    }

    function areaBoxes(selected, onChange) {
        var box = el('div', 'swe-areas');
        Object.keys(AREA_LABELS).forEach(function (k) {
            var l = el('label', 'cf-inline'); var i = el('input'); i.type = 'checkbox'; i.value = k; i.checked = selected.indexOf(k) >= 0;
            i.addEventListener('change', function () { onChange(Array.prototype.filter.call(box.querySelectorAll('input'), function (x) { return x.checked; }).map(function (x) { return x.value; })); });
            l.appendChild(i); l.appendChild(document.createTextNode(' ' + AREA_LABELS[k])); box.appendChild(l);
        });
        return box;
    }
    function drawEditors(list) {
        var box = $('swe-editors'); box.textContent = '';
        var live = (list || []).filter(function (e) { return e.status !== 'revoked'; });
        if (!live.length) { SW.state(box, 'No editors yet.', 'Make an invite link below and send it to the person.'); return; }
        live.forEach(function (e) {
            var row = el('div', 'cf-row');
            var text = el('div', 'cf-row-text');
            text.appendChild(el('p', 'cf-row-label', e.userName || e.label || 'Invite'));
            text.appendChild(el('p', 'cf-row-desc', e.status === 'invited' ? (e.expired ? 'Invite expired' : 'Invite not used yet') + (e.label ? ' · ' + e.label : '') : 'Editor since ' + SW.when(e.acceptedAt) + (e.label ? ' · ' + e.label : '')));
            row.appendChild(text);
            var ctl = el('div', 'cf-row-control');
            ctl.appendChild(areaBoxes(e.areas, function (areas) {
                SW.call('PUT', '/stream/bot/api/editors/' + e.id, { areas: areas }).then(function (r) { SW.status('swe-status', r.ok ? 'Saved.' : SW.errorOf(r, 'Not saved.'), r.ok ? 'ok' : 'bad'); });
            }));
            var rm = el('button', 'btn btn-secondary btn-sm', e.status === 'invited' ? 'Withdraw' : 'Remove'); rm.type = 'button';
            rm.addEventListener('click', function () {
                SW.call('POST', '/stream/bot/api/editors/' + e.id + '/revoke').then(function (r) { if (r.ok) drawEditors(r.data.editors); SW.status('swe-status', r.ok ? 'Removed.' : SW.errorOf(r, 'Not removed.'), r.ok ? 'ok' : 'bad'); loadLog(false); });
            });
            ctl.appendChild(rm);
            row.appendChild(ctl);
            box.appendChild(row);
        });
    }
    function drawEditing(list) {
        $('swe-editing').hidden = !list.length;
        var box = $('swe-editing-rows'); box.textContent = '';
        list.forEach(function (e) {
            var row = el('div', 'cf-row');
            var t = el('div', 'cf-row-text'); t.appendChild(el('p', 'cf-row-label', e.ownerName)); t.appendChild(el('p', 'cf-row-desc', e.areas.join(', '))); row.appendChild(t);
            var c = el('div', 'cf-row-control');
            var b = el('button', e.active ? 'btn btn-secondary btn-sm' : 'btn btn-primary btn-sm', e.active ? 'Stop working on it' : 'Work on this channel'); b.type = 'button';
            b.addEventListener('click', function () {
                SW.call('POST', '/stream/bot/api/editors/work', { profileId: e.active ? null : e.profileId }).then(function (r) {
                    if (r.ok) location.reload();   // the page's token ended with the switch
                    else SW.status('swe-editing-status', SW.errorOf(r, 'Could not switch. Try again.'), 'bad');
                });
            });
            c.appendChild(b); row.appendChild(c); box.appendChild(row);
        });
    }
    function drawTwitch(t) {
        var box = $('swe-twitch'); box.textContent = '';
        if (!t) return;
        if (!t.ok) {
            var p = el('p', 'cf-status-line is-warn', t.message || ''); box.appendChild(p);
            if (t.href) { var a = el('a', 'btn btn-secondary btn-sm', 'Reconnect Twitch'); a.href = t.href; box.appendChild(a); }
            return;
        }
        if (!t.list.length) { SW.state(box, 'You have no Twitch editors.'); return; }
        t.list.forEach(function (e) {
            var row = el('div', 'cf-row');
            var x = el('div', 'cf-row-text'); x.appendChild(el('p', 'cf-row-label', e.name)); x.appendChild(el('p', 'cf-row-desc', 'Twitch editor since ' + SW.when(e.since))); row.appendChild(x);
            var c = el('div', 'cf-row-control'); var b = el('button', 'btn btn-secondary btn-sm', 'Use this name'); b.type = 'button';
            b.addEventListener('click', function () { $('swe-label').value = e.name; $('swe-label').focus(); });
            c.appendChild(b); row.appendChild(c); box.appendChild(row);
        });
    }
    function load() {
        SW.call('GET', '/stream/bot/api/editors').then(function (r) {
            if (!r.ok) { SW.status('swe-status', SW.errorOf(r, 'Could not load your editors.'), 'bad'); return; }
            if (r.data.notReady) { SW.state($('swe-editors'), 'Editors start after the next CertiFried update.'); return; }
            drawEditors(r.data.editors); drawEditing(r.data.editing || []); drawTwitch(r.data.twitch);
        });
    }
    $('swe-invite').addEventListener('click', function () {
        var areas = Array.prototype.filter.call(document.querySelectorAll('input[name="swe-area"]'), function (i) { return i.checked; }).map(function (i) { return i.value; });
        SW.call('POST', '/stream/bot/api/editors', { label: $('swe-label').value, areas: areas }).then(function (r) {
            SW.status('swe-status', SW.errorOf(r, r.data.message || ''), r.ok ? 'ok' : 'bad');
            if (!r.ok) return;
            $('swe-link').value = r.data.link; $('swe-link-row').hidden = false;
            drawEditors(r.data.editors); loadLog(false);
        });
    });
    $('swe-f-area').addEventListener('change', function () { oldest = null; loadLog(false); });
    $('swe-f-kind').addEventListener('change', function () { oldest = null; loadLog(false); });
    $('swe-more').addEventListener('click', function () { loadLog(true); });
    load(); loadLog(false);
})();
