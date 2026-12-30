'use strict';
/*
 * Studio 0.2.22 (Wave C, gap #12): the "Emulator" step (game.emulator) for RetroArch and BizHawk, on this PC only (127.0.0.1).
 *
 * RetroArch: its network command interface (Settings, Network, Network Commands; UDP port 55355). One text command per datagram;
 * READ_CORE_MEMORY, WRITE_CORE_MEMORY and LOAD_STATE_SLOT answer, the others do not (docs.libretro.com, network control interface).
 *   buildRetroArchCommand(p) → { text, reply }   (pure; throws { code: 'bad_command' } for anything it does not know)
 *   sendRetroArch({ text, reply, port, timeoutMs, dgram }) → answer text | null
 *   parseMemoryReply(text) → { address, bytes[] } (throws { code: 'emulator_refused' } on "-1")
 *
 * BizHawk: its Lua console runs certifried-bizhawk.lua (shipped in Studio, assets/bizhawk), which connects to Studio's local
 * bridge with comm.socketServer (BizHawk's own socket client) and asks for work every few frames. Messages either way are
 * "<length> <text>" (BizHawk's framing) or plain text; both are read.
 *   createBizhawkBridge({ getSettings, net, logger })   a TCP server on 127.0.0.1:<port> (43390), only while turned on
 *     .run(p) → answer   queue one command for the script and wait for its answer (3 s)
 *     .status() / .configure() / .close()
 *   buildBizhawkCommand(p) → text   (pure)
 */
const dgramDefault = require('node:dgram');
const netDefault = require('node:net');
const { isWebRequest } = require('./connector');

