/*
 * Game watcher overlay (2026-12-13; core/stream-bot/watch). Runs on the normal overlay page as window.__sboExt.watch. Draws nothing.
 *
 * As a browser source in OBS it connects to the streamer's own OBS (OBS WebSocket 5, ws://127.0.0.1:<obsPort>), and while OBS
 * streams or records it asks for a picture of the chosen source every `everyMs`, cuts out the area (x, y, w, h in %), shrinks it
 * to `width` pixels wide and sends it as a JPEG to this overlay's /frame address. The OBS WebSocket password comes from the part
 * of this page's address after # (#obs=<password>), which the browser never sends to CertiFried; it is used only to answer OBS's
 * challenge (sha256 twice, as OBS WebSocket 5 asks).
 * In the dashboard preview (?preview=1) it does not connect: it says what it would do. Outside OBS (no window.obsstudio, such as
 * the page opened in a browser tab) it does not connect either: there is no OBS to ask, and a refused socket would only log errors.
 */
(function () {
    'use strict';
    var ext = window.__sboExt = window.__sboExt || {};
    var W = { api: null, ws: null, ready: false, pending: {}, seq: 0, timer: null, retry: null, live: false, liveAt: 0, busy: false, started: false };

    function cfg() { return (W.api && W.api.cfg) || {}; }
    function password() {
        var m = /(?:^|[#&])obs=([^&]*)/.exec(location.hash || '');
        try { return m ? decodeURIComponent(m[1]) : ''; } catch (e) { return ''; }
    }
    function b64(buf) { var s = ''; var a = new Uint8Array(buf); for (var i = 0; i < a.length; i++) s += String.fromCharCode(a[i]); return btoa(s); }
    function sha(text) { return crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)).then(b64); }
    function log(msg) { try { console.log('[CertiFried game watcher] ' + msg); } catch (e) { /* ignore */ } }

    function request(type, data) {
        return new Promise(function (resolve, reject) {
            if (!W.ws || !W.ready) { reject(new Error('OBS is not connected')); return; }
            var id = 'w' + (++W.seq);
            var t = setTimeout(function () { delete W.pending[id]; reject(new Error('OBS did not answer')); }, 8000);
            W.pending[id] = function (d) {
                clearTimeout(t);
                if (d.requestStatus && d.requestStatus.result) resolve(d.responseData || {});
                else reject(new Error((d.requestStatus && d.requestStatus.comment) || 'OBS refused ' + type));
            };
            W.ws.send(JSON.stringify({ op: 6, d: { requestType: type, requestId: id, requestData: data || {} } }));
        });
    }

    function connect() {
        clearTimeout(W.retry);
        var port = Number(cfg().obsPort) || 4455;
        var ws;
        try { ws = new WebSocket('ws://127.0.0.1:' + port); } catch (e) { later(); return; }
        W.ws = ws;
        W.ready = false;
        ws.onmessage = function (m) {
            var msg; try { msg = JSON.parse(m.data); } catch (e) { return; }
            if (msg.op === 0) {
                var auth = msg.d && msg.d.authentication;
                var identify = function (a) { ws.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, eventSubscriptions: 0, authentication: a } })); };
                if (!auth) identify(undefined);
                else if (!password()) log('OBS asks for a password: add #obs=<your OBS WebSocket password> to the end of this browser source\'s address');
                else sha(password() + auth.salt).then(function (secret) { return sha(secret + auth.challenge); }).then(identify);
            } else if (msg.op === 2) { W.ready = true; log('connected to OBS'); tick(); }
            else if (msg.op === 7 && msg.d && W.pending[msg.d.requestId]) { var cb = W.pending[msg.d.requestId]; delete W.pending[msg.d.requestId]; cb(msg.d); }
        };
        ws.onclose = function (e) {
            W.ready = false;
            if (e && e.code === 4009) log('OBS refused the password: check #obs= at the end of this browser source\'s address');
            later();
        };
        ws.onerror = function () { /* onclose follows */ };
    }
    function later() { clearTimeout(W.retry); W.retry = setTimeout(connect, 5000); }

    function isLive() {
        if (Date.now() - W.liveAt < 10000) return Promise.resolve(W.live);
        return Promise.all([request('GetStreamStatus').catch(function () { return {}; }), request('GetRecordStatus').catch(function () { return {}; })]).then(function (r) {
            W.live = !!(r[0].outputActive || r[1].outputActive);
            W.liveAt = Date.now();
            return W.live;
        });
    }

    function grab() {
        var c = cfg();
        return request('GetSourceScreenshot', { sourceName: c.source, imageFormat: 'jpg', imageWidth: 1280 }).then(function (d) {
            return new Promise(function (resolve, reject) {
                var img = new Image();
                img.onload = function () {
                    var iw = img.naturalWidth, ih = img.naturalHeight;
                    var sx = Math.floor(iw * (Number(c.x) || 0) / 100), sy = Math.floor(ih * (Number(c.y) || 0) / 100);
                    var sw = Math.max(1, Math.round(iw * (Number(c.w) || 100) / 100)), sh = Math.max(1, Math.round(ih * (Number(c.h) || 100) / 100));
                    var outW = Math.min(Number(c.width) || 384, sw), outH = Math.max(1, Math.round(sh * outW / sw));
                    var cv = document.createElement('canvas');
                    cv.width = outW; cv.height = outH;
                    cv.getContext('2d').drawImage(img, sx, sy, Math.min(sw, iw - sx), Math.min(sh, ih - sy), 0, 0, outW, outH);
                    cv.toBlob(function (b) { if (b) resolve(b); else reject(new Error('no picture')); }, 'image/jpeg', 0.82);
                };
                img.onerror = function () { reject(new Error('OBS sent no picture')); };
                img.src = d.imageData;
            });
        });
    }

    function tick() {
        clearTimeout(W.timer);
        var every = Math.max(500, Number(cfg().everyMs) || 1000);
        W.timer = setTimeout(tick, every);
        if (W.busy || !W.ready || !cfg().source) return;
        W.busy = true;
        isLive().then(function (live) {
            if (!live) return null;
            return grab().then(function (blob) {
                return fetch(W.api.url('frame'), { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: blob, credentials: 'omit' });
            });
        }).catch(function (e) { log(e.message); }).then(function () { W.busy = false; });
    }

    ext.watch = {
        build: function (state, api) {
            W.api = api;
            if (api.preview) {
                api.clear(api.widget);
                api.widget.appendChild(api.el('p', 'sbo-panel', cfg().source
                    ? 'In OBS this sends a small picture of ' + cfg().source + ' to CertiFried every ' + (Number(cfg().everyMs) || 1000) / 1000 + ' s while you stream or record. It shows nothing on stream.'
                    : 'Pick the OBS source that shows your game in the settings.'));
                return;
            }
            if (!window.obsstudio) { log('not running in OBS: add this address as a Browser source in OBS'); return; }
            if (!W.started) { W.started = true; connect(); }
        },
        frame: function () { /* nothing is pushed to this page */ },
    };
})();
