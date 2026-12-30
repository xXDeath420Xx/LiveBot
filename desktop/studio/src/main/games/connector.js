'use strict';
/*
 * Studio 0.2.22 (Wave C, gap #53): the local game connector. Community game mods built for the open SimpleTCP JSON shape can
 * talk to CertiFried Studio for free. Only on this PC (127.0.0.1). The shape is the documented, factual protocol (field names,
 * type and status numbers); no code from any other product is used.
 *
 * Framing: one JSON object per message, each followed by a NUL byte (0x00).
 * Studio → game (requests): { id, type, code?, viewer?, viewers?, parameters?, quantity?, duration? (ms), login?, password? }
 *   type 0x01 EffectStart, 0x00 EffectTest, 0x02 EffectStop, 0xF0 Login, 0xFD GameUpdate (ask for the game's state), 0xFF KeepAlive
 * game → Studio (responses): { id, type?, code?, status?, message?, timeRemaining? (ms), state?, eventType?, data? }
 *   status 0 Success, 1 Failure, 2 Unavailable, 3 Retry, 4 Queue, 5 Running, 6 Paused, 7 Resumed, 8 Finished, 9 Wait,
 *   0x80 Visible, 0x81 NotVisible, 0x82 Selectable, 0x83 NotSelectable (menu reports, id 0 with a code), 0xFF NotReady
 *   type 0x10 GenericEvent { eventType, data }, 0xF0 Login (the game asks for a login), 0xF1 LoginSuccess, 0xFD GameUpdate { state },
 *   0xFE Disconnect, 0xFF KeepAlive
 *
 * Handshake (createConnector → each connection):
 *   1. Studio sends KeepAlive (0xFF, id 0) and GameUpdate (0xFD) to learn the game's state.
 *   2. If the game sends Login (0xF0), Studio answers with a Login request carrying the login and password set in Studio
 *      (both optional). The connection is ready at LoginSuccess (0xF1), or straight away when the game never asks.
 *   3. KeepAlive both ways every 15 s; Disconnect (0xFE) or a closed socket ends it.
 *
 * Modes: 'listen' (Studio is the server on 127.0.0.1:43384; mods connect in) or 'connect' (Studio connects to a mod listening on
 * 127.0.0.1:<port>, retrying every 5 s while turned on).
 *
 *   createConnector({ getSettings, getSecret, net, onMenu(code, status), onEvent({ game, name, value }), onChange, logger })
 *     start(p) → { status, timeRemaining, message }   the "Game mod: start an effect" step. Retry (3) is tried again every
 *                second for up to 7 s (Studio must answer the server within 10 s). Failure (1) and Unavailable (2) throw,
 *                so the step fails and an Effect board request is refunded.
 *     configure() / close() / status()
 *   A web page can make the browser post to a port of this PC, and its text would pass for messages of a game: a connection that begins
 *   like a request of a browser is closed (isWebRequest; emulators.js uses it too).
 *   encodeMessage(obj) / createSplitter() → { push(chunk) → objects[] }   (pure)
 *   effectRequest({ id, code, viewer, parameters, quantity, duration }) → the request object (pure)
 */
const netDefault = require('node:net');

const REQ = Object.freeze({ test: 0x00, start: 0x01, stop: 0x02, login: 0xF0, gameUpdate: 0xFD, keepAlive: 0xFF });
const RESP = Object.freeze({ effect: 0x00, effectStatus: 0x01, genericEvent: 0x10, login: 0xF0, loginSuccess: 0xF1, gameUpdate: 0xFD, disconnect: 0xFE, keepAlive: 0xFF });
const STATUS = Object.freeze({ success: 0, failure: 1, unavailable: 2, retry: 3, queue: 4, running: 5, paused: 6, resumed: 7, finished: 8, wait: 9,
    visible: 0x80, notVisible: 0x81, selectable: 0x82, notSelectable: 0x83, notReady: 0xFF });
const DEFAULT_PORT = 43384;
const MAX_MESSAGE = 256 * 1024;
const RETRY_FOR_MS = 7000;
const KEEPALIVE_MS = 15_000;

const encodeMessage = (obj) => Buffer.concat([Buffer.from(JSON.stringify(obj), 'utf8'), Buffer.from([0])]);

function createSplitter() {
    let buf = Buffer.alloc(0);
    return {
        push(chunk) {
            buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
            if (buf.length > MAX_MESSAGE) { buf = Buffer.alloc(0); throw Object.assign(new Error('a message over 256 KB'), { code: 'too_big' }); }
            const out = [];
            let i;
            while ((i = buf.indexOf(0)) >= 0) {
                const text = buf.subarray(0, i).toString('utf8').trim();
                buf = buf.subarray(i + 1);
                if (!text) continue;
                try { out.push(JSON.parse(text)); } catch { /* a broken message is skipped */ }
            }
            return out;
        },
    };
}

