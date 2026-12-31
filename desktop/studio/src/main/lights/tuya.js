'use strict';
/*
 * Smart Life and Tuya Smart lights on this PC's network (Lightinginside and the many other brands built on Tuya),
 * 2026-12-31. The protocol itself is tuya-protocol.js; the one-time key import from a Tuya developer project is
 * tuya-cloud.js.
 *
 *   createTuyaDriver({ logger, sandbox, config, transports, now, setTimer, clearTimer, timeoutMs, idleMs, listenMs })
 *     → { id: 'tuya', discover, list, restore, add, importCloud, getState, setState, pair, notes, forget, close }
 *
 * Every light needs its Device ID and its 16-character Local Key once (the Smart Life app does not show the key; see
 * tuya-cloud.js). The key is the secret dev:tuya:<Device ID>; settings keep only lights.tuya.devices
 * [{ devId, name, model, ip, version, schema, points }] (points: the data points the light reported, so a white-only
 * bulb is not offered colour). With no key a light that broadcasts is listed with needsPairing until its key is added
 * (it is never controlled, and it is not kept after Studio restarts).
 *
 * Network: lights broadcast on UDP 6666, 6667 and 7000; Studio listens there once Find lights runs (until close) and
 * sends one "who is there" request per search to port 7000 on every network this PC is on. A light's address is where
 * its broadcast came from. Control is TCP 6668, one connection per light (a Tuya light takes only a few at a time),
 * opened on use and closed after idleMs without use; 3.4 and 3.5 agree a session key on each connection. Requests to
 * one light go one at a time. A light's version comes from its broadcast, the Add form, or is found by trying 3.3,
 * 3.4, 3.5 and 3.1 in turn (one search at a time per light; a version only counts once the light has sent its data
 * points), and is saved.
 *
 * Endpoints: with a sandbox only its `tuya` block ({ host: 127.0.0.1, port, discoveryPort }; none means no Tuya at all,
 * and no cloud import), else transports.tuya, else the real ports. Errors: device_unreachable (no answer), bad_params,
 * needs_pairing (no key yet), bad_key (the Local Key does not match), driver_error (the light refused), sandbox_refused.
 */
const net = require('node:net');
const os = require('node:os');
const crypto = require('node:crypto');
const P = require('./tuya-protocol');
const { codeError, guardHost, isIPv4, isLanIPv4, parseAddress } = require('./util');

const PROD = Object.freeze({ tcpPort: P.PORTS.tcp, udpPorts: P.PORTS.udp, requestPort: P.PORTS.request, bind: '0.0.0.0', broadcast: '255.255.255.255' });
const MAX_DEVICES = 100;
const MAX_UNKEYED = 50;
const SEEN_MS = 10 * 60 * 1000;
const TRY_ORDER = Object.freeze(['3.3', '3.4', '3.5', '3.1']);
const NOT_FOUND = 'Studio could not find this light on your network. Check it is switched on and on the same network as this PC, or enter its address (your router lists it).';
const NO_ANSWER = 'The light did not answer. Check it is switched on, that the Local Key is the one for this light, and the version (try "Find it for me").';
const KEY_WRONG = 'The Local Key does not match this light. Copy it again (keys change when a light is paired again in the Smart Life app).';
const NO_KEY = 'Add this light\'s Local Key first (Smart Life and Tuya lights).';
// The data points a "device22" light is asked for (it only reports the ones it is asked for).
const DEVICE22_DPS = Object.freeze({ 1: null, 2: null, 3: null, 4: null, 5: null, 20: null, 21: null, 22: null, 23: null, 24: null });

