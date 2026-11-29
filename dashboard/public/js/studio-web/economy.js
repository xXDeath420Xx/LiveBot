/*
 * Studio Web, Points games and economy (views/studio-web-economy.ejs; Wave G): reads GET /stream/bot/api/economy, draws each
 * game's card from the field list the server sends, and saves through the /stream/bot/api/economy* routes
 * (dashboard/routes/studio-web-economy.js). Server text only via textContent. "Right now" refreshes every 10 s.
 */
(function () {
    'use strict';
    var S = window.SW;
    var form = document.getElementById('eco-form');
    if (!form || !S) return;
    var data = null;
    var $ = function (id) { return document.getElementById(id); };
    var opt = function (value, label) { var o = S.el('option', null, label); o.value = value; return o; };
    var REWARD = { badge: 'A badge', item: 'A store item (into the inventory)', points: 'Bonus points' };
    var BASIS = { watch: 'Hours watched', points: 'Points', grant: 'Given by hand only' };
    var DELIVERY = { now: 'At once (runs its automation)', inventory: 'Into the inventory (!use later)', manual: 'By hand (waits for you)' };

    function field(labelText, input) { var l = S.el('label', 'eco-field'); l.appendChild(S.el('span', null, labelText)); l.appendChild(input); return l; }
    function num(value, min, max, step) { var i = document.createElement('input'); i.type = 'number'; i.min = min; i.max = max; i.step = step || 1; i.value = value; return i; }
    function sw(checked, label) { var i = document.createElement('input'); i.type = 'checkbox'; i.className = 'cf-switch'; i.setAttribute('role', 'switch'); i.checked = !!checked; i.setAttribute('aria-label', label); return i; }

    // ── games ──
    function drawGames() {
        var box = $('eco-games');
        box.textContent = '';
        data.specs.forEach(function (spec) {
            var g = data.settings.games[spec.key];
            var card = S.el('div', 'fx-card' + (g.enabled ? '' : ' eco-pill-off'));
            card.dataset.game = spec.key;
            var head = S.el('div', 'eco-game-head');
            head.appendChild(S.el('h3', null, spec.label));
            var on = sw(g.enabled, spec.label + ' on');
            on.dataset.f = 'enabled';
            on.addEventListener('change', function () { card.className = 'fx-card' + (on.checked ? '' : ' eco-pill-off'); });
            head.appendChild(on);
            card.appendChild(head);
            card.appendChild(S.el('p', 'eco-help', spec.help));
            card.appendChild(S.el('p', 'eco-help', 'Chat: ' + spec.word));
            spec.fields.forEach(function (f) {
                var i = num(g[f.name], f.min, f.max, f.step);
                i.dataset.f = f.name;
                card.appendChild(field(f.label + (f.unit ? ' (' + f.unit + ')' : ''), i));
            });
            var cd = num(g.cooldownSec, 0, 3600, 1);
            cd.dataset.f = 'cooldownSec';
            card.appendChild(field('Cooldown per viewer (s)', cd));
            if (spec.words) {
                var w = document.createElement('textarea');
                w.dataset.f = 'words';
                w.value = (g.words || []).join('\n');
                card.appendChild(field('Words, one per line (3 to 24 letters)', w));
            }
            if (spec.questions) {
                var q = document.createElement('textarea');
                q.dataset.f = 'questions';
                q.value = (g.questions || []).map(function (x) { return x.q + ' | ' + x.a.join(' | '); }).join('\n');
                card.appendChild(field('Questions: Question | answer | other answer', q));
            }
            if (spec.key === 'fish' && data.fish) card.appendChild(S.el('p', 'eco-help', 'Odds: ' + data.fish.tiers.map(function (t) { return t.tier + ' ' + t.chance + '%'; }).join(', ') + '. Average return ' + Math.round(data.fish.expectedReturn * 100) + ' of every 100 points of bait.'));
            box.appendChild(card);
        });
    }
    function readGames() {
        var out = {};
        Array.prototype.forEach.call(document.querySelectorAll('#eco-games [data-game]'), function (card) {
            var g = {};
            Array.prototype.forEach.call(card.querySelectorAll('[data-f]'), function (i) {
                var f = i.dataset.f;
                if (f === 'enabled') g.enabled = i.checked;
                else if (f === 'words') g.words = i.value;
                else if (f === 'questions') g.questions = i.value;
                else g[f] = i.value === '' ? '' : Number(i.value);
            });
            out[card.dataset.game] = g;
        });
        return out;
    }

    // ── tiers and pass tiers: editable rows ──
    function tierRow(t) {
        var row = S.el('div', 'cf-row eco-list-row');
        row.dataset.tier = '1';
        var c = S.el('div', 'cf-row-control');
        var name = document.createElement('input'); name.maxLength = 30; name.value = t.name || ''; name.placeholder = 'Gold'; name.setAttribute('aria-label', 'Tier name'); name.dataset.f = 'name';
        var basis = document.createElement('select'); basis.dataset.f = 'basis'; basis.setAttribute('aria-label', 'How it is reached');
        data.tierBases.forEach(function (b) { basis.appendChild(opt(b, BASIS[b] || b)); });
        basis.value = t.basis || 'watch';
        var min = num(t.min || 0, 0, 1000000000, 1); min.dataset.f = 'min'; min.setAttribute('aria-label', 'Hours or points to reach it');
        var mult = num(t.multiplier || 1, 1, 5, 0.1); mult.dataset.f = 'multiplier'; mult.setAttribute('aria-label', 'Earn multiplier');
        var key = document.createElement('input'); key.type = 'hidden'; key.value = t.key || ''; key.dataset.f = 'key';
        var del = S.el('button', 'btn btn-secondary btn-sm', 'Remove'); del.type = 'button'; del.addEventListener('click', function () { row.remove(); });
        [name, basis, field('reach at', min), field('× points', mult), key, del].forEach(function (n) { c.appendChild(n); });
        var sync = function () { min.disabled = basis.value === 'grant'; };
        basis.addEventListener('change', sync); sync();
        row.appendChild(c);
        return row;
    }
    function passRow(t) {
        var row = S.el('div', 'cf-row eco-list-row');
        row.dataset.pass = '1';
        var c = S.el('div', 'cf-row-control');
        var name = document.createElement('input'); name.maxLength = 40; name.value = t.name || ''; name.placeholder = 'Tier 1'; name.setAttribute('aria-label', 'Pass tier name'); name.dataset.f = 'name';
        var xp = num(t.xp || 100, 1, 100000000, 1); xp.dataset.f = 'xp'; xp.setAttribute('aria-label', 'XP to reach it');
        var kind = document.createElement('select'); kind.dataset.f = 'kind'; kind.setAttribute('aria-label', 'Reward');
        data.rewardKinds.forEach(function (k) { kind.appendChild(opt(k, REWARD[k] || k)); });
        var r = t.reward || { kind: 'badge' };
        kind.value = r.kind;
        var badge = document.createElement('input'); badge.maxLength = 30; badge.value = r.badge || ''; badge.placeholder = 'Badge text'; badge.dataset.f = 'badge'; badge.setAttribute('aria-label', 'Badge text');
        var item = document.createElement('select'); item.dataset.f = 'itemId'; item.setAttribute('aria-label', 'Store item');
        (data.items || []).forEach(function (i) { item.appendChild(opt(String(i.id), i.name)); });
        if (r.itemId) item.value = String(r.itemId);
        var amount = num(r.amount || 100, 1, 1000000, 1); amount.dataset.f = 'amount'; amount.setAttribute('aria-label', 'Bonus points');
        var del = S.el('button', 'btn btn-secondary btn-sm', 'Remove'); del.type = 'button'; del.addEventListener('click', function () { row.remove(); });
        var sync = function () { badge.hidden = kind.value !== 'badge'; item.hidden = kind.value !== 'item'; amount.hidden = kind.value !== 'points'; };
        kind.addEventListener('change', sync); sync();
        [name, field('XP', xp), kind, badge, item, amount, del].forEach(function (n) { c.appendChild(n); });
        row.appendChild(c);
        return row;
    }
    function readRows(sel, fn) { return Array.prototype.map.call(document.querySelectorAll(sel), fn); }
    function val(row, f) { var n = row.querySelector('[data-f="' + f + '"]'); return n ? n.value : ''; }

    // ── settings in and out ──
    function fill() {
        var s = data.settings;
        drawGames();
        $('eco-drops-on').checked = s.drops.enabled;
        $('eco-drops-amount').value = s.drops.amount;
        $('eco-drops-claimers').value = s.drops.claimers;
        $('eco-drops-claim').value = s.drops.claimSec;
        $('eco-drops-min').value = s.drops.minMinutes;
        $('eco-drops-max').value = s.drops.maxMinutes;
        $('eco-drops-words').value = s.drops.words.join('\n');
        $('eco-tiers').textContent = '';
        s.tiers.forEach(function (t) { $('eco-tiers').appendChild(tierRow(t)); });
        if (!s.tiers.length) $('eco-tiers').appendChild(S.el('p', 'eco-pad eco-help', 'No tiers yet.'));
        $('eco-pass-on').checked = s.pass.enabled;
        $('eco-pass-name').value = s.pass.name;
        $('eco-pass-days').value = s.pass.seasonDays;
        $('eco-pass-min').value = s.pass.xpPerMinute;
        $('eco-pass-msg').value = s.pass.xpPerMessage;
        $('eco-pass-tiers').textContent = '';
        s.pass.tiers.forEach(function (t) { $('eco-pass-tiers').appendChild(passRow(t)); });
        $('eco-trade-on').checked = s.trade.enabled;
        $('eco-link-on').checked = s.link.enabled;
        $('eco-reset-mode').value = s.reset.mode;
        $('eco-reset-keep').value = s.reset.keepPercent;
        var gt = $('eco-grant-tier');
        gt.textContent = '';
        s.tiers.forEach(function (t) { gt.appendChild(opt(t.key, t.name)); });
    }
    function collect() {
        return {
            games: readGames(),
            drops: { enabled: $('eco-drops-on').checked, amount: $('eco-drops-amount').value, claimers: $('eco-drops-claimers').value, claimSec: $('eco-drops-claim').value,
                minMinutes: $('eco-drops-min').value, maxMinutes: $('eco-drops-max').value, words: $('eco-drops-words').value },
            tiers: readRows('#eco-tiers [data-tier]', function (r) { return { key: val(r, 'key'), name: val(r, 'name'), basis: val(r, 'basis'), min: val(r, 'min'), multiplier: val(r, 'multiplier') }; }),
            pass: { enabled: $('eco-pass-on').checked, name: $('eco-pass-name').value, seasonDays: $('eco-pass-days').value, xpPerMinute: $('eco-pass-min').value, xpPerMessage: $('eco-pass-msg').value,
                tiers: readRows('#eco-pass-tiers [data-pass]', function (r) {
                    var k = val(r, 'kind');
                    return { name: val(r, 'name'), xp: val(r, 'xp'), reward: k === 'item' ? { kind: k, itemId: val(r, 'itemId') } : k === 'points' ? { kind: k, amount: val(r, 'amount') } : { kind: 'badge', badge: val(r, 'badge') } };
                }) },
            trade: { enabled: $('eco-trade-on').checked },
            link: { enabled: $('eco-link-on').checked },
            reset: { mode: $('eco-reset-mode').value, keepPercent: $('eco-reset-keep').value },
        };
    }

    // ── right now, store items, deliveries, grants ──
    function line(label, value, actions) {
        var row = S.el('div', 'cf-row eco-list-row');
        var t = S.el('div', 'cf-row-text');
        t.appendChild(S.el('p', 'cf-row-label', label));
        if (value) t.appendChild(S.el('p', 'cf-row-desc', value));
        row.appendChild(t);
        if (actions && actions.length) { var c = S.el('div', 'cf-row-control'); actions.forEach(function (a) { c.appendChild(a); }); row.appendChild(c); }
        return row;
    }
    function button(label, cls, fn) { var b = S.el('button', 'btn btn-sm ' + (cls || 'btn-secondary'), label); b.type = 'button'; b.addEventListener('click', fn); return b; }
    function act(method, url, body, statusId, then) {
        S.status(statusId, 'Working…');
        return S.call(method, url, body).then(function (r) {
            S.status(statusId, r.ok ? (r.data.message || 'Done.') : S.errorOf(r, 'That did not work.'), r.ok ? 'ok' : 'bad');
            if (r.ok && then) then(r);
            if (r.ok) load('lists');
            return r;
        });
    }
    function drawNow() {
        var st = data.status;
        var box = $('eco-now');
        box.textContent = '';
        var cur = data.currency;
        $('eco-migrate').hidden = !!st.tablesReady;
        $('eco-now-desc').textContent = (st.held.count ? S.num(st.held.points) + ' ' + cur + ' held for ' + st.held.count + ' open bet' + (st.held.count === 1 ? '' : 's') + '. ' : 'No points are held for bets right now. ') +
            'Lock box jackpot: ' + S.num(st.lockbox.jackpot) + ' ' + cur + '.' + (st.lastResetAt ? ' Last reset ' + S.when(st.lastResetAt) + '.' : '');
        if (st.drops.open) box.appendChild(line('A drop is waiting', S.num(st.drops.open.amount) + ' ' + cur + ' for typing ' + st.drops.open.word + ' (' + st.drops.open.claimed + ' of ' + st.drops.open.claimers + ' claimed)'));
        else if (st.drops.next && data.settings.drops.enabled) box.appendChild(line('Next drop', 'Around ' + new Date(st.drops.next).toLocaleTimeString() + ', if you are live'));
        st.games.rounds.forEach(function (r) { box.appendChild(line(r.label, r.players + ' in, ' + S.num(r.stake) + ' ' + cur + ' each; ends ' + new Date(r.endsAt).toLocaleTimeString())); });
        st.games.words.forEach(function (w) { box.appendChild(line(w.label, 'Running in chat')); });
        var p = st.games.pool;
        if (p) {
            var acts = [];
            if (p.open) acts.push(button('Close betting', null, function () { act('POST', '/stream/bot/api/economy/pool/close', {}, 'eco-now-status'); }));
            p.options.forEach(function (o) { acts.push(button(o.n + ' won', null, function () { act('POST', '/stream/bot/api/economy/pool/settle', { option: o.n }, 'eco-now-status'); })); });
            acts.push(button('Cancel and give back', null, function () { act('POST', '/stream/bot/api/economy/pool/cancel', {}, 'eco-now-status'); }));
            box.appendChild(line('Bet pool: ' + p.question, p.options.map(function (o) { return o.n + ') ' + o.text + ': ' + o.bets + ' bet' + (o.bets === 1 ? '' : 's') + ', ' + S.num(o.points); }).join(' · ') + (p.open ? '' : ' · betting closed'), acts));
        } else if (data.settings.games.pool.enabled) {
            var q = document.createElement('input'); q.maxLength = 400; q.placeholder = 'Will we win? | yes | no'; q.setAttribute('aria-label', 'Question and answers');
            box.appendChild(line('Open a bet pool', 'The question, then 2 to 6 answers, separated by |. It is posted in your Twitch and Kick chat.',
                [q, button('Open', 'btn-primary', function () { act('POST', '/stream/bot/api/economy/pool/open', { text: q.value }, 'eco-now-status'); })]));
        }
        if (!box.children.length) box.appendChild(S.el('p', 'eco-pad eco-help', 'No game is running.'));
        var se = st.season;
        $('eco-season').textContent = data.settings.pass.enabled && se && se.key ? 'This season ends ' + new Date(se.endsAt).toLocaleDateString() + '.' : '';
        var top = $('eco-pass-top');
        top.textContent = '';
        (data.passTop || []).forEach(function (t) { top.appendChild(S.el('li', null, t.name + ': ' + S.num(t.xp) + ' XP')); });
        if (!(data.passTop || []).length) top.appendChild(S.el('li', 'sw-muted', 'Nobody yet.'));
    }
    function drawItems() {
        var box = $('eco-items');
        box.textContent = '';
        if (!data.items.length) { box.appendChild(S.el('p', 'eco-pad eco-help', data.status.tablesReady ? 'Your store has no items yet.' : 'Available after the next CertiFried update.')); return; }
        data.items.forEach(function (it) {
            var sel = document.createElement('select'); sel.setAttribute('aria-label', 'Delivery of ' + it.name);
            data.delivery.forEach(function (d) { sel.appendChild(opt(d, DELIVERY[d] || d)); });
            sel.value = it.delivery;
            var to = num(it.restockTo == null ? '' : it.restockTo, 1, 1000000, 1); to.setAttribute('aria-label', 'Refill to'); to.placeholder = 'refill to';
            var hrs = num(it.restockHours == null ? '' : it.restockHours, 1, 720, 1); hrs.setAttribute('aria-label', 'Every how many hours'); hrs.placeholder = 'every h';
            var save = button('Save', null, function () { act('PUT', '/stream/bot/api/economy/items/' + it.id, { delivery: sel.value, restockTo: to.value, restockHours: hrs.value }, 'eco-save-status'); });
            box.appendChild(line(it.name, S.num(it.cost) + ' ' + data.currency + (it.stock == null ? ', no stock limit' : ', ' + S.num(it.stock) + ' in stock') + (it.enabled ? '' : ' · switched off'), [sel, field('Refill to', to), field('every (hours)', hrs), save]));
        });
    }
    function drawDeliveries() {
        var box = $('eco-deliveries');
        box.textContent = '';
        if (!data.deliveries.length) { box.appendChild(S.el('p', 'eco-pad eco-help', 'Nothing is waiting.')); return; }
        data.deliveries.forEach(function (d) {
            box.appendChild(line(d.item + ' for ' + (d.viewer || '?'), S.num(d.cost) + ' ' + data.currency + ' · ' + d.platform + ' · ' + S.when(d.at), [
                button('Delivered', 'btn-primary', function () { act('POST', '/stream/bot/api/economy/deliveries/' + d.id + '/delivered', {}, 'eco-save-status'); }),
                button('Refund', null, function () { act('POST', '/stream/bot/api/economy/deliveries/' + d.id + '/refund', {}, 'eco-save-status'); }),
            ]));
        });
    }
    function drawGrants() {
        var box = $('eco-grants');
        box.textContent = '';
        if (!data.grants.length) { box.appendChild(S.el('p', 'eco-pad eco-help', 'None yet.')); return; }
        var names = {}; data.settings.tiers.forEach(function (t) { names[t.key] = t.name; });
        data.grants.forEach(function (g) {
            box.appendChild(line(g.name + ' (' + (g.platform || '?') + '): ' + (names[g.tier] || g.tier), g.expiresAt ? (g.expired ? 'Ended ' : 'Until ') + new Date(g.expiresAt).toLocaleDateString() : 'No end',
                [button('Take back', null, function () { act('DELETE', '/stream/bot/api/economy/grants/' + g.id, null, 'eco-grant-status'); })]));
        });
    }
    function drawCommands() {
        var c = data.commands;
        $('eco-cmd-desc').textContent = 'Each game answers through an automation with a chat trigger, so you can rename it, change its cooldown or who may use it. ' +
            c.added + ' of ' + c.total + ' are added (switched off until you turn them on in Automations).';
        $('eco-seed').disabled = c.added >= c.total;
    }

    /** mode: 'full' (the settings form too), 'lists' (everything but the form), 'tick' (only "Right now", not while you type in it). */
    function load(mode) {
        return S.call('GET', '/stream/bot/api/economy').then(function (r) {
            if (!r.ok) { if (mode === 'full') S.state($('eco-games'), 'This page could not be loaded.', S.errorOf(r, 'Try again in a minute.')); return; }
            var first = !data;
            var keep = data && data.settings;
            data = r.data;
            if (first || mode === 'full') fill();
            else if (keep) data.settings = keep;   // the form keeps what you are editing
            if (!$('eco-now').contains(document.activeElement)) drawNow();
            if (mode !== 'tick') { drawItems(); drawDeliveries(); drawGrants(); drawCommands(); }
        });
    }

    form.addEventListener('submit', function (e) {
        e.preventDefault();
        S.status('eco-save-status', 'Saving…');
        S.call('PUT', '/stream/bot/api/economy', collect()).then(function (r) {
            S.status('eco-save-status', r.ok ? r.data.message : S.errorOf(r, 'Not saved.'), r.ok ? 'ok' : 'bad');
            if (r.ok) { data.settings = r.data.settings; fill(); load('lists'); }
        });
    });
    $('eco-tier-add').addEventListener('click', function () { var p = $('eco-tiers').querySelector('p'); if (p) p.remove(); $('eco-tiers').appendChild(tierRow({ basis: 'watch', min: 10, multiplier: 1.5 })); });
    $('eco-pass-add').addEventListener('click', function () { $('eco-pass-tiers').appendChild(passRow({ xp: 100 * ($('eco-pass-tiers').children.length + 1), reward: { kind: 'badge' } })); });
    $('eco-seed').addEventListener('click', function () { act('POST', '/stream/bot/api/economy/seed', {}, 'eco-seed-status'); });
    $('eco-drop-now').addEventListener('click', function () { act('POST', '/stream/bot/api/economy/drop', { amount: $('eco-drops-amount').value }, 'eco-now-status'); });
    $('eco-new-season').addEventListener('click', function () { act('POST', '/stream/bot/api/economy/season', {}, 'eco-season'); });
    $('eco-grant').addEventListener('click', function () {
        act('POST', '/stream/bot/api/economy/grants', { login: $('eco-grant-login').value, platform: $('eco-grant-platform').value, tier: $('eco-grant-tier').value, days: $('eco-grant-days').value }, 'eco-grant-status');
    });
    $('eco-inv-go').addEventListener('click', function () {
        var list = $('eco-inv');
        list.textContent = '';
        S.call('GET', '/stream/bot/api/economy/inventory?login=' + encodeURIComponent($('eco-inv-login').value)).then(function (r) {
            if (!r.ok) { list.appendChild(S.el('li', 'sw-muted', S.errorOf(r, 'Could not look it up.'))); return; }
            if (!r.data.items.length) list.appendChild(S.el('li', 'sw-muted', r.data.viewer.name + ' has nothing in their inventory.'));
            r.data.items.forEach(function (i) { list.appendChild(S.el('li', null, i.name + ' x' + i.qty + (i.source ? ' (' + i.source + ')' : ''))); });
        });
    });
    $('eco-reset-now').addEventListener('click', function () {
        act('POST', '/stream/bot/api/economy/reset', { confirm: $('eco-reset-confirm').value.trim(), keepPercent: $('eco-reset-now-keep').value }, 'eco-reset-status', function () { $('eco-reset-confirm').value = ''; });
    });
    load('full');
    setInterval(function () { if (!document.hidden) load('tick'); }, 10000);
})();
