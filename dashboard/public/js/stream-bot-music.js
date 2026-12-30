/*
 * /stream/bot/music (views/stream-bot/music.ejs): queue, controls, settings, bans, playlists, commands, player link.
 * Every element is built with createElement and textContent; page data is read from <script id="sbm-data"> as text.
 * /js/csrf.js (loaded first) adds the CSRF header to every state-changing fetch.
 */
(function () {
    'use strict';
    var main = document.getElementById('main-content');
    if (!main || main.getAttribute('data-sb-page') !== 'music') return;

    function $(id) { return document.getElementById(id); }
    function el(tag, props, children) {
        var n = document.createElement(tag);
        props = props || {};
        if (props.className) n.className = props.className;
        if (props.text != null) n.textContent = String(props.text);
        if (props.attrs) Object.keys(props.attrs).forEach(function (k) { if (props.attrs[k] != null && props.attrs[k] !== false) n.setAttribute(k, props.attrs[k] === true ? '' : String(props.attrs[k])); });
        (children || []).forEach(function (c) { if (c) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
        return n;
    }
    function clear(n) { while (n && n.firstChild) n.removeChild(n.firstChild); }
    function setStatus(node, text, tone) {
        if (!node) return;
        node.textContent = text || '';
        node.classList.remove('is-ok', 'is-bad', 'is-warn');
        if (tone) node.classList.add('is-' + tone);
    }
    function send(method, url, body) {
        return fetch(url, { method: method, credentials: 'same-origin', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
            .then(function (res) { return res.json().catch(function () { return {}; }).then(function (data) { return { ok: res.ok && data && data.ok !== false, status: res.status, data: data || {} }; }); })
            .catch(function () { return { ok: false, status: 0, data: { error: 'Could not reach CertiFried. Check your connection and try again.' } }; });
    }
    function errorText(r, fallback) { return r.status === 401 ? 'You are signed out. Sign in again and retry.' : ((r.data && r.data.error) || fallback); }
    function notice(text, tone) {
        var box = $('sbm-msg');
        if (!box) return;
        $('sbm-msg-text').textContent = text;
        box.hidden = !text;
        box.classList.toggle('cf-notice--danger', tone === 'bad');
    }
    function readData() { try { return JSON.parse(($('sbm-data') || {}).textContent || '{}') || {}; } catch (e) { return {}; } }

    // ── queue ──
    var waiting = 0;
    function requestItem(r, actions) {
        var meta = [r.artist || '', r.viewer ? 'requested by ' + r.viewer : '', r.length || '', r.explicit === true ? 'explicit' : '', r.playlist ? 'from ' + r.playlist : ''].filter(Boolean);
        var left = el('div', { className: 'cf-list-main' }, [el('p', { className: 'cf-list-title', text: r.title }), el('p', { className: 'cf-list-meta' }, meta.map(function (m) { return el('span', { text: m }); }))]);
        var right = el('div', { className: 'cf-list-actions' }, actions.map(function (a) {
            var b = el('button', { className: 'btn btn-secondary btn-sm', text: a[1], attrs: { type: 'button' } });
            b.addEventListener('click', function () { decide(r.id, a[0], b); });
            return b;
        }));
        return el('div', { className: 'cf-list-item' }, [left, right]);
    }
    function renderQueue(state) {
        var p = $('sbm-pending'), q = $('sbm-queued');
        clear(p); clear(q);
        if (state.pending && state.pending.length) {
            p.appendChild(el('p', { className: 'cf-row-label', text: 'Waiting for approval (' + state.pending.length + ')' }));
            state.pending.forEach(function (r) { p.appendChild(requestItem(r, [['approve', 'Approve'], ['deny', 'Deny']])); });
        }
        q.appendChild(el('p', { className: 'cf-row-label', text: state.queued && state.queued.length ? 'Up next (' + state.queued.length + ')' : (state.upNext && state.upNext.length ? 'No requests waiting.' : 'Nothing is in the queue.') }));
        (state.queued || []).forEach(function (r) { q.appendChild(requestItem(r, [['remove', 'Remove']])); });
        // what autoplay has lined up after the requests (the rest of the Spotify list, similar songs already found)
        if (state.upNext && state.upNext.length) {
            q.appendChild(el('p', { className: 'cf-row-label', text: (state.queued && state.queued.length ? 'Then' : 'Up next') + ', picked for you (' + state.upNext.length + ')' }));
            state.upNext.forEach(function (a) {
                q.appendChild(el('p', { className: 'cf-row-desc', text: a.title + (a.artist ? ' - ' + a.artist : '') + (a.length ? ' (' + a.length + ')' : '') + ' · ' + a.from }));
            });
        }
        if (state.vod && $('sbm-vod')) $('sbm-vod').textContent = state.vod.line;
        if ($('sbm-now')) {
            var n = state.now;
            $('sbm-now').textContent = n ? n.title + (n.artist ? ' by ' + n.artist : '') + (n.requester ? ' (requested by ' + n.requester + ')' : '') + (n.paused ? ', paused' : '') : 'Nothing';
        }
        waiting = (state.pending ? state.pending.length : 0) + (state.queued ? state.queued.length : 0);
        if ($('sbm-clear')) $('sbm-clear').disabled = !waiting;
        if ($('sbm-clear-question')) $('sbm-clear-question').textContent = 'Clear ' + waiting + ' waiting song' + (waiting === 1 ? '' : 's') + '?';
        if (!waiting && $('sbm-clear-confirm')) $('sbm-clear-confirm').hidden = true;
        if ($('sbm-player')) $('sbm-player').textContent = state.overlays ? 'Connected.' : 'Not connected. CertiFried Studio adds the "CertiFried Music" browser source to OBS for you; it can also be added by hand with the link below.';
    }
    function refresh() {
        return send('GET', '/stream/bot/api/music/state').then(function (r) { if (r.ok) renderQueue(r.data); });
    }
    function decide(id, action, btn) {
        btn.disabled = true;
        send('POST', '/stream/bot/api/music/requests/' + encodeURIComponent(id) + '/' + action).then(function (r) {
            btn.disabled = false;
            if (!r.ok) return notice(errorText(r, 'That did not work.'), 'bad');
            notice('');
            refresh();
        });
    }

    // "Clear all": an in-page confirm with the live count, then every waiting request goes (the song playing stays).
    var clearBtn = $('sbm-clear'), clearBox = $('sbm-clear-confirm');
    if (clearBtn && clearBox) {
        clearBtn.addEventListener('click', function () { if (!waiting) return; clearBox.hidden = false; $('sbm-clear-no').focus(); });
        $('sbm-clear-no').addEventListener('click', function () { clearBox.hidden = true; clearBtn.focus(); });
        $('sbm-clear-yes').addEventListener('click', function () {
            var yes = $('sbm-clear-yes');
            yes.disabled = true;
            send('POST', '/stream/bot/api/music/requests/clear').then(function (r) {
                yes.disabled = false;
                clearBox.hidden = true;
                if (!r.ok) return notice(errorText(r, 'The queue was not cleared.'), 'bad');
                notice(r.data.count ? 'Cleared ' + r.data.count + ' song' + (r.data.count === 1 ? '' : 's') + ' from the queue.' : 'The queue was already empty.');
                refresh();
            });
        });
    }

    // ── controls ──
    Array.prototype.forEach.call(document.querySelectorAll('[data-control]'), function (b) {
        b.addEventListener('click', function () {
            var action = b.getAttribute('data-control');
            setStatus($('sbm-status'), 'Working…');
            send('POST', '/stream/bot/api/music/control', { action: action }).then(function (r) {
                if (!r.ok) return setStatus($('sbm-status'), errorText(r, 'That did not work.'), 'bad');
                var res = r.data.result;
                setStatus($('sbm-status'), res === 'held' ? 'Waiting for VOD protection.' : res === 'idle' ? 'Nothing to play.' : res === 'nothing' ? 'Nothing is playing.' : 'Done.', res === 'held' ? 'warn' : 'ok');
                setTimeout(refresh, 600);
            });
        });
    });

    var shuffleBtn = $('sbm-shuffle-btn');
    if (shuffleBtn) shuffleBtn.addEventListener('click', function () {
        var on = shuffleBtn.getAttribute('aria-pressed') !== 'true';
        send('POST', '/stream/bot/api/music/shuffle', { on: on }).then(function (r) {
            if (!r.ok) return setStatus($('sbm-status'), errorText(r, 'That did not work.'), 'bad');
            shuffleBtn.setAttribute('aria-pressed', r.data.shuffle ? 'true' : 'false');
            shuffleBtn.textContent = 'Shuffle: ' + (r.data.shuffle ? 'on' : 'off');
            if ($('sbm-shuffle')) $('sbm-shuffle').checked = !!r.data.shuffle;
            setStatus($('sbm-status'), r.data.shuffle ? 'Playlists shuffle from the next song.' : 'Playlists play in order from the next song.', 'ok');
        });
    });

    function formPost(form, url, body, statusNode, okText) {
        setStatus(statusNode, 'Working…');
        return send('POST', url, body).then(function (r) {
            if (!r.ok) { setStatus(statusNode, errorText(r, 'That did not work.'), 'bad'); notice(errorText(r, 'That did not work.'), 'bad'); return r; }
            setStatus(statusNode, okText, 'ok');
            return r;
        });
    }

    var add = $('sbm-add-form');
    if (add) add.addEventListener('submit', function (e) {
        e.preventDefault();
        var input = $('sbm-add').value.trim();
        if (!input) return;
        send('POST', '/stream/bot/api/music/requests', { input: input }).then(function (r) {
            notice(r.ok ? (r.data.message || 'Added.') : errorText(r, 'That song could not be added.'), r.ok ? null : 'bad');
            if (r.ok) { $('sbm-add').value = ''; refresh(); }
        });
    });

    var copy = $('sbm-copy');
    if (copy) copy.addEventListener('click', function () {
        var f = $('sbm-overlay-url');
        f.select();
        (navigator.clipboard ? navigator.clipboard.writeText(f.value) : Promise.reject()).then(function () { notice('Copied.'); }, function () { notice('Select the link and copy it.'); });
    });
    // OBS without CertiFried Studio: the streamer confirms the music source is off their Twitch VOD track.
    function manualVod(on) {
        var track = $('sbm-mv-track') ? Number($('sbm-mv-track').value) : 0;
        var liveTrack = $('sbm-mv-live') ? Number($('sbm-mv-live').value) : 1;
        var confirmed = !!($('sbm-mv-confirm') && $('sbm-mv-confirm').checked);
        if (on && liveTrack === track) return notice('Your stream and your Twitch VOD cannot use the same track: viewers would hear nothing, or the music would end up in the VOD. Give Twitch VOD Track its own track in OBS (Settings, Output, Streaming).', 'bad');
        if (on && !confirmed) return notice('Tick the box once the CertiFried Music source is on the stream track and off the VOD track.', 'bad');
        send('POST', '/stream/bot/api/music/manual-vod', { on: on, track: track, liveTrack: liveTrack, confirm: confirmed }).then(function (r) {
            if (!r.ok) return notice(errorText(r, 'That was not saved.'), 'bad');
            notice(on ? 'Saved. Songs can play without CertiFried Studio now.' : 'Turned off. Songs wait for CertiFried Studio again.');
            window.setTimeout(function () { window.location.reload(); }, 1200);
        });
    }
    var mvSave = $('sbm-mv-save');
    if (mvSave) mvSave.addEventListener('click', function () { manualVod(true); });
    var mvOff = $('sbm-mv-off');
    if (mvOff) mvOff.addEventListener('click', function () { manualVod(false); });

    var rotate = $('sbm-rotate');
    if (rotate) rotate.addEventListener('click', async function () {
        if (!await CFDialog.ask('Make a new player link?', 'Make a new link', { text: 'The old one stops working, so OBS needs the new one. Studio updates it when it next connects.', keep: 'Keep this one', danger: true })) return;
        send('POST', '/stream/bot/api/music/overlay-key').then(function (r) {
            if (!r.ok) return notice(errorText(r, 'No new link was made.'), 'bad');
            $('sbm-overlay-url').value = r.data.url;
            notice('New link made. Update the browser source in OBS if Studio does not do it.');
        });
    });

    var cmd = $('sbm-cmd-form');
    if (cmd) cmd.addEventListener('submit', function (e) {
        e.preventDefault();
        send('POST', '/stream/bot/api/music/commands', { enabled: !!$('sbm-cmd-on').checked }).then(function (r) {
            if (!r.ok) return notice(errorText(r, 'The commands were not added.'), 'bad');
            notice(r.data.created + ' commands added.');
            setTimeout(function () { window.location.reload(); }, 800);
        });
    });

    var settings = $('sbm-settings');
    if (settings) settings.addEventListener('submit', function (e) {
        e.preventDefault();
        var f = settings.elements;
        var checks = function (name) { return Array.prototype.filter.call(settings.querySelectorAll('input[name="' + name + '"]'), function (x) { return x.checked; }).map(function (x) { return x.value; }); };
        var messages = {};
        Array.prototype.forEach.call(settings.querySelectorAll('[data-message]'), function (x) { if (x.value.trim()) messages[x.getAttribute('data-message')] = x.value.trim(); });
        var body = {
            open: f.open.checked, approval: f.approval.value, approvalBypass: checks('approvalBypass'), allowExplicit: f.allowExplicit.checked,
            sources: checks('sources'), maxPerUser: f.maxPerUser.value, maxQueue: f.maxQueue.value, limitBypass: checks('limitBypass'),
            maxDurationSec: f.maxDurationSec.value, allowDuplicates: f.allowDuplicates.checked, voteSkip: f.voteSkip.value, skipOwn: f.skipOwn.checked,
            removeOwn: f.removeOwn.checked, volume: f.volume.value, fallbackPlaylistId: f.fallbackPlaylistId.value || null, defaultPlaylistId: f.defaultPlaylistId.value || null,
            saveTo: f.saveTo ? (f.saveTo.value || null) : null, saveRequests: f.saveRequests ? f.saveRequests.checked : false, inOrder: f.shuffle ? !f.shuffle.checked : false,
            card: f.card.checked, mention: f.mention.checked, spotifyDirect: f.spotifyDirect.checked,
            radio: f.radio ? f.radio.checked : true, spotifyContinue: f.spotifyContinue ? f.spotifyContinue.checked : true, messages: messages,
        };
        formPost(settings, '/stream/bot/api/music/settings', body, $('sbm-set-status'), 'Saved.');
    });

    var linkStart = $('sbm-link-start');
    if (linkStart) linkStart.addEventListener('click', function () {
        setStatus($('sbm-link-status'), 'Starting…');
        send('POST', '/stream/bot/api/music/spotify/link').then(function (r) {
            if (!r.ok || !/^https:\/\/accounts\.spotify\.com\//.test(String(r.data.url || ''))) return setStatus($('sbm-link-status'), errorText(r, 'Linking could not start.'), 'bad');
            window.open(r.data.url, '_blank', 'noopener');
            setStatus($('sbm-link-status'), 'Agree in the Spotify tab, then paste the address it ends on.');
        });
    });
    var linkForm = $('sbm-link-form');
    if (linkForm) linkForm.addEventListener('submit', function (e) {
        e.preventDefault();
        var url = $('sbm-link-url').value.trim();
        if (!url) return setStatus($('sbm-link-status'), 'Paste the address first.', 'bad');
        send('POST', '/stream/bot/api/music/spotify/link/finish', { redirectUrl: url }).then(function (r) {
            if (!r.ok) return setStatus($('sbm-link-status'), errorText(r, 'Linking did not finish.'), 'bad');
            setStatus($('sbm-link-status'), 'Linked' + (r.data.account ? ' as ' + r.data.account : '') + '.', 'ok');
            setTimeout(function () { window.location.reload(); }, 1000);
        });
    });

    // The Spotify Web API link ("pick up where you left off"): the result of the sign-in comes back as ?spotify=…
    var spwResult = { linked: ['Spotify is connected. The music can now pick up where you left off.', null], declined: ['Spotify was not connected: the request was declined.', 'bad'],
        state: ['That Spotify sign-in expired or did not match. Press Connect Spotify again.', 'bad'], failed: ['Spotify could not be connected. Try again in a minute.', 'bad'],
        unavailable: ['Connecting Spotify is not available yet.', 'bad'] };
    try {
        var spw = new URLSearchParams(window.location.search).get('spotify');
        if (spw && spwResult[spw]) { notice(spwResult[spw][0], spwResult[spw][1]); window.history.replaceState(null, '', window.location.pathname); }
    } catch (e) { /* old browser: no message */ }
    var spwOff = $('sbm-spweb-disconnect');
    if (spwOff) spwOff.addEventListener('click', async function () {
        if (!await CFDialog.ask('Disconnect Spotify?', 'Disconnect', { text: 'The music stops picking up where you left off. To remove CertiFried from your Spotify account too, use "Manage apps" in your Spotify account.', keep: 'Stay connected' })) return;
        spwOff.disabled = true;
        send('POST', '/stream/bot/api/music/spotify/web/disconnect').then(function (r) {
            spwOff.disabled = false;
            if (!r.ok) return notice(errorText(r, 'Spotify was not disconnected.'), 'bad');
            window.location.reload();
        });
    });

    var ban = $('sbm-ban-form');
    if (ban) ban.addEventListener('submit', function (e) {
        e.preventDefault();
        var input = $('sbm-ban').value.trim();
        if (!input) return;
        send('POST', '/stream/bot/api/music/bans', { input: input, kind: $('sbm-ban-kind').value }).then(function (r) {
            if (!r.ok) return notice(errorText(r, 'Nothing was banned.'), 'bad');
            window.location.reload();
        });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-unban]'), function (b) {
        b.addEventListener('click', function () {
            send('DELETE', '/stream/bot/api/music/bans/' + encodeURIComponent(b.getAttribute('data-unban'))).then(function (r) {
                if (!r.ok) return notice(errorText(r, 'That did not work.'), 'bad');
                window.location.reload();
            });
        });
    });

    var imp = $('sbm-import-form');
    if (imp) imp.addEventListener('submit', function (e) {
        e.preventDefault();
        var url = $('sbm-import-url').value.trim();
        if (!url) return setStatus($('sbm-import-status'), 'Paste a playlist link.', 'bad');
        setStatus($('sbm-import-status'), 'Reading the playlist… this can take a minute for long ones.');
        send('POST', '/stream/bot/api/music/playlists', { url: url, name: $('sbm-import-name').value.trim() }).then(function (r) {
            if (!r.ok) return setStatus($('sbm-import-status'), errorText(r, 'The playlist was not imported.'), 'bad');
            setStatus($('sbm-import-status'), r.data.added + ' songs imported into ' + r.data.name + (r.data.full ? ' (it is full)' : '') + '.', 'ok');
            setTimeout(function () { window.location.reload(); }, 1200);
        });
    });
    var newList = $('sbm-newlist-form');
    if (newList) newList.addEventListener('submit', function (e) {
        e.preventDefault();
        send('POST', '/stream/bot/api/music/playlists/new', { name: $('sbm-newlist-name').value.trim() }).then(function (r) {
            if (!r.ok) { setStatus($('sbm-import-status'), errorText(r, 'The playlist was not made.'), 'bad'); $('sbm-newlist-name').focus(); return; }
            window.location.reload();
        });
    });
    var older = $('sbm-hist-older');
    if (older) older.addEventListener('click', function () {
        var rows = $('sbm-hist-rows');
        var labels = JSON.parse(rows.getAttribute('data-labels'));
        older.disabled = true;
        send('GET', '/stream/bot/api/music/history?before=' + encodeURIComponent(older.getAttribute('data-before'))).then(function (r) {
            older.disabled = false;
            if (!r.ok) { setStatus($('sbm-hist-status'), errorText(r, 'Older requests could not be loaded.'), 'bad'); return; }
            var list = r.data.requests;
            list.forEach(function (h) {
                var why = h.reason && ['failed', 'skipped'].indexOf(h.status) >= 0 ? ' (' + h.reason + ')' : '';
                rows.appendChild(el('tr', null, [el('td', { className: 'sb-wrap', text: h.title + (h.artist ? ' · ' + h.artist : '') }), el('td', { text: h.viewer }), el('td', { text: (labels[h.status] || h.status) + why }),
                    el('td', null, [el('time', { text: new Date(h.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }), attrs: { datetime: h.createdAt } })])]));
            });
            if (list.length) older.setAttribute('data-before', list[list.length - 1].id);
            older.hidden = list.length < 50;
            setStatus($('sbm-hist-status'), older.hidden ? 'That is everything.' : '');
        });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-play-playlist]'), function (b) {
        b.addEventListener('click', function () {
            send('POST', '/stream/bot/api/music/control', { action: 'playlist', id: b.getAttribute('data-play-playlist') }).then(function (r) {
                if (!r.ok || r.data.result !== 'ok') return notice(errorText(r, 'That playlist could not be played.'), 'bad');
                notice('Playing ' + b.getAttribute('data-name') + '. Requests still go first.');
            });
        });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-delete-playlist]'), function (b) {
        b.addEventListener('click', async function () {
            if (!await CFDialog.ask('Delete the playlist ' + b.getAttribute('data-name') + '?', 'Delete the playlist')) return;
            send('DELETE', '/stream/bot/api/music/playlists/' + encodeURIComponent(b.getAttribute('data-delete-playlist'))).then(function (r) {
                if (!r.ok) return notice(errorText(r, 'That did not work.'), 'bad');
                window.location.reload();
            });
        });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-show-items]'), function (b) {
        b.addEventListener('click', function () {
            var id = b.getAttribute('data-show-items');
            var box = document.querySelector('[data-items-for="' + id + '"]');
            if (!box) return;
            if (!box.hidden) { box.hidden = true; return; }
            send('GET', '/stream/bot/api/music/playlists/' + encodeURIComponent(id) + '/items').then(function (r) {
                clear(box);
                if (!r.ok) { box.appendChild(el('p', { className: 'cf-list-meta', text: errorText(r, 'The songs could not be loaded.') })); box.hidden = false; return; }
                if (!r.data.items.length) box.appendChild(el('p', { className: 'cf-list-meta', text: 'No songs yet.' }));
                r.data.items.forEach(function (it) {
                    var rm = el('button', { className: 'btn btn-secondary btn-sm', text: 'Remove', attrs: { type: 'button' } });
                    var row = el('div', { className: 'cf-list-item' }, [el('div', { className: 'cf-list-main' }, [el('p', { className: 'cf-list-title', text: it.title }), el('p', { className: 'cf-list-meta' }, [el('span', { text: it.artist || '' }), el('span', { text: it.length || '' })])]), el('div', { className: 'cf-list-actions' }, [rm])]);
                    rm.addEventListener('click', function () {
                        send('DELETE', '/stream/bot/api/music/playlist-items/' + encodeURIComponent(it.id)).then(function (x) { if (x.ok) row.remove(); else notice(errorText(x, 'That did not work.'), 'bad'); });
                    });
                    box.appendChild(row);
                });
                box.hidden = false;
            });
        });
    });

    renderQueue(readData().state || {});
    setInterval(function () { if (!document.hidden) refresh(); }, 8000);
})();
