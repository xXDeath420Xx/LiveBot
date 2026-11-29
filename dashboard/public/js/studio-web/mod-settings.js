/*
 * Studio Web, Moderation settings (views/studio-web-mod-settings.ejs; Wave B). Every control with data-k="a.b.c" is bound to that
 * path of the `moderation` settings (GET /stream/bot/api/moderation, PUT …/settings); trusted viewers and feature bans are list
 * editors; the shared ban list has its own calls (…/shared*). Server text is only written with textContent.
 */
(function () {
    'use strict';
    var S = window.SW;
    var form = document.getElementById('sms-form');
    if (!S || !form) return;
    var $ = function (id) { return document.getElementById(id); };
    var data = null;
    var trusted = [];
    var bans = [];
    var PLATFORMS = { twitch: 'Twitch', kick: 'Kick', youtube: 'YouTube' };

    function get(o, path) { return path.split('.').reduce(function (a, k) { return a == null ? undefined : a[k]; }, o); }
    function set(o, path, v) { var ks = path.split('.'); var last = ks.pop(); var t = ks.reduce(function (a, k) { if (a[k] == null || typeof a[k] !== 'object') a[k] = {}; return a[k]; }, o); t[last] = v; }

    function fill(s) {
        form.querySelectorAll('[data-k]').forEach(function (n) {
            var v = get(s, n.getAttribute('data-k'));
            if (n.type === 'checkbox') n.checked = !!v; else n.value = v == null ? '' : v;
        });
        var plats = (s.gate && s.gate.platforms) || [];
        form.querySelectorAll('[data-plat]').forEach(function (n) { n.checked = plats.indexOf(n.value) >= 0; });
        trusted = (s.trusted || []).map(function (x) { return Object.assign({}, x); });
        bans = (s.bans || []).map(function (x) { return Object.assign({}, x); });
        drawTrusted(); drawBans();
    }
    function collect() {
        var s = {};
        form.querySelectorAll('[data-k]').forEach(function (n) {
            var v = n.type === 'checkbox' ? n.checked : (n.type === 'number' || n.hasAttribute('data-num')) ? (n.value === '' ? '' : Number(n.value)) : n.value;
            set(s, n.getAttribute('data-k'), v);
        });
        set(s, 'gate.platforms', Array.prototype.filter.call(form.querySelectorAll('[data-plat]'), function (n) { return n.checked; }).map(function (n) { return n.value; }));
        s.trusted = trusted.filter(function (t) { return t.login; });
        s.bans = bans.filter(function (b) { return b.login && b.features.length; });
        return s;
    }

    function platformSelect(cur, onChange, label) {
        var sel = S.el('select');
        sel.setAttribute('aria-label', label);
        Object.keys(PLATFORMS).forEach(function (k) { var o = S.el('option', null, PLATFORMS[k]); o.value = k; sel.appendChild(o); });
        sel.value = cur || 'twitch';
        sel.addEventListener('change', function () { onChange(sel.value); });
        return sel;
    }
    function textInput(cur, ph, onChange, label) {
        var i = S.el('input'); i.type = 'text'; i.maxLength = 40; i.placeholder = ph; i.value = cur || ''; i.setAttribute('aria-label', label);
        i.addEventListener('input', function () { onChange(i.value.trim().replace(/^@/, '').toLowerCase()); });
        return i;
    }
    function checks(options, chosen, onChange, prefix) {
        var box = S.el('div', 'swb-checks');
        Object.keys(options).forEach(function (k) {
            var l = S.el('label');
            var c = S.el('input'); c.type = 'checkbox'; c.checked = chosen.indexOf(k) >= 0;
            c.addEventListener('change', function () { var i = chosen.indexOf(k); if (c.checked && i < 0) chosen.push(k); if (!c.checked && i >= 0) chosen.splice(i, 1); onChange(); });
            l.appendChild(c); l.appendChild(document.createTextNode(' ' + options[k]));
            l.title = prefix + ': ' + options[k];
            box.appendChild(l);
        });
        return box;
    }
    function personRow(entry, list, redraw, extras) {
        var r = S.el('div', 'cf-row swb-stack');
        var top = S.el('div', 'cf-row-control sw-inline-tools');
        top.appendChild(platformSelect(entry.platform, function (v) { entry.platform = v; }, 'Platform'));
        top.appendChild(textInput(entry.login, 'user name', function (v) { entry.login = v; }, 'User name'));
        var rm = S.el('button', 'btn btn-secondary btn-sm', 'Remove'); rm.type = 'button';
        rm.addEventListener('click', function () { list.splice(list.indexOf(entry), 1); redraw(); });
        top.appendChild(rm);
        r.appendChild(top);
        extras.forEach(function (x) { r.appendChild(x); });
        return r;
    }
    function drawTrusted() {
        var box = $('sms-trusted');
        box.textContent = '';
        if (!trusted.length) { S.state(box, 'Nobody yet.', 'Add a viewer and tick the commands they may use.'); return; }
        var cmds = (data && data.catalogue.trustedCommands) || {};
        trusted.forEach(function (t) {
            var live = S.el('label');
            var lc = S.el('input'); lc.type = 'checkbox'; lc.checked = t.liveOnly !== false;
            lc.addEventListener('change', function () { t.liveOnly = lc.checked; });
            live.appendChild(lc); live.appendChild(document.createTextNode(' Only while live'));
            box.appendChild(personRow(t, trusted, drawTrusted, [checks(cmds, t.commands, function () {}, t.login || 'viewer'), live]));
        });
    }
    function drawBans() {
        var box = $('sms-banlist');
        box.textContent = '';
        if (!bans.length) { S.state(box, 'Nobody is banned from a feature.'); return; }
        var feats = (data && data.catalogue.features) || {};
        bans.forEach(function (b) {
            var n = S.el('input'); n.type = 'text'; n.maxLength = 120; n.placeholder = 'Note (only you see it)'; n.value = b.note || ''; n.setAttribute('aria-label', 'Note');
            n.addEventListener('input', function () { b.note = n.value; });
            box.appendChild(personRow(b, bans, drawBans, [checks(feats, b.features, function () {}, b.login || 'viewer'), n]));
        });
    }
    $('sms-trust-add').addEventListener('click', function () { trusted.push({ platform: 'twitch', login: '', commands: ['permit'], liveOnly: true }); drawTrusted(); });
    $('sms-ban-add').addEventListener('click', function () { bans.push({ platform: 'twitch', login: '', features: ['tts'], note: '' }); drawBans(); });

    function statusAll(text, kind) { form.querySelectorAll('[data-status]').forEach(function (n) { n.textContent = text; n.classList.toggle('is-ok', kind === 'ok'); n.classList.toggle('is-bad', kind === 'bad'); }); }
    form.addEventListener('submit', function (e) {
        e.preventDefault();
        statusAll('Saving…');
        S.call('PUT', '/stream/bot/api/moderation/settings', collect()).then(function (r) {
            if (!r.ok) { statusAll(S.errorOf(r, 'Not saved.'), 'bad'); return; }
            data.settings = r.data.settings;
            fill(r.data.settings);
            statusAll(r.data.message, 'ok');
            S.notice((r.data.warnings || []).join(' '));
        });
    });

    S.call('GET', '/stream/bot/api/moderation').then(function (r) {
        if (!r.ok) { S.state($('sms-empty'), 'Moderation settings could not be loaded.', S.errorOf(r, 'Try again in a minute.')); return; }
        data = r.data;
        $('sms-empty').hidden = true;
        form.hidden = false;
        fill(data.settings);
        var miss = Object.keys(data.abilities || {}).map(function (k) { return data.abilities[k]; }).filter(function (a) { return !a.ok; });
        if (miss.length) S.notice(miss[0].message + (miss.length > 1 ? ' (and ' + (miss.length - 1) + ' more; reconnecting Twitch on Connections covers them all)' : ''));
    });

    // ── shared ban list ──
    function loadShared() {
        S.call('GET', '/stream/bot/api/moderation/shared').then(function (r) {
            var box = $('sms-shared-rows');
            if (!r.ok) { S.state(box, S.errorOf(r, 'The shared ban list could not be loaded.')); return; }
            if (!r.data.ready) { S.state(box, 'The shared ban list starts after the next CertiFried update.'); return; }
            box.textContent = '';
            if (!r.data.platforms.length) { S.state(box, 'Link a Twitch or Kick channel on Connections to join.'); return; }
            r.data.platforms.forEach(function (p) {
                var m = p.member;
                var row = S.el('div', 'cf-row swb-stack');
                var head = S.el('div', 'cf-row-text');
                head.appendChild(S.el('p', 'cf-row-label', PLATFORMS[p.platform] + ' · ' + (p.login || '')));
                head.appendChild(S.el('p', 'cf-row-desc', (r.data.listed || 0) + ' viewers are on the shared list right now.'));
                row.appendChild(head);
                var ctl = S.el('div', 'cf-row-control sw-inline-tools');
                var share = S.el('label'); var sc = S.el('input'); sc.type = 'checkbox'; sc.checked = !!m.share; share.appendChild(sc); share.appendChild(document.createTextNode(' Share my bans'));
                var apply = S.el('select'); apply.setAttribute('aria-label', 'When a listed viewer chats here');
                [['off', 'Do nothing here'], ['review', 'Show them to me to review'], ['auto', 'Ban them automatically']].forEach(function (o) { var x = S.el('option', null, o[1]); x.value = o[0]; apply.appendChild(x); });
                apply.value = m.apply || 'off';
                var consent = S.el('label'); var cc = S.el('input'); cc.type = 'checkbox'; cc.checked = !!m.autoConsentAt;
                consent.appendChild(cc); consent.appendChild(document.createTextNode(' I agree that CertiFried bans listed viewers in this channel without asking me'));
                consent.hidden = apply.value !== 'auto';
                apply.addEventListener('change', function () { consent.hidden = apply.value !== 'auto'; });
                var save = S.el('button', 'btn btn-primary btn-sm', 'Save'); save.type = 'button';
                var st = S.el('span', 'cf-status-line'); st.setAttribute('role', 'status');
                save.addEventListener('click', function () {
                    st.textContent = 'Saving…';
                    S.call('PUT', '/stream/bot/api/moderation/shared/' + p.platform, { share: sc.checked, apply: apply.value, autoConsent: cc.checked }).then(function (x) {
                        st.textContent = x.ok ? x.data.message : S.errorOf(x, 'Not saved.');
                        if (x.ok) loadShared();
                    });
                });
                [share, apply, consent, save, st].forEach(function (n) { ctl.appendChild(n); });
                row.appendChild(ctl);
                box.appendChild(row);
            });
            var mine = $('sms-shared-mine');
            mine.textContent = '';
            if ((r.data.mine || []).length) {
                var t = S.el('div', 'cf-row'); var tt = S.el('div', 'cf-row-text');
                tt.appendChild(S.el('p', 'cf-row-label', 'You shared ' + r.data.mine.length + ' ' + (r.data.mine.length === 1 ? 'ban' : 'bans')));
                tt.appendChild(S.el('p', 'cf-row-desc', 'Unbanning someone on Twitch or Kick takes them off the list too.'));
                t.appendChild(tt); mine.appendChild(t);
                r.data.mine.slice(0, 50).forEach(function (e) {
                    var x = S.el('div', 'cf-row');
                    var xt = S.el('div', 'cf-row-text'); xt.appendChild(S.el('p', 'cf-row-label', e.login + ' · ' + PLATFORMS[e.platform])); if (e.reason) xt.appendChild(S.el('p', 'cf-row-desc', e.reason));
                    x.appendChild(xt);
                    var c = S.el('div', 'cf-row-control'); var b = S.el('button', 'btn btn-secondary btn-sm', 'Take off the list'); b.type = 'button';
                    b.addEventListener('click', function () { S.call('DELETE', '/stream/bot/api/moderation/shared/' + e.platform + '/' + encodeURIComponent(e.userId)).then(function (y) { S.notice(y.ok ? y.data.message : S.errorOf(y, 'Not removed.')); loadShared(); }); });
                    c.appendChild(b); x.appendChild(c); mine.appendChild(x);
                });
            }
        });
    }
    $('sms-sh-add').addEventListener('click', function () {
        S.call('POST', '/stream/bot/api/moderation/shared/add', { platform: $('sms-sh-plat').value, login: $('sms-sh-login').value, reason: $('sms-sh-reason').value }).then(function (r) {
            S.notice(r.ok ? r.data.message : S.errorOf(r, 'Not added.'));
            if (r.ok) { $('sms-sh-login').value = ''; $('sms-sh-reason').value = ''; loadShared(); }
        });
    });
    loadShared();
})();
