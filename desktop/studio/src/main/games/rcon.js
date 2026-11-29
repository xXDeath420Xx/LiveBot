'use strict';
/*
 * Studio 0.2.22 (Wave C, gap #11): the three ways game servers take remote commands.
 *
 *   Source RCON (Valve's protocol; Minecraft, Project Zomboid, Factorio, ARK, Palworld and many more)
 *     encodePacket(id, type, body) → Buffer      <int32 LE size> <int32 LE id> <int32 LE type> <body, UTF-8> 0x00 0x00
 *     createDecoder() → { push(chunk) → packets[{ id, type, body }] }   (packets split or joined across TCP chunks)
 *     rconCommand({ host, port, password, command, timeoutMs, connect }) → the server's answer (text)
 *       1. SERVERDATA_AUTH (3) with the password; the answer SERVERDATA_AUTH_RESPONSE (2) has id -1 when it is wrong
 *       2. SERVERDATA_EXECCOMMAND (2) with the command, then an empty SERVERDATA_RESPONSE_VALUE (0) as an end marker: the
 *          answers to the command come first, so the marker's answer (or a short quiet time) ends the reply
 *   Rust WebRCON:  webrconCommand({ host, port, password, command, WebSocketImpl }) → ws://host:port/<password>, one JSON
 *                  message { Identifier, Message, Name } and the answer with the same Identifier
 *   7 Days to Die telnet: telnetCommand({ host, port, password, command, connect }) → waits for the password prompt, sends the
 *                  password, waits for "Logon successful", sends the command, collects what follows, then "exit"
 *
 * Every connection is opened for one command and closed again. Passwords come from Windows' protected storage (config.js
 * secrets) and are only ever sent to the server the streamer entered; they never reach CertiFried. Errors carry a short code
 * (auth_failed, connect_failed, timeout, closed, bad_packet), shown on the dashboard's run page. Tested in test/games.test.js
 * against fake servers on 127.0.0.1.
 */
const net = require('node:net');

const TYPE = Object.freeze({ AUTH: 3, AUTH_RESPONSE: 2, EXEC: 2, RESPONSE: 0 });
const MAX_PACKET = 1024 * 1024;
const MAX_REPLY = 64 * 1024;

function encodePacket(id, type, body = '') {
    const b = Buffer.from(String(body), 'utf8');
    const size = 4 + 4 + b.length + 2;
    const buf = Buffer.alloc(4 + size);
    buf.writeInt32LE(size, 0);
    buf.writeInt32LE(id, 4);
    buf.writeInt32LE(type, 8);
    b.copy(buf, 12);
    // the two trailing NULs are already zero (Buffer.alloc)
    return buf;
}

function createDecoder() {
    let buf = Buffer.alloc(0);
    return {
        push(chunk) {
            buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
            const out = [];
            while (buf.length >= 4) {
                const size = buf.readInt32LE(0);
                if (size < 10 || size > MAX_PACKET) throw codeError('bad_packet', `a packet of ${size} bytes`);
                if (buf.length < 4 + size) break;
                const id = buf.readInt32LE(4);
                const type = buf.readInt32LE(8);
                let end = 4 + size - 2;
                while (end > 12 && buf[end - 1] === 0) end--;   // some servers send one NUL, some two
                out.push({ id, type, body: buf.subarray(12, Math.max(12, end)).toString('utf8') });
                buf = buf.subarray(4 + size);
            }
            return out;
        },
    };
}

function codeError(code, message) { return Object.assign(new Error(message || code), { code }); }

function rconCommand({ host, port, password, command, timeoutMs = 6000, quietMs = 350, connect = (o) => net.connect(o) }) {
    return new Promise((resolve, reject) => {
        let done = false;
        let authed = false;
        let reply = '';
        let quiet = null;
        const sock = connect({ host, port });
        const dec = createDecoder();
        const finish = (err, text) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            clearTimeout(quiet);
            try { sock.destroy(); } catch { /* ignore */ }
            if (err) reject(err); else resolve(text);
        };
        const timer = setTimeout(() => finish(authed && reply ? null : codeError('timeout', `no answer from ${host}:${port}`), reply), timeoutMs);
        sock.setNoDelay?.(true);
        sock.on('connect', () => sock.write(encodePacket(1, TYPE.AUTH, password || '')));
        sock.on('error', (e) => finish(codeError(authed ? 'closed' : 'connect_failed', `${e.code || e.message} (${host}:${port})`)));
        sock.on('close', () => finish(authed ? null : codeError('closed', 'the server closed the connection'), reply));
        sock.on('data', (chunk) => {
            let packets;
            try { packets = dec.push(chunk); } catch (e) { finish(e); return; }
            for (const p of packets) {
                if (!authed) {
                    if (p.type === TYPE.AUTH_RESPONSE && p.id === -1) { finish(codeError('auth_failed', 'the RCON password was not accepted')); return; }
                    if (p.type === TYPE.AUTH_RESPONSE && p.id === 1) {
                        authed = true;
                        sock.write(Buffer.concat([encodePacket(2, TYPE.EXEC, command), encodePacket(3, TYPE.RESPONSE, '')]));
                    }
                    continue;   // the empty RESPONSE_VALUE some servers send before the auth answer
                }
                if (p.id === 3) { finish(null, reply); return; }   // the end marker came back
                if (p.id === 2) {
                    reply = (reply + p.body).slice(0, MAX_REPLY);
                    clearTimeout(quiet);
                    quiet = setTimeout(() => finish(null, reply), quietMs);   // servers that never answer the marker
                }
            }
        });
    });
}