const HEX = /^(0x)?[0-9a-f]{1,8}$/i;
const hexOf = (s) => { const t = String(s ?? '').trim(); if (!HEX.test(t)) throw Object.assign(new Error('the memory address is not hex'), { code: 'bad_command' }); return t.replace(/^0x/i, '').toUpperCase(); };
function bytesOf(s) {
    const parts = String(s ?? '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length || parts.length > 64) throw Object.assign(new Error('write 1 to 64 bytes'), { code: 'bad_command' });
    return parts.map((b) => {
        const t = b.replace(/^0x/i, '');
        if (!/^[0-9a-f]{1,2}$/i.test(t)) throw Object.assign(new Error(`"${b.slice(0, 8)}" is not a byte in hex`), { code: 'bad_command' });
        return t.toUpperCase().padStart(2, '0');
    });
}
const clean = (s, n) => String(s ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, n);

function buildRetroArchCommand(p = {}) {
    switch (p.command) {
        case 'pause': return { text: 'PAUSE_TOGGLE', reply: false };
        case 'reset': return { text: 'RESET', reply: false };
        case 'save_state': return { text: 'SAVE_STATE', reply: false };
        case 'load_state': return { text: 'LOAD_STATE', reply: false };
        case 'load_slot': {
            const n = Number(p.slot);
            if (!Number.isInteger(n) || n < 0 || n > 999) throw Object.assign(new Error('the slot is 0 to 999'), { code: 'bad_command' });
            return { text: `LOAD_STATE_SLOT ${n}`, reply: true };
        }
        case 'slot_up': return { text: 'STATE_SLOT_PLUS', reply: false };
        case 'slot_down': return { text: 'STATE_SLOT_MINUS', reply: false };
        case 'message': {
            const t = clean(p.text, 200);
            if (!t) throw Object.assign(new Error('the message is empty'), { code: 'bad_command' });
            return { text: `SHOW_MSG ${t}`, reply: false };
        }
        case 'screenshot': return { text: 'SCREENSHOT', reply: false };
        case 'frame_advance': return { text: 'FRAMEADVANCE', reply: false };
        case 'fast_forward': return { text: 'FAST_FORWARD', reply: false };
        case 'mute': return { text: 'MUTE', reply: false };
        case 'read_memory': {
            const n = Math.min(64, Math.max(1, Number(p.length) || 1));
            return { text: `READ_CORE_MEMORY ${hexOf(p.address)} ${n}`, reply: true };
        }
        case 'write_memory': return { text: `WRITE_CORE_MEMORY ${hexOf(p.address)} ${bytesOf(p.bytes).join(' ')}`, reply: true };
        default: throw Object.assign(new Error(`unknown emulator command ${String(p.command).slice(0, 30)}`), { code: 'bad_command' });
    }
}

function parseMemoryReply(text) {
    const parts = String(text || '').trim().split(/\s+/);
    if (parts[2] === '-1' || parts[1] === '-1') throw Object.assign(new Error(`RetroArch refused: ${parts.slice(3).join(' ') || 'no memory map'}`), { code: 'emulator_refused' });
    return { address: parts[1], bytes: parts.slice(2) };
}

function sendRetroArch({ text, reply = false, port = 55355, timeoutMs = 1500, dgram = dgramDefault }) {
    return new Promise((resolve, reject) => {
        const sock = dgram.createSocket('udp4');
        let done = false;
        const finish = (err, v) => { if (done) return; done = true; clearTimeout(timer); try { sock.close(); } catch { /* ignore */ } if (err) reject(err); else resolve(v); };
        const timer = setTimeout(() => (reply ? finish(Object.assign(new Error('RetroArch did not answer; is Network Commands on and a game running?'), { code: 'no_answer' })) : finish(null, null)), reply ? timeoutMs : 50);
        sock.on('error', (e) => finish(Object.assign(new Error(e.message), { code: 'send_failed' })));
        sock.on('message', (m) => finish(null, String(m).trim()));
        sock.send(Buffer.from(text, 'utf8'), port, '127.0.0.1', (e) => { if (e) finish(Object.assign(new Error(e.message), { code: 'send_failed' })); });
    });
}

async function runRetroArch(p, { port = 55355, dgram } = {}) {
    const c = buildRetroArchCommand(p);
    const answer = await sendRetroArch({ text: c.text, reply: c.reply, port, ...(dgram ? { dgram } : {}) });
    if (p.command === 'read_memory') return { sent: c.text, ...parseMemoryReply(answer) };
    if (p.command === 'write_memory') { parseMemoryReply(answer); return { sent: c.text, written: true }; }
    return { sent: c.text, ...(answer ? { answer: answer.slice(0, 200) } : {}) };
}

// ── BizHawk ──
function buildBizhawkCommand(p = {}) {
    switch (p.command) {
        case 'pause': return 'pause';
        case 'reset': return 'reset';
        case 'save_state': return 'save_state';
        case 'load_state': return 'load_state';
        case 'load_slot': { const n = Number(p.slot); if (!Number.isInteger(n) || n < 0 || n > 9) throw Object.assign(new Error('BizHawk slots are 0 to 9'), { code: 'bad_command' }); return `load_slot ${n}`; }
        case 'slot_up': return 'slot_up';
        case 'slot_down': return 'slot_down';
        case 'message': { const t = clean(p.text, 200); if (!t) throw Object.assign(new Error('the message is empty'), { code: 'bad_command' }); return `message ${t}`; }
        case 'screenshot': return 'screenshot';
        case 'frame_advance': return 'frame_advance';
        case 'fast_forward': return 'fast_forward';
        case 'mute': return 'mute';
        case 'read_memory': return `read ${hexOf(p.address)} ${Math.min(64, Math.max(1, Number(p.length) || 1))}`;
        case 'write_memory': return `write ${hexOf(p.address)} ${bytesOf(p.bytes).join(' ')}`;
        default: throw Object.assign(new Error(`unknown emulator command ${String(p.command).slice(0, 30)}`), { code: 'bad_command' });
    }
}
/** "12 hello world" → "hello world" (BizHawk's length prefix), or the text as it is. */
function unframe(text) {
    const m = String(text).match(/^(\d+) ([\s\S]*)$/);
    return m && Number(m[1]) === Buffer.byteLength(m[2]) ? m[2] : String(text);
}
const frame = (text) => `${Buffer.byteLength(text)} ${text}`;

function createBizhawkBridge({ getSettings, net = netDefault, logger = null }) {
    let server = null;
    let listeningPort = null;
    let client = null;
    let lastSeen = 0;
    const queue = [];   // { text, resolve, reject, timer }
    let waiting = null; // the command the script is working on
    let error = null;

    function onMessage(sock, raw) {
        lastSeen = Date.now();
        const text = unframe(raw).trim();
        if (!text) return;
        if (text === 'poll' || text.startsWith('hello')) {
            if (waiting) return;
            const next = queue.shift();
            if (!next) { sock.write(frame('none')); return; }
            waiting = next;
            sock.write(frame(next.text));
            return;
        }
        if (waiting && (text.startsWith('ok') || text.startsWith('err') || text.startsWith('read '))) {
            const w = waiting;
            waiting = null;
            clearTimeout(w.timer);
            if (text.startsWith('err')) w.reject(Object.assign(new Error(`BizHawk: ${text.slice(4, 200) || 'failed'}`), { code: 'emulator_refused' }));
            else w.resolve(text.startsWith('read ') ? { bytes: text.split(/\s+/).slice(2) } : { answer: text.slice(0, 200) });
        }
    }

    async function configure() {
        const s = getSettings() || {};
        const port = Number(s.port) || 43390;
        if (!s.enabled) { await close(); return; }
        if (server && listeningPort === port) return;
        await close();
        await new Promise((resolve) => {
            server = net.createServer((sock) => {
                let buf = '';
                sock.setEncoding('utf8');
                sock.on('data', (d) => {
                    // The script speaks first ("hello", "poll"), and only then takes the place of an earlier one. A web page does not.
                    if (client !== sock) {
                        if (isWebRequest(d)) { sock.destroy(); return; }
                        if (client) { try { client.destroy(); } catch { /* ignore */ } }
                        client = sock;
                    }
                    buf += d;
                    // BizHawk sends one message per write; split on its length prefix when several arrive together.
                    while (buf.length) {
                        const m = buf.match(/^(\d+) /);
                        if (m) {
                            const n = Number(m[1]);
                            const body = Buffer.from(buf.slice(m[0].length));
                            if (body.length < n) break;
                            onMessage(sock, body.subarray(0, n).toString());
                            buf = body.subarray(n).toString();
                        } else { onMessage(sock, buf); buf = ''; }
                    }
                });
                sock.on('error', () => {});
                sock.on('close', () => { if (client === sock) client = null; });
            });
            server.on('error', (e) => { error = e.code === 'EADDRINUSE' ? `port ${port} is in use` : e.message; logger?.warn?.('BizHawk bridge could not listen', { error: error }); resolve(); });
            server.listen(port, '127.0.0.1', () => { listeningPort = port; error = null; resolve(); });
        });
    }
    async function close() {
        for (const q of queue.splice(0)) { clearTimeout(q.timer); q.reject(Object.assign(new Error('the BizHawk bridge was turned off'), { code: 'off' })); }
        if (client) { try { client.destroy(); } catch { /* ignore */ } client = null; }
        if (server) await new Promise((r) => server.close(() => r()));
        server = null;
        listeningPort = null;
    }
    function run(p, timeoutMs = 3000) {
        const text = buildBizhawkCommand(p);
        if (!server) return Promise.reject(Object.assign(new Error('the BizHawk bridge is off (Studio, Games tab)'), { code: 'off' }));
        if (!client) return Promise.reject(Object.assign(new Error('BizHawk is not connected: load certifried-bizhawk.lua in its Lua console'), { code: 'not_connected' }));
        return new Promise((resolve, reject) => {
            const item = { text, resolve, reject };
            item.timer = setTimeout(() => {
                const i = queue.indexOf(item);
                if (i >= 0) queue.splice(i, 1);
                if (waiting === item) waiting = null;
                reject(Object.assign(new Error('BizHawk did not answer in time'), { code: 'no_answer' }));
            }, timeoutMs);
            queue.push(item);
        });
    }
    return {
        configure, close, run,
        status: () => ({ listening: !!server, port: listeningPort, connected: !!client, lastSeen: lastSeen ? new Date(lastSeen).toISOString() : null, error }),
    };
}

module.exports = { buildRetroArchCommand, sendRetroArch, runRetroArch, parseMemoryReply, buildBizhawkCommand, createBizhawkBridge, unframe, frame };
