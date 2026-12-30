/*
 * Studio Web hub part 2 (2026-11-22): the helpers the Chat filters, Giveaways, Stats, Stream labels and Tip links pages share
 * (views/partials/studio-web-page-open.ejs). window.SW = { el, call, notice, state, copy, fmt }. Text from the server is only
 * ever written with textContent. CSRF: /js/csrf.js adds the token to same-origin writes.
 */
(function () {
    'use strict';
    function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = String(text); return n; }
    function call(method, url, body) {
        var o = { method: method, credentials: 'same-origin', headers: { Accept: 'application/json' } };
        if (body !== undefined) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); }
        return fetch(url, o).then(function (r) {
            return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok && d.ok !== false, status: r.status, data: d || {} }; });
        }).catch(function () { return { ok: false, status: 0, data: { message: 'The connection failed. Try again.' } }; });
    }
    function errorOf(r, fallback) { return (r.data && (r.data.message || (r.data.errors && r.data.errors[0]) || (typeof r.data.error === 'string' && r.data.error.length > 20 ? r.data.error : null))) || fallback; }
    function notice(text) {
        var b = document.getElementById('sw-msg');
        if (!b) return;
        document.getElementById('sw-msg-text').textContent = text || '';
        b.hidden = !text;
    }
    function status(id, text, kind) {
        var n = document.getElementById(id);
        if (!n) return;
        n.textContent = text || '';
        n.classList.toggle('is-ok', kind === 'ok');
        n.classList.toggle('is-bad', kind === 'bad');
    }
    function state(box, title, desc) {
        box.textContent = '';
        var s = el('div', 'cf-state cf-state--compact');
        s.appendChild(el('p', 'cf-state-title', title));
        if (desc) s.appendChild(el('p', 'cf-state-desc', desc));
        box.appendChild(s);
    }
    /** No channel with the chat bot to show here. kick: a Kick channel is linked, but its owner has not let the bot talk there. */
    function noBot(box, kick) {
        if (kick) state(box, 'The bot cannot talk on your Kick channel yet.', 'Choose Sign in to Kick on Connections to let it.');
        else state(box, 'No Twitch or Kick channel with the chat bot yet.', 'Link a channel on Connections first.');
    }
    /** Server and channel for something that posts in Discord: { rows: two settings rows, load(), value() → { guildId, channelId } or null }. */
    function discordPicker(id) {
        var field = function (name, label) {
            var r = el('div', 'cf-row');
            var t = el('div', 'cf-row-text');
            var l = el('label', 'cf-row-label', label);
            l.setAttribute('for', id + '-' + name);
            var c = el('div', 'cf-row-control');
            var s = el('select');
            s.id = id + '-' + name;
            t.appendChild(l); r.appendChild(t); c.appendChild(s); r.appendChild(c);
            return { row: r, select: s };
        };
        var fill = function (select, first, items) {
            select.textContent = '';
            [{ id: '', name: first }].concat(items).forEach(function (x) { var o = el('option', null, x.name); o.value = x.id; select.appendChild(o); });
        };
        var guild = field('guild', 'Discord server');
        var channel = field('channel', 'Discord channel');
        fill(guild.select, 'Choose a server', []);
        fill(channel.select, 'Choose a server first', []);
        guild.select.addEventListener('change', function () {
            var g = guild.select.value;
            fill(channel.select, g ? 'Loading…' : 'Choose a server first', []);
            if (g) call('GET', '/stream/bot/api/guilds/' + encodeURIComponent(g) + '/channels').then(function (r) {
                if (guild.select.value === g) fill(channel.select, r.ok ? 'Choose a channel' : 'Could not load the channels', r.ok ? r.data.channels.map(function (c) { return { id: c.id, name: '#' + c.name }; }) : []);
            });
        });
        var loaded = false;
        return {
            rows: [guild.row, channel.row],
            load: function () {
                if (loaded) return;
                loaded = true;
                call('GET', '/stream/bot/api/guilds').then(function (r) {
                    loaded = r.ok;
                    fill(guild.select, !r.ok ? 'Could not load your servers' : r.data.guilds.length ? 'Choose a server' : 'No server you manage has CertiFried', r.ok ? r.data.guilds : []);
                });
            },
            value: function () { return guild.select.value && channel.select.value ? { guildId: guild.select.value, channelId: channel.select.value } : null; }
        };
    }
    function copy(input) {
        if (!input) return;
        var done = function () { notice('Copied.'); setTimeout(function () { notice(''); }, 2000); };
        if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(input.value).then(done, function () { input.select(); });
        else { input.select(); try { document.execCommand('copy'); done(); } catch (e) { /* the text stays selected */ } }
    }
    document.addEventListener('click', function (e) {
        var b = e.target.closest && e.target.closest('[data-copy]');
        if (b) copy(document.getElementById(b.getAttribute('data-copy')));
    });
    var nf = new Intl.NumberFormat('en-US');
    function money(amount, currency) {
        var a = Number(amount) || 0;
        var s = a.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(a) ? 0 : 2, maximumFractionDigits: 2 });
        return /^[A-Z]{3}$/.test(currency || '') ? s + ' ' + currency : s;
    }
    function when(iso) {
        if (!iso) return '';
        var d = new Date(iso);
        return isNaN(d) ? '' : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    }
    window.SW = { el: el, call: call, errorOf: errorOf, notice: notice, status: status, state: state, noBot: noBot, discordPicker: discordPicker, copy: copy, num: function (n) { return nf.format(Number(n) || 0); }, money: money, when: when };
})();