function webrconCommand({ host, port, password, command, timeoutMs = 6000, WebSocketImpl = require('ws') }) {
    return new Promise((resolve, reject) => {
        const id = 1000 + Math.floor(Math.random() * 1_000_000);
        let done = false;
        const ws = new WebSocketImpl(`ws://${host}:${port}/${encodeURIComponent(password || '')}`, { handshakeTimeout: timeoutMs });
        const finish = (err, text) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { ws.terminate?.(); ws.close?.(); } catch { /* ignore */ }
            if (err) reject(err); else resolve(text);
        };
        const timer = setTimeout(() => finish(codeError('timeout', `no answer from ${host}:${port}`)), timeoutMs);
        ws.on('open', () => ws.send(JSON.stringify({ Identifier: id, Message: String(command), Name: 'CertiFried' })));
        ws.on('message', (data) => {
            let m;
            try { m = JSON.parse(String(data)); } catch { return; }
            if (Number(m?.Identifier) === id) finish(null, String(m.Message ?? '').slice(0, MAX_REPLY));
        });
        ws.on('unexpected-response', (req, res) => finish(codeError(res?.statusCode === 401 || res?.statusCode === 403 ? 'auth_failed' : 'connect_failed', `WebRCON answered HTTP ${res?.statusCode}`)));
        ws.on('error', (e) => finish(codeError('connect_failed', `${e.code || e.message} (${host}:${port})`)));
        ws.on('close', (code) => finish(codeError(code === 1008 || code === 4001 ? 'auth_failed' : 'closed', 'the server closed the connection (a wrong WebRCON password closes it)')));
    });
}

/** Telnet option negotiation (IAC …) is not text: drop it. */
function stripTelnet(buf) {
    const out = [];
    for (let i = 0; i < buf.length; i++) {
        if (buf[i] === 255) { i += buf[i + 1] >= 251 && buf[i + 1] <= 254 ? 2 : 1; continue; }
        out.push(buf[i]);
    }
    return Buffer.from(out).toString('utf8');
}

function telnetCommand({ host, port, password, command, timeoutMs = 6000, quietMs = 600, connect = (o) => net.connect(o) }) {
    return new Promise((resolve, reject) => {
        let done = false;
        let stage = 'login';   // login → sent → reply
        let seen = '';
        let reply = '';
        let quiet = null;
        const sock = connect({ host, port });
        const finish = (err, text) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            clearTimeout(quiet);
            try { sock.end('exit\r\n'); } catch { /* ignore */ }
            setTimeout(() => { try { sock.destroy(); } catch { /* ignore */ } }, 200).unref?.();
            if (err) reject(err); else resolve(text);
        };
        const timer = setTimeout(() => finish(stage === 'reply' ? null : codeError('timeout', `no answer from ${host}:${port}`), reply.trim()), timeoutMs);
        const sendCommand = () => { stage = 'reply'; sock.write(`${command}\r\n`); quiet = setTimeout(() => finish(null, reply.trim()), quietMs * 2); };
        sock.on('error', (e) => finish(codeError(stage === 'login' ? 'connect_failed' : 'closed', `${e.code || e.message} (${host}:${port})`)));
        sock.on('close', () => finish(stage === 'reply' ? null : codeError('closed', 'the server closed the connection'), reply.trim()));
        sock.on('data', (chunk) => {
            const text = stripTelnet(chunk);
            if (stage === 'reply') {
                reply = (reply + text).slice(-MAX_REPLY);
                clearTimeout(quiet);
                quiet = setTimeout(() => finish(null, reply.trim()), quietMs);
                return;
            }
            seen = (seen + text).slice(-4000);
            if (/password incorrect|wrong password|bad password/i.test(seen)) { finish(codeError('auth_failed', 'the telnet password was not accepted')); return; }
            if (stage === 'login' && /enter password/i.test(seen)) { stage = 'sent'; seen = ''; sock.write(`${password || ''}\r\n`); return; }
            if (/logon successful/i.test(seen) || (stage === 'login' && /press 'help'|to get a list of all commands/i.test(seen))) sendCommand();
        });
    });
}

module.exports = { TYPE, encodePacket, createDecoder, rconCommand, webrconCommand, telnetCommand, stripTelnet };
