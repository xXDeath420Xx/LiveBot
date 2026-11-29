/*
 * Studio Web Giveaways: prize keys and scheduled giveaways (Wave H, gap #52). /stream/bot/api/giveaway-prizes*. The page never
 * receives a key: only labels, counts and the winner's one-time link right after it is made. Runs at DOMContentLoaded (window.SW).
 */
document.addEventListener('DOMContentLoaded', function () {
    'use strict';
    var $ = function (id) { return document.getElementById(id); };
    if (!$('swp')) return;
    var el = function (t, c, x) { return SW.el(t, c, x); };
    var data = null;
    var STATUS = { ready: 'waiting', assigned: 'given out', revealed: 'opened' };
    function chan() { return $('swp-channel').value; }
    function opt(sel, value, text) { var o = el('option', null, text); o.value = value; sel.appendChild(o); }
    function draw() {
        $('swp-migrate').hidden = !data.notReady;
        var pools = $('swp-pools'); pools.textContent = '';
        (data.pools || []).forEach(function (p) {
            var tr = el('tr'); [p.pool, SW.num(p.ready), SW.num(p.assigned), SW.num(p.revealed)].forEach(function (x) { tr.appendChild(el('td', null, x)); }); pools.appendChild(tr);
        });
        if (!(data.pools || []).length) { var tr = el('tr'); var td = el('td', null, 'No keys yet.'); td.colSpan = 4; tr.appendChild(td); pools.appendChild(tr); }
        var list = $('swp-key-list'); list.textContent = '';
        (data.keys || []).forEach(function (k) {
            var li = el('li', null, k.pool + ': ' + k.label + ' (' + (STATUS[k.status] || k.status) + (k.winner ? ', ' + k.winner : '') + ') ');
            if (k.status === 'ready') {
                var b = el('button', 'btn btn-secondary btn-sm', 'Remove'); b.type = 'button';
                b.addEventListener('click', function () { SW.call('DELETE', '/stream/bot/api/giveaway-prizes/' + chan() + '/keys/' + k.id).then(function (r) { SW.status('swp-status', r.ok ? 'Removed.' : SW.errorOf(r, 'Not removed.'), r.ok ? 'ok' : 'bad'); load(); }); });
                li.appendChild(b);
            }
            list.appendChild(li);
        });
        var g = $('swp-give-g'); g.textContent = '';
        (data.drawn || []).forEach(function (x) { opt(g, x.id, x.title + (x.winner ? ' (' + x.winner + ')' : '')); });
        if (!(data.drawn || []).length) opt(g, '', 'No drawn giveaway yet');
        var gp = $('swp-give-pool'); gp.textContent = '';
        (data.pools || []).forEach(function (p) { opt(gp, p.pool, p.pool + ' (' + p.ready + ' waiting)'); });
        var rows = $('sws-rows'); rows.textContent = '';
        (data.schedules || []).forEach(function (s) {
            var row = el('div', 'cf-row');
            var t = el('div', 'cf-row-text'); t.appendChild(el('p', 'cf-row-label', s.title));
            t.appendChild(el('p', 'cf-row-desc', '!' + s.keyword + ' · every ' + s.everyHours + ' h · open ' + s.openMinutes + ' min · list "' + s.pool + '"' + (s.onlyLive ? ' · only live' : '')
                + (s.lastResult ? ' · Last: ' + s.lastResult : '') + (s.enabled && s.nextRunAt ? ' · Next: ' + SW.when(s.nextRunAt) : '')));
            row.appendChild(t);
            var c = el('div', 'cf-row-control sw-inline-tools');
            var on = el('input', 'cf-switch'); on.type = 'checkbox'; on.setAttribute('role', 'switch'); on.checked = s.enabled; on.setAttribute('aria-label', 'On: ' + s.title);
            on.addEventListener('change', function () {
                SW.call('PUT', '/stream/bot/api/giveaway-prizes/' + chan() + '/schedules/' + s.id, { title: s.title, keyword: s.keyword, pool: s.pool, rules: s.rules, everyHours: s.everyHours,
                    openMinutes: s.openMinutes, onlyLive: s.onlyLive, enabled: on.checked }).then(function (r) { SW.status('sws-status', r.ok ? 'Saved.' : SW.errorOf(r, 'Not saved.'), r.ok ? 'ok' : 'bad'); load(); });
            });
            var rm = el('button', 'btn btn-secondary btn-sm', 'Delete'); rm.type = 'button';
            rm.addEventListener('click', function () { SW.call('DELETE', '/stream/bot/api/giveaway-prizes/' + chan() + '/schedules/' + s.id).then(function () { load(); }); });
            c.appendChild(on); c.appendChild(rm); row.appendChild(c); rows.appendChild(row);
        });
    }
    function load() {
        SW.call('GET', '/stream/bot/api/giveaway-prizes' + (chan() ? '?channel=' + encodeURIComponent(chan()) : '')).then(function (r) {
            if (!r.ok) { SW.status('swp-status', SW.errorOf(r, 'Could not load the prize keys.'), 'bad'); return; }
            data = r.data;
            var sel = $('swp-channel'); var keep = sel.value; sel.textContent = '';
            (data.channels || []).forEach(function (c) { opt(sel, String(c.id), (c.platform === 'kick' ? 'Kick: ' : 'Twitch: ') + c.name); });
            sel.value = keep || String(data.channel || '');
            draw();
        });
    }
    $('swp-channel').addEventListener('change', load);
    $('swp-add').addEventListener('click', function () {
        SW.call('POST', '/stream/bot/api/giveaway-prizes/' + chan() + '/keys', { pool: $('swp-pool').value, text: $('swp-keys').value }).then(function (r) {
            SW.status('swp-status', SW.errorOf(r, r.data.message || ''), r.ok ? 'ok' : 'bad');
            if (r.ok) { $('swp-keys').value = ''; load(); }
        });
    });
    $('swp-give').addEventListener('click', function () {
        SW.call('POST', '/stream/bot/api/giveaway-prizes/' + chan() + '/give', { giveawayId: $('swp-give-g').value, pool: $('swp-give-pool').value, announce: $('swp-give-chat').checked }).then(function (r) {
            SW.status('swp-status', SW.errorOf(r, r.data.message || ''), r.ok ? 'ok' : 'bad');
            if (r.ok) { $('swp-link').value = r.data.link; $('swp-link-row').hidden = false; load(); }
        });
    });
    $('sws-form').addEventListener('submit', function (e) {
        e.preventDefault();
        SW.call('POST', '/stream/bot/api/giveaway-prizes/' + chan() + '/schedules', { title: $('sws-title-in').value, keyword: $('sws-keyword').value, pool: $('sws-pool').value,
            everyHours: Number($('sws-every').value), openMinutes: Number($('sws-open').value), onlyLive: $('sws-live').checked, enabled: $('sws-on').checked }).then(function (r) {
            SW.status('sws-status', r.ok ? 'Added.' : SW.errorOf(r, 'Not added.'), r.ok ? 'ok' : 'bad'); if (r.ok) load();
        });
    });
    load();
});
