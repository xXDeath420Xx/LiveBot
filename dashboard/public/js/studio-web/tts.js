/*
 * Studio Web, Text to speech (views/studio-web-tts.ejs; Wave F, gaps #13, #66, #67, #68, #69, #70). Every control with
 * data-k="a.b.c" is bound to that path of the `ttsPlus` settings (GET and PUT /stream/bot/api/tts); data-list: a comma list.
 * Also: the live controls and queues (POST /stream/bot/api/tts/control, refreshed every 5 s), channel point rewards from
 * /stream/bot/api/rewards, the voice and sound-bite tables, "Try a message", saved viewer voices and the panel images
 * (drawn on canvases here; nothing is uploaded). Server text is only ever written with textContent.
 */
(function () {
    'use strict';
    var S = window.SW;
    var form = document.getElementById('tts-form');
    if (!S || !form) return;
    var $ = function (id) { return document.getElementById(id); };
    var data = null;
    var lib = { voices: {}, sounds: {} };
    var rewards = { std: [], prem: [] };
    var allRewards = [];
    var PLAT = { twitch: 'Twitch', kick: 'Kick', youtube: 'YouTube', bot: 'You' };
    var SRC = { chat: 'chat', youtube: 'YouTube chat', bits: 'Bits', tips: 'a tip', resub: 'a resub', kicks: 'KICKs', points: 'channel points', extension: 'the panel', automation: 'an automation' };

    function get(o, path) { return path.split('.').reduce(function (a, k) { return a == null ? undefined : a[k]; }, o); }
    function set(o, path, v) { var ks = path.split('.'); var last = ks.pop(); var t = ks.reduce(function (a, k) { if (a[k] == null || typeof a[k] !== 'object') a[k] = {}; return a[k]; }, o); t[last] = v; }

    function fill(s) {
        form.querySelectorAll('[data-k]').forEach(function (n) {
            var v = get(s, n.getAttribute('data-k'));
            if (n.type === 'checkbox') n.checked = !!v;
            else if (n.hasAttribute('data-list')) n.value = (v || []).join(', ');
            else n.value = v == null ? '' : v;
        });
        document.querySelectorAll('[data-show]').forEach(function (n) { n.textContent = get(s, n.getAttribute('data-show')) || ''; });
    }
    function collect() {
        var s = {};
        form.querySelectorAll('[data-k]').forEach(function (n) {
            var k = n.getAttribute('data-k');
            var v;
            if (n.type === 'checkbox') v = n.checked;
            else if (n.hasAttribute('data-list')) v = n.value.split(/[\n,]+/).map(function (x) { return x.trim(); }).filter(Boolean);
            else if (n.type === 'number') v = n.value === '' ? '' : Number(n.value);
            else v = n.value;
            set(s, k, v);
        });
        set(s, 'sources.points.rewards', rewards.std);
        set(s, 'sources.points.premiumRewards', rewards.prem);
        s.library = { voices: lib.voices, sounds: lib.sounds, defaultVoice: $('tts-default').value };
        return s;
    }

    // ── the library tables ──
    function cell(tr, node) { var td = S.el('td'); if (node) td.appendChild(node); tr.appendChild(td); return td; }
    function previewButton(url, label) {
        var b = S.el('button', 'btn btn-secondary btn-sm', 'Play');
        b.type = 'button';
        b.setAttribute('aria-label', 'Play ' + label);
        var audio = null;
        b.addEventListener('click', function () {
            if (audio && !audio.paused) { audio.pause(); b.textContent = 'Play'; return; }
            audio = audio || new Audio(url);
            audio.onended = function () { b.textContent = 'Play'; };
            audio.play().then(function () { b.textContent = 'Stop'; }).catch(function () { S.status('tts-save-status', 'That preview is not available.', 'bad'); });
        });
        return b;
    }
    function drawVoices() {
        var body = $('tts-voices').querySelector('tbody');
        body.textContent = '';
        var def = $('tts-default');
        var keep = def.value || data.settings.library.defaultVoice || data.defaultVoice;
        def.textContent = '';
        (data.voices || []).forEach(function (v) {
            var e = lib.voices[v.id] || (lib.voices[v.id] = { on: v.on, premium: v.premium, tag: v.tag });
            var tr = S.el('tr');
            var name = S.el('div', 'tts-voice');
            name.appendChild(previewButton('/api/voice-preview/' + encodeURIComponent(v.id), v.label));
            name.appendChild(S.el('span', null, v.label));
            cell(tr, name);
            var tag = S.el('input');
            tag.maxLength = 24; tag.value = e.tag || v.tag; tag.spellcheck = false;
            tag.setAttribute('aria-label', 'Tag for ' + v.label);
            tag.addEventListener('input', function () { e.tag = tag.value; });
            cell(tr, tag);
            var lic = S.el('span', 'tts-licence tts-licence--' + v.licence.kind, v.licenceLabel);
            lic.title = v.licence.text || '';
            cell(tr, lic);
            var prem = S.el('input'); prem.type = 'checkbox'; prem.checked = !!e.premium; prem.setAttribute('aria-label', 'Featured: ' + v.label);
            prem.addEventListener('change', function () { e.premium = prem.checked; });
            cell(tr, prem);
            var on = S.el('input'); on.type = 'checkbox'; on.className = 'cf-switch'; on.setAttribute('role', 'switch'); on.checked = !!e.on; on.setAttribute('aria-label', 'Use ' + v.label);
            on.addEventListener('change', function () { e.on = on.checked; if (on.checked && !v.defaultOn) S.status('tts-save-status', v.label + ': ' + v.licenceLabel.toLowerCase() + '. Check that it fits your channel before saving.'); });
            cell(tr, on);
            body.appendChild(tr);
            var opt = S.el('option', null, v.label + (e.on ? '' : ' (off)'));
            opt.value = v.id;
            def.appendChild(opt);
        });
        if (keep) def.value = keep;
    }
    function drawSounds() {
        var body = $('tts-sounds').querySelector('tbody');
        body.textContent = '';
        if (!(data.sounds || []).length) {
            var tr0 = S.el('tr'); var td0 = S.el('td', null, 'No sounds yet. Upload some on the Sounds page.'); td0.colSpan = 3; tr0.appendChild(td0); body.appendChild(tr0);
            return;
        }
        data.sounds.forEach(function (x) {
            var e = lib.sounds[x.id] || (lib.sounds[x.id] = { on: x.on, tag: x.tag });
            var tr = S.el('tr');
            var name = S.el('div', 'tts-voice');
            name.appendChild(previewButton('/stream/bot/api/sounds/' + encodeURIComponent(x.id) + '/file', x.name));
            name.appendChild(S.el('span', null, x.name));
            cell(tr, name);
            var tag = S.el('input'); tag.maxLength = 24; tag.value = e.tag || x.tag; tag.spellcheck = false; tag.setAttribute('aria-label', 'Tag for ' + x.name);
            tag.addEventListener('input', function () { e.tag = tag.value; });
            cell(tr, tag);
            var on = S.el('input'); on.type = 'checkbox'; on.className = 'cf-switch'; on.setAttribute('role', 'switch'); on.checked = !!e.on; on.setAttribute('aria-label', 'Use ' + x.name);
            on.addEventListener('change', function () { e.on = on.checked; });
            cell(tr, on);
            body.appendChild(tr);
        });
    }

    // ── channel point rewards ──
    function drawRewardList(boxId, list, other) {
        var box = $(boxId);
        box.textContent = '';
        if (!allRewards.length) { box.appendChild(S.el('p', 'fx-muted', 'No rewards found.')); return; }
        allRewards.forEach(function (r) {
            var l = S.el('label', 'tts-check');
            var c = S.el('input'); c.type = 'checkbox';
            c.checked = list.some(function (x) { return x.platform === r.platform && x.id === r.id; });
            c.addEventListener('change', function () {
                var i = list.findIndex(function (x) { return x.platform === r.platform && x.id === r.id; });
                if (c.checked && i < 0) {
                    list.push({ platform: r.platform, id: r.id, title: r.title });
                    var j = other.findIndex(function (x) { return x.platform === r.platform && x.id === r.id; });
                    if (j >= 0) { other.splice(j, 1); drawRewards(); }
                } else if (!c.checked && i >= 0) list.splice(i, 1);
            });
            l.appendChild(c);
            l.appendChild(document.createTextNode(' ' + PLAT[r.platform] + ': ' + r.title + (r.skipQueue ? ' (skips the queue: cannot be given back)' : '') + (r.userInput ? '' : ' (asks for no text)')));
            box.appendChild(l);
        });
    }
    function drawRewards() { drawRewardList('tts-rewards-std', rewards.std, rewards.prem); drawRewardList('tts-rewards-prem', rewards.prem, rewards.std); }
    function loadRewards() {
        S.call('GET', '/stream/bot/api/rewards').then(function (r) {
            allRewards = [];
            if (r.ok) ['twitch', 'kick'].forEach(function (p) { var l = r.data[p]; if (l && l.ok) (l.rewards || []).forEach(function (x) { allRewards.push({ platform: p, id: x.id, title: x.title, skipQueue: x.skipQueue, userInput: x.userInput }); }); });
            $('tts-rewards-note').textContent = r.ok ? 'Make rewards on Channel point rewards.' : 'Rewards could not be loaded.';
            drawRewards();
        });
    }

    // ── live state ──
    function item(it, actions) {
        var row = S.el('div', 'cf-row tts-item');
        var t = S.el('div', 'cf-row-text');
        var who = it.user ? (it.user.name || it.user.login) : 'You';
        t.appendChild(S.el('p', 'cf-row-label', who + ' · ' + (SRC[it.source] || it.source) + (it.cost ? ' · ' + S.num(it.cost) + ' points held' : '') + (it.payment === 'channel_points' && it.source !== 'points' ? ' · channel points' : '')));
        t.appendChild(S.el('p', 'cf-row-desc tts-text', it.display || '(sound bites only)'));
        row.appendChild(t);
        var c = S.el('div', 'cf-row-control sw-inline-tools');
        actions.forEach(function (a) {
            var b = S.el('button', 'btn btn-sm ' + (a[2] || 'btn-secondary'), a[1]);
            b.type = 'button';
            b.addEventListener('click', function () { act(a[0], { id: it.id }); });
            c.appendChild(b);
        });
        row.appendChild(c);
        return row;
    }
    function drawList(id, list, actions, empty) {
        var box = $(id);
        box.textContent = '';
        if (!list.length) { S.state(box, empty); return; }
        list.forEach(function (it) { box.appendChild(item(it, actions)); });
    }
    function drawQueue(q) {
        if (!q) return;
        var pill = $('tts-pill');
        pill.textContent = q.paused ? 'Paused' : q.muted ? 'Muted' : 'Running';
        pill.className = 'cf-pill' + (q.paused || q.muted ? ' cf-pill--warn' : ' cf-pill--ok');
        drawList('tts-review', q.review, [['approve', 'Approve', 'btn-primary'], ['reject', 'Turn down']], 'Nothing waits for a moderator.');
        drawList('tts-waiting', (q.held || []).concat(q.waiting || [], q.playing || []), [['skip', 'Drop']], 'Nothing waits.');
        drawList('tts-recent', q.recent || [], [], 'Nothing was read in the last ten minutes.');
    }
    function act(action, extra) {
        var body = { action: action };
        if (extra) Object.keys(extra).forEach(function (k) { body[k] = extra[k]; });
        S.call('POST', '/stream/bot/api/tts/control', body).then(function (r) {
            S.status('tts-now-status', r.ok ? r.data.message : S.errorOf(r, 'That did not work.'), r.ok ? 'ok' : 'bad');
            if (r.ok) drawQueue(r.data.queue);
        });
    }
    document.querySelectorAll('[data-act]').forEach(function (b) { b.addEventListener('click', function () { act(b.getAttribute('data-act')); }); });
    var vol = $('tts-volume');
    var volTimer = null;
    vol.addEventListener('input', function () {
        $('tts-volume-out').textContent = vol.value;
        clearTimeout(volTimer);
        volTimer = setTimeout(function () { act('volume', { value: Number(vol.value) }); }, 400);
    });

    // ── load and save ──
    function pageLine(d) {
        var line = $('tts-page-line');
        line.textContent = d.mediaPage.open ? 'The Media Share source is open in OBS.' : 'The Media Share source is not open in OBS. Messages that cost points are given back until it is.';
        var a = S.el('a', null, ' Set it up');
        a.href = d.mediaPage.settingsHref;
        if (!d.mediaPage.open) line.appendChild(a);
    }
    function load() {
        S.call('GET', '/stream/bot/api/tts').then(function (r) {
            if (!r.ok) { S.notice(S.errorOf(r, 'Text to speech could not be loaded.')); return; }
            data = r.data;
            if (data.extension && data.extension.release && data.extension.release.parts) $('tts-ext-when').textContent = 'You can also switch it on, and check messages, in the extension\'s settings on Twitch.';
            lib = { voices: {}, sounds: {} };
            Object.keys(data.settings.library.voices || {}).forEach(function (k) { lib.voices[k] = data.settings.library.voices[k]; });
            Object.keys(data.settings.library.sounds || {}).forEach(function (k) { lib.sounds[k] = data.settings.library.sounds[k]; });
            rewards = { std: data.settings.sources.points.rewards.slice(), prem: data.settings.sources.points.premiumRewards.slice() };
            fill(data.settings);
            drawVoices();
            drawSounds();
            drawQueue(data.queue);
            pageLine(data);
            if (data.volume != null) { vol.value = data.volume; $('tts-volume-out').textContent = data.volume; }
            $('tts-guide-url').value = data.guideUrl || '';
            $('tts-guide-line').textContent = data.guideUrl ? 'A public page lists your enabled voices with previews, the sound bites, what each source needs and how to write tags.'
                : 'The guide appears when text to speech is on and your public channel page is on (Studio Web, Commands).';
            if (data.statusUrl) $('tts-status-url').value = data.statusUrl;
            ['points', 'bits', 'resub'].forEach(function (k) {
                document.querySelectorAll('[data-perm="' + k + '"]').forEach(function (n) {
                    var p = data.permissions[k];
                    n.textContent = '';
                    if (p && !p.ok) { var a = S.el('a', null, p.message); a.href = p.reconnectHref; n.appendChild(a); }
                });
            });
            var c = $('tts-conflict');
            if (data.conflicts.length) { c.hidden = false; c.textContent = data.conflicts.join(' ') + ' Switch one of them off, or the same line is handled twice.'; }
            else c.hidden = true;
            form.hidden = false;
            loadRewards();
            drawPanels();
            loadViewers();
        });
    }
    form.addEventListener('submit', function (e) {
        e.preventDefault();
        S.status('tts-save-status', 'Saving…');
        S.call('PUT', '/stream/bot/api/tts', collect()).then(function (r) {
            S.status('tts-save-status', r.ok ? 'Saved.' : S.errorOf(r, 'Not saved.'), r.ok ? 'ok' : 'bad');
            if (r.ok) load();
        });
    });

    // ── try a message ──
    function tryIt(read) {
        var text = $('tts-try').value.trim();
        if (!text) { S.status('tts-try-status', 'Type a message first.', 'bad'); return; }
        S.call('POST', '/stream/bot/api/tts/try', { text: text, read: read }).then(function (r) {
            var out = $('tts-try-out');
            out.textContent = '';
            if (!r.ok) { S.status('tts-try-status', S.errorOf(r, 'That did not work.'), 'bad'); return; }
            r.data.parts.forEach(function (p) {
                out.appendChild(S.el('li', null, p.kind === 'sound' ? 'Sound bite: ' + p.tag : p.voice + ': ' + p.text));
            });
            var notes = [];
            if (r.data.premium) notes.push('uses a featured voice or a sound bite');
            if (r.data.ignoredVoices) notes.push(r.data.ignoredVoices + ' voice tag(s) past the limit dropped');
            if (r.data.ignoredSounds) notes.push(r.data.ignoredSounds + ' sound bite(s) past the limit dropped');
            if (r.data.truncated) notes.push('cut at the character limit');
            if (r.data.read) notes.push(r.data.read.ok ? (r.data.read.status === 'review' ? 'waiting for review' : 'sent to the Media Share source') : 'not read: ' + r.data.read.message);
            S.status('tts-try-status', notes.length ? notes.join('; ') + '.' : 'Read in the default voice.', r.data.read && !r.data.read.ok ? 'bad' : 'ok');
        });
    }
    $('tts-try-btn').addEventListener('click', function () { tryIt(false); });
    $('tts-read-btn').addEventListener('click', function () { tryIt(true); });

    // ── saved viewer voices ──
    var qTimer = null;
    function loadViewers() {
        S.call('GET', '/stream/bot/api/tts/viewers?q=' + encodeURIComponent($('tts-vw-q').value || '')).then(function (r) {
            var box = $('tts-vw');
            box.textContent = '';
            if (!r.ok) { S.state(box, 'Saved voices could not be loaded.'); return; }
            if (!r.data.tablesReady) { S.state(box, 'Saved voices start after the next CertiFried update.'); return; }
            if (!r.data.viewers.length) { S.state(box, 'No viewer saved a voice yet.'); return; }
            r.data.viewers.forEach(function (v) {
                var row = S.el('div', 'cf-row tts-item');
                var t = S.el('div', 'cf-row-text');
                t.appendChild(S.el('p', 'cf-row-label', (v.login || '?') + ' · ' + (PLAT[v.platform] || v.platform)));
                t.appendChild(S.el('p', 'cf-row-desc', v.voice + (v.enabled ? '' : ' (switched off: they hear the default voice)') + ' · ' + S.when(v.updatedAt)));
                row.appendChild(t);
                var c = S.el('div', 'cf-row-control');
                var b = S.el('button', 'btn btn-secondary btn-sm', 'Remove');
                b.type = 'button';
                b.addEventListener('click', function () { S.call('DELETE', '/stream/bot/api/tts/viewers/' + v.id).then(function () { loadViewers(); }); });
                c.appendChild(b);
                row.appendChild(c);
                box.appendChild(row);
            });
        });
    }
    $('tts-vw-q').addEventListener('input', function () { clearTimeout(qTimer); qTimer = setTimeout(loadViewers, 300); });

    // ── panel images (drawn here, saved by the browser; colours from the page's theme tokens) ──
    function token(name, fallbackVar) {
        var v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
        return v || getComputedStyle(document.documentElement).getPropertyValue(fallbackVar).trim();
    }
    function panel(canvas, title, line) {
        var g = canvas.getContext('2d');
        var bg = token('--cf-surface', '--cf-bg');
        var fg = token('--cf-text-1', '--cf-text');
        var accent = token('--cf-accent', '--cf-text');
        g.fillStyle = bg; g.fillRect(0, 0, 320, 100);
        g.fillStyle = accent; g.fillRect(0, 0, 6, 100);
        g.fillStyle = fg; g.font = '600 26px Geist, system-ui, sans-serif'; g.textBaseline = 'middle';
        g.fillText(title, 22, 40);
        g.font = '400 15px Geist, system-ui, sans-serif';
        g.globalAlpha = 0.8; g.fillText(line, 22, 72); g.globalAlpha = 1;
    }
    function drawPanels() {
        var cmd = '!' + (data ? data.settings.sources.chat.command : 'tts');
        panel($('tts-panel-a'), 'Text to speech', cmd + ' your message');
        panel($('tts-panel-b'), 'Voices and sounds', 'Tap for the list and how to use them');
    }
    function download(canvas, name) {
        var a = document.createElement('a');
        a.href = canvas.toDataURL('image/png');
        a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
    }
    $('tts-panel-a-dl').addEventListener('click', function () { download($('tts-panel-a'), 'tts-panel.png'); });
    $('tts-panel-b-dl').addEventListener('click', function () { download($('tts-panel-b'), 'tts-voices-panel.png'); });

    load();
    setInterval(function () {
        if (document.hidden || !data) return;
        S.call('GET', '/stream/bot/api/overlay-remote').then(function (r) { if (r.ok) drawQueue(r.data.queue); });
    }, 5000);
})();
