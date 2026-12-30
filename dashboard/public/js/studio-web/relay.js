/*
 * Studio Web, Chat relay (views/studio-web-relay.ejs). Reads and saves /stream/bot/api/relay; the Discord picker reads
 * /stream/bot/api/guilds and /stream/bot/api/guilds/:id/channels. Text from the server is only written with textContent.
 */
(function () {
    'use strict';
    var SW = window.SW;
    var $ = function (id) { return document.getElementById(id); };
    var data = null;
    var NAMES = { twitch: 'Twitch', kick: 'Kick', youtube: 'YouTube', discord: 'Discord' };
    var WHY = { rate: 'over the limit', filtered: 'filtered', removed: 'removed while waiting', loop: 'echoes stopped', cap: 'YouTube daily cap', failed: 'not accepted', setup: 'no Discord channel', access: 'not passed on, because you cannot read that Discord channel or no longer manage the server' };

    function stats() {
        var s = data.stats || { sent: 0, dropped: {} };
        var parts = ['Passed on since the last restart: ' + SW.num(s.sent) + '.'];
        Object.keys(s.dropped || {}).forEach(function (k) { parts.push((WHY[k] || k) + ': ' + SW.num(s.dropped[k])); });
        if (!data.loaded) parts.unshift('The relay is not loaded on this server yet.');
        $('rl-stats').textContent = parts.join(' ');
        $('rl-yt-today').textContent = 'Sent to YouTube today: ' + SW.num(data.youtubeToday) + ' of ' + SW.num(data.settings.youtube.dailyCap) + '.';
    }

    function matrix() {
        var head = $('rl-matrix-head');
        while (head.children.length > 1) head.removeChild(head.lastChild);
        var body = $('rl-matrix-body');
        body.textContent = '';
        var plats = data.platforms;
        plats.forEach(function (p) { head.appendChild(SW.el('th', null, 'To ' + p.name)).setAttribute('scope', 'col'); });
        plats.forEach(function (src) {
            var tr = SW.el('tr');
            var th = SW.el('th', null, src.name + (src.linked ? '' : ' (not linked)'));
            th.setAttribute('scope', 'row');
            tr.appendChild(th);
            plats.forEach(function (dst) {
                var td = SW.el('td');
                if (src.key !== dst.key) {
                    var cb = document.createElement('input');
                    cb.type = 'checkbox';
                    cb.setAttribute('data-route', src.key + '>' + dst.key);
                    cb.setAttribute('aria-label', src.name + ' to ' + dst.name);
                    cb.checked = !!data.settings.routes[src.key + '>' + dst.key];
                    cb.disabled = !src.linked || !dst.linked;
                    td.appendChild(cb);
                } else td.textContent = '·';
                tr.appendChild(td);
            });
            body.appendChild(tr);
        });
    }

    function fill() {
        var s = data.settings;
        $('rl-enabled').checked = s.enabled;
        $('rl-hold').value = s.holdSeconds;
        $('rl-commands').checked = s.skipCommands;
        $('rl-bots').checked = s.skipBots;
        $('rl-show').checked = s.showPlatform;
        $('rl-links').value = s.links;
        $('rl-max').value = s.maxLength;
        Array.prototype.forEach.call(document.querySelectorAll('input[name="rl-role"]'), function (c) { c.checked = s.onlyRoles.indexOf(c.value) >= 0; });
        $('rl-block').value = (s.blocklist || []).join('\n');
        $('rl-yt-send').checked = s.youtube.send;
        $('rl-yt-cap').value = s.youtube.dailyCap;
        matrix();
        stats();
    }

    function option(sel, value, label) { var o = document.createElement('option'); o.value = value; o.textContent = label; sel.appendChild(o); return o; }
    function loadChannels(gid, want) {
        var sel = $('rl-channel');
        sel.textContent = '';
        option(sel, '', 'None');
        if (!gid) return Promise.resolve();
        return SW.call('GET', '/stream/bot/api/guilds/' + encodeURIComponent(gid) + '/channels').then(function (r) {
            (r.data.channels || []).forEach(function (c) { option(sel, c.id, '#' + c.name); });
            if (want) sel.value = want;
        });
    }
    function loadGuilds() {
        return SW.call('GET', '/stream/bot/api/guilds').then(function (r) {
            var sel = $('rl-guild');
            (r.data.guilds || []).forEach(function (g) { option(sel, g.id, g.name); });
            sel.value = data.settings.discord.guildId || '';
            return loadChannels(sel.value, data.settings.discord.channelId);
        });
    }

    function collect() {
        var routes = {};
        Array.prototype.forEach.call(document.querySelectorAll('[data-route]'), function (c) { routes[c.getAttribute('data-route')] = c.checked; });
        var roles = [];
        Array.prototype.forEach.call(document.querySelectorAll('input[name="rl-role"]:checked'), function (c) { roles.push(c.value); });
        return {
            enabled: $('rl-enabled').checked, routes: routes,
            discord: { guildId: $('rl-guild').value || null, channelId: $('rl-channel').value || null },
            holdSeconds: Number($('rl-hold').value), skipCommands: $('rl-commands').checked, skipBots: $('rl-bots').checked,
            showPlatform: $('rl-show').checked, links: $('rl-links').value, maxLength: Number($('rl-max').value), onlyRoles: roles,
            blocklist: $('rl-block').value.split('\n'),
            youtube: { send: $('rl-yt-send').checked, dailyCap: Number($('rl-yt-cap').value) },
        };
    }

    function load() {
        SW.call('GET', '/stream/bot/api/relay').then(function (r) {
            if (!r.ok) { SW.notice(SW.errorOf(r, 'The relay settings could not be loaded.')); return; }
            data = r.data;
            fill();
            loadGuilds();
        });
    }

    $('rl-guild').addEventListener('change', function () { loadChannels($('rl-guild').value, null); });
    $('rl-form').addEventListener('submit', function (e) {
        e.preventDefault();
        SW.status('rl-status', 'Saving…');
        SW.call('PUT', '/stream/bot/api/relay', collect()).then(function (r) {
            if (!r.ok) { SW.status('rl-status', SW.errorOf(r, 'Not saved.'), 'bad'); return; }
            data.settings = r.data.settings;
            fill();
            SW.status('rl-status', 'Saved.', 'ok');
        });
    });
    load();
})();