function createTuyaDriver({
    logger = null, sandbox = null, config = null, transports = {}, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
    timeoutMs = 2500, idleMs = 8000, listenMs = 6000,
} = {}) {
    const dgram = transports.dgram || require('node:dgram');
    const connectImpl = transports.net?.connect || net.connect;
    const ep = sandbox
        ? (sandbox.tuya ? { tcpPort: sandbox.tuya.port, udpPorts: [sandbox.tuya.discoveryPort], requestPort: null, bind: '127.0.0.1', broadcast: null } : null)
        : { ...PROD, ...(transports.tuya || {}) };
    const log = (lvl, m, meta) => { try { logger?.[lvl]?.(`[lights] ${m}`, meta); } catch { /* ignore */ } };
    const records = new Map();   // id → record
    const seen = new Map();      // Device ID → { ip, version, productKey, at } from broadcasts
    const sockets = [];          // the listeners
    const askers = new Set();    // short-lived sockets a search request was sent from
    let listening = null;
    let lastNotes = [];
    let closed = false;

    const idOf = (devId) => `tuya:${devId}`;
    const secretName = (devId) => `dev:tuya:${devId}`;
    const keyOf = (r) => { try { return config?.getSecret?.(secretName(r.devId)) || null; } catch { return null; } };
    const hasKey = (r) => !!keyOf(r);
    const unreachable = (text = NO_ANSWER) => codeError('device_unreachable', text);

    // ── records and settings ──
    function record(devId) {
        let r = records.get(idOf(devId));
        if (!r) {
            r = { id: idOf(devId), devId, name: `Smart Life light ${devId.slice(-4)}`, model: 'Smart Life / Tuya', ip: null, version: null, schema: null,
                points: new Set(), last: {}, online: false, device22: false, conn: null, queue: Promise.resolve(), detect: null, saved: false, savedSig: '' };
            records.set(r.id, r);
        }
        return r;
    }
    const capsOfRecord = (r) => P.capsOf(r.schema || 'B', r.points.size ? Object.fromEntries([...r.points].map((k) => [k, true])) : null);
    function publicDevice(r) {
        return { id: r.id, driver: 'tuya', name: r.name, model: r.model, address: r.ip, online: !!r.online, caps: capsOfRecord(r),
            needsPairing: !hasKey(r), kind: 'light' };
    }
    const sigOf = (r) => `${r.ip}|${r.version}|${r.schema}|${[...r.points].sort().join(',')}`;
    function saveConfig() {
        const kept = [...records.values()].filter((r) => r.saved && hasKey(r)).slice(0, MAX_DEVICES);
        const devices = kept.map((r) => ({ devId: r.devId, name: r.name, model: r.model, ip: r.ip, version: r.version, schema: r.schema, points: [...r.points].sort().slice(0, 40) }));
        try { config?.update?.({ lights: { tuya: { devices } } }); for (const r of kept) r.savedSig = sigOf(r); } catch (e) { log('warn', 'Could not save the Smart Life lights', { error: String(e?.message || e).slice(0, 80) }); }
    }
    function loadConfig() {
        let list = [];
        try { list = config?.get?.()?.lights?.tuya?.devices || []; } catch { list = []; }
        for (const e of Array.isArray(list) ? list.slice(0, MAX_DEVICES) : []) {
            if (!e || !P.DEVICE_ID.test(String(e.devId || ''))) continue;
            const r = record(e.devId);
            r.saved = true;
            r.name = String(e.name || r.name).slice(0, 80);
            r.model = String(e.model || r.model).slice(0, 60);
            r.ip = isLanIPv4(e.ip) ? e.ip : null;
            r.version = P.normaliseVersion(e.version);
            r.schema = P.SCHEMAS[e.schema] ? e.schema : null;
            r.points = new Set((Array.isArray(e.points) ? e.points : []).map(String).filter((k) => /^\d{1,3}$/.test(k)).slice(0, 40));
            r.savedSig = sigOf(r);
        }
    }
    loadConfig();

    // ── discovery ──
    const freshSeen = (devId) => { const s = seen.get(devId); return s && now() - s.at < SEEN_MS ? s : null; };
    function onBroadcast(buf, rinfo) {
        const info = P.parseBroadcast(buf);
        if (!info) return;
        // Where the packet came from, not what it says about itself (any host on the network can send one).
        const ip = isLanIPv4(rinfo?.address) ? rinfo.address : info.ip;
        if (!isLanIPv4(ip) || (sandbox && ip !== '127.0.0.1')) return;
        seen.set(info.gwId, { ip, version: info.version, productKey: info.productKey, at: now() });
        if (seen.size > 500) seen.delete(seen.keys().next().value);
        const known = records.get(idOf(info.gwId));
        if (known) {
            known.ip = ip;
            if (info.version && !known.detect) known.version = info.version;
            if (known.saved && sigOf(known) !== known.savedSig) saveConfig();
        } else if ([...records.values()].filter((r) => !r.saved).length < MAX_UNKEYED) {
            const r = record(info.gwId);
            r.ip = ip;
            r.version = info.version;
        }
    }
    function bindUdp(port) {
        return new Promise((resolve) => {
            const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
            const fail = (e) => {
                try { s.close(); } catch { /* not open */ }
                resolve({ port, error: String(e?.code || 'error').slice(0, 30) });
            };
            s.once('error', fail);
            s.on('message', onBroadcast);
            try {
                s.bind(port, ep.bind, () => {
                    s.removeListener('error', fail);
                    s.on('error', (e) => log('warn', 'Smart Life discovery socket error', { error: String(e?.code || e?.message).slice(0, 60) }));
                    sockets.push({ port, s });
                    resolve({ port });
                });
            } catch (e) { fail(e); }
        });
    }
    function listen() {
        if (!ep || closed) return Promise.resolve([]);
        if (!listening) {
            const mine = Promise.all(ep.udpPorts.map(bindUdp));
            listening = mine;
            // Nothing bound (the ports were busy): try again at the next search instead of never.
            mine.then((bound) => { if (listening === mine && bound.every((b) => b.error)) listening = null; });
        }
        return listening;
    }
    /** This PC's LAN addresses with each network's broadcast address. */
    function lanNetworks() {
        const out = [];
        try {
            for (const list of Object.values(os.networkInterfaces())) {
                for (const a of list || []) {
                    if (!a || a.family !== 'IPv4' || a.internal || !isLanIPv4(a.address) || !isIPv4(a.netmask)) continue;
                    const ip = a.address.split('.').map(Number);
                    const mask = a.netmask.split('.').map(Number);
                    out.push({ address: a.address, broadcast: ip.map((b, i) => (b | (~mask[i] & 0xff)) & 0xff).join('.') });
                }
            }
        } catch { /* none */ }
        return out.slice(0, 16);
    }
    /** The "who is there" request newer (3.5) lights wait for: one per network this PC is on, from that network's address. */
    function sendRequest() {
        if (!ep?.requestPort || !ep.broadcast || closed) return;
        const nets = ep.broadcast === PROD.broadcast ? lanNetworks() : [{ address: null, broadcast: ep.broadcast }];
        for (const n of nets) {
            let s = null;
            const done = () => { if (!s) return; askers.delete(s); try { s.close(); } catch { /* closed */ } s = null; };
            const failed = (e) => { log('info', 'The Smart Life search request was not sent', { error: String(e?.code || e?.message).slice(0, 60) }); done(); };
            try {
                s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
                askers.add(s);
                s.on('error', done);
                s.on('message', onBroadcast);
                s.bind(0, n.address || ep.bind, () => {
                    try {
                        s.setBroadcast(true);
                        s.send(P.discoveryRequest(n.address || '', 0), ep.requestPort, n.broadcast, () => {});
                        const t = setTimer(done, listenMs + 1000);
                        t?.unref?.();
                    } catch (e) { failed(e); }
                });
            } catch (e) { failed(e); }
        }
    }
    const wait = (ms) => new Promise((resolve) => setTimer(resolve, ms));
    /** Listens up to ms for devId's broadcast (sending the request once) → its { ip, version } | null. */
    async function find(devId, ms) {
        await listen();
        if (freshSeen(devId)) return freshSeen(devId);
        sendRequest();
        const step = 250;
        for (let t = 0; t < ms; t += step) {
            await wait(step);
            if (freshSeen(devId)) return freshSeen(devId);
        }
        return null;
    }

    async function discover({ timeoutMs: t = 4000 } = {}) {
        lastNotes = [];
        if (!ep || closed) return [];
        const bound = await listen();
        const failed = bound.filter((b) => b.error);
        if (failed.length === bound.length && bound.length) {
            lastNotes.push({ driver: 'tuya', message: `Studio could not listen for Smart Life lights (UDP ${failed.map((f) => f.port).join(', ')} in use by another program). Lights you add with their address still work.` });
        }
        sendRequest();
        await wait(Math.max(300, Math.min(Number(t) || 4000, 15000)));
        const keyed = [...records.values()].filter((r) => hasKey(r) && r.ip);
        await Promise.allSettled(keyed.map((r) => getState(r.id)));
        for (const r of records.values()) if (hasKey(r) && !r.ip) r.online = false;
        const unkeyed = [...records.values()].filter((r) => !hasKey(r)).length;
        if (unkeyed) lastNotes.push({ driver: 'tuya', message: `${unkeyed} Smart Life or Tuya light${unkeyed === 1 ? '' : 's'} answered but need${unkeyed === 1 ? 's' : ''} its Local Key: add ${unkeyed === 1 ? 'it' : 'each one'} under Smart Life and Tuya lights.` });
        return [...records.values()].map(publicDevice);
    }

    // ── connections ──
    function note(r, dps) {
        Object.assign(r.last, dps);
        for (const k of Object.keys(dps)) if (r.points.size < 40) r.points.add(String(k));
    }
    function connection(r) {
        if (r.conn && !r.conn.closed) {
            if (r.conn.version === r.version) return r.conn;
            r.conn.close();   // the version changed (a broadcast, or the search for it): never mix two versions on one connection
        }
        const localKey = Buffer.from(keyOf(r) || '', 'latin1');
        const conn = { closed: false, socket: null, buf: Buffer.alloc(0), seq: 0, key: localKey, localKey, version: r.version, waiters: [], idle: null, ready: null };
        conn.close = (err) => {
            if (conn.closed) return;
            conn.closed = true;
            if (conn.idle) { clearTimer(conn.idle); conn.idle = null; }
            try { conn.socket?.destroy(); } catch { /* closed */ }
            for (const w of conn.waiters.splice(0)) w.reject(err || unreachable());
            if (r.conn === conn) r.conn = null;
        };
        conn.onFrame = (frame) => {
            // A 6699 frame on a 3.3 connection (or 55AA on 3.5) is another version answering: not a key problem.
            if ((frame.kind === '6699') !== (conn.version === '3.5')) { conn.close(unreachable()); return; }
            let msg;
            try { msg = P.openFrame(frame, { version: conn.version, key: conn.key }); } catch (e) {
                conn.close(e.code === 'bad_key' ? codeError('bad_key', KEY_WRONG) : unreachable());
                return;
            }
            const parsed = P.parseDps(msg.payload);
            if (parsed.dps) note(r, parsed.dps);
            for (const w of conn.waiters.slice()) {
                if (w.match(msg, parsed)) { conn.waiters.splice(conn.waiters.indexOf(w), 1); w.resolve({ msg, parsed }); break; }
            }
        };
        conn.ready = new Promise((resolve, reject) => {
            if (localKey.length !== 16) { reject(codeError('needs_pairing', NO_KEY)); return; }   // forgotten while a request waited
            if (!conn.version) { reject(unreachable()); return; }
            if (!r.ip) { reject(unreachable(NOT_FOUND)); return; }
            try { guardHost(sandbox, r.ip); } catch (e) { reject(e); return; }
            const s = connectImpl({ host: r.ip, port: ep.tcpPort });
            conn.socket = s;
            const t = setTimer(() => { s.destroy(); reject(unreachable()); }, timeoutMs);
            s.once('connect', () => { clearTimer(t); resolve(); });
            s.once('error', (e) => { clearTimer(t); reject(unreachable(`${NO_ANSWER} (${String(e?.code || 'error').slice(0, 30)})`)); conn.close(); });
            s.on('close', () => conn.close());
            s.on('data', (chunk) => {
                conn.buf = Buffer.concat([conn.buf, chunk]);
                if (conn.buf.length > 256 * 1024) { conn.close(unreachable('The light sent too much data')); return; }
                for (;;) {
                    let res;
                    try { res = P.readFrame(conn.buf); } catch { conn.close(unreachable()); return; }
                    conn.buf = res.rest;
                    if (!res.frame) break;
                    conn.onFrame(res.frame);
                    if (conn.closed) return;
                }
            });
        }).then(() => (conn.version === '3.4' || conn.version === '3.5' ? negotiate(conn) : null));
        conn.ready.catch(() => conn.close());
        r.conn = conn;
        return conn;
    }
    function send(conn, cmd, payload) {
        conn.seq = (conn.seq + 1) >>> 0;
        const frame = P.sealFrame({ version: conn.version, key: conn.key, localKey: conn.localKey, seq: conn.seq, cmd, payload });
        conn.socket.write(frame);
        return conn.seq;
    }
    /** A promise for the first frame match() accepts. Never an unhandled rejection: the caller awaits it after sending. */
    function waitFor(conn, match, ms = timeoutMs) {
        const p = new Promise((resolve, reject) => {
            const w = { match, resolve: (v) => { clearTimer(t); resolve(v); }, reject: (e) => { clearTimer(t); reject(e); } };
            const t = setTimer(() => {
                const i = conn.waiters.indexOf(w);
                if (i >= 0) conn.waiters.splice(i, 1);
                reject(unreachable());
            }, ms);
            conn.waiters.push(w);
        });
        p.catch(() => {});
        return p;
    }
    async function negotiate(conn) {
        const nonce = crypto.randomBytes(16);
        const reply = waitFor(conn, (m) => m.cmd === P.CMD.SESS_KEY_NEG_RESP);
        send(conn, P.CMD.SESS_KEY_NEG_START, nonce);
        const { msg } = await reply;
        let remote;
        try { remote = P.checkNegotiation(msg.payload, conn.localKey, nonce); } catch { throw codeError('bad_key', KEY_WRONG); }
        send(conn, P.CMD.SESS_KEY_NEG_FINISH, P.hmac(conn.localKey, remote));
        conn.key = P.sessionKey(conn.version, conn.localKey, nonce, remote);
    }
    const shows = (dps, want) => !!dps && !!want && Object.keys(want).length > 0 && Object.entries(want).every(([k, v]) => dps[k] === v);
    /**
     * One request on the light's connection (queued). build(version) → { cmd, payload }, called once the connection is
     * up, so the message always fits the connection's version. wantDps: wait for data points (the answer, or a status:
     * like tinytuya, the first frame that has any). expectDps: for a command, a status counts as its answer only when it
     * shows exactly those points (some lights send no answer of their own; a status left over from the last command must
     * not count).
     */
    function exchange(r, build, { wantDps = false, ms = timeoutMs, expectDps = null } = {}) {
        const job = r.queue.then(async () => {
            if (closed) throw unreachable('Lights are closed');
            const conn = connection(r);
            await conn.ready;
            if (conn.closed) throw unreachable();
            if (conn.idle) { clearTimer(conn.idle); conn.idle = null; }
            const { cmd, payload } = build(conn.version);
            const seq = conn.seq + 1;
            // 3.5 lights number their own frames; older ones echo ours (an answer to our command is taken either way).
            const answered = (m) => m.cmd !== P.CMD.STATUS && (m.seq === seq || m.cmd === cmd);
            let acked = null;
            const got = waitFor(conn, (m, parsed) => {
                if (!wantDps) return answered(m) || (m.cmd === P.CMD.STATUS && shows(parsed.dps, expectDps));
                if (parsed.dps || parsed.device22) return answered(m) || m.cmd === P.CMD.STATUS;
                if (answered(m)) acked = { msg: m, parsed };   // an empty answer: a status with the points may follow
                return false;
            }, ms);
            try { send(conn, cmd, payload); } catch { conn.close(); throw unreachable(); }
            let res;
            try { res = await got; } catch (e) {
                if (acked && e.code === 'device_unreachable' && !conn.closed) res = acked;
                else { conn.close(); throw e; }
            }
            conn.idle = setTimer(() => conn.close(), idleMs);
            conn.idle?.unref?.();
            return res;
        });
        r.queue = job.catch(() => {});
        return job;
    }

    /** Asks the light for its data points. strict: an answer without any does not count (the search for the version). */
    async function query(r, ms, strict = false) {
        const ask = (v) => P.queryMessage(v, r.devId, now(), r.device22 || v === '3.2' ? { device22: true, dps: DEVICE22_DPS } : {});
        let res = await exchange(r, ask, { wantDps: true, ms });
        if (res.parsed.device22 && !r.device22 && (r.version === '3.3' || r.version === '3.2')) {
            r.device22 = true;
            res = await exchange(r, ask, { wantDps: true, ms });
        }
        if (!res.parsed.dps && (strict || !Object.keys(r.last).length)) throw unreachable();
        return r.last;
    }
    /** Tries each version until the light sends its data points. Only one of these runs per light (r.detect). */
    async function detect(r) {
        let lastErr = null;
        for (const v of TRY_ORDER) {
            r.version = v;
            r.device22 = false;
            try {
                const dps = await query(r, Math.min(timeoutMs, 1500), true);
                log('info', 'Smart Life light version found', { version: v });
                return dps;
            } catch (e) {
                lastErr = e;
                r.conn?.close();
                // A wrong key is only reported by a light that speaks this version: no other version is tried.
                if (['sandbox_refused', 'bad_key', 'needs_pairing'].includes(e.code)) break;
            }
        }
        r.version = null;
        throw lastErr || unreachable();
    }
    async function queryAny(r) {
        while (r.detect) { try { await r.detect; } catch { /* its own caller reports it */ } }
        if (r.version) return query(r, timeoutMs);
        const mine = detect(r);
        r.detect = mine;
        try { return await mine; } finally { if (r.detect === mine) r.detect = null; }
    }

    function rec(id) {
        const r = records.get(id);
        if (!r) throw codeError('device_not_found');
        if (!hasKey(r)) throw codeError('needs_pairing', NO_KEY);
        return r;
    }
    function learn(r) {
        const schema = P.detectSchema(r.last);
        if (schema) r.schema = schema;
        if (r.saved && sigOf(r) !== r.savedSig) saveConfig();
    }

    async function getState(id) {
        const r = rec(id);
        try { await queryAny(r); } catch (e) { r.online = false; throw e; }
        r.online = true;
        learn(r);
        return P.stateFromDps(r.schema || 'B', r.last);
    }

    async function setState(id, s = {}) {
        const r = rec(id);
        if (!r.version || !r.schema || r.detect) await getState(id);
        // Only what this light has: a white-only bulb is not put in colour mode for a colour it cannot show.
        const caps = capsOfRecord(r);
        const want = { ...s };
        if (!caps.color) delete want.color;
        if (!caps.white) delete want.kelvin;
        if (!caps.brightness) delete want.brightness;
        const dps = P.dpsForState(r.schema || 'B', want, r.last);
        if (r.points.size) for (const k of Object.keys(dps)) if (!r.points.has(k)) delete dps[k];
        if (!Object.keys(dps).length) return;
        let res;
        try { res = await exchange(r, (v) => P.controlMessage(v, r.devId, dps, now()), { expectDps: dps }); } catch (e) { r.online = false; throw e; }
        r.online = true;
        if (res.msg.cmd !== P.CMD.STATUS && res.msg.retcode) throw codeError('driver_error', 'The light refused that change.');
        Object.assign(r.last, dps);
    }

    // ── adding ──
    function checkKeyInput(deviceId, localKey) {
        const devId = String(deviceId ?? '').trim();
        const key = String(localKey ?? '').trim();
        if (!P.DEVICE_ID.test(devId)) throw codeError('bad_params', 'Enter the Device ID (letters and numbers, as the Smart Life app or the import shows it)');
        if (!P.LOCAL_KEY.test(key)) throw codeError('bad_params', 'Enter the Local Key: 16 characters, no spaces');
        return { devId, key };
    }
    /**
     * add({ deviceId, localKey, address?, version?, name? }) → { devices: [device], warning } (warning: added, but it did not
     * answer yet). A wrong key is refused and nothing changes; a light that already has a key keeps it, with its address
     * and version, unless the light answers with the new one.
     * version 'auto' always looks for the version again (so a wrongly saved one is put right).
     */
    async function add({ deviceId, localKey, address = '', version = 'auto', name = '' } = {}) {
        if (!ep) throw unreachable('Smart Life lights are not part of the device sandbox');
        if (!config?.setSecret) throw codeError('driver_error', 'Studio cannot save keys right now');
        const { devId, key } = checkKeyInput(deviceId, localKey);
        let ip = null;
        if (String(address || '').trim()) {
            const a = parseAddress(String(address).trim(), ep.tcpPort);
            if (!a || !isLanIPv4(a.host)) throw codeError('bad_params', 'Enter the light\'s IPv4 address, or leave it empty');
            guardHost(sandbox, a.host);
            ip = a.host;
        }
        const wanted = version && version !== 'auto' ? P.normaliseVersion(version) : null;
        if (version && version !== 'auto' && !wanted) throw codeError('bad_params', 'Choose the version: find it for me, 3.1, 3.2, 3.3, 3.4 or 3.5');
        const existing = records.get(idOf(devId)) || null;
        if (!ip) {
            // Found before anything is recorded: a mistyped Device ID leaves nothing behind.
            const found = freshSeen(devId) || (existing?.ip ? { ip: existing.ip } : null) || await find(devId, listenMs);
            if (!found) throw unreachable(NOT_FOUND);
            ip = found.ip;
        }
        const r = records.get(idOf(devId)) || record(devId);
        while (r.detect) { try { await r.detect; } catch { /* that search's caller reports it */ } }
        const before = { ip: r.ip, version: r.version, name: r.name, device22: r.device22, key: keyOf(r) };
        r.conn?.close();
        r.ip = ip;
        r.version = wanted || freshSeen(devId)?.version || null;
        r.device22 = false;
        if (String(name || '').trim()) r.name = String(name).trim().slice(0, 80);
        config.setSecret(secretName(devId), key);
        let warning = null;
        try { await getState(r.id); } catch (e) {
            // A wrong key is never kept. A light that already has a key keeps it unless the light itself accepted the
            // new one (no answer proves nothing); a light without one is added and answers once it is switched on.
            if (e.code === 'bad_key' || before.key) {
                r.conn?.close();
                config.setSecret(secretName(devId), before.key || null);
                if (existing) Object.assign(r, { ip: before.ip, version: before.version, name: before.name, device22: before.device22 });
                else records.delete(r.id);
                throw e.code === 'bad_key' ? codeError('bad_key', KEY_WRONG) : e;
            }
            warning = e.message;
        }
        r.saved = true;
        saveConfig();
        log('info', 'Smart Life light added', { online: r.online, version: r.version, schema: r.schema });
        return { devices: [publicDevice(r)], warning };
    }

    /**
     * importCloud({ accessId, accessSecret, region, deviceId? }): every light of the linked Smart Life account with its key
     * (tuya-cloud.js), saved; then one search on the network for their addresses. The secret is used once, never kept.
     * → { devices, skipped: { other, subDevices } }
     */
    async function importCloud(opts = {}) {
        if (!ep) throw unreachable('Smart Life lights are not part of the device sandbox');
        if (sandbox && !transports.tuyaCloud) throw codeError('sandbox_refused', 'The device sandbox does not reach the Tuya cloud');
        if (!config?.setSecret) throw codeError('driver_error', 'Studio cannot save keys right now');
        const { fetchTuyaLights } = require('./tuya-cloud');
        const res = await fetchTuyaLights({ ...opts, request: transports.tuyaCloud || undefined, now });
        const added = [];
        const place = (r) => { const s = freshSeen(r.devId); if (s) { r.ip = s.ip; if (s.version && !r.detect) r.version = s.version; } };
        for (const l of res.lights.slice(0, MAX_DEVICES)) {
            const r = record(l.id);
            const changed = keyOf(r) !== l.key;
            config.setSecret(secretName(l.id), l.key);
            r.saved = true;
            r.name = String(l.name || r.name).slice(0, 80);
            if (l.model) r.model = String(l.model).slice(0, 60);
            place(r);
            if (changed) r.conn?.close();
            added.push(r);
        }
        saveConfig();
        if (added.some((r) => !r.ip)) { await listen(); sendRequest(); await wait(listenMs); }
        for (const r of added) if (!r.ip) place(r);
        await Promise.allSettled(added.filter((r) => r.ip).map((r) => getState(r.id)));
        saveConfig();
        log('info', 'Smart Life lights imported', { count: added.length, online: added.filter((r) => r.online).length });
        return { devices: added.map(publicDevice), skipped: res.skipped };
    }

    function restore(entry) {
        // Saved lights come back from lights.tuya.devices (loadConfig); the manager's list only refreshes the name.
        const r = entry && typeof entry.id === 'string' ? records.get(entry.id) : null;
        if (r && r.saved && entry.name) r.name = String(entry.name).slice(0, 80);
    }

    function forget(id) {
        const r = records.get(id);
        if (!r) return;
        r.conn?.close();
        try { config?.setSecret?.(secretName(r.devId), null); } catch { /* not saved */ }
        records.delete(id);
        seen.delete(r.devId);   // its next broadcast lists it again, as a light that needs its key
        saveConfig();
    }

    function close() {
        closed = true;
        for (const r of records.values()) r.conn?.close();
        for (const { s } of sockets.splice(0)) { try { s.close(); } catch { /* closed */ } }
        for (const s of [...askers]) { askers.delete(s); try { s.close(); } catch { /* closed */ } }
        listening = null;
    }

    return {
        id: 'tuya',
        discover,
        list: () => [...records.values()].map(publicDevice),
        restore,
        add,
        importCloud,
        getState,
        setState,
        pair: async () => ({ ok: false, message: 'Add this light\'s Local Key under Smart Life and Tuya lights.' }),
        notes: () => lastNotes.slice(),
        forget,
        close,
    };
}

module.exports = { createTuyaDriver, NOT_FOUND, NO_ANSWER, KEY_WRONG };
