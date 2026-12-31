'use strict';
/*
 * window.studio for the Studio page inside the CertiFried Studio app (Task 2.3). In Electron Studio, preload.js gives the
 * page window.studio over IPC; in the app, studio-engine serves this page (src/engine/renderer-server.js, which loads this
 * file before every other script) and window.studio goes over a WebSocket to the same ipcMain handlers.
 *
 *   window.studio.call(channel, payload) -> Promise of exactly what main.js's handle() returned
 *   window.studio.on(channel, fn)        -> unsubscribe; fn(data) for each push
 *
 * The CALLS and PUSHES lists are preload.js's, word for word (test/engine-renderer-server.test.js checks it; the engine
 * also refuses any call outside CALLS). A call outside CALLS answers {ok:false, error:'unknown call'} as preload.js does.
 *
 * Wire: page -> engine {id, call, payload}; engine -> page {id, result} and {push, data}. The browser sends the cf_t
 * cookie and its Origin by itself.
 *
 * Until the socket is open (and after it drops) the sidebar shows the existing "connecting" look (the warn dot), calls
 * wait (at most 100, each at most 30 s) and go out once it opens, and it reconnects after 0.5, 1, 2, then every 5 s.
 * A call that cannot go out (30 s without a connection, or the queue is full), or that was already sent when the socket
 * dropped (it may or may not have run; it is never sent twice), answers {ok:false, error:'disconnected',
 * code:'disconnected'}. After a reconnect the shim asks for state:get and hands it to the 'state' listeners, so the page
 * is current again.
 *
 * A browser does not show why a WebSocket upgrade failed, so after a socket fails without opening the shim asks
 * GET /session: 401/403 means the engine no longer knows this page's session (it restarted). After 3 of those in a row
 * it stops trying, answers every waiting call 'disconnected' and shows "Studio restarted — reopening…": the app reloads
 * the dock through /auth on every engine.ready.
 */
