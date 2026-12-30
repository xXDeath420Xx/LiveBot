/*
 * Studio Web Commands: your own commands (Wave H, gaps #44, #45, #46). Reads and saves through /stream/bot/api/commands*. It runs at
 * DOMContentLoaded so window.SW (common.js, loaded after this file) is there. Text from the server goes in with textContent only.
 */
document.addEventListener('DOMContentLoaded', function () {
    'use strict';
    var $ = function (id) { return document.getElementById(id); };
    if (!$('swo')) return;
    var el = function (t, c, x) { return SW.el(t, c, x); };
    var data = null; var cur = null;
    var REPLY = { reply: 'as a reply', mention: 'with @mention', whisper: 'in a whisper' };

    function optsText(c) {
        var o = c.options || {};
        var p = c.broadcasterOnly ? ['only you'] : c.modOnly ? ['moderators and you'] : [];
        if (o.reply && o.reply !== 'plain') p.push(REPLY[o.reply]);
        if (o.when === 'live') p.push('live only'); else if (o.when === 'offline') p.push('offline only');
        if (o.expiresAt) p.push((o.onExpiry === 'delete' ? 'deleted ' : 'off ') + o.expiresAt.slice(0, 10));
        if (o.crowd && o.crowd.count) p.push(o.crowd.count + ' viewers in ' + o.crowd.seconds + ' s');
        return p.join(', ') || 'none';
    }
    function channel() { return (data && data.channels || []).find(function (c) { return String(c.id) === $('swo-channel').value; }) || null; }
    function fill(c) {
        $('swo-name').value = c ? c.name : ''; $('swo-response').value = c ? c.response : ''; $('swo-cooldown').value = c ? c.cooldown : 5; $('swo-who').value = c && c.broadcasterOnly ? 'me' : c && c.modOnly ? 'mods' : 'everyone';
        var o = c ? c.options : {};
        $('swo-reply').value = o.reply || 'plain'; $('swo-when').value = o.when || 'any'; $('swo-expires').value = o.expiresAt ? o.expiresAt.slice(0, 10) : '';
        $('swo-on-expiry').value = o.onExpiry || 'off'; $('swo-crowd').value = o.crowd ? o.crowd.count : 0; $('swo-crowd-s').value = o.crowd ? o.crowd.seconds : 60;
        cur = c ? c.name : null;
    }
    function draw() {
        var ch = channel(); var body = $('swo-rows'); body.textContent = ''; $('swo-state').textContent = '';
        var off = ch ? ch.commands.filter(function (c) { return c.importedFrom && !c.enabled; }).length : 0;
        $('swo-imported').hidden = !off;
        $('swo-imported-n').textContent = off === 1 ? '1 imported command is still off. Switch it on below, or together with everything else you imported with the ' : off + ' imported commands are still off. Switch them on below, or all at once with the ';
        if (!ch) { SW.noBot($('swo-state'), data.kickWaiting); return; }
        $('swo-chat-edit').value = ch.chatEdit;
        if (!ch.commandsOn) SW.status('swo-status', 'Chat commands are switched off on ' + ch.name + '. Switch on "Answer chat commands" above for that channel.', 'bad');
        if (!ch.commands.length) SW.state($('swo-state'), 'No commands of your own yet.', 'Write one below, or type !addcmd in chat once chat editing is on.');
        ch.commands.forEach(function (c) {
            var tr = el('tr');
            tr.appendChild(el('td', null, '!' + c.name));
            tr.appendChild(el('td', 'swe-change', c.response));
            tr.appendChild(el('td', null, optsText(c)));
            var on = el('td'); var sw = el('input', 'cf-switch'); sw.type = 'checkbox'; sw.setAttribute('role', 'switch'); sw.checked = c.enabled; sw.setAttribute('aria-label', 'On: !' + c.name);
            sw.addEventListener('change', function () { save(c.name, { enabled: sw.checked }, 'PUT'); }); on.appendChild(sw); tr.appendChild(on);
            var act = el('td', 'sw-inline-tools');
            var ed = el('button', 'btn btn-secondary btn-sm', 'Edit'); ed.type = 'button'; ed.addEventListener('click', function () { fill(c); $('swo-response').focus(); });
            var rm = el('button', 'btn btn-secondary btn-sm', 'Delete'); rm.type = 'button';
            rm.addEventListener('click', function () { SW.call('DELETE', '/stream/bot/api/commands/' + ch.id + '/' + encodeURIComponent(c.name)).then(function (r) { SW.status('swo-status', r.ok ? 'Deleted.' : SW.errorOf(r, 'Not deleted.'), r.ok ? 'ok' : 'bad'); load(); }); });
            act.appendChild(ed); act.appendChild(rm); tr.appendChild(act); body.appendChild(tr);
        });
    }
    function load() {
        SW.call('GET', '/stream/bot/api/commands').then(function (r) {
            if (!r.ok) { SW.state($('swo-state'), 'Your commands could not be loaded.', SW.errorOf(r, 'Try again in a minute.')); return; }
            var keep = $('swo-channel').value;
            data = r.data;
            var sel = $('swo-channel'); sel.textContent = '';
            data.channels.forEach(function (c) { var o = el('option', null, (c.platform === 'kick' ? 'Kick: ' : 'Twitch: ') + c.name); o.value = String(c.id); sel.appendChild(o); });
            var asked = data.channels.find(function (c) { return c.platform + ':' + c.channelId === new URLSearchParams(location.search).get('channel'); });
            if (keep || asked) sel.value = keep || String(asked.id);
            var v = $('swo-vars'); v.textContent = '';
            data.variables.forEach(function (x) { v.appendChild(el('dt', x.isNew ? 'swh-new' : null, x.token)); v.appendChild(el('dd', null, x.description)); });
            draw();
        });
    }
    function optionsFromForm() {
        var crowd = Number($('swo-crowd').value) || 0;
        return { reply: $('swo-reply').value, when: $('swo-when').value, expiresAt: $('swo-expires').value ? $('swo-expires').value + 'T23:59:59Z' : null,
            onExpiry: $('swo-on-expiry').value, crowd: { count: crowd, seconds: Number($('swo-crowd-s').value) || 60 } };
    }
    function save(name, body, method) {
        var ch = channel(); if (!ch) return;
        var url = '/stream/bot/api/commands/' + ch.id + (method === 'PUT' ? '/' + encodeURIComponent(name) : '');
        SW.call(method, url, body).then(function (r) { SW.status('swo-status', r.ok ? ['Saved.'].concat(r.data.also || []).join(' ') : SW.errorOf(r, 'Not saved.'), r.ok ? 'ok' : 'bad'); if (r.ok) load(); });
    }
    $('swo-form').addEventListener('submit', function (e) {
        e.preventDefault();
        var name = $('swo-name').value.trim().replace(/^!+/, '').toLowerCase();
        var ch = channel();
        var exists = ch && ch.commands.some(function (c) { return c.name === name; });
        var body = { response: $('swo-response').value, cooldown: Number($('swo-cooldown').value), modOnly: $('swo-who').value === 'mods', broadcasterOnly: $('swo-who').value === 'me', options: optionsFromForm() };
        if (exists) save(name, body, 'PUT'); else { body.name = name; save(name, body, 'POST'); }
    });
    $('swo-form').addEventListener('reset', function () { setTimeout(function () { fill(null); }, 0); });
    $('swo-channel').addEventListener('change', draw);
    $('swo-chat-edit').addEventListener('change', function () {
        var ch = channel(); if (!ch) return;
        SW.call('PUT', '/stream/bot/api/commands/' + ch.id + '/chat-edit', { mode: $('swo-chat-edit').value }).then(function (r) {
            SW.status('swo-status', r.ok ? 'Saved.' : SW.errorOf(r, 'Not saved.'), r.ok ? 'ok' : 'bad'); if (r.ok) ch.chatEdit = r.data.mode;
        });
    });
    load();
});
