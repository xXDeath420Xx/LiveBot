/*
 * Stream bot Community pages (views/stream-bot/community-*.ejs). The API is /stream/bot/api/community
 * (dashboard/routes/stream-bot-community.js). /js/csrf.js adds the CSRF header to every write.
 * Text is only ever set with textContent / value; elements are built with createElement.
 */
(function () {
    'use strict';
    var main = document.getElementById('main-content');
    var page = main ? main.getAttribute('data-sb-page') : '';
    if (!/^community-(games|store|quotes|media)$/.test(page || '')) return;
    var node = document.getElementById('sbc-data');
    var D = null;
    try { D = JSON.parse(node ? node.textContent : 'null'); } catch (e) { D = null; }
    if (!D) return;
    var API = '/stream/bot/api/community';

    function $(id) { return document.getElementById(id); }
    function val(id) { var n = $(id); return n ? String(n.value || '').trim() : ''; }
    function checked(id) { var n = $(id); return !!(n && n.checked); }
    function call(method, url, body) {
        var headers = { Accept: 'application/json' };
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        return fetch(url, { method: method, credentials: 'same-origin', headers: headers, body: body === undefined ? undefined : JSON.stringify(body) })
            .then(function (res) {
                return res.json().catch(function () { return {}; }).then(function (data) { return { ok: res.ok && data && data.ok !== false, status: res.status, data: data || {} }; });
            })
            .catch(function () { return { ok: false, status: 0, data: { error: 'Could not reach CertiFried. Check your connection and try again.' } }; });
    }
    function errorText(r, fallback) {
        if (r.status === 401) return 'You are signed out. Sign in again and retry.';
        if (r.data && r.data.error) return r.data.error;
        if (r.data && Array.isArray(r.data.errors) && r.data.errors.length) return r.data.errors.join(' ');
        return fallback;
    }
    function setStatus(n, text, tone) {
        if (typeof n === 'string') n = $(n);
        if (!n) return;
        if (n.textContent !== (text || '')) n.textContent = text || '';
        n.classList.remove('is-ok', 'is-bad', 'is-warn', 'is-busy');
        if (tone) n.classList.add('is-' + tone);
    }
    function notice(text, tone) {
        var box = $('sbc-msg');
        if (!box) return;
        $('sbc-msg-text').textContent = text;
        box.classList.remove('is-ok', 'is-bad', 'is-warn');
        if (tone) box.classList.add('is-' + tone);
        box.hidden = false;
    }
    function showErrors(list) {
        var box = $('sbc-errors');
        if (!box) return;
        var ul = $('sbc-errors-list');
        while (ul.firstChild) ul.removeChild(ul.firstChild);
        (list || []).forEach(function (t) { var li = document.createElement('li'); li.textContent = t; ul.appendChild(li); });
        box.hidden = !(list && list.length);
        if (list && list.length) box.focus();
    }
    function num(id) { var v = val(id); return v === '' ? '' : Number(v); }
    function lines(id) { return val(id).split(/\n+/).map(function (s) { return s.trim(); }).filter(Boolean); }
    function reloadSoon() { setTimeout(function () { location.reload(); }, 700); }

    // ── "Add the chat commands" (every page) ──
    Array.prototype.forEach.call(document.querySelectorAll('[data-add-commands]'), function (b) {
        b.addEventListener('click', function () {
            var group = b.getAttribute('data-add-commands');
            var st = document.querySelector('[data-commands-status="' + group + '"]');
            b.disabled = true;
            setStatus(st, 'Adding…', 'busy');
            call('POST', API + '/commands', { group: group }).then(function (r) {
                b.disabled = false;
                if (!r.ok) { setStatus(st, errorText(r, 'Not added.'), 'bad'); return; }
                setStatus(st, r.data.created ? 'Added ' + r.data.created + ', switched off. Turn them on under Automations.' : 'They were already there.', 'ok');
                reloadSoon();
            });
        });
    });

    // ── chat games ──
    if (page === 'community-games') {
        var form = $('sbc-games');
        if (form) form.addEventListener('submit', function (e) {
            e.preventDefault();
            showErrors([]);
            setStatus('sbc-save-status', 'Saving…', 'busy');
            call('POST', API + '/games', {
                slots: { enabled: checked('sbc-slots-on'), min: num('sbc-slots-min'), max: num('sbc-slots-max'), payout3: num('sbc-slots-p3'), payout2: num('sbc-slots-p2'), symbols: lines('sbc-slots-symbols') },
                duel: { enabled: checked('sbc-duel-on'), min: num('sbc-duel-min'), max: num('sbc-duel-max'), expirySec: num('sbc-duel-exp') },
                heist: { enabled: checked('sbc-heist-on'), target: val('sbc-heist-target'), min: num('sbc-heist-min'), max: num('sbc-heist-max'), joinSec: num('sbc-heist-join'), cooldownMin: num('sbc-heist-cool') },
                raffle: { ticketCost: num('sbc-raffle-cost'), maxTickets: num('sbc-raffle-max'), winners: num('sbc-raffle-winners'), autoDrawSec: num('sbc-raffle-auto') },
                lineup: { max: num('sbc-lineup-max'), subsFirst: checked('sbc-lineup-subs'), liveSize: num('sbc-lineup-size'), requireNote: checked('sbc-lineup-note') },
            }).then(function (r) {
                if (!r.ok) { setStatus('sbc-save-status', 'Not saved.', 'bad'); showErrors(r.data.errors || [errorText(r, 'Not saved.')]); return; }
                setStatus('sbc-save-status', 'Saved.', 'ok');
            });
        });

        // ── the line-up: people are named by key, never by list position ──
        var ready = D.ready !== false;
        var cur = D.live || null;   // the last line-up, raffle and panel the page was shown
        var busy = false;           // an action is running: buttons are off
        var seq = 0;                // bumped by every action, so a poll that started earlier is dropped
        var shown = '';             // what the lists were last drawn from
        var focusAfter = null;
        var raffleBtn = function (a) { return document.querySelector('[data-raffle="' + a + '"]'); };
        var lineBtn = function (a) { return document.querySelector('[data-lineup="' + a + '"]'); };

        var syncButtons = function () {
            Array.prototype.forEach.call(document.querySelectorAll('[data-lineup], [data-lu], #sbc-add-go, #sbc-add-name, #sbc-add-note'), function (b) {
                b.disabled = busy || !ready || b.getAttribute('data-off') === '1';
            });
        };
        var setBusy = function (on) { busy = on; syncButtons(); };

        var rowButton = function (kind, text, label, key, run, off) {
            var b = document.createElement('button');
            b.type = 'button';
            b.className = 'btn btn-secondary btn-sm';
            b.textContent = text;
            b.setAttribute('aria-label', label);
            b.setAttribute('data-lu', kind);
            b.setAttribute('data-key', key);
            if (off) b.setAttribute('data-off', '1');
            b.addEventListener('click', run);
            return b;
        };
        var personRow = function (p, i, count, waiting) {
            var li = document.createElement('li');
            var main = document.createElement('span');
            main.className = 'sbc-person';
            var nm = document.createElement('span');
            nm.className = 'sbc-person-name';
            nm.textContent = p.name;
            main.appendChild(nm);
            main.appendChild(document.createTextNode((p.platform === 'kick' ? ' (Kick)' : p.platform === 'youtube' ? ' (YouTube)' : p.platform === 'discord' ? ' (Discord)' : '') + (p.sub ? ', subscriber' : '')));
            if (p.note) {
                var note = document.createElement('span');
                note.className = 'sbc-note';
                note.textContent = p.note;
                main.appendChild(note);
            }
            var btns = document.createElement('span');
            btns.className = 'sbc-person-buttons';
            if (waiting) {
                btns.appendChild(rowButton('up', 'Up', 'Move ' + p.name + ' up', p.key, function () { lineup('move', { key: p.key, spot: i }, { key: p.key, kind: 'up' }); }, i === 0));
                btns.appendChild(rowButton('down', 'Down', 'Move ' + p.name + ' down', p.key, function () { lineup('move', { key: p.key, spot: i + 2 }, { key: p.key, kind: 'down' }); }, i === count - 1));
                btns.appendChild(rowButton('play', 'Play now', 'Play now: ' + p.name, p.key, function () { lineup('play', { key: p.key }); }));
            } else {
                btns.appendChild(rowButton('back', 'Back to the front of the line', 'Back to the front of the line: ' + p.name, p.key, function () { lineup('move', { key: p.key, spot: 1 }); }));
            }
            btns.appendChild(rowButton('out', 'Take out', 'Take out: ' + p.name, p.key, function () { lineup('remove', { key: p.key }); }));
            li.appendChild(main);
            li.appendChild(btns);
            return li;
        };
        var fillList = function (ol, emptyId, people, waiting) {
            while (ol.firstChild) ol.removeChild(ol.firstChild);
            people.forEach(function (p, i) { ol.appendChild(personRow(p, i, people.length, waiting)); });
            $(emptyId).hidden = people.length > 0;
        };
        // After an up or down the list is drawn again: give the keyboard back the same person's button.
        var restoreFocus = function () {
            var want = focusAfter;
            focusAfter = null;
            if (!want) return;
            var mine = Array.prototype.filter.call(document.querySelectorAll('[data-lu]'), function (b) { return b.getAttribute('data-key') === want.key && !b.disabled; });
            var hit = mine.filter(function (b) { return b.getAttribute('data-lu') === want.kind; })[0] || mine[0];
            if (hit && hit.focus) hit.focus();
        };

        // ── the Discord panel: status line, link, remove ──
        var PANEL_WORDS = {
            ok: 'The panel is posted and updates itself.',
            gone: 'The panel message was deleted in Discord.',
            no_access: 'CertiFried cannot see or post in that channel.',
            no_bot: 'The bot that posted the panel is not running.',
            error: 'Discord did not accept the panel. Try again in a minute.'
        };
        var panelNow = null;
        // While a panel action or load runs, and after it failed, the status line belongs to that flow: a poll must not overwrite it.
        var panelHold = false;
        var panelError = function (r, fallback) {
            if (r.status === 429) return 'Too many changes in a minute. Wait a moment and try again.';
            if (r.status === 503) return (r.data && r.data.error) || 'The panel is not available right now. Try again in a minute.';
            return errorText(r, fallback);
        };
        var renderPanel = function (p) {
            panelNow = p || null;
            var link = $('sbc-panel-link');
            var rm = $('sbc-panel-remove');
            if (!p) {
                setStatus('sbc-panel-state', 'No panel is posted.', '');
                link.hidden = true;
                rm.hidden = true;
                return;
            }
            setStatus('sbc-panel-state', p.status === 'ok' ? PANEL_WORDS.ok : (p.error || PANEL_WORDS[p.status] || PANEL_WORDS.error), p.status === 'ok' ? 'ok' : p.status === 'error' ? 'bad' : 'warn');
            var url = typeof p.messageUrl === 'string' && p.messageUrl.indexOf('https://discord.com/channels/') === 0 ? p.messageUrl : '';
            if (url) link.setAttribute('href', url);
            link.hidden = !url;
            rm.hidden = false;
        };

        var renderLive = function (live) {
            if (!live) return;
            cur = live;
            var cnt = D.currency || 'points';
            var rf = live.raffle;
            $('sbc-raffle-state').textContent = rf
                ? 'Open: ' + (rf.cost ? rf.cost.toLocaleString('en-US') + ' ' + cnt + ' a ticket' : 'free tickets') + ', ' + rf.entries + (rf.entries === 1 ? ' person' : ' people') + ' with ' + rf.tickets + ' ticket' + (rf.tickets === 1 ? '' : 's') + ', ' + rf.winners + ' winner' + (rf.winners === 1 ? '' : 's') + '.'
                : 'No raffle is open.';
            raffleBtn('open').hidden = !!rf;
            raffleBtn('draw').hidden = !rf;
            raffleBtn('cancel').hidden = !rf;
            var lu = live.lineup || { open: false, playing: [], list: [] };
            var playing = lu.playing || [];
            var list = lu.list || [];
            $('sbc-lineup-state').textContent = (lu.open ? 'Open' : 'Closed') + ', ' + playing.length + ' playing, ' + list.length + ' waiting'
                + (lu.liveSize ? ', ' + lu.liveSize + ' to a group.' : '.') + (live.heist ? ' A heist on the ' + live.heist.target + ' is being planned (' + live.heist.crew + ' in the crew).' : '');
            lineBtn('open').hidden = !!lu.open;
            lineBtn('close').hidden = !lu.open;
            // Draw the lists again only when they changed, so a poll never takes the keyboard's place away.
            var sig = JSON.stringify([playing, list]);
            if (sig !== shown) {
                shown = sig;
                fillList($('sbc-lineup-playing'), 'sbc-playing-empty', playing, false);
                fillList($('sbc-lineup-list'), 'sbc-list-empty', list, true);
            }
            if (live.panel !== undefined && !panelHold) renderPanel(live.panel);
            syncButtons();
        };

        // One action at a time. A stale or refused answer still carries the current line-up, so it is shown again.
        var lineup = function (action, extra, focus) {
            if (busy || !ready) return null;
            var body = Object.assign({ action: action }, extra || {});
            // next and rotate say which playing group the page saw; a changed group answers 409 instead of skipping people.
            if ((action === 'next' || action === 'rotate') && cur && cur.lineup) body = Object.assign({ expect: cur.lineup.token }, body);
            seq++;
            focusAfter = focus || null;
            setBusy(true);
            setStatus('sbc-live-status', 'Working…', 'busy');
            return call('POST', API + '/lineup', body).then(function (r) {
                if (r.data && r.data.lineup) renderLive(r.data);
                setBusy(false);
                restoreFocus();
                if (r.status === 409 && r.data && r.data.lineup) { setStatus('sbc-live-status', 'The line-up changed, here it is again. Try that once more.', 'warn'); return r; }
                if (!r.ok) { setStatus('sbc-live-status', errorText(r, 'That did not work.'), 'bad'); return r; }
                setStatus('sbc-live-status', r.data.note || 'Done.', 'ok');
                return r;
            });
        };
        Array.prototype.forEach.call(document.querySelectorAll('[data-lineup]'), function (b) {
            b.addEventListener('click', async function () {
                var a = b.getAttribute('data-lineup');
                if (a === 'clear' && !await CFDialog.ask('Empty the line-up?', 'Empty it', 'Everyone in it is taken out.')) return;
                lineup(a);
            });
        });
        var addForm = $('sbc-add-form');
        if (addForm) addForm.addEventListener('submit', function (e) {
            e.preventDefault();
            var name = val('sbc-add-name');
            if (!name) { $('sbc-add-name').focus(); setStatus('sbc-live-status', 'Type a name to add.', 'bad'); return; }
            var p = lineup('add', { name: name, note: val('sbc-add-note') });
            if (p) p.then(function (r) {
                if (!r.ok) return;
                $('sbc-add-name').value = '';
                $('sbc-add-note').value = '';
                $('sbc-add-name').focus();
            });
        });
        Array.prototype.forEach.call(document.querySelectorAll('[data-raffle]'), function (b) {
            b.addEventListener('click', async function () {
                var a = b.getAttribute('data-raffle');
                if (a === 'cancel' && !await CFDialog.ask('Cancel the raffle?', 'Cancel the raffle', { text: 'Nobody pays and nobody wins.', keep: 'Let it run', danger: true })) return;
                setStatus('sbc-live-status', a === 'draw' ? 'Drawing…' : 'Working…', 'busy');
                call('POST', API + '/raffle', { action: a }).then(function (r) {
                    if (!r.ok) { setStatus('sbc-live-status', errorText(r, 'That did not work.'), 'bad'); return; }
                    setStatus('sbc-live-status', r.data.note || 'Done.', 'ok');
                    renderLive(r.data);
                });
            });
        });
        // ── keep the page current: /live every 10 seconds, only while the tab is visible, never over an action ──
        var POLL_MS = 10000;
        var POLL_MAX = 60000;
        var timer = null;
        var polling = false;
        var lost = false;
        var signedOut = false;
        var delay = POLL_MS;   // doubles after a failure, up to a minute; back to 10 seconds after a success
        var skip = 0;          // ticks of the 10 second timer still to skip
        var pollOnce = function () {
            if (signedOut || document.visibilityState !== 'visible' || busy || polling) return;
            if (skip > 0) { skip--; return; }
            polling = true;
            var mine = seq;
            call('GET', API + '/live').then(function (r) {
                polling = false;
                if (mine !== seq || busy) return;   // an action ran meanwhile: its answer is newer
                if (r.ok) {
                    delay = POLL_MS; skip = 0;
                    renderLive(r.data);
                    if (lost) { lost = false; setStatus('sbc-live-status', 'Up to date.', 'ok'); }
                    return;
                }
                if (r.status === 401) {
                    signedOut = true;
                    stopPolling();
                    setStatus('sbc-live-status', errorText(r, 'You are signed out. Sign in again and retry.'), 'bad');
                    return;
                }
                delay = Math.min(POLL_MAX, delay * 2);
                skip = delay / POLL_MS - 1;
                if (!lost) {
                    lost = true;
                    setStatus('sbc-live-status', 'Could not refresh. Trying again.', 'warn');
                }
            });
        };
        var startPolling = function () { if (!timer && !signedOut) timer = setInterval(pollOnce, POLL_MS); };
        var stopPolling = function () { if (timer) { clearInterval(timer); timer = null; } };
        var refresh = $('sbc-live-refresh');
        if (refresh) refresh.addEventListener('click', function () {
            call('GET', API + '/live').then(function (r) { if (r.ok) { renderLive(r.data); setStatus('sbc-live-status', 'Up to date.', 'ok'); } else setStatus('sbc-live-status', errorText(r, 'Could not refresh.'), 'bad'); });
        });
        document.addEventListener('visibilitychange', function () {
            if (!ready || signedOut) return;
            if (document.visibilityState === 'visible') { pollOnce(); startPolling(); } else stopPolling();
        });

        // ── the panel picker: servers on first open, channels when the server changes ──
        var guildSel = $('sbc-panel-guild');
        var chanSel = $('sbc-panel-channel');
        var postBtn = $('sbc-panel-post');
        var pick = $('sbc-panel-pick');
        var guildsLoaded = false;
        var choose = function (sel, v) {
            Array.prototype.forEach.call(sel.querySelectorAll('option'), function (o) { if (o.value === v) o.selected = true; });
        };
        var fillSelect = function (sel, first, items) {
            while (sel.firstChild) sel.removeChild(sel.firstChild);
            var o = document.createElement('option');
            o.value = '';
            o.textContent = first;
            sel.appendChild(o);
            items.forEach(function (it) {
                var op = document.createElement('option');
                op.value = it.id;
                op.textContent = it.name;
                sel.appendChild(op);
            });
        };
        var syncPost = function () { postBtn.disabled = !ready || !val('sbc-panel-guild') || !val('sbc-panel-channel'); };
        var loadChannels = function (gid, want) {
            if (!gid) { fillSelect(chanSel, 'Pick a server first', []); chanSel.disabled = true; panelHold = false; renderPanel(cur && cur.panel !== undefined ? cur.panel : panelNow); syncPost(); return Promise.resolve(); }
            fillSelect(chanSel, 'Loading…', []);
            chanSel.disabled = true;
            panelHold = true;
            syncPost();
            return call('GET', '/stream/bot/api/guilds/' + encodeURIComponent(gid) + '/channels').then(function (r) {
                if (val('sbc-panel-guild') !== gid) return;   // the server changed again meanwhile
                if (!r.ok) { fillSelect(chanSel, 'Could not load the channels', []); setStatus('sbc-panel-state', panelError(r, 'Could not load the channels.'), 'bad'); return; }
                panelHold = false;
                renderPanel(cur && cur.panel !== undefined ? cur.panel : panelNow);
                fillSelect(chanSel, 'Pick a channel', r.data.channels || []);
                chanSel.disabled = false;
                if (want) choose(chanSel, want);
                syncPost();
            });
        };
        var loadGuilds = function () {
            if (guildsLoaded) return;
            guildsLoaded = true;
            panelHold = true;
            call('GET', '/stream/bot/api/guilds').then(function (r) {
                if (!r.ok) { guildsLoaded = false; setStatus('sbc-panel-state', panelError(r, 'Could not load your servers.'), 'bad'); return; }
                panelHold = false;
                renderPanel(cur && cur.panel !== undefined ? cur.panel : panelNow);
                fillSelect(guildSel, 'Pick a server', r.data.guilds || []);
                var p = panelNow;
                if (p && p.guildId && (r.data.guilds || []).some(function (g) { return g.id === p.guildId; })) {
                    choose(guildSel, p.guildId);
                    loadChannels(p.guildId, p.channelId);
                }
            });
        };
        if (pick) pick.addEventListener('toggle', function () { if (pick.open || pick.hasAttribute('open')) loadGuilds(); });
        if (guildSel) guildSel.addEventListener('change', function () { loadChannels(val('sbc-panel-guild')); });
        if (chanSel) chanSel.addEventListener('change', syncPost);
        if (postBtn) postBtn.addEventListener('click', function () {
            var gid = val('sbc-panel-guild');
            var cid = val('sbc-panel-channel');
            if (!gid || !cid) return;
            postBtn.disabled = true;
            panelHold = true;
            setStatus('sbc-panel-state', 'Posting…', 'busy');
            call('POST', API + '/lineup/panel', { guildId: gid, channelId: cid }).then(function (r) {
                syncPost();
                if (!r.ok) { setStatus('sbc-panel-state', panelError(r, 'The panel was not posted.'), 'bad'); return; }
                panelHold = false;
                renderPanel(r.data.panel);
            });
        });
        var rmBtn = $('sbc-panel-remove');
        if (rmBtn) rmBtn.addEventListener('click', async function () {
            if (!await CFDialog.ask('Take the panel down?', 'Take it down', { text: 'Its message is deleted in Discord.', keep: 'Keep it', danger: true })) return;
            rmBtn.disabled = true;
            panelHold = true;
            setStatus('sbc-panel-state', 'Removing…', 'busy');
            call('DELETE', API + '/lineup/panel').then(function (r) {
                rmBtn.disabled = !ready;
                if (!r.ok) { setStatus('sbc-panel-state', panelError(r, 'The panel was not removed.'), 'bad'); return; }
                panelHold = false;
                renderPanel(null);
            });
        });

        renderLive(D.live);
        if (ready && document.visibilityState === 'visible') startPolling();
    }

    // ── the store ──
    if (page === 'community-store') {
        var itemForm = $('sbc-item-form');
        var editing = null;
        var fill = function (it) {
            editing = it ? it.id : null;
            $('sbc-item-id').value = it ? it.id : '';
            $('sbc-item-name').value = it ? it.name : '';
            $('sbc-item-desc').value = it ? (it.description || '') : '';
            $('sbc-item-cost').value = it ? it.cost : 100;
            $('sbc-item-stock').value = it && it.stock != null ? it.stock : '';
            $('sbc-item-limit').value = it && it.perUserLimit ? it.perUserLimit : '';
            $('sbc-item-window').value = it ? it.limitWindow : 'day';
            $('sbc-item-cool').value = it ? it.cooldownSec : 0;
            $('sbc-item-automation').value = it && it.automationId ? String(it.automationId) : '';
            $('sbc-item-delivery').value = (it && it.delivery) || 'now';
            $('sbc-item-refill').value = it && it.restockTo ? it.restockTo : '';
            $('sbc-item-hours').value = it && it.restockHours ? it.restockHours : '';
            $('sbc-item-on').checked = it ? !!it.enabled : true;
            $('sbc-item-title').textContent = it ? 'Edit ' + it.name : 'Add an item';
            $('sbc-item-save').textContent = it ? 'Save the item' : 'Add the item';
            $('sbc-item-cancel').hidden = !it;
            showErrors([]);
        };
        Array.prototype.forEach.call(document.querySelectorAll('[data-item-edit]'), function (b) {
            b.addEventListener('click', function () {
                var id = Number(b.getAttribute('data-item-edit'));
                var it = (D.items || []).filter(function (x) { return x.id === id; })[0];
                if (!it) return;
                fill(it);
                $('sbc-item-name').focus();
            });
        });
        $('sbc-item-cancel').addEventListener('click', function () { fill(null); });
        if (itemForm) itemForm.addEventListener('submit', function (e) {
            e.preventDefault();
            showErrors([]);
            setStatus('sbc-item-status', 'Saving…', 'busy');
            var body = { name: val('sbc-item-name'), description: val('sbc-item-desc'), cost: val('sbc-item-cost'), stock: val('sbc-item-stock'), perUserLimit: val('sbc-item-limit'),
                limitWindow: val('sbc-item-window'), cooldownSec: val('sbc-item-cool'), automationId: val('sbc-item-automation'), enabled: checked('sbc-item-on'),
                delivery: val('sbc-item-delivery'), restockTo: val('sbc-item-refill'), restockHours: val('sbc-item-hours') };
            call(editing ? 'PUT' : 'POST', API + '/store/items' + (editing ? '/' + encodeURIComponent(editing) : ''), body).then(function (r) {
                if (!r.ok) { setStatus('sbc-item-status', 'Not saved.', 'bad'); showErrors(r.data.errors || [errorText(r, 'Not saved.')]); return; }
                setStatus('sbc-item-status', 'Saved.', 'ok');
                reloadSoon();
            });
        });
        // Up and Down: the row moves at once and the button keeps the focus, so an item can be walked to its place.
        var itemRows = $('sbc-item-rows');
        var moveButtons = Array.prototype.slice.call(document.querySelectorAll('[data-item-move]'));
        var ends = function () {
            moveButtons.forEach(function (b) { var tr = b.closest('tr'); b.disabled = !(b.getAttribute('data-item-move') === '-1' ? tr.previousElementSibling : tr.nextElementSibling); });
        };
        moveButtons.forEach(function (b) {
            b.addEventListener('click', function () {
                var tr = b.closest('tr');
                var up = b.getAttribute('data-item-move') === '-1';
                var other = up ? tr.previousElementSibling : tr.nextElementSibling;
                if (!other) return;
                itemRows.insertBefore(up ? tr : other, up ? other : tr);
                ends();
                if (b.disabled) tr.querySelector('[data-item-move]:not([disabled])').focus(); else b.focus();
                setStatus('sbc-order-status', 'Saving…', 'busy');
                var ids = Array.prototype.map.call(itemRows.querySelectorAll('[data-item-move="1"]'), function (x) { return Number(x.getAttribute('data-id')); });
                call('PUT', API + '/store/order', { ids: ids }).then(function (r) { setStatus('sbc-order-status', r.ok ? 'Order saved.' : errorText(r, 'The order was not saved.'), r.ok ? 'ok' : 'bad'); });
            });
        });
        Array.prototype.forEach.call(document.querySelectorAll('[data-delivered]'), function (b) {
            b.addEventListener('click', function () {
                b.disabled = true;
                call('POST', '/stream/bot/api/economy/deliveries/' + encodeURIComponent(b.getAttribute('data-delivered')) + '/delivered', {}).then(function (r) {
                    if (!r.ok) { b.disabled = false; notice(r.data.message || errorText(r, 'Not saved.'), 'bad'); return; }
                    reloadSoon();
                });
            });
        });
        Array.prototype.forEach.call(document.querySelectorAll('[data-item-delete]'), function (b) {
            b.addEventListener('click', async function () {
                if (!await CFDialog.ask('Delete ' + b.getAttribute('data-name') + '?', 'Delete it', 'Its past redemptions stay in the list.')) return;
                call('DELETE', API + '/store/items/' + encodeURIComponent(b.getAttribute('data-item-delete'))).then(function (r) {
                    if (!r.ok) { notice(errorText(r, 'Not deleted.'), 'bad'); return; }
                    reloadSoon();
                });
            });
        });
        Array.prototype.forEach.call(document.querySelectorAll('[data-refund]'), function (b) {
            b.addEventListener('click', async function () {
                if (!await CFDialog.ask('Give the points back for this redemption?', 'Give them back')) return;
                b.disabled = true;
                call('POST', API + '/store/redemptions/' + encodeURIComponent(b.getAttribute('data-refund')) + '/refund').then(function (r) {
                    if (!r.ok) { b.disabled = false; notice(errorText(r, 'Not refunded.'), 'bad'); return; }
                    notice(r.data.note || 'Refunded.', r.data.note ? 'warn' : 'ok');
                    reloadSoon();
                });
            });
        });
    }

    // ── quotes ──
    if (page === 'community-quotes') {
        var qf = $('sbc-quote-form');
        var editingQ = null;
        if (qf) qf.addEventListener('submit', function (e) {
            e.preventDefault();
            showErrors([]);
            setStatus('sbc-quote-status', 'Saving…', 'busy');
            var body = { text: val('sbc-quote-text'), saidBy: val('sbc-quote-by'), game: val('sbc-quote-game') };
            call(editingQ ? 'PUT' : 'POST', API + '/quotes' + (editingQ ? '/' + encodeURIComponent(editingQ) : ''), body).then(function (r) {
                if (!r.ok) { setStatus('sbc-quote-status', 'Not saved.', 'bad'); showErrors(r.data.errors || [errorText(r, 'Not saved.')]); return; }
                setStatus('sbc-quote-status', editingQ ? 'Saved.' : 'Added quote #' + r.data.number + '.', 'ok');
                reloadSoon();
            });
        });
        var byId = function (id) { return (D.quotes || []).filter(function (x) { return x.id === id; })[0]; };
        Array.prototype.forEach.call(document.querySelectorAll('[data-quote-edit]'), function (b) {
            b.addEventListener('click', function () {
                var x = byId(Number(b.getAttribute('data-quote-edit')));
                if (!x) return;
                editingQ = x.id;
                $('sbc-quote-text').value = x.text;
                $('sbc-quote-by').value = x.saidBy || '';
                $('sbc-quote-game').value = x.game || '';
                $('sbc-qadd-title').textContent = 'Edit quote #' + x.number;
                qf.querySelector('button[type="submit"]').textContent = 'Save the quote';
                $('sbc-quote-text').focus();
            });
        });
        Array.prototype.forEach.call(document.querySelectorAll('[data-quote-toggle]'), function (b) {
            b.addEventListener('click', function () {
                var x = byId(Number(b.getAttribute('data-quote-toggle')));
                if (!x) return;
                call('PUT', API + '/quotes/' + x.id, { text: x.text, saidBy: x.saidBy || '', game: x.game || '', enabled: !x.enabled }).then(function (r) {
                    if (!r.ok) { notice(errorText(r, 'Not changed.'), 'bad'); return; }
                    reloadSoon();
                });
            });
        });
        Array.prototype.forEach.call(document.querySelectorAll('[data-quote-delete]'), function (b) {
            b.addEventListener('click', async function () {
                if (!await CFDialog.ask('Delete quote #' + b.getAttribute('data-number') + '?', 'Delete the quote', 'The numbers of the others stay as they are.')) return;
                call('DELETE', API + '/quotes/' + encodeURIComponent(b.getAttribute('data-quote-delete'))).then(function (r) {
                    if (!r.ok) { notice(errorText(r, 'Not deleted.'), 'bad'); return; }
                    reloadSoon();
                });
            });
        });
        var en = $('sbc-quotes-enable');
        if (en) en.addEventListener('click', function () {
            en.disabled = true;
            call('POST', API + '/quotes/enable-imported').then(function (r) {
                if (!r.ok) { en.disabled = false; notice(errorText(r, 'Not changed.'), 'bad'); return; }
                notice('Turned on ' + r.data.enabled + ' imported quote' + (r.data.enabled === 1 ? '' : 's') + '.', 'ok');
                reloadSoon();
            });
        });
    }

    // ── media share and text to speech ──
    if (page === 'community-media') {
        var mf = $('sbc-media-form');
        if (mf) mf.addEventListener('submit', function (e) {
            e.preventDefault();
            showErrors([]);
            setStatus('sbc-media-status', 'Saving…', 'busy');
            call('POST', API + '/media', { open: checked('sbc-media-open'), approval: val('sbc-media-approval'), maxSeconds: num('sbc-media-len'), maxPerUser: num('sbc-media-per'),
                maxQueue: num('sbc-media-queue'), cost: num('sbc-media-cost'), showCard: checked('sbc-media-card') }).then(function (r) {
                if (!r.ok) { setStatus('sbc-media-status', 'Not saved.', 'bad'); showErrors(r.data.errors || [errorText(r, 'Not saved.')]); return; }
                setStatus('sbc-media-status', 'Saved.', 'ok');
            });
        });
        var tf = $('sbc-tts-form');
        if (tf) tf.addEventListener('submit', function (e) {
            e.preventDefault();
            setStatus('sbc-tts-status', 'Saving…', 'busy');
            call('POST', API + '/tts', { voice: val('sbc-tts-voice'), mask: checked('sbc-tts-mask'), words: lines('sbc-tts-words'), maxChars: num('sbc-tts-max'), volume: num('sbc-tts-vol') }).then(function (r) {
                if (!r.ok) { setStatus('sbc-tts-status', errorText(r, 'Not saved.'), 'bad'); return; }
                setStatus('sbc-tts-status', 'Saved.', 'ok');
            });
        });
        var test = $('sbc-tts-test');
        if (test) test.addEventListener('click', function () {
            test.disabled = true;
            setStatus('sbc-tts-status', 'Sending…', 'busy');
            call('POST', API + '/tts/test', { text: val('sbc-tts-test-text') }).then(function (r) {
                test.disabled = false;
                if (!r.ok) { setStatus('sbc-tts-status', errorText(r, 'Could not read it.'), 'bad'); return; }
                setStatus('sbc-tts-status', r.data.status === 'queued' ? 'Waiting for the Media Share source to open in OBS (up to 2 minutes).' : 'Playing on the Media Share source.', r.data.status === 'queued' ? 'warn' : 'ok');
            });
        });
        var copy = $('sbc-page-copy');
        if (copy) copy.addEventListener('click', function () {
            var input = $('sbc-page-url');
            var done = function () { copy.textContent = 'Copied'; setTimeout(function () { copy.textContent = 'Copy'; }, 1500); };
            if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(input.value).then(done, function () { input.select(); });
            else { input.select(); }
        });
        var nk = $('sbc-page-new');
        if (nk) nk.addEventListener('click', async function () {
            if (!await CFDialog.ask('Make a new address?', 'Make a new address', { text: 'The old one stops working at once, so update the source in OBS.', keep: 'Keep this one', danger: true })) return;
            call('POST', API + '/media/key').then(function (r) {
                if (!r.ok) { notice(errorText(r, 'No new address.'), 'bad'); return; }
                $('sbc-page-url').value = r.data.url;
                notice('New address made. Paste it into the CertiFried Media Share source in OBS.', 'ok');
            });
        });
        Array.prototype.forEach.call(document.querySelectorAll('[data-media]'), function (b) {
            b.addEventListener('click', function () {
                var a = b.getAttribute('data-media');
                b.disabled = true;
                call('POST', API + '/media/requests/' + encodeURIComponent(b.getAttribute('data-id')) + '/' + a).then(function (r) {
                    if (!r.ok) { b.disabled = false; notice(errorText(r, 'That did not work.'), 'bad'); return; }
                    reloadSoon();
                });
            });
        });
        var add = $('sbc-mq-add');
        if (add) add.addEventListener('submit', function (e) {
            e.preventDefault();
            var url = val('sbc-mq-url');
            if (!url) { $('sbc-mq-url').focus(); return; }
            call('POST', API + '/media/requests', { url: url }).then(function (r) {
                if (!r.ok) { notice(errorText(r, 'Not added.'), 'bad'); return; }
                notice(r.data.note || 'Added.', 'ok');
                reloadSoon();
            });
        });
        var mqr = $('sbc-mq-refresh');
        if (mqr) mqr.addEventListener('click', function () { location.reload(); });
    }
})();