(function () {
    const CALLS = new Set([
        'state:get', 'pair', 'unpair', 'link:start', 'link:open', 'link:cancel', 'obs:import', 'app:copy', 'setup:status', 'docks:prepare', 'docks:add', 'theme:install', 'scenes:create', 'scenes:pick', 'overlays:list', 'overlays:add', 'voice:settings', 'voice:devices', 'voice:refresh', 'voice:useMic', 'voice:retryWhisper', 'voice:train', 'voice:learn', 'voice:pc-set', 'voice:pc-pick-folder', 'voice:pc-help', 'voice:pc-browsers', 'voice:pc-ai-models', 'vod:check', 'vod:keepOut', 'vod:record', 'vod:kick', 'server:set', 'engine:reconnect', 'obs:save', 'obs:reconnect',
        'sound:settings', 'sound:devices', 'sound:test', 'sound:stop', 'sound:openFolder', 'sound:sync',
        'hotkeys:save', 'hotkeys:pause', 'hotkeys:run', 'automations:refresh',
        'vod:removeSource', 'lights:find', 'lights:off', 'lights:drivers', 'lights:add', 'lights:pair', 'lights:forget', 'lights:test', 'lights:cloud', 'lights:cloudTest', 'lights:tuyaAdd', 'lights:tuyaImport', 'voice:clearLog', 'alertAudio:find', 'alertAudio:apply', 'alertAudio:undo', 'programs:pick', 'programs:save', 'programs:remove',
        'heart:scan', 'heart:probe', 'heart:choose', 'heart:forget', 'heart:reconnect', 'heart:settings',
        'midi:settings', 'midi:list', 'gamepad:settings', 'gamepad:list', 'mouse:settings', 'files:pick', 'files:save', 'files:remove', 'triggers:save', 'triggers:run',
        'apps:settings', 'apps:secret', 'apps:check', 'apps:forget', 'obs:raw',
        'games:saveServer', 'games:removeServer', 'games:test', 'games:settings', 'games:showScript',
        'tools:settings', 'tools:saveDevice', 'tools:removeDevice', 'tools:testDevice', 'tools:ollama', 'tools:promptTest', 'tools:installLoupedeck',
        'mcp:settings', 'mcp:tool', 'mcp:token', 'mcp:check',
        'voicemeeter:settings', 'voicemeeter:detect', 'streamdeck:settings', 'streamdeck:token', 'streamdeck:install',
        'app:settings', 'app:checkUpdates', 'app:installUpdate', 'app:openLogs', 'app:openPage', 'app:registerLinks', 'app:quit',
    ]);
    const PUSHES = new Set(['state', 'activity', 'pair-code', 'voice-level', 'voice-log', 'voice-pc-help', 'voice-pc-apps', 'heart', 'input-seen']);

    const BACKOFF_MS = [500, 1000, 2000, 5000];
    const MAX_QUEUED = 100;
    const QUEUE_WAIT_MS = 30000;
    const MAX_REFUSALS = 3;
    const DISCONNECTED = { ok: false, error: 'disconnected', code: 'disconnected' };

    const listeners = new Map();   // push channel -> Set of fn
    const waiting = new Map();     // id -> resolve, for calls sent on the current socket
    const outbox = [];             // {id, call, payload} not sent yet
    let sock = null;
    let open = false;
    let attempt = 0;
    let connectedBefore = false;
    let refusals = 0;      // GET /session said 401/403 after a failed socket, in a row
    let stopped = false;   // the session is gone for good; the app reopens the page
    let nextId = 1;

    function showConnecting(on, label = 'Studio: connecting…') {
        const root = document.documentElement;
        if (root && root.dataset) root.dataset.studioLink = on ? 'connecting' : 'connected';
        if (!on) return;   // app.js renders the real state once it has it
        const dot = document.getElementById('dot-engine');
        const text = document.getElementById('side-engine');
        if (dot) dot.className = 'dot warn';
        if (text) text.textContent = label;
    }

    function deliver(channel, data) {
        const set = listeners.get(channel);
        if (!set) return;
        for (const fn of [...set]) {
            try { fn(data); } catch (e) { console.error(e); }
        }
    }

    function transmit(msg) {
        try { sock.send(JSON.stringify(msg)); return true; } catch { return false; }
    }

    function enqueue(msg) {
        if (stopped || outbox.length >= MAX_QUEUED) { settle(msg.id, DISCONNECTED); return; }
        outbox.push(msg);
        setTimeout(() => {
            const i = outbox.indexOf(msg);
            if (i < 0) return;   // it went out
            outbox.splice(i, 1);
            settle(msg.id, DISCONNECTED);
        }, QUEUE_WAIT_MS);
    }

    function settle(id, result) {
        const resolve = waiting.get(id);
        if (!resolve) return;
        waiting.delete(id);
        resolve(result);
    }

    function request(channel, payload) {
        return new Promise((resolve) => {
            const msg = { id: nextId++, call: channel, payload };
            waiting.set(msg.id, resolve);
            if (!open || !transmit(msg)) enqueue(msg);
        });
    }

    function onOpen(s) {
        if (sock !== s) return;
        open = true;
        s._opened = true;
        attempt = 0;
        refusals = 0;
        showConnecting(false);
        const again = connectedBefore;
        connectedBefore = true;
        while (outbox.length && open) {
            const msg = outbox[0];
            if (!transmit(msg)) break;
            outbox.shift();
        }
        if (again) {
            request('state:get').then((r) => { if (r && r.ok && r.state) deliver('state', r.state); });
        }
    }

    function onMessage(s, ev) {
        if (sock !== s) return;
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (!msg || typeof msg !== 'object') return;
        if ('id' in msg && waiting.has(msg.id)) settle(msg.id, msg.result);
        else if (typeof msg.push === 'string' && PUSHES.has(msg.push)) deliver(msg.push, msg.data);
    }

    /** true when the engine answers 401/403 for this page's session; false when it is fine or cannot be reached. */
    function sessionRefused() {
        if (typeof fetch !== 'function') return Promise.resolve(false);
        return fetch(`http://${window.location.host}/session`, { credentials: 'same-origin', cache: 'no-store' })
            .then((r) => r.status === 401 || r.status === 403, () => false);
    }

    function retry() {
        const ms = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
        attempt++;
        setTimeout(connect, ms);
    }

    function stop() {
        stopped = true;
        for (const msg of outbox.splice(0)) settle(msg.id, DISCONNECTED);
        showConnecting(true, 'Studio restarted — reopening…');
    }

    function onClose(s) {
        if (sock !== s) return;
        sock = null;
        open = false;
        // calls that went out on this socket get no answer now; calls still in the outbox wait for the next one
        const queued = new Set(outbox.map((m) => m.id));
        for (const id of [...waiting.keys()]) if (!queued.has(id)) settle(id, DISCONNECTED);
        showConnecting(true);
        if (s._opened) { retry(); return; }
        sessionRefused().then((refused) => {
            refusals = refused ? refusals + 1 : 0;
            if (refusals >= MAX_REFUSALS) stop(); else retry();
        });
    }

    function connect() {
        let s;
        try {
            s = new WebSocket(`ws://${window.location.host}/ws`);
        } catch {
            sock = {};
            onClose(sock);
            return;
        }
        sock = s;
        s.onopen = () => onOpen(s);
        s.onmessage = (ev) => onMessage(s, ev);
        s.onclose = () => onClose(s);
        s.onerror = () => {};   // a close follows
    }

    const studio = Object.freeze({
        call: (channel, payload) => (CALLS.has(channel) ? request(channel, payload) : Promise.resolve({ ok: false, error: 'unknown call' })),
        on: (channel, fn) => {
            if (!PUSHES.has(channel) || typeof fn !== 'function') return () => {};
            if (!listeners.has(channel)) listeners.set(channel, new Set());
            const h = (v) => fn(v);
            listeners.get(channel).add(h);
            return () => { const set = listeners.get(channel); if (set) set.delete(h); };
        },
    });
    Object.defineProperty(window, 'studio', { value: studio, writable: false, configurable: false, enumerable: true });

    showConnecting(true);
    connect();
})();
