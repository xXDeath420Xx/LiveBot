/*
 * Studio Web, Commands (views/studio-web-commands.ejs; wave A): the ready-made commands per channel, the public channel page,
 * your own bot account and the auto shoutout list, through /stream/bot/api/basics/* (dashboard/routes/studio-web-basics.js).
 * Server text is only ever written with textContent.
 */
(function () {
    'use strict';
    var S = window.SW;
    if (!S || !document.getElementById('swc-defaults')) return;
    var data = null;
    var current = null;
    var VALUES = {
        uptime: '{{uptime}}', game: '{{game}}', title: '{{title}}', followage: '{{target}} {{followage}}', accountage: '{{target}} {{accountage}}', lurk: '', commands: '{{list}} {{page_url}}',
    };

    function grantLine(g, what) {
        if (!g || g.ok) return null;
        return what + ': ' + (g.message || 'your Twitch grant does not allow it.');
    }
    function showGrant(id, lines, href) {
        var box = document.getElementById(id);
        var text = document.getElementById(id + '-text');
        lines = lines.filter(Boolean);
        box.hidden = !lines.length;
        text.textContent = '';
        lines.forEach(function (l) { text.appendChild(S.el('p', null, l)); });
        if (lines.length) {
            var a = S.el('a', null, 'Open Connections to reconnect Twitch');
            a.href = href || '/stream/bot/connections';
            var p = S.el('p'); p.appendChild(a); text.appendChild(p);
        }
    }

    function cmdRow(c, ch) {
        var r = S.el('div', 'cf-row swb-cmd');
        var head = S.el('div', 'cf-row-text');
        var lab = S.el('label', 'cf-row-label', ch.prefix + c.key);
        lab.setAttribute('for', 'swc-on-' + c.key);
        head.appendChild(lab);
        head.appendChild(S.el('p', 'cf-row-desc', c.description + (c.platforms.indexOf(ch.platform) < 0 ? ' Kick does not share this, so it says so in chat.' : '')));
        r.appendChild(head);
        var ctl = S.el('div', 'cf-row-control');
        var on = S.el('input', 'cf-switch'); on.type = 'checkbox'; on.setAttribute('role', 'switch'); on.id = 'swc-on-' + c.key; on.checked = !!c.enabled;
        ctl.appendChild(on);
        r.appendChild(ctl);

        var fields = S.el('div', 'sb-fields swb-cmd-fields');
        var mk = function (label, control, wide) {
            var f = S.el('div', 'sb-field' + (wide ? ' is-wide' : ''));
            control.id = 'swc-' + c.key + '-' + control.getAttribute('data-k');
            var l = S.el('label', null, label); l.setAttribute('for', control.id);
            f.appendChild(l); f.appendChild(control); return f;
        };
        var name = S.el('input'); name.type = 'text'; name.maxLength = 50; name.setAttribute('data-k', 'name'); name.value = c.name === c.key ? '' : c.name; name.placeholder = c.key; name.spellcheck = false;
        var aliases = S.el('input'); aliases.type = 'text'; aliases.maxLength = 200; aliases.setAttribute('data-k', 'aliases'); aliases.value = (c.aliases || []).join(' '); aliases.spellcheck = false;
        var cd = S.el('input'); cd.type = 'number'; cd.min = 0; cd.max = 3600; cd.setAttribute('data-k', 'cooldown'); cd.value = c.cooldown;
        var mod = S.el('select'); mod.setAttribute('data-k', 'mod');
        [['no', 'Everyone'], ['yes', 'Moderators only']].forEach(function (o) { var x = S.el('option', null, o[1]); x.value = o[0]; mod.appendChild(x); });
        mod.value = c.modOnly ? 'yes' : 'no';
        var reply = S.el('textarea'); reply.rows = 2; reply.maxLength = 500; reply.setAttribute('data-k', 'reply'); reply.value = c.response || ''; reply.placeholder = c.defaultReply;
        fields.appendChild(mk('New name (empty keeps ' + ch.prefix + c.key + ')', name));
        fields.appendChild(mk('Other names, separated by spaces', aliases));
        fields.appendChild(mk('Cooldown per viewer (seconds)', cd));
        fields.appendChild(mk('Who can use it', mod));
        fields.appendChild(mk('Reply (empty uses the one shown)' + (VALUES[c.key] ? '. Values: ' + VALUES[c.key] : ''), reply, true));
        var foot = S.el('div', 'swb-cmd-foot');
        var st = S.el('span', 'cf-status-line'); st.id = 'swc-st-' + c.key; st.setAttribute('role', 'status');
        var save = S.el('button', 'btn btn-secondary btn-sm', 'Save'); save.type = 'button';
        foot.appendChild(st); foot.appendChild(save);
        var more = S.el('div', 'swb-cmd-more'); more.appendChild(fields); more.appendChild(foot);
        r.appendChild(more);

        function put() {
            S.status(st.id, 'Saving…');
            S.call('PUT', '/stream/bot/api/basics/commands/' + ch.platform + '/' + ch.channelId + '/' + c.key, {
                enabled: on.checked, name: name.value.trim(), aliases: aliases.value.split(/[\s,]+/).filter(Boolean), response: reply.value,
                cooldown: cd.value, modOnly: mod.value === 'yes',
            }).then(function (res) {
                if (!res.ok) { S.status(st.id, S.errorOf(res, 'Not saved.'), 'bad'); return; }
                ch.commandsOn = res.data.commandsOn;
                S.status(st.id, res.data.message || 'Saved.', 'ok');
                starterButton(ch);
            });
        }
        save.addEventListener('click', put);
        on.addEventListener('change', put);
        return r;
    }

    function starterButton(ch) {
        var b = document.getElementById('swc-starter');
        var allOn = ch.defaults.every(function (d) { return d.enabled || d.platforms.indexOf(ch.platform) < 0; });
        b.hidden = allOn && ch.commandsOn;
    }

    function drawChannel() {
        var box = document.getElementById('swc-defaults');
        box.textContent = '';
        var ch = data.channels.find(function (c) { return c.platform + ':' + c.channelId === current; });
        if (!ch) { S.state(box, 'No channel here yet.', 'Link your Twitch or Kick channel on Connections, and add CertiFried\'s chat bot to it.'); document.getElementById('swc-starter').hidden = true; return; }
        if (!ch.commandsOn) {
            var n = S.el('p', 'swb-note', 'Chat commands are switched off for this channel, so none of these answer yet. "Add the starter set" switches them on with all of these.');
            box.appendChild(n);
        }
        ch.defaults.forEach(function (c) { box.appendChild(cmdRow(c, ch)); });
        starterButton(ch);
        loadRewards(ch);
        showGrant('swc-grant', ch.platform === 'twitch' ? [grantLine(data.followGrant, '!followage'), grantLine(data.titleGrant, 'Changing the title or category with !title and !game')] : [], (data.followGrant || {}).reconnectHref);
    }

    // ── reward commands (Twitch) ──
    var rwChannel = null;
    function rwUrl(ch, rewardId) {
        return '/stream/bot/api/basics/reward-commands/' + ch.platform + '/' + ch.channelId + (rewardId ? '/' + encodeURIComponent(rewardId) : '');
    }
    function rwStatusText(e, prefix) {
        if (e.status === 'ok') return 'Answers to ' + prefix + e.name + '.';
        if (e.status === 'off') return 'Off for this reward.';
        if (e.status === 'empty') return 'Its name has no letters or digits, so it has no command yet. Type a name to make one.';
        if (e.status === 'taken') return prefix + e.name + ' is taken by ' + (e.takenBy || 'another command') + '. Type another name.';
        return '';
    }
    function rwRow(e, ch, v) {
        var r = S.el('div', 'cf-row swb-cmd');
        var head = S.el('div', 'cf-row-text');
        head.appendChild(S.el('p', 'cf-row-label', e.title || e.id));
        var desc = S.el('p', 'cf-row-desc', rwStatusText(e, v.prefix));
        head.appendChild(desc);
        r.appendChild(head);
        var ctl = S.el('div', 'cf-row-control');
        var name = S.el('input'); name.type = 'text'; name.maxLength = 25; name.spellcheck = false; name.autocomplete = 'off';
        name.value = e.custom ? e.name : ''; name.placeholder = e.derived || 'name'; name.id = 'swc-rw-name-' + e.id;
        name.setAttribute('aria-label', 'Command name for ' + (e.title || 'this reward') + ' (empty uses ' + (e.derived ? v.prefix + e.derived : 'none') + ')');
        var on = S.el('input', 'cf-switch'); on.type = 'checkbox'; on.setAttribute('role', 'switch'); on.checked = !!e.enabled; on.id = 'swc-rw-en-' + e.id;
        on.setAttribute('aria-label', 'Command for ' + (e.title || 'this reward') + ' on');
        var save = S.el('button', 'btn btn-secondary btn-sm', 'Save'); save.type = 'button';
        ctl.appendChild(name); ctl.appendChild(on); ctl.appendChild(save);
        r.appendChild(ctl);
        function put() {
            S.status('swc-rw-status', 'Saving…');
            S.call('PUT', rwUrl(ch, e.id), { enabled: on.checked, name: name.value.trim() }).then(function (res) {
                if (!res.ok) { S.status('swc-rw-status', S.errorOf(res, 'Not saved.'), 'bad'); return; }
                S.status('swc-rw-status', res.data.message || 'Saved.', 'ok');
                drawRewards(ch, res.data);
            });
        }
        save.addEventListener('click', put);
        on.addEventListener('change', put);
        return r;
    }
    function drawRewards(ch, v) {
        if (rwChannel !== ch.platform + ':' + ch.channelId) return;   // the channel changed meanwhile
        var list = document.getElementById('swc-rw-list');
        var note = document.getElementById('swc-rw-note');
        list.textContent = '';
        document.getElementById('swc-rw-on').checked = !!v.on;
        var lines = [];
        if (v.on && !v.commandsOn) lines.push('Chat commands are switched off for this channel, so these stay quiet until you switch them on ("Add the starter set" above does it).');
        if (v.notice) lines.push(v.notice);
        if (v.source === 'saved') lines.push('This list is from the rewards CertiFried has seen so far, so some may be missing.');
        note.textContent = lines.join(' ');
        note.hidden = !lines.length;
        if (!v.rewards.length) { S.state(list, 'No channel point rewards found.', 'Make one in your Twitch creator dashboard, then reload this page.'); return; }
        v.rewards.forEach(function (e) { list.appendChild(rwRow(e, ch, v)); });
    }
    function loadRewards(ch) {
        var sec = document.getElementById('swc-rw');
        rwChannel = ch.platform + ':' + ch.channelId;
        sec.hidden = ch.platform !== 'twitch';
        if (sec.hidden) return;
        var list = document.getElementById('swc-rw-list');
        S.state(list, 'Loading your rewards…');
        S.call('GET', rwUrl(ch)).then(function (r) {
            if (!r.ok) { S.state(list, 'Your rewards could not be loaded.', S.errorOf(r, 'Try again in a minute.')); return; }
            drawRewards(ch, r.data);
        });
    }
    document.getElementById('swc-rw-on').addEventListener('change', function (ev) {
        var ch = data && data.channels.find(function (c) { return c.platform + ':' + c.channelId === current; });
        if (!ch) return;
        S.status('swc-rw-status', 'Saving…');
        S.call('PUT', rwUrl(ch), { on: ev.target.checked }).then(function (r) {
            if (!r.ok) { ev.target.checked = !ev.target.checked; S.status('swc-rw-status', S.errorOf(r, 'Not saved.'), 'bad'); return; }
            S.status('swc-rw-status', r.data.message || 'Saved.', 'ok');
            drawRewards(ch, r.data);
        });
    });

    function fillPage(pp) {
        document.getElementById('swc-public').checked = !!pp.public;
        document.getElementById('swc-about').value = pp.about || '';
        document.getElementById('swc-sched').checked = pp.showSchedule !== false;
        document.getElementById('swc-tips').checked = pp.showTips !== false;
        document.getElementById('swc-points').checked = pp.showPoints !== false;
        document.getElementById('swc-hidden').value = (pp.hidden || []).join(' ');
        document.getElementById('swc-url-row').hidden = !pp.url;
        document.getElementById('swc-url').value = pp.url || '';
    }
    function savePage(newKey) {
        S.status('swc-page-status', 'Saving…');
        S.call('PUT', '/stream/bot/api/basics/public-page', {
            public: document.getElementById('swc-public').checked, about: document.getElementById('swc-about').value,
            showSchedule: document.getElementById('swc-sched').checked, showTips: document.getElementById('swc-tips').checked,
            showPoints: document.getElementById('swc-points').checked, hidden: document.getElementById('swc-hidden').value, newKey: !!newKey,
        }).then(function (r) {
            if (!r.ok) { S.status('swc-page-status', S.errorOf(r, 'Not saved.'), 'bad'); return; }
            fillPage(r.data.publicPage);
            S.status('swc-page-status', r.data.message || 'Saved.', 'ok');
        });
    }

    function load() {
        S.call('GET', '/stream/bot/api/basics/commands').then(function (r) {
            if (!r.ok) { S.state(document.getElementById('swc-defaults'), 'The commands could not be loaded.', S.errorOf(r, 'Try again in a minute.')); return; }
            data = r.data;
            var sel = document.getElementById('swc-channel');
            sel.textContent = '';
            data.channels.forEach(function (c) { var o = S.el('option', null, c.name + (c.platform === 'kick' ? ' (Kick)' : ' (Twitch)')); o.value = c.platform + ':' + c.channelId; sel.appendChild(o); });
            document.getElementById('swc-pick').hidden = data.channels.length < 2;
            current = current || (data.channels[0] ? data.channels[0].platform + ':' + data.channels[0].channelId : null);
            sel.value = current || '';
            drawChannel();
            fillPage(data.publicPage || {});
        });
    }
    document.getElementById('swc-channel').addEventListener('change', function (e) { current = e.target.value; drawChannel(); });
    document.getElementById('swc-starter').addEventListener('click', function () {
        var ch = data && data.channels.find(function (c) { return c.platform + ':' + c.channelId === current; });
        if (!ch) return;
        S.notice('Adding…');
        S.call('POST', '/stream/bot/api/basics/commands/' + ch.platform + '/' + ch.channelId + '/starter').then(function (r) {
            if (!r.ok) { S.notice(S.errorOf(r, 'Not added.')); return; }
            ch.defaults = r.data.defaults; ch.commandsOn = r.data.commandsOn;
            S.notice(r.data.message);
            drawChannel();
        });
    });
    document.getElementById('swc-page-form').addEventListener('submit', function (e) { e.preventDefault(); savePage(false); });
    document.getElementById('swc-newkey').addEventListener('click', function () { savePage(true); });

    // ── own bot accounts ──
    var BOT_MSG = {
        twitch_bot: 'Your Twitch bot account is linked.', kick_bot: 'Your Kick bot account is linked.',
        twitch_self: 'Your channel\'s Twitch account is linked. Replies in your Twitch chat now come from you.',
        kick_bot_is_channel: 'That was your channel\'s own Kick account. Linking your own Kick account is coming later; on Twitch you can link your own account. To use a bot on Kick, sign in as a second Kick account.',
        twitch_bot_declined: 'The Twitch sign-in was cancelled.', kick_bot_declined: 'The Kick sign-in was cancelled.',
        twitch_bot_failed: 'Twitch did not finish the sign-in. Try again.', kick_bot_failed: 'Kick did not finish the sign-in. Try again.',
        kick_not_configured: 'Kick sign-in is not set up on this server.', twitch_scopes: 'Twitch handed back permissions CertiFried never asks for, so nothing was saved.',
    };
    var qs = new URLSearchParams(location.search);
    var flash = BOT_MSG[qs.get('ok')] || BOT_MSG[qs.get('error')];
    if (flash) S.notice(flash);

    function botRow(platform, b, signIn) {
        var r = S.el('div', 'cf-row');
        var t = S.el('div', 'cf-row-text');
        t.appendChild(S.el('p', 'cf-row-label', platform === 'twitch' ? 'Twitch' : 'Kick'));
        var desc;
        if (!b) desc = 'Not linked: CertiFried\'s bot posts in your chat.';
        else if (b.status === 'needs_reauth') desc = 'Linked as ' + b.login + ', but it stopped working: ' + (b.error || 'sign in again') + '. CertiFried\'s bot posts until you link it again.';
        else if (b.refused === 'kick_bot_is_channel') desc = 'This is your Kick channel\'s own account; linking it is coming later. Remove it and link a separate bot account. Until then CertiFried\'s bot posts in your Kick chat.';
        else if (b.shared) desc = 'Linked as ' + b.login + ', your channel\'s own account. Another CertiFried channel also uses this account as its bot, so CertiFried ignores everything it types, including your own commands. Link a separate bot account instead, or ask the other channel to remove it.';
        else {
            desc = b.self ? 'Posting as you (' + b.login + ') in your own chat, with no bot badge' : 'Posting as ' + b.login;
            if (b.self && b.otherChannels && b.otherChannels.length) desc += '. In ' + b.otherChannels.join(', ') + ' it posts as ' + b.login + ', not as that channel';
            desc += b.error ? '. The last message went out as CertiFried\'s bot instead: ' + b.error : '.';
        }
        t.appendChild(S.el('p', 'cf-row-desc', desc));
        r.appendChild(t);
        var c = S.el('div', 'cf-row-control');
        if (signIn) { var a = S.el('a', 'btn btn-secondary btn-sm', b ? 'Link again' : 'Link a bot account'); a.href = signIn; c.appendChild(a); }
        else c.appendChild(S.el('span', 'cf-row-desc', 'Not available on this server.'));
        if (b) {
            var rm = S.el('button', 'btn btn-secondary btn-sm', 'Remove'); rm.type = 'button';
            rm.addEventListener('click', function () {
                S.call('POST', '/stream/bot/api/basics/bots/' + platform + '/unlink').then(function (res) { S.notice(res.ok ? res.data.message : S.errorOf(res, 'Not removed.')); if (res.ok) drawBots(res.data, lastBots.signIn, lastBots.channelBotGrant); });
            });
            c.appendChild(rm);
        }
        r.appendChild(c);
        return r;
    }
    var lastBots = {};
    function drawBots(v, signIn, grant) {
        var box = document.getElementById('swc-bots');
        box.textContent = '';
        if (v.unavailable) { S.state(box, 'Own bot accounts start after the next CertiFried update.'); return; }
        box.appendChild(botRow('twitch', v.twitch, signIn.twitch));
        box.appendChild(botRow('kick', v.kick, signIn.kick));
        if (v.twitch && !v.twitch.self && grant && !grant.ok) box.appendChild(S.el('p', 'swb-note', 'Without the bot badge permission on your own Twitch grant, your bot account must be a moderator in your channel to post reliably. ' + (grant.message || '')));
    }
    S.call('GET', '/stream/bot/api/basics/bots').then(function (r) {
        if (!r.ok) { S.state(document.getElementById('swc-bots'), 'Your bot accounts could not be loaded.', S.errorOf(r, 'Try again in a minute.')); return; }
        lastBots = r.data;
        drawBots(r.data, r.data.signIn || {}, r.data.channelBotGrant);
    });

    // ── auto shoutouts ──
    var soList = document.getElementById('swc-so-list');
    var seq = 0;
    function soRow(x) {
        var n = ++seq;
        var r = S.el('div', 'cf-row swb-so');
        var fields = S.el('div', 'sb-fields');
        var mk = function (label, control, wide) {
            var f = S.el('div', 'sb-field' + (wide ? ' is-wide' : ''));
            control.id = 'swc-so-' + n + '-' + control.getAttribute('data-k');
            var l = S.el('label', null, label); l.setAttribute('for', control.id);
            f.appendChild(l); f.appendChild(control); return f;
        };
        var pf = S.el('select'); pf.setAttribute('data-k', 'platform');
        [['twitch', 'Twitch'], ['kick', 'Kick']].forEach(function (o) { var e = S.el('option', null, o[1]); e.value = o[0]; pf.appendChild(e); });
        pf.value = x.platform || 'twitch';
        var login = S.el('input'); login.type = 'text'; login.maxLength = 30; login.setAttribute('data-k', 'login'); login.value = x.login || ''; login.spellcheck = false;
        var msg = S.el('input'); msg.type = 'text'; msg.maxLength = 300; msg.setAttribute('data-k', 'message'); msg.value = x.message || ''; msg.placeholder = 'The chat line above';
        fields.appendChild(mk('Where', pf)); fields.appendChild(mk('Channel name', login)); fields.appendChild(mk('Their own line (optional)', msg, true));
        r.appendChild(fields);
        var c = S.el('div', 'cf-row-control');
        var rm = S.el('button', 'btn btn-secondary btn-sm', 'Remove'); rm.type = 'button';
        rm.addEventListener('click', function () { r.parentNode.removeChild(r); });
        c.appendChild(rm); r.appendChild(c);
        return r;
    }
    function fillSo(d) {
        document.getElementById('swc-so-on').checked = !!d.enabled;
        document.getElementById('swc-so-chat').checked = d.onChat !== false;
        document.getElementById('swc-so-raid').checked = d.onRaid !== false;
        document.getElementById('swc-so-native').checked = d.native !== false;
        document.getElementById('swc-so-msg').value = d.message || '';
        soList.textContent = '';
        (d.list || []).forEach(function (x) { soList.appendChild(soRow(x)); });
    }
    S.call('GET', '/stream/bot/api/basics/shoutouts').then(function (r) {
        if (!r.ok) { S.status('swc-so-status', S.errorOf(r, 'The list could not be loaded.'), 'bad'); return; }
        fillSo(r.data);
        showGrant('swc-so-grant', [grantLine(r.data.nativeGrant, 'The Twitch shoutout card')], (r.data.nativeGrant || {}).reconnectHref);
    });
    document.getElementById('swc-so-add').addEventListener('click', function () { var r = soRow({}); soList.appendChild(r); r.querySelector('[data-k="login"]').focus(); });
    document.getElementById('swc-so-form').addEventListener('submit', function (e) {
        e.preventDefault();
        var list = [];
        soList.querySelectorAll('.swb-so').forEach(function (r) {
            list.push({ platform: r.querySelector('[data-k="platform"]').value, login: r.querySelector('[data-k="login"]').value, message: r.querySelector('[data-k="message"]').value });
        });
        S.status('swc-so-status', 'Saving…');
        S.call('PUT', '/stream/bot/api/basics/shoutouts', {
            enabled: document.getElementById('swc-so-on').checked, onChat: document.getElementById('swc-so-chat').checked, onRaid: document.getElementById('swc-so-raid').checked,
            native: document.getElementById('swc-so-native').checked, message: document.getElementById('swc-so-msg').value, list: list,
        }).then(function (r) {
            if (!r.ok) { S.status('swc-so-status', S.errorOf(r, 'Not saved.'), 'bad'); return; }
            fillSo(r.data);
            S.status('swc-so-status', 'Saved.', 'ok');
        });
    });

    load();
})();
