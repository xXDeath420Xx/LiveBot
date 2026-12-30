/*
 * The web player (/player/:guildId, views/music-player.ejs; the answers come from dashboard/routes/music-player.js).
 * The page draws what the bot says: every button sends what was pressed and gets the new state back, and when somebody else
 * changes something the live socket says so and the page asks again. While it is on screen it also asks by itself now and
 * then, in case the socket is down. Titles and names are written as text, never as HTML. CSRF: /js/csrf.js,
 * which the page head loads.
 */
(function () {
    'use strict';
    var $ = function (id) { return document.getElementById(id); };
    var shut = $('mp-closed');
    if (shut && shut.hasAttribute('data-retry')) setTimeout(function () { location.reload(); }, 8000);
    var root = $('mp');
    if (!root || root.dataset.init) return;
    root.dataset.init = '1';

    var API = '/api/player/' + root.dataset.guild;
    // How much of the queue is drawn: "Show more" asks for more. On a phone the form to add a song comes below it, so a few.
    var songs = window.matchMedia && window.matchMedia('(max-width: 60rem)').matches ? 5 : 100;
    var state = null, since = 0, live = false, asking = null, again = false, dragged = null, mine = null, saving = null, before = 'history', found = [], foundOn = null, held = { volume: 0, loop: 0 };
    var words = { open: false, id: null, lines: null, at: -2, still: 0 };   // the lyrics: which song, its lines with times, the line that is sung
    var now = function () { return Date.now(); };

    /* ---- small things */
    function el(tag, attrs, children) {
        var e = document.createElement(tag);
        Object.keys(attrs || {}).forEach(function (k) {
            var v = attrs[k];
            if (v === false || v === null || v === undefined) return;
            if (k === 'text') e.textContent = v; else e.setAttribute(k, v === true ? '' : v);
        });
        (children || []).forEach(function (c) { if (c) e.appendChild(c); });
        return e;
    }
    /** Draw a list again only when it changed, and never between pressing a button in it and letting it go: that press would be lost. */
    var drawnAs = {}, pressing = false, later = false;
    function relist(box, key, rows) {
        if (pressing) { later = true; return false; }
        key = JSON.stringify(key);
        if (drawnAs[box.id] === key) return false;
        drawnAs[box.id] = key;
        fill(box, rows());
        return true;
    }
    function fill(box, children) { while (box.firstChild) box.removeChild(box.firstChild); children.forEach(function (c) { box.appendChild(c); }); }
    function clock(seconds) {
        var s = Math.max(0, Math.floor(seconds)), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, two = function (n) { return (n < 10 ? '0' : '') + n; };
        return h ? h + ':' + two(m) + ':' + two(s % 60) : m + ':' + two(s % 60);
    }
    function counted(n, one, many) { return n + ' ' + (n === 1 ? one : many); }
    var quiet = null;
    function say(where, text, bad) {
        var p = $(where);
        p.textContent = text || '';
        p.classList.toggle('is-bad', !!bad);
        if (where !== 'mp-status') return;
        clearTimeout(quiet);   // the line at the top stays in view while it says something, so it goes by itself
        if (text) quiet = setTimeout(function () { p.textContent = ''; }, bad ? 15000 : 6000);
    }
    function each(list, fn) { Array.prototype.forEach.call(list, fn); }

    function call(method, path, body) {
        return fetch(API + path, { method: method, credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
            .then(function (r) {
                return r.json().catch(function () { return {}; }).then(function (d) {
                    if (r.ok) return d;
                    throw new Error(d.error || 'That did not work (' + r.status + '). Reload the page and try again.');
                });
            }, function () { throw new Error('No connection. This page tries again by itself.'); });
    }

    /* ---- one song as a row */
    function title(song) {
        return /^https?:\/\//i.test(song.url || '') ? el('a', { href: song.url, target: '_blank', rel: 'noopener noreferrer', text: song.title }) : el('span', { text: song.title });
    }
    function button(act, text, label, extra) {
        return el('button', Object.assign({ type: 'button', 'class': 'btn btn-secondary btn-sm', 'data-act': act, 'aria-label': label, title: label, text: text }, extra || {}));
    }
    /** `lead` is the place in the queue. The length is there twice: where the row has no room for a column, it ends the second line. */
    function songRow(song, lead, buttons) {
        var long = song.seconds ? clock(song.seconds) : '';
        var about = [song.author, song.by ? 'asked for by ' + song.by : ''].filter(Boolean).join(', ');
        return el('li', { 'class': 'mp-song' + (buttons.length > 2 ? ' mp-song--many' : ''), 'data-id': song.id }, [
            el('span', { 'class': 'mp-lead', text: lead || '' }),
            el('span', { 'class': 'mp-name' }, [title(song), el('small', {}, [el('span', { text: about }), long ? el('span', { 'class': 'mp-in', text: (about ? ', ' : '') + long }) : null])]),
            el('span', { 'class': 'mp-long', text: long }),
            el('span', { 'class': 'mp-acts' }, buttons),
        ]);
    }
    /** Add and Save, for a song that is not in the queue: number i of the list `from`. */
    function offers(song, i, from) {
        return [button('again', 'Add', 'Add ' + song.title + ' to the queue', { 'data-i': i, 'data-from': from, disabled: !!state.you.add }),
            button('save', 'Save', 'Save ' + song.title + ' to a playlist', { 'data-i': i, 'data-from': from })];
    }

    /* ---- drawing */
    /** Moves the line along between two answers. @returns whether the song should be over by now */
    function place() {
        var n = state && state.now;
        if (!n) return false;
        var at = n.position + (n.paused ? 0 : now() - since), total = n.seconds * 1000;
        if (total) at = Math.min(at, total);
        $('mp-fill').style.width = total ? (100 * at / total).toFixed(2) + '%' : '0';
        $('mp-line').hidden = !total;
        $('mp-time').textContent = (n.talk ? '' : total ? clock(at / 1000) + ' of ' + clock(n.seconds) : clock(at / 1000) + ', no fixed length') + (n.paused ? ' (paused)' : '');
        return !!total && !n.paused && at >= total;
    }

    /** The lyrics of the song that plays, while they are open. A line at a time stands out, and the box moves along unless somebody scrolls in it. */
    function readAlong() {
        var box = $('mp-lyrics'), n = state && state.now;
        if (!words.open || !n || words.id !== n.id || !words.lines) return;
        var ms = n.position + (n.paused ? 0 : now() - since) + 250, at = -1;
        while (at + 1 < words.lines.length && words.lines[at + 1].at <= ms) at++;
        if (at === words.at) return;
        words.at = at;
        each(box.querySelectorAll('.is-now'), function (p) { p.classList.remove('is-now'); p.removeAttribute('aria-current'); });
        var line = box.querySelectorAll('p.mp-verse')[Math.max(0, at)];
        if (!line) return;
        if (at >= 0) { line.classList.add('is-now'); line.setAttribute('aria-current', 'true'); }
        if (now() > words.still) box.scrollTop = line.offsetTop - box.clientHeight / 2 + line.clientHeight / 2;
    }
    function loadLyrics() {
        var id = state.now.id, box = $('mp-lyrics');
        words.id = id; words.lines = null; words.at = -2;
        fill(box, [el('p', { 'class': 'mp-note', text: 'Looking for the lyrics...' })]);
        var into = function (children) { if (words.id === id) { fill(box, children); box.scrollTop = 0; words.at = -2; readAlong(); } };
        return call('GET', '/lyrics').then(function (d) {
            if (words.id !== id || (d.id && d.id !== id)) return;   // another song has started meanwhile
            if (d.note) return into([el('p', { 'class': 'mp-note', text: d.note })]);
            words.lines = d.lines;
            into((d.lines ? d.lines.map(function (l) { return el('p', { 'class': 'mp-verse', text: l.text || '\u2026' }); }) : [el('p', { 'class': 'mp-still', text: d.text })])
                .concat(el('p', { 'class': 'mp-note', text: 'Lyrics from ' + d.source + '.' + (d.lines ? '' : ' Without times, so the text stands still.') })));
        }, function (err) { into([el('p', { 'class': 'mp-note', text: err.message })]); });
    }
    function drawLyrics() {
        var open = words.open && !!state.now, b = root.querySelector('[data-act="lyrics"]');
        b.setAttribute('aria-expanded', String(open));
        b.disabled = !!(state.now && state.now.talk);
        $('mp-lyrics').hidden = !open;
        if (open && words.id !== state.now.id) loadLyrics();
        else readAlong();
    }

    function drawNow() {
        var n = state.now, you = state.you, may = !you.control;
        $('mp-where').textContent = state.channel ? 'In the voice channel ' + state.channel + '.' : '';
        $('mp-silent').hidden = !!n;
        $('mp-now').hidden = $('mp-controls').hidden = !n;
        $('mp-silent-title').textContent = state.hidden ? 'The bot is in a voice channel you cannot see.' : 'Nothing is playing.';
        $('mp-silent-text').textContent = state.hidden ? 'What plays there is shown to people who can see that channel.' : you.add ? '' : 'Add a song, and the bot joins your voice channel.';
        var why = n ? you.control : you.add;
        $('mp-why').hidden = !why;
        $('mp-why').textContent = why || '';
        if (!n) return;

        relist($('mp-name'), [n.title, n.url], function () { return [title(n)]; });
        $('mp-by').textContent = [n.author, n.by ? 'asked for by ' + n.by : ''].filter(Boolean).join(', ');
        var cover = $('mp-cover');
        cover.hidden = !n.thumbnail;
        if (n.thumbnail && cover.getAttribute('src') !== n.thumbnail) cover.setAttribute('src', n.thumbnail);

        var pause = root.querySelector('[data-act="pause"]'), skip = root.querySelector('[data-act="skip"]'), v = state.vote;
        pause.textContent = n.paused ? 'Resume' : 'Pause';
        pause.disabled = root.querySelector('[data-act="stop"]').disabled = !may;
        skip.textContent = you.skip === 'vote' ? 'Vote to skip' + (v ? ' (' + v.votes + ' of ' + v.needed + ')' : '') : 'Skip';
        skip.disabled = !you.skip || (you.skip === 'vote' && !!v && v.voted);
        var loop = $('mp-loop'), volume = $('mp-volume');
        loop.disabled = volume.disabled = !may || !!n.direct;
        // Not under the hand of somebody who is choosing.
        if (now() > held.loop) loop.value = state.loop;
        if (now() > held.volume) { volume.value = state.volume === null ? 100 : state.volume; $('mp-level').textContent = state.volume === null ? '' : state.volume + '%'; }
        place();
    }

    function drawQueue() {
        if (dragged) { later = true; return; }   // drawn when the song is let go
        var may = !state.you.control, box = $('mp-queue'), last = state.total - 1;
        var here = document.activeElement && box.contains(document.activeElement) && document.activeElement.closest('li');
        var kept = here ? { id: here.dataset.id, at: Array.prototype.indexOf.call(box.children, here), act: document.activeElement.dataset.act } : null;
        var again = relist(box, [may, last, state.queue], function () { return state.queue.map(function (song, i) {
            var row = songRow(song, String(i + 1), may ? [
                button('up', '\u2191', 'Move ' + song.title + ' up', { disabled: i === 0 }),
                button('down', '\u2193', 'Move ' + song.title + ' down', { disabled: i === last }),
                button('remove', '\u00d7', 'Remove ' + song.title + ' from the queue'),
            ] : [button('save', 'Save', 'Save ' + song.title + ' to a playlist', { 'data-i': i, 'data-from': 'queue' })]);
            if (may) row.setAttribute('draggable', 'true');
            return row;
        }); });
        if (kept && again) {   // the button that was pressed keeps the focus on the same song, or on the one that took its place
            var row = Array.prototype.filter.call(box.children, function (r) { return r.dataset.id === kept.id; })[0] || box.children[Math.min(kept.at, box.children.length - 1)];
            var b = row && (row.querySelector('[data-act="' + kept.act + '"]:not([disabled])') || row.querySelector('button:not([disabled])'));
            (b || $('mp-query')).focus();
        }
        var all = state.queue.length === state.total;
        $('mp-queue-empty').hidden = state.total > 0 || !!state.hidden;
        $('mp-queue-acts').hidden = !may || !state.total;
        $('mp-more').hidden = all;
        var long = all ? state.queue.reduce(function (sum, t) { return sum + t.seconds; }, 0) : 0;
        $('mp-waiting').textContent = !state.total ? '' : counted(state.total, 'song', 'songs') + (long ? ', ' + clock(long) : '') + (all ? '' : ', the first ' + state.queue.length + ' are shown');
    }

    function drawBefore() {
        var lists = { history: state.history || [], asked: (mine && mine.asked) || [] }, other = before === 'history' ? 'asked' : 'history';
        $('mp-before').hidden = !lists.history.length && !lists.asked.length;
        if (!lists[before].length && lists[other].length && !$('mp-before').dataset.chosen) before = other;
        each(root.querySelectorAll('[data-before]'), function (b) { b.setAttribute('aria-pressed', String(b.dataset.before === before)); });
        relist($('mp-history'), [before, !!state.you.add, lists[before]], function () { return lists[before].map(function (s, i) { return songRow({ title: s.title, author: s.author, url: s.url, seconds: s.seconds }, null, offers(s, i, before)); }); });
        $('mp-history-empty').hidden = lists[before].length > 0;
    }

    function drawFound() {
        relist($('mp-found'), [!!state.you.add, found], function () { return found.map(function (s, i) { return songRow(s, null, offers(s, i, 'found')); }); });
        $('mp-youtube').hidden = foundOn !== 'spotify';
    }

    function show(next) {
        state = next;
        state.queue = state.queue.slice(0, songs);
        since = now();
        drawNow(); drawLyrics(); drawQueue(); drawBefore(); drawFound();
        root.querySelector('[data-act="add"]').disabled = !!state.you.add;
        each(root.querySelectorAll('[data-act="play"], [data-act="one"]'), function (b) { b.disabled = !!state.you.add || b.hasAttribute('data-empty'); });
    }

    /* ---- asking and pressing */
    function refresh() {
        if (asking) { again = true; return asking; }
        asking = call('GET', '/state?songs=' + songs).then(function (d) {
            if (root.dataset.lost) { delete root.dataset.lost; say('mp-status', ''); }
            show(d.state);
        }, function (err) { root.dataset.lost = '1'; say('mp-status', err.message, true); }).then(function () {
            asking = null;
            if (again) { again = false; return refresh(); }
        });
        return asking;
    }
    function act(action, more, where) {
        where = where || 'mp-status';
        return call('POST', '/do', Object.assign({ action: action, songs: songs }, more)).then(function (d) {
            say(where, d.message, !d.ok);
            if (d.state && !d.state.closed) show(d.state);
            return d.ok;
        }, function (err) { say(where, err.message, true); return false; });
    }
    function add(query, what) {
        say('mp-add-status', 'Looking up ' + (what || (/^https?:\/\//i.test(query) ? 'your link' : query)) + '...');
        return act('add', { query: query }, 'mp-add-status');
    }
    function look(where) {
        var q = $('mp-query').value.trim();
        if (!q) { say('mp-add-status', 'Type the name of a song first.', true); $('mp-query').focus(); return null; }
        say('mp-add-status', 'Looking for ' + q + '...');
        return call('GET', '/search?q=' + encodeURIComponent(q) + (where ? '&from=' + where : '')).then(function (d) {
            found = d.songs || [];
            foundOn = d.from;
            drawFound();
            say('mp-add-status', found.length ? '' : 'Nothing was found.', !found.length);
        }, function (err) { say('mp-add-status', err.message, true); });
    }
    function move(b, by) {
        var id = b.closest('li').dataset.id, at = state.queue.map(function (s) { return s.id; }).indexOf(id);
        return at < 0 ? null : act('move', { id: id, to: at + by });
    }

    /* ---- playlists */
    var failed = function (err) { say('mp-status', err.message, true); };
    var listOf = function (id) { return mine.playlists.filter(function (l) { return l.id === Number(id); })[0]; };

    function loadMine() { return call('GET', '/mine').then(function (d) { mine = d; drawLists(); drawBefore(); }, failed); }
    function drawLists() {
        var open = {};
        each(root.querySelectorAll('#mp-lists details[open]'), function (d) { open[d.dataset.list] = true; });
        fill($('mp-lists'), mine.playlists.map(function (l) {
            var body = el('div', { 'class': 'cf-expand-body' });
            var d = el('details', { 'class': 'cf-expand', 'data-list': l.id }, [el('summary', {}, [el('span', { text: l.name }), el('span', { 'class': 'mp-count', text: counted(l.count, 'song', 'songs') })]), body]);
            d.addEventListener('toggle', function () { if (d.open && !body.firstChild) openList(l, body); });
            if (open[l.id]) d.open = true;
            return d;
        }));
        $('mp-lists-empty').hidden = mine.playlists.length > 0;
    }
    function openList(l, body) {
        fill(body, [el('p', { 'class': 'cf-row-desc', text: 'Loading...' })]);
        return call('GET', '/playlists/' + l.id).then(function (d) {
            var list = d.playlist, field = 'mp-link-' + l.id;
            fill(body, [
                el('div', { 'class': 'mp-buttons' }, [
                    el('button', { type: 'button', 'class': 'btn btn-primary btn-sm', 'data-act': 'play', 'data-list': l.id, 'data-empty': !list.songs.length, disabled: !!state.you.add || !list.songs.length, 'aria-label': 'Play ' + l.name, text: 'Play' }),
                    button('rename', 'Rename', 'Rename ' + l.name, { 'data-list': l.id }), button('delete', 'Delete', 'Delete ' + l.name, { 'data-list': l.id }),
                ]),
                el('ul', { 'class': 'mp-songs' }, list.songs.map(function (s, i) {
                    return songRow(s, null, [button('one', 'Add', 'Add ' + s.title + ' to the queue', { 'data-url': s.url, disabled: !!state.you.add }),
                        button('drop', '\u00d7', 'Remove ' + s.title + ' from ' + l.name, { 'data-list': l.id, 'data-i': i, 'data-url': s.url })]);
                })),
                el('form', { 'data-link': l.id }, [el('label', { 'class': 'cf-row-label', 'for': field, text: 'Save a link in it' }), el('div', { 'class': 'cf-input-group' }, [
                    el('input', { type: 'text', 'class': 'form-control', id: field, maxlength: 1000, autocomplete: 'off', placeholder: 'https://' }), el('button', { type: 'submit', 'class': 'btn btn-secondary', text: 'Save' })])]),
            ]);
        }, function (err) { fill(body, [el('p', { 'class': 'cf-status-line is-bad', text: err.message })]); });
    }
    /** After a change to a playlist: read it again; it stays open. */
    function changedList(message) { if (message) say('mp-status', message); return loadMine(); }

    function openSave(song) {
        saving = song;
        $('mp-save-song').textContent = song.title;
        say('mp-save-error', '');
        fill($('mp-pick'), (mine ? mine.playlists : []).map(function (l) {
            return el('button', { type: 'button', 'class': 'btn btn-secondary', 'data-act': 'into', 'data-list': l.id }, [el('span', { text: l.name }), el('span', { 'class': 'mp-count', text: counted(l.count, 'song', 'songs') })]);
        }));
        var box = $('mp-save');
        if (box.showModal) box.showModal(); else box.setAttribute('open', '');
    }
    function closeSave() { var box = $('mp-save'); if (box.close) box.close(); else box.removeAttribute('open'); saving = null; }
    function saveInto(id) {
        var s = saving;
        return call('POST', '/playlists/' + id + '/songs', { song: { title: s.title, author: s.author, url: s.url, seconds: s.seconds, thumbnail: s.thumbnail } })
            .then(function (d) { closeSave(); return changedList(d.message); }, function (err) { say('mp-save-error', err.message, true); });
    }

    /* ---- every button */
    var pickedFrom = function (b) { return ({ found: found, history: state.history, asked: mine ? mine.asked : [], queue: state.queue })[b.dataset.from][Number(b.dataset.i)]; };
    var acts = {
        pause: function () { return act('pause', { paused: !state.now.paused }); },
        skip: function () { return act('skip', { id: state.now.id }); },
        stop: function () { return act('stop'); },
        lyrics: function () { words.open = !words.open; words.id = null; drawLyrics(); },
        shuffle: function () { return act('shuffle'); },
        clear: async function () { return await CFDialog.ask('Empty the queue?', 'Empty the queue', counted(state.total, 'song is', 'songs are') + ' taken out of it.') ? act('clear') : null; },
        more: function () { songs += 200; return refresh(); },
        up: function (b) { return move(b, -1); },
        down: function (b) { return move(b, 1); },
        remove: function (b) { return act('remove', { id: b.closest('li').dataset.id }); },
        look: function () { return look(null); },
        youtube: function () { return look('youtube'); },
        again: function (b) { var s = pickedFrom(b); return add(s.url || s.title, s.title); },
        one: function (b) { return add(b.dataset.url, 'the song'); },
        save: function (b) { openSave(pickedFrom(b)); },
        close: closeSave,
        into: function (b) { return saveInto(b.dataset.list); },
        play: function (b) { say('mp-status', 'Looking up ' + listOf(b.dataset.list).name + '...'); return act('playlist', { id: b.dataset.list }); },
        rename: async function (b) {
            var l = listOf(b.dataset.list), name = await CFDialog.field('Rename ' + l.name, 'Rename it', { label: 'Name', value: l.name, max: 100 });
            return name && name.trim() && name !== l.name ? call('POST', '/playlists/' + l.id, { name: name }).then(function () { return changedList('Renamed.'); }).catch(failed) : null;
        },
        'delete': async function (b) {
            var l = listOf(b.dataset.list);
            return await CFDialog.ask('Delete the playlist ' + l.name + '?', 'Delete the playlist', 'It has ' + counted(l.count, 'song', 'songs') + '.') ? call('DELETE', '/playlists/' + l.id).then(function () { return changedList('Deleted.'); }).catch(failed) : null;
        },
        drop: function (b) {
            return call('DELETE', '/playlists/' + b.dataset.list + '/songs/' + b.dataset.i + '?url=' + encodeURIComponent(b.dataset.url))
                .then(function (d) { return changedList(d.message); }, function (err) { return loadMine().then(function () { failed(err); }); });
        },
    };
    root.addEventListener('pointerdown', function (e) { pressing = !e.button; });   // the left button, or a finger
    ['pointerup', 'pointercancel', 'dragend'].forEach(function (e) {
        window.addEventListener(e, function () { setTimeout(function () { pressing = false; if (later) { later = false; drawNow(); drawQueue(); drawBefore(); drawFound(); } }, 0); });
    });
    $('mp-status').addEventListener('click', function () { say('mp-status', ''); });   // it may lie over a button
    root.addEventListener('click', function (e) {
        var pick = e.target.closest('[data-before]');
        if (pick) { before = pick.dataset.before; $('mp-before').dataset.chosen = '1'; drawBefore(); return; }
        var b = e.target.closest('button[data-act]');
        if (!b || b.getAttribute('type') === 'submit' || b.disabled || !acts[b.dataset.act]) return;
        acts[b.dataset.act](b);
    });
    root.addEventListener('submit', function (e) {
        e.preventDefault();
        var f = e.target;
        if (f.id === 'mp-add') {
            var q = $('mp-query').value.trim();
            if (!q) { say('mp-add-status', 'Type the name of a song, or paste a link.', true); $('mp-query').focus(); return; }
            add(q).then(function (ok) { if (ok) $('mp-query').value = ''; });
        } else if (f.id === 'mp-new') {
            call('POST', '/playlists', { name: $('mp-newname').value }).then(function (d) { $('mp-newname').value = ''; return changedList('Created ' + d.playlist.name + '.'); }).catch(failed);
        } else if (f.id === 'mp-savenew') {
            call('POST', '/playlists', { name: $('mp-savename').value }).then(function (d) { $('mp-savename').value = ''; return saveInto(d.playlist.id); }).catch(function (err) { say('mp-save-error', err.message, true); });
        } else if (f.dataset.link) {
            say('mp-status', 'Looking up your link...');
            call('POST', '/playlists/' + f.dataset.link + '/songs', { link: f.querySelector('input').value }).then(function (d) { return changedList(d.message); }).catch(failed);
        }
    });
    var volume = $('mp-volume'), loop = $('mp-loop');
    var let_go = function (which) { return function () { held[which] = 0; if (state.now) drawNow(); }; };
    ['pointerdown', 'keydown'].forEach(function (e) { loop.addEventListener(e, function () { held.loop = now() + 5000; }); });
    loop.addEventListener('change', function () { act('loop', { mode: loop.value }).then(let_go('loop')); });
    volume.addEventListener('input', function () { held.volume = now() + 3000; $('mp-level').textContent = volume.value + '%'; });
    volume.addEventListener('change', function () { act('volume', { level: Number(volume.value) }).then(let_go('volume')); });

    ['wheel', 'touchmove', 'keydown'].forEach(function (e) { $('mp-lyrics').addEventListener(e, function () { words.still = now() + 6000; }, { passive: true }); });

    /* ---- drag a song to another place (the arrows do the same, also on phones) */
    var queue = $('mp-queue');
    var unmark = function () { each(queue.children, function (r) { r.classList.remove('is-target', 'is-target-end', 'is-dragged'); }); };
    function target(e) {
        var row = e.target.closest && e.target.closest('li.mp-song');
        if (!row || !queue.contains(row)) return null;
        var box = row.getBoundingClientRect();
        return { row: row, after: e.clientY > box.top + box.height / 2 };
    }
    queue.addEventListener('dragstart', function (e) {
        var row = e.target.closest('li.mp-song');
        if (!row || state.you.control) return;
        dragged = row.dataset.id;
        row.classList.add('is-dragged');
        if (e.dataTransfer) { e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', dragged); } catch (err) { /* some browsers refuse */ } }
    });
    queue.addEventListener('dragover', function (e) {
        var t = dragged && target(e);
        if (!t) return;
        e.preventDefault();
        unmark();
        t.row.classList.add(t.after ? 'is-target-end' : 'is-target');
    });
    queue.addEventListener('drop', function (e) {
        var t = dragged && target(e), id = dragged;
        if (!t) return;
        e.preventDefault();
        dragged = null;
        unmark();
        if (t.row.dataset.id === id) return;
        var others = state.queue.map(function (s) { return s.id; }).filter(function (x) { return x !== id; });
        act('move', { id: id, to: others.indexOf(t.row.dataset.id) + (t.after ? 1 : 0) });
    });
    queue.addEventListener('dragend', function () { unmark(); dragged = null; });   // drawn again by the 'dragend' above

    /* ---- staying current */
    if (window.io) {
        var socket = window.io({ transports: ['websocket', 'polling'] });
        socket.on('connect', function () { live = true; socket.emit('music:join', root.dataset.guild); refresh(); });
        socket.on('disconnect', function () { live = false; });
        socket.on('music:changed', function () { setTimeout(refresh, Math.random() * 250); });   // many pages may hear it at once
    }
    var asked = now(), ended = 0;
    setInterval(function () {
        if (document.hidden) return;
        readAlong();
        if (place() && now() - ended > 3000) { ended = now(); refresh(); }   // the song is over: the next one starts any moment
        if (now() - asked > (live ? 30000 : 10000)) { asked = now(); refresh(); }
    }, 250);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) { asked = now(); refresh(); } });

    show(JSON.parse($('mp-state').textContent));
    loadMine();
})();