/** Does the first thing a connection says look like HTTP? */
const isWebRequest = (first) => /^[A-Z]{3,10} \S+ HTTP\/\d/.test(Buffer.from(first).subarray(0, 4096).toString('latin1'));

function effectRequest({ id, code, viewer = '', parameters = [], quantity = 1, duration = null, type = REQ.start }) {
    const r = { id, code: String(code), type, viewer: String(viewer || 'a viewer').slice(0, 80), viewers: [{ name: String(viewer || 'a viewer').slice(0, 80) }], quantity: Math.max(1, Math.min(99, Number(quantity) || 1)) };
    const params = (Array.isArray(parameters) ? parameters : String(parameters || '').split(',')).map((x) => String(x).trim()).filter(Boolean).slice(0, 10);
    if (params.length) r.parameters = params;
    if (duration) r.duration = Math.round(Number(duration) * 1000);
    return r;
}

function createConnector({ getSettings, getSecret = () => null, net = netDefault, onMenu = () => {}, onEvent = () => {}, onChange = () => {}, logger = null, now = () => Date.now() }) {
    let server = null;
    let listenKey = null;
    let outbound = null;     // the socket in connect mode
    let reconnectTimer = null;
    const peers = new Set(); // { sock, ready, game, state }
    const pending = new Map(); // id -> { resolve, reject, timer, request }
    let nextId = 1;
    let error = null;
    const recent = [];
    const note = (line) => { recent.unshift({ at: new Date(now()).toISOString(), line: String(line).slice(0, 160) }); recent.length = Math.min(recent.length, 15); onChange(); };

    function send(peer, obj) { try { peer.sock.write(encodeMessage(obj)); return true; } catch { return false; } }

    function attach(sock, label) {
        const peer = { sock, ready: false, game: label, state: null, at: now() };
        peers.add(peer);
        const split = createSplitter();
        sock.setNoDelay?.(true);
        let heard = false;
        sock.on('data', (chunk) => {
            if (!heard && isWebRequest(chunk)) { note('refused a web page'); sock.destroy(); return; }
            heard = true;
            let msgs;
            try { msgs = split.push(chunk); } catch (e) { note(`dropped: ${e.message}`); return; }
            for (const m of msgs) onMessage(peer, m);
        });
        sock.on('error', () => {});
        sock.on('close', () => { peers.delete(peer); note('a game mod disconnected'); });
        const ka = setInterval(() => send(peer, { id: 0, type: REQ.keepAlive }), KEEPALIVE_MS);
        ka.unref?.();
        sock.on('close', () => clearInterval(ka));
        // The handshake: keep-alive, then ask for the game's state; ready unless the game asks for a login.
        send(peer, { id: 0, type: REQ.keepAlive });
        send(peer, { id: nextId++, type: REQ.gameUpdate });
        peer.loginTimer = setTimeout(() => { if (!peer.asked) { peer.ready = true; onChange(); } }, 300);
        peer.loginTimer.unref?.();
        note('a game mod connected');
        return peer;
    }

    function onMessage(peer, m) {
        if (!m || typeof m !== 'object') return;
        const type = Number(m.type);
        if (type === RESP.keepAlive) return;
        if (type === RESP.login) {
            peer.asked = true;
            const s = getSettings() || {};
            send(peer, { id: nextId++, type: REQ.login, login: String(s.login || ''), password: getSecret('dev:gameconn:password') || '' });
            return;
        }
        if (type === RESP.loginSuccess) { peer.ready = true; note('logged in to the game mod'); return; }
        if (type === RESP.disconnect) { note(`the game mod closed the connection${m.message ? `: ${String(m.message).slice(0, 80)}` : ''}`); try { peer.sock.end(); } catch { /* ignore */ } return; }
        if (type === RESP.gameUpdate) { peer.state = String(m.state ?? '').slice(0, 40) || null; if (m.message) peer.game = String(m.message).slice(0, 60); if (!peer.asked) peer.ready = true; onChange(); return; }
        if (type === RESP.genericEvent) {
            const name = String(m.eventType || '').slice(0, 80);
            if (name) onEvent({ game: peer.game || 'Game mod', name, value: m.data == null ? null : JSON.stringify(m.data).slice(0, 300) });
            return;
        }
        const status = Number(m.status);
        const id = Number(m.id);
        // Menu reports (and any game-initiated status) come with id 0 and the effect's code.
        if ((!id || !pending.has(id)) && m.code && status >= STATUS.visible && status <= STATUS.notSelectable) { onMenu(String(m.code).slice(0, 64), status); return; }
        const p = pending.get(id);
        if (!p) return;
        if (status === STATUS.success || status === STATUS.running || status === STATUS.queue) { settle(id, null, { status, timeRemaining: Number(m.timeRemaining) || 0, message: m.message || null }); return; }
        if (status === STATUS.failure) { settle(id, Object.assign(new Error(`game_failed${m.message ? `: ${String(m.message).slice(0, 120)}` : ''}`), { code: 'game_failed' })); return; }
        if (status === STATUS.unavailable) { settle(id, Object.assign(new Error(`game_unavailable${m.message ? `: ${String(m.message).slice(0, 120)}` : ''}`), { code: 'game_unavailable' })); return; }
        if (status === STATUS.retry || status === STATUS.notReady) {
            if (now() - p.started > RETRY_FOR_MS) { settle(id, Object.assign(new Error('game_busy: the game kept asking to try later'), { code: 'game_busy' })); return; }
            setTimeout(() => { if (pending.has(id)) send(p.peer, p.request); }, 1000).unref?.();
        }
        // Wait (9): keep waiting. Paused / Resumed / Finished arrive after success for timed effects: nothing to settle.
    }

    function settle(id, err, value) {
        const p = pending.get(id);
        if (!p) return;
        pending.delete(id);
        clearTimeout(p.timer);
        note(`${p.request.code}: ${err ? err.code : 'started'}`);
        if (err) p.reject(err); else p.resolve(value);
    }

    function readyPeer() {
        for (const p of peers) if (p.ready) return p;
        return null;
    }

    async function start(params = {}) {
        const code = String(params.code || '').trim();
        if (!/^[\w.:-]{1,64}$/.test(code)) throw Object.assign(new Error('the effect code is not valid'), { code: 'bad_code' });
        const s = getSettings() || {};
        if (!s.enabled) throw Object.assign(new Error('the game connector is off (Studio, Games tab)'), { code: 'off' });
        const peer = readyPeer();
        if (!peer) throw Object.assign(new Error('no game mod is connected to Studio'), { code: 'not_connected' });
        const id = nextId++;
        const qty = Number(String(params.quantity ?? '').trim() || 1);
        const request = effectRequest({ id, code, viewer: params.viewer, parameters: params.parameters, quantity: qty, duration: params.duration || null });
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { if (pending.has(id)) settle(id, Object.assign(new Error('the game mod did not answer'), { code: 'no_answer' })); }, 8000);
            pending.set(id, { resolve, reject, timer, request, peer, started: now() });
            if (!send(peer, request)) settle(id, Object.assign(new Error('could not reach the game mod'), { code: 'send_failed' }));
        });
    }

    function connectOut(port) {
        clearTimeout(reconnectTimer);
        const sock = net.connect({ host: '127.0.0.1', port });
        outbound = sock;
        sock.on('connect', () => { error = null; attach(sock, 'Game mod'); });
        sock.on('error', (e) => { error = e.code === 'ECONNREFUSED' ? `nothing is listening on port ${port} yet` : e.message; });
        sock.on('close', () => {
            if (outbound !== sock) return;
            outbound = null;
            const s = getSettings() || {};
            if (s.enabled && s.mode === 'connect') { reconnectTimer = setTimeout(() => connectOut(port), 5000); reconnectTimer.unref?.(); }
            onChange();
        });
    }

    async function configure() {
        const s = getSettings() || {};
        const port = Number(s.port) || DEFAULT_PORT;
        const key = s.enabled ? `${s.mode === 'connect' ? 'connect' : 'listen'}:${port}` : null;
        if (key && key === listenKey) return;
        await close();
        if (!key) return;
        listenKey = key;
        if (s.mode === 'connect') { connectOut(port); return; }
        await new Promise((resolve) => {
            server = net.createServer((sock) => attach(sock, 'Game mod'));
            server.on('error', (e) => { error = e.code === 'EADDRINUSE' ? `port ${port} is already in use (another program?)` : e.message; logger?.warn?.('game connector could not listen', { error }); resolve(); });
            server.listen(port, '127.0.0.1', () => { error = null; resolve(); });
        });
        onChange();
    }
    async function close() {
        listenKey = null;
        clearTimeout(reconnectTimer);
        for (const [id] of pending) settle(id, Object.assign(new Error('the game connector was turned off'), { code: 'off' }));
        for (const p of peers) { try { p.sock.destroy(); } catch { /* ignore */ } }
        peers.clear();
        if (outbound) { const o = outbound; outbound = null; try { o.destroy(); } catch { /* ignore */ } }
        if (server) { const sv = server; server = null; await new Promise((r) => sv.close(() => r())); }
    }
    return {
        start, configure, close,
        status: () => ({ listening: !!server, connecting: !!outbound, error, mods: [...peers].map((p) => ({ game: p.game, ready: p.ready, state: p.state })), recent: recent.slice(0, 10) }),
        _peers: peers,
    };
}

module.exports = { REQ, RESP, STATUS, DEFAULT_PORT, encodeMessage, createSplitter, effectRequest, isWebRequest, createConnector };
