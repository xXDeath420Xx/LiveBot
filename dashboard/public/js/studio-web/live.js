/*
 * Studio Web hub, Activity and chat (views/studio-web-live.ejs; ?panel=activity|chat is one panel alone, for an OBS dock).
 * Reads everything from the stream bot API, which runs in the bot process (cf-edge BOT_ONLY), with this page's session:
 *   GET  /stream/bot/api/events?limit=          the latest events (and ?type=chat for chat)
 *   GET  /stream/bot/api/feed                   SSE: every new event and chat line as it arrives
 *   GET  /stream/bot/api/chat/panel             which platforms can be written to, which moderation the grant allows
 *   POST /stream/bot/api/chat/say | moderate    send as the streamer; delete, timeout (10 minutes) or ban
 *   POST /stream/bot/api/events/replay          show an event's alert again on the open alert boxes
 *   GET  /stream/bot/api/session                this stream's counts and top supporters
 *   GET  /stream/bot/api/overlays, POST …/:id/chat-poll   the chat poll card (needs a Poll overlay)
 * CSRF: /js/csrf.js adds the token to every same-origin write. Everything from the server is written with textContent.
 */
(function () {
    'use strict';
    var page = {};
    try { page = JSON.parse(document.getElementById('swl-data').textContent) || {}; } catch (e) { page = {}; }
    var $ = function (id) { return document.getElementById(id); };
    var PLATFORM = { twitch: 'Twitch', kick: 'Kick', youtube: 'YouTube', streamelements: 'StreamElements', streamlabs: 'Streamlabs', kofi: 'Ko-fi', bmac: 'Buy Me a Coffee', throne: 'Throne', fourthwall: 'Fourthwall', tipeee: 'Tipeee', patreon: 'Patreon', shopify: 'Shopify', donordrive: 'DonorDrive', certifried: 'CertiFried' };
    var HIDDEN = { chat: 1, 'stream.viewers': 1, 'poll.progress': 1, 'chat.arrived': 1, 'chat.first_words': 1, 'variable.changed': 1 };
    var ALERTABLE = { follow: 1, sub: 1, resub: 1, gift_sub: 1, cheer: 1, raid: 1, redemption: 1, 'bits.used': 1, tip: 1, 'hype_train.begin': 1, 'hype_train.end': 1, membership: 1, watch_streak: 1, charity: 1, 'kicks.gifted': 1 };
    var GROUP = { follow: 'follow', sub: 'subs', resub: 'subs', gift_sub: 'subs', membership: 'subs', cheer: 'bits', 'bits.used': 'bits', 'kicks.gifted': 'bits', tip: 'tip', raid: 'raid', redemption: 'redemption' };
    var MAX_FEED = 150;
    var MAX_CHAT = 200;

    function el(tag, cls, text) {
        var n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null && text !== '') n.textContent = String(text);
        return n;
    }
    function api(method, url, body) {
        var opts = { method: method, credentials: 'same-origin', headers: { Accept: 'application/json' } };
        if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
        return fetch(url, opts).then(function (r) {
            return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok && d.ok !== false, status: r.status, data: d || {} }; });
        }).catch(function () { return { ok: false, status: 0, data: { message: 'The connection failed. Try again.' } }; });
    }
    function say(id, text, kind) {
        var n = $(id);
        if (!n) return;
        n.textContent = text || '';
        n.className = 'cf-status-line' + (kind ? ' is-' + kind : '');
    }
    function errText(r, fallback) { return (r.data && (r.data.message || (typeof r.data.error === 'string' && r.data.error.indexOf(' ') > 0 ? r.data.error : ''))) || fallback; }
    function notice(text) { var b = $('swl-msg'); if (!b) return; $('swl-msg-text').textContent = text || ''; b.hidden = !text; }
    function when(iso) {
        var d = new Date(iso || Date.now());
        return isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    function compact(n) {
        n = Number(n) || 0;
        if (Math.abs(n) >= 1e6) return (Math.round(n / 1e5) / 10) + 'M';
        if (Math.abs(n) >= 1e4) return (Math.round(n / 100) / 10) + 'K';
        return n.toLocaleString();
    }

    // ── this stream ──
    var sessionTimer = null;
    function loadSession() {
        if (!$('swl-kpis')) return;
        api('GET', '/stream/bot/api/session').then(function (r) {
            if (!r.ok) return;
            var d = r.data;
            var c = d.counts || {};
            var amounts = function (list) { return (list || []).map(function (t) { return t.currency ? t.total.toLocaleString(undefined, { maximumFractionDigits: 2 }) + '\u00a0' + t.currency : compact(t.total); }); };
            var tips = amounts(d.tips), y = d.youtube || {};
            var vals = { followers: compact(c.followers), subs: compact(c.subs), bits: compact(c.bits), raids: compact(c.raids), redemptions: compact(c.redemptions),
                tips: tips.join(' + ') || '0' };
            Array.prototype.forEach.call(document.querySelectorAll('[data-kpi]'), function (n) { n.textContent = vals[n.getAttribute('data-kpi')] || '0'; });
            // YouTube's numbers are in none of these: they stand beside (core/stream-bot/youtube/policy.js)
            var beside = { followers: y.followers ? compact(y.followers) : '', subs: y.members ? compact(y.members) : '', tips: amounts(y.tips).join(' + ') };
            Object.keys(beside).forEach(function (k) { if (beside[k]) document.querySelector('[data-kpi="' + k + '"]').appendChild(el('span', 'sw-beside', 'YouTube ' + beside[k])); });
            document.querySelector('[data-kpi="tips"]').classList.toggle('is-long', tips.length > 1);
            var pill = $('swl-live-pill');
            if (pill) { pill.textContent = d.live ? 'Live' : 'Offline'; pill.className = 'cf-pill' + (d.live ? ' is-ok' : ''); }
            var since = $('swl-sess-since');
            if (since) since.textContent = (d.live && d.streamStart ? 'Since the stream went live at ' + when(d.streamStart) + '. ' : d.streamStart ? 'Your last stream, from ' + new Date(d.streamStart).toLocaleString() + '. ' : 'The last 12 hours (no stream yet). ')
                + 'Tips are what your tip services reported; CertiFried never takes payments.';
            var t = d.top || {};
            var parts = [];
            if (t.tipper) parts.push('Top tip: ' + t.tipper.name + ' (' + t.tipper.amount.toLocaleString(undefined, { maximumFractionDigits: 2 }) + (t.tipper.currency ? ' ' + t.tipper.currency : '') + ')');
            if (t.cheerer) parts.push('Top Bits: ' + t.cheerer.name + ' (' + compact(t.cheerer.bits) + ')');
            if (t.gifter) parts.push('Top gifter: ' + t.gifter.name + ' (' + t.gifter.count + ')');
            if ((c.gifted || 0) > 0) parts.push(compact(c.gifted) + ' gifted');
            if ((c.raiders || 0) > 0) parts.push(compact(c.raiders) + ' viewers raided in');
            if (!parts.length) parts.push('No supporters yet this stream');
            if (d.viewers) parts.push('Up to ' + compact(d.viewers.max) + ' viewers at once, ' + compact(Math.round(d.viewers.avg)) + ' on average');
            if (d.youtubeViewers) parts.push('on YouTube up to ' + compact(d.youtubeViewers.max) + ', ' + compact(Math.round(d.youtubeViewers.avg)) + ' on average');
            if (d.newChatters) parts.push(compact(d.newChatters) + ' in chat for the first time');
            if (d.minutes) parts.push((d.live ? 'Live for ' : 'Lasted ') + (d.minutes >= 60 ? Math.floor(d.minutes / 60) + ' h ' : '') + (d.minutes % 60) + ' min');
            $('swl-tops').textContent = parts.join(' · ');
        });
    }
    function sessionSoon() { if (!$('swl-kpis')) return; clearTimeout(sessionTimer); sessionTimer = setTimeout(loadSession, 3000); }

    // ── activity ──
    var feed = $('swl-feed');
    var filter = $('swl-filter');
    var pauseBtn = $('swl-pause');
    var paused = false;
    var held = [];
    var seenEvents = {};
    function groupOf(type) { return GROUP[type] || 'other'; }
    function applyFilter() {
        if (!feed) return;
        var f = filter ? filter.value : '';
        Array.prototype.forEach.call(feed.querySelectorAll('.sw-feed-item'), function (li) { li.hidden = !!f && li.getAttribute('data-group') !== f; });
    }
    function replay(btn, id) {
        btn.disabled = true;
        say('swl-feed-status', 'Sending to your alert box…');
        api('POST', '/stream/bot/api/events/replay', { id: id }).then(function (r) {
            btn.disabled = false;
            if (!r.ok) { say('swl-feed-status', errText(r, 'Could not replay it.'), 'bad'); return; }
            say('swl-feed-status', r.data.message || (r.data.sent ? 'Shown again.' : 'Nothing to show.'), r.data.sent ? 'ok' : 'warn');
        });
    }
    function eventItem(ev) {
        var li = el('li', 'sw-feed-item');
        li.setAttribute('data-group', groupOf(ev.type));
        var head = el('p', 'sw-feed-head');
        head.appendChild(el('span', 'sw-when', when(ev.occurredAt)));
        head.appendChild(el('span', 'sw-plat', PLATFORM[ev.platform] || ev.platform || ''));
        if (ev.test) head.appendChild(el('span', 'sw-tag', 'Test'));
        li.appendChild(head);
        li.appendChild(el('p', 'sw-feed-text', ev.text || ev.type));
        if (ev.message && ev.type !== 'redemption') li.appendChild(el('p', 'sw-feed-msg', ev.message));
        if (ev.id && ALERTABLE[ev.type]) {
            var b = el('button', 'btn btn-secondary btn-sm sw-feed-replay', 'Replay');
            b.type = 'button';
            b.setAttribute('aria-label', 'Replay the alert: ' + (ev.text || ev.type));
            b.addEventListener('click', function () { replay(b, ev.id); });
            li.appendChild(b);
        }
        return li;
    }
    function addEvent(ev, live) {
        if (!feed || !ev || HIDDEN[ev.type]) return;
        if (ev.id) { if (seenEvents[ev.id]) return; seenEvents[ev.id] = 1; }
        if (live && paused) { held.push(ev); pauseBtn.textContent = 'Resume (' + held.length + ' new)'; return; }
        var empty = feed.querySelector('.sw-feed-empty');
        if (empty) feed.removeChild(empty);
        var li = eventItem(ev);
        var f = filter ? filter.value : '';
        li.hidden = !!f && li.getAttribute('data-group') !== f;
        if (live) feed.insertBefore(li, feed.firstChild); else feed.appendChild(li);
        while (feed.children.length > MAX_FEED) feed.removeChild(feed.lastChild);
    }
    if (filter) filter.addEventListener('change', applyFilter);
    if (pauseBtn) pauseBtn.addEventListener('click', function () {
        paused = !paused;
        pauseBtn.setAttribute('aria-pressed', paused ? 'true' : 'false');
        if (!paused) { var h = held; held = []; h.forEach(function (ev) { addEvent(ev, true); }); }
        pauseBtn.textContent = paused ? 'Resume' : 'Pause';
    });
    function loadEvents() {
        if (!feed) return;
        api('GET', '/stream/bot/api/events?limit=120').then(function (r) {
            feed.textContent = '';
            if (!r.ok) { feed.appendChild(el('li', 'sw-feed-empty', errText(r, 'Your events could not be loaded.'))); return; }
            (r.data.events || []).forEach(function (ev) { addEvent(ev, false); });
            if (!feed.children.length) feed.appendChild(el('li', 'sw-feed-empty', 'Nothing yet. New events show here the moment they arrive.'));
        });
    }

    // ── chat ──
    var chat = $('swl-chat');
    var panel = { platforms: [], mod: {} };
    var seenChat = {};
    /** What an app does on YouTube is counted; the note is there when the channel's share of the day gets short. */
    function drawNote() {
        var yt = $('swl-say-platform').value === 'youtube';
        var u = panel.youtubeUse;
        $('swl-say-text').maxLength = yt ? 200 : 500;
        var note = !yt || !u ? '' : [u.live ? '' : 'You are not live on YouTube, and it has a chat only while you stream.', u.note].filter(Boolean).join(' ');
        $('swl-say-note').hidden = !note;
        $('swl-say-note').textContent = note;
    }
    /** Going live and the day's count change while the page is open. */
    function freshNote() {
        drawNote();
        if ($('swl-say-platform').value === 'youtube') api('GET', '/stream/bot/api/chat/panel').then(function (r) { if (r.ok) { panel.youtubeUse = r.data.youtubeUse; drawNote(); } });
    }
    if (chat) $('swl-say-platform').addEventListener('change', freshNote);
    async function moderate(btn, line, action) {
        if (action === 'ban' && !await CFDialog.ask('Ban ' + (line.user && line.user.name ? line.user.name : 'this viewer') + ' on ' + (PLATFORM[line.platform] || line.platform) + '?', 'Ban them')) return;
        btn.disabled = true;
        say('swl-chat-status', 'Working…');
        api('POST', '/stream/bot/api/chat/moderate', {
            platform: line.platform, action: action, messageId: line.metadata && line.metadata.messageId ? String(line.metadata.messageId) : null,
            userId: line.user && line.user.id ? String(line.user.id) : null, seconds: action === 'timeout' ? 600 : null,
        }).then(function (r) {
            btn.disabled = false;
            if (line.platform === 'youtube') freshNote();
            if (!r.ok) { say('swl-chat-status', errText(r, 'That did not work.'), 'bad'); return; }
            say('swl-chat-status', action === 'delete' ? 'Message deleted.' : action === 'timeout' ? 'Timed out for 10 minutes.' : 'Banned.', 'ok');
            if (action !== 'timeout') btn.closest('.sw-chat-line').classList.add('is-gone');
        });
    }
    function chatLine(ev, live) {
        if (!chat || !ev) return;
        var mid = ev.metadata && ev.metadata.messageId ? String(ev.metadata.messageId) : (ev.id ? 'e' + ev.id : null);
        if (mid) { if (seenChat[mid]) return; seenChat[mid] = 1; }
        var empty = chat.querySelector('.sw-feed-empty');
        if (empty) chat.removeChild(empty);
        var li = el('li', 'sw-chat-line');
        var p = el('p', 'sw-chat-text');
        p.appendChild(el('span', 'sw-when', when(ev.occurredAt)));
        p.appendChild(el('span', 'sw-plat', PLATFORM[ev.platform] || ev.platform || ''));
        p.appendChild(el('strong', 'sw-chat-name', (ev.user && ev.user.name) || 'Someone'));
        p.appendChild(document.createTextNode(' ' + (ev.message || '')));
        li.appendChild(p);
        var roles = (ev.user && ev.user.roles) || [];
        var canAct = panel.platforms.indexOf(ev.platform) >= 0 && roles.indexOf('broadcaster') < 0;
        var twitchOk = ev.platform !== 'twitch' || panel.mod.connected;
        if (canAct && twitchOk) {
            var tools = el('div', 'sw-chat-tools');
            var name = (ev.user && ev.user.name) || 'this viewer';
            [['delete', 'Delete', ev.platform !== 'twitch' || panel.mod.delete], ['timeout', 'Time out', ev.platform !== 'twitch' || panel.mod.ban], ['ban', 'Ban', ev.platform !== 'twitch' || panel.mod.ban]].forEach(function (a) {
                if (!a[2]) return;
                if (a[0] === 'delete' && !(ev.metadata && ev.metadata.messageId)) return;
                if (a[0] !== 'delete' && !(ev.user && ev.user.id)) return;
                var b = el('button', 'btn btn-secondary btn-sm', a[1]);
                b.type = 'button';
                b.setAttribute('aria-label', a[1] + ': ' + name);
                b.addEventListener('click', function () { moderate(b, ev, a[0]); });
                tools.appendChild(b);
            });
            if (tools.children.length) li.appendChild(tools);
        }
        var atBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 40;
        chat.appendChild(li);
        while (chat.children.length > MAX_CHAT) chat.removeChild(chat.firstChild);
        if (!live || atBottom) chat.scrollTop = chat.scrollHeight;
    }
    function loadChat() {
        if (!chat) return Promise.resolve();
        return api('GET', '/stream/bot/api/chat/panel').then(function (r) {
            if (r.ok) panel = r.data;
            var sel = $('swl-say-platform');
            sel.textContent = '';
            (panel.platforms || []).forEach(function (p) { var o = el('option', '', PLATFORM[p] || p); o.value = p; sel.appendChild(o); });
            var can = (panel.platforms || []).length > 0;
            if (!can) { var o = el('option', '', 'No channel linked'); o.value = ''; sel.appendChild(o); }
            sel.disabled = !can; $('swl-say-text').disabled = !can; $('swl-say-send').disabled = !can;
            drawNote();
            if (panel.platforms && panel.platforms.indexOf('twitch') >= 0 && !(panel.mod && panel.mod.connected)) say('swl-chat-status', panel.reconnect || 'Reconnect Twitch to allow moderation', 'warn');
            return api('GET', '/stream/bot/api/events?type=chat&limit=60');
        }).then(function (r) {
            chat.textContent = '';
            var list = (r && r.ok && r.data.events) || [];
            list.slice().reverse().forEach(function (ev) { chatLine(ev, false); });
            if (!chat.children.length) chat.appendChild(el('li', 'sw-feed-empty', panel.storeChat ? 'No chat yet.' : 'Chat history is off on Connections, so lines show here from now on.'));
        });
    }
    var form = $('swl-say');
    if (form) form.addEventListener('submit', function (e) {
        e.preventDefault();
        var text = $('swl-say-text').value.trim();
        var platform = $('swl-say-platform').value;
        if (!text || !platform) return;
        $('swl-say-send').disabled = true;
        api('POST', '/stream/bot/api/chat/say', { platform: platform, text: text }).then(function (r) {
            $('swl-say-send').disabled = false;
            if (platform === 'youtube') freshNote();
            if (!r.ok) { say('swl-chat-status', errText(r, 'The message was not sent.'), 'bad'); return; }
            $('swl-say-text').value = '';
            say('swl-chat-status', 'Sent to ' + (PLATFORM[platform] || platform) + '.', 'ok');
        });
    });

    // ── the live stream of events ──
    var es = null;
    var pill = $('swl-feed-pill');
    function setPill(text, ok) { if (pill) { pill.textContent = text; pill.className = 'cf-pill' + (ok ? ' is-ok' : ''); } }
    function connect() {
        if (!window.EventSource) { setPill('Not supported'); return; }
        es = new EventSource('/stream/bot/api/feed');
        es.addEventListener('open', function () { setPill('Live', true); });
        es.addEventListener('error', function () { setPill('Reconnecting'); });
        es.addEventListener('closed', function () {
            setPill('Paused');
            if (es) es.close();
            notice('This page stopped updating because the feed is open in too many tabs or docks. Close one, then reload this page.');
        });
        es.addEventListener('message', function (e) {
            var ev;
            try { ev = JSON.parse(e.data); } catch (x) { return; }
            if (!ev || typeof ev !== 'object') return;
            if (ev.type === 'chat') chatLine(ev, true);
            else { addEvent(ev, true); if (GROUP[ev.type] || ev.type === 'stream.online' || ev.type === 'stream.offline') sessionSoon(); }
        });
    }

    // ── chat poll ──
    var pollId = null;
    function loadPoll() {
        if (!$('swl-poll')) return;
        api('GET', '/stream/bot/api/overlays').then(function (r) {
            var p = r.ok ? (r.data.overlays || []).filter(function (o) { return o.type === 'poll'; })[0] : null;
            pollId = p ? p.id : null;
            $('swl-poll').hidden = !p;
            $('swl-poll-none').hidden = !!p || !r.ok;
        });
    }
    function poll(body) {
        if (!pollId) return;
        say('swl-poll-status', body.action === 'end' ? 'Ending…' : 'Starting…');
        api('POST', '/stream/bot/api/overlays/' + encodeURIComponent(pollId) + '/chat-poll', body).then(function (r) {
            if (!r.ok) { say('swl-poll-status', errText(r, 'Could not do that.'), 'bad'); return; }
            say('swl-poll-status', body.action === 'end' ? 'Ended. The result stays up for a while.' : 'Running. Chat can vote now.', 'ok');
        });
    }
    if ($('swl-poll-start')) $('swl-poll-start').addEventListener('click', function () {
        poll({ action: 'start', title: $('swl-poll-q').value, options: $('swl-poll-opts').value.split(/\r?\n/), durationSec: Number($('swl-poll-sec').value) || 60 });
    });
    if ($('swl-poll-end')) $('swl-poll-end').addEventListener('click', function () { poll({ action: 'end' }); });

    // A preview without a server (render tests and screenshots) draws invented data through window.__swlDemo.
    window.__swlDemo = function (d) {
        if (d.panel) panel = d.panel;
        if (feed) { feed.textContent = ''; (d.events || []).forEach(function (ev) { addEvent(ev, false); }); }
        if (chat) { chat.textContent = ''; (d.chat || []).forEach(function (ev) { chatLine(ev, false); }); }
    };
    if (page.demo) return;
    loadSession();
    setInterval(loadSession, 60000);
    loadEvents();
    loadChat().then(connect, connect);
    loadPoll();
})();
