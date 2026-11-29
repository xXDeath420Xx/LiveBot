/*
 * The "CertiFried Media Share" OBS page (/stream/bot/overlay/mediashare/<key>; views/stream-bot/mediashare-overlay.ejs).
 *
 * Frames from …/events (SSE): hello { showCard, video }, video { videoId, positionMs, paused, title, requester }, sync
 * { positionMs, paused }, stop, speak { src, volume } or (Wave F) { parts: [{ src }], volume, maxMs }, ttsctl { action, value },
 * ttsstate { paused, muted, volume }, gone.
 *
 * Videos are always muted here: their sound plays in the VOD-safe CertiFried Music source, which the server keeps in step
 * with this page. The YouTube player is driven with postMessage (enablejsapi) so no script is loaded from YouTube.
 * Speech plays from this page, one message at a time. Text is only set with textContent.
 */
(function () {
    'use strict';
    var base = location.pathname.replace(/\/+$/, '');
    var preview = /(?:^|[?&])preview=1(?:&|$)/.test(location.search);
    var stage = document.getElementById('sbms-stage');
    var frameBox = document.getElementById('sbms-frame');
    var card = document.getElementById('sbms-card');
    var speech = document.getElementById('sbms-speech');
    var showCard = true;
    var current = null;      // { videoId, iframe, time, at }
    var queue = [];
    var speaking = false;
    var es = null;
    var wait = 3000;

    function post(func, args) {
        if (!current || !current.iframe.contentWindow) return;
        try { current.iframe.contentWindow.postMessage(JSON.stringify({ event: 'command', func: func, args: args || [] }), 'https://www.youtube-nocookie.com'); } catch (e) { /* not ready */ }
    }
    window.addEventListener('message', function (e) {
        if (!current || e.origin !== 'https://www.youtube-nocookie.com') return;
        var d = null;
        try { d = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; } catch (err) { return; }
        if (d && d.info && typeof d.info.currentTime === 'number') { current.time = d.info.currentTime; current.at = Date.now(); }
    });

    function setCard(v) {
        document.getElementById('sbms-title').textContent = v && v.title ? v.title : '';
        document.getElementById('sbms-by').textContent = v && v.requester ? 'Requested by ' + v.requester : '';
        card.hidden = !(showCard && v && v.title);
    }
    function stop() {
        if (current) { current.iframe.remove(); current = null; }
        stage.hidden = true;
        setCard(null);
    }
    function show(v) {
        if (!v || !/^[A-Za-z0-9_-]{11}$/.test(String(v.videoId || ''))) { stop(); return; }
        var start = Math.max(0, Math.floor((Number(v.positionMs) || 0) / 1000));
        if (current && current.videoId === v.videoId) { align(v); setCard(v); return; }
        stop();
        var f = document.createElement('iframe');
        f.title = 'Shared video';
        f.allow = 'autoplay; encrypted-media';
        f.setAttribute('frameborder', '0');
        f.src = 'https://www.youtube-nocookie.com/embed/' + v.videoId + '?autoplay=1&mute=1&controls=0&disablekb=1&modestbranding=1&playsinline=1&rel=0&iv_load_policy=3&enablejsapi=1&start=' + start + '&origin=' + encodeURIComponent(location.origin);
        current = { videoId: v.videoId, iframe: f, time: start, at: Date.now() };
        f.addEventListener('load', function () {
            try { f.contentWindow.postMessage(JSON.stringify({ event: 'listening', id: 'sbms' }), 'https://www.youtube-nocookie.com'); } catch (e) { /* ignore */ }
            post('mute');
            if (v.paused) post('pauseVideo');
        });
        frameBox.appendChild(f);
        stage.hidden = false;
        setCard(v);
    }
    function align(s) {
        if (!current) return;
        post('mute');
        if (s.paused) { post('pauseVideo'); return; }
        post('playVideo');
        var want = (Number(s.positionMs) || 0) / 1000;
        var have = current.time + (Date.now() - current.at) / 1000;
        if (Math.abs(have - want) > 2.5) { post('seekTo', [want, true]); current.time = want; current.at = Date.now(); }
    }

    // Wave F (text to speech 2): a message can be several parts (voices and sound bites) read in order, with a time limit;
    // the TTS controls pause, resume, skip, clear, mute and set the volume. Paused: the msg part pauses and nothing new
    // starts. Muted: messages keep moving, silently.
    var paused = false;
    var muted = false;
    var master = null;          // volume set from the TTS controls (0-100), over the message's own
    var msg = null;             // the message being read: { parts, i, volume, timer }
    var SRC = /^(tts\/[A-Za-z0-9_-]{1,20}|sound\/[0-9a-f]{16})$/;
    function level(v) { var x = master != null ? master : v; return Math.max(0, Math.min(1, (Number(x) || 0) / 100)); }
    function finish() {
        if (msg && msg.timer) clearTimeout(msg.timer);
        msg = null;
        speaking = false;
        speech.onended = null;
        speech.onerror = null;
        setTimeout(nextSpeech, 300);
    }
    function playPart() {
        if (!msg) return;
        if (msg.i >= msg.parts.length) { finish(); return; }
        var part = msg.parts[msg.i++];
        speech.src = base + '/' + part;
        speech.volume = level(msg.volume);
        speech.muted = muted;
        speech.onended = function () { setTimeout(playPart, 120); };
        speech.onerror = function () { setTimeout(playPart, 120); };
        if (paused) return;
        var p = speech.play();
        if (p && p.catch) p.catch(function () { setTimeout(playPart, 120); });
    }
    function nextSpeech() {
        if (speaking || paused || !queue.length) return;
        var item = queue.shift();
        var parts = item.parts ? item.parts.map(function (x) { return x && x.src; }) : [item.src];
        parts = parts.filter(function (s) { return SRC.test(String(s || '')); });
        if (!parts.length) { setTimeout(nextSpeech, 0); return; }
        speaking = true;
        msg = { parts: parts, i: 0, volume: item.volume, timer: null };
        var limit = Number(item.maxMs) || 0;
        if (limit > 0) msg.timer = setTimeout(function () { speech.pause(); finish(); }, limit);
        playPart();
    }
    function control(d) {
        var a = d && d.action;
        if (a === 'pause') { paused = true; speech.pause(); }
        else if (a === 'resume') { paused = false; if (msg) { var p = speech.play(); if (p && p.catch) p.catch(function () {}); } else nextSpeech(); }
        else if (a === 'skip') { if (msg) { speech.pause(); finish(); } }
        else if (a === 'clear') { queue.length = 0; if (msg) { speech.pause(); finish(); } }
        else if (a === 'mute') { muted = true; speech.muted = true; }
        else if (a === 'unmute') { muted = false; speech.muted = false; }
        else if (a === 'volume') { master = Math.max(0, Math.min(100, Number(d.value) || 0)); speech.volume = level(msg ? msg.volume : 0); }
    }

    function connect() {
        es = new EventSource(base + '/events' + (preview ? '?preview=1' : ''));
        es.addEventListener('hello', function (e) {
            wait = 3000;
            var d = JSON.parse(e.data || '{}');
            showCard = d.showCard !== false;
            if (d.video) show(d.video); else stop();
        });
        es.addEventListener('video', function (e) { show(JSON.parse(e.data || '{}')); });
        es.addEventListener('sync', function (e) { align(JSON.parse(e.data || '{}')); });
        es.addEventListener('stop', function () { stop(); });
        es.addEventListener('speak', function (e) {
            var d = JSON.parse(e.data || '{}');
            if (!(Array.isArray(d.parts) && d.parts.length) && !/^tts\/[A-Za-z0-9_-]{1,20}$/.test(String(d.src || ''))) return;
            if (queue.length < 20) queue.push(d);
            nextSpeech();
        });
        es.addEventListener('ttsctl', function (e) { var d = {}; try { d = JSON.parse(e.data || '{}'); } catch (x) { return; } control(d); });
        es.addEventListener('ttsstate', function (e) {
            var d = {}; try { d = JSON.parse(e.data || '{}'); } catch (x) { return; }
            paused = !!d.paused; muted = !!d.muted; speech.muted = muted;
            if (d.volume != null) master = Math.max(0, Math.min(100, Number(d.volume) || 0));
            if (!paused) nextSpeech();
        });
        es.addEventListener('gone', function () { try { es.close(); } catch (err) { /* closed */ } stop(); es = null; });
        es.onerror = function () {
            if (!es || es.readyState !== 2) return;   // the browser retries by itself unless the server answered with an error
            es = null;
            setTimeout(connect, wait);
            wait = Math.min(30000, wait * 2);
        };
    }
    connect();
})();
