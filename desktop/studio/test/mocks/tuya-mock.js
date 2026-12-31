'use strict';
/*
 * A mock Tuya light (Smart Life) on 127.0.0.1 for the tuya driver tests: TCP control like port 6668 and broadcasts like
 * UDP 6667/7000. Its framing and crypto are written here again, separately from src/main/lights/tuya-protocol.js, from
 * the same description (tinytuya), so a mistake in the driver's encoding shows up as a light that does not understand.
 *
 *   const m = await startTuyaMock({ version: '3.1'|'3.2'|'3.3'|'3.4'|'3.5', devId, localKey, schema: 'B'|'A', device22?, silentControl?,
 *                                   points?, refuse?, statusOnly? })
 *     → { port, state (data points), commands: [{ cmd, dps? }], connections, broadcast(udpPort), close() }
 * device22: a 3.3 light that answers DP_QUERY with "json obj data unvalid" and only reports points asked by CONTROL_NEW.
 * silentControl: CONTROL gets no answer of its own, only the status push.
 * 3.2: 3.3 framing with "3.2" in the version header, and a device22 light. points: the only data points it has (a
 * white-only bulb). refuse: every command is answered with return code 1 and changes nothing. statusOnly: a query is
 * answered only by a status frame (command 8).
 * A request it cannot open (wrong key, wrong version) closes the connection, as real lights do.
 */
const net = require('node:net');
const dgram = require('node:dgram');
const crypto = require('node:crypto');

const UDPKEY = crypto.createHash('md5').update('yGAdlopoPVldABfn').digest();
const zero12 = Buffer.alloc(12);

function aesEcb(enc, key, data, pad = true) {
    const c = enc ? crypto.createCipheriv('aes-128-ecb', key, null) : crypto.createDecipheriv('aes-128-ecb', key, null);
    c.setAutoPadding(pad);
    return Buffer.concat([c.update(data), c.final()]);
}
function crc(buf) {
    let c = ~0 >>> 0;
    for (const byte of buf) {
        c ^= byte;
        for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (~c) >>> 0;
}
const be32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };

/** A frame the light sends: 55AA with a return code (CRC or HMAC), or 6699 with the return code sealed inside. */
function lightFrame({ version, key, seq, cmd, body, retcode = 0 }) {
    if (version === '3.5') {
        const plain = Buffer.concat([be32(retcode), body]);
        const head = Buffer.alloc(18);
        head.writeUInt32BE(0x6699, 0); head.writeUInt16BE(0, 4); head.writeUInt32BE(seq, 6); head.writeUInt32BE(cmd, 10);
        head.writeUInt32BE(12 + plain.length + 16, 14);
        const iv = crypto.randomBytes(12);
        const c = crypto.createCipheriv('aes-128-gcm', key, iv);
        c.setAAD(head.subarray(4));
        const ct = Buffer.concat([c.update(plain), c.final()]);
        return Buffer.concat([head, iv, ct, c.getAuthTag(), be32(0x9966)]);
    }
    const tail = version === '3.4' ? 32 : 4;
    const head = Buffer.alloc(16);
    head.writeUInt32BE(0x55aa, 0); head.writeUInt32BE(seq, 4); head.writeUInt32BE(cmd, 8);
    head.writeUInt32BE(4 + body.length + tail + 4, 12);
    const front = Buffer.concat([head, be32(retcode), body]);
    const check = version === '3.4' ? crypto.createHmac('sha256', key).update(front).digest() : be32(crc(front));
    return Buffer.concat([front, check, be32(0xaa55)]);
}

/** Splits the client's stream into { seq, cmd, sealed (6699: { head, iv, ct, tag }), payload (55AA), whole }. */
function takeFrames(state) {
    const out = [];
    for (;;) {
        const b = state.buf;
        if (b.length < 16) break;
        const prefix = b.readUInt32BE(0);
        if (prefix === 0x6699) {
            if (b.length < 18) break;
            const len = b.readUInt32BE(14);
            const total = 18 + len + 4;
            if (b.length < total) break;
            const f = b.subarray(0, total);
            out.push({ kind: '6699', seq: f.readUInt32BE(6), cmd: f.readUInt32BE(10), head: f.subarray(0, 18), iv: f.subarray(18, 30), ct: f.subarray(30, total - 20), tag: f.subarray(total - 20, total - 4) });
            state.buf = b.subarray(total);
        } else if (prefix === 0x55aa) {
            const len = b.readUInt32BE(12);
            const total = 16 + len;
            if (b.length < total) break;
            const f = b.subarray(0, total);
            out.push({ kind: '55aa', seq: f.readUInt32BE(4), cmd: f.readUInt32BE(8), whole: f });
            state.buf = b.subarray(total);
        } else { state.buf = Buffer.alloc(0); break; }
    }
    return out;
}

async function startTuyaMock({ version = '3.3', devId = 'bf0123456789abcdefgh12', localKey = 'k3y!Q2w#E4r%T6y^', schema = 'B', device22 = false, silentControl = false,
    points = null, refuse = false, statusOnly = false } = {}) {
    const realKey = Buffer.from(localKey, 'latin1');
    const v33 = version === '3.3' || version === '3.2';
    if (version === '3.2') device22 = true;
    const state = schema === 'A'
        ? { 1: false, 2: 'white', 3: 255, 4: 0, 5: 'ff00000000ffff' }
        : { 20: false, 21: 'white', 22: 1000, 23: 0, 24: '000003e803e8', 25: '000e0d0000000000000000c80000', 26: 0 };
    if (points) for (const k of Object.keys(state)) if (!points.includes(k)) delete state[k];
    const commands = [];
    let connections = 0;
    const sockets = new Set();

    const server = net.createServer((sock) => {
        connections++;
        sockets.add(sock);
        sock.on('close', () => sockets.delete(sock));
        sock.on('error', () => {});
        const st = { buf: Buffer.alloc(0), key: realKey, localNonce: null, remoteNonce: null, seq: 100 };
        const hang = () => sock.destroy();
        const reply = (seq, cmd, json, { header = false, retcode = 0 } = {}) => {
            let body = json == null ? Buffer.alloc(0) : Buffer.isBuffer(json) ? json : Buffer.from(typeof json === 'string' ? json : JSON.stringify(json));
            if (version === '3.5') {
                if (header) body = Buffer.concat([Buffer.from('3.5'), zero12, body]);
                sock.write(lightFrame({ version, key: st.key, seq: ++st.seq, cmd, body, retcode }));
                return;
            }
            if (version === '3.4') {
                if (header) body = Buffer.concat([Buffer.from('3.4'), zero12, body]);
                body = body.length ? aesEcb(true, st.key, body) : body;
            } else if (v33) {
                if (body.length) body = aesEcb(true, st.key, body);
                if (header && body.length) body = Buffer.concat([Buffer.from(version), zero12, body]);
            }
            sock.write(lightFrame({ version, key: st.key, seq, cmd, body, retcode }));
        };
        const pushStatus = (changed) => {
            const json = version >= '3.4' ? { protocol: 4, t: 1, data: { dps: changed } } : { devId, dps: changed, t: 1 };
            reply(0, 8, json, { header: true });
        };
        const apply = (dps, seq, cmd) => {
            if (refuse) { commands.push({ cmd, dps, refused: true }); reply(seq, cmd, 'data format error', { retcode: 1 }); return; }
            for (const k of Object.keys(dps)) if (points && !points.includes(k)) delete dps[k];   // a point it does not have is ignored
            Object.assign(state, dps);
            commands.push({ cmd, dps });
            if (!silentControl) reply(seq, cmd, null);
            pushStatus(dps);
        };
        sock.on('data', (chunk) => {
            st.buf = Buffer.concat([st.buf, chunk]);
            for (const f of takeFrames(st)) {
                if ((f.kind === '6699') !== (version === '3.5')) return hang();   // another version's framing
                let plain;
                try {
                    if (f.kind === '6699') {
                        const d = crypto.createDecipheriv('aes-128-gcm', st.key, f.iv);
                        d.setAAD(f.head.subarray(4)); d.setAuthTag(f.tag);
                        plain = Buffer.concat([d.update(f.ct), d.final()]);
                    } else {
                        const footer = version === '3.4' ? 36 : 8;
                        const front = f.whole.subarray(0, f.whole.length - footer);
                        const check = f.whole.subarray(f.whole.length - footer, f.whole.length - 4);
                        if (version === '3.4') { if (!crypto.createHmac('sha256', st.key).update(front).digest().equals(check)) throw new Error('hmac'); }
                        else if (crc(front) !== check.readUInt32BE(0)) return hang();
                        let p = f.whole.subarray(16, f.whole.length - footer);
                        if (version === '3.4') p = aesEcb(false, st.key, p);
                        else if (v33) {
                            // The version header must name this light's own version (a 3.2 light does not take "3.3").
                            if (/^3\.\d$/.test(p.subarray(0, 3).toString('latin1')) && p.subarray(3, 15).equals(zero12)) {
                                if (p.subarray(0, 3).toString() !== version) return hang();
                                p = p.subarray(15);
                            }
                            p = aesEcb(false, st.key, p);
                        }
                        else if (version === '3.1' && f.cmd === 7) {
                            const text = p.toString('latin1');
                            if (!text.startsWith('3.1')) return hang();
                            const b64 = text.slice(19);
                            const md5 = crypto.createHash('md5').update(`data=${b64}||lpv=3.1||${localKey}`, 'latin1').digest('hex').slice(8, 24);
                            if (text.slice(3, 19) !== md5) return hang();
                            p = aesEcb(false, realKey, Buffer.from(b64, 'base64'));
                        }
                        plain = p;
                    }
                } catch {
                    // A 3.4/3.5 light that cannot open the session request answers sealed with its own key (the app then
                    // sees a check that does not match); any other request it cannot open closes the connection.
                    if ((version === '3.4' || version === '3.5') && f.cmd === 3) { reply(f.seq, 4, crypto.randomBytes(48)); continue; }
                    return hang();
                }
                if ((version === '3.4' || version === '3.5') && plain.subarray(0, 3).toString() === version) plain = plain.subarray(15);
                // session key steps (3.4 / 3.5)
                if (f.cmd === 3) {
                    st.localNonce = plain.subarray(0, 16);
                    st.remoteNonce = crypto.randomBytes(16);
                    const proof = crypto.createHmac('sha256', realKey).update(st.localNonce).digest();
                    reply(f.seq, 4, Buffer.concat([st.remoteNonce, proof]));
                    continue;
                }
                if (f.cmd === 5) {
                    const want = crypto.createHmac('sha256', realKey).update(st.remoteNonce).digest();
                    if (!plain.subarray(0, 32).equals(want)) return hang();
                    const x = Buffer.alloc(16);
                    for (let i = 0; i < 16; i++) x[i] = st.localNonce[i] ^ st.remoteNonce[i];
                    if (version === '3.5') {
                        const c = crypto.createCipheriv('aes-128-gcm', realKey, st.localNonce.subarray(0, 12));
                        st.key = Buffer.concat([c.update(x), c.final()]).subarray(0, 16);
                    } else st.key = aesEcb(true, realKey, x, false);
                    continue;
                }
                let j;
                try { j = JSON.parse(plain.toString('utf8') || '{}'); } catch { return hang(); }
                if (f.cmd === 10) {   // DP_QUERY (3.1 / 3.3)
                    if (j.devId !== devId || j.gwId !== devId) return hang();
                    if (device22) { reply(f.seq, 10, 'json obj data unvalid'); continue; }
                    if (statusOnly) { reply(0, 8, { devId, dps: { ...state }, t: 1 }, { header: true }); continue; }
                    reply(f.seq, 10, { devId, dps: { ...state }, t: 1 });
                } else if (f.cmd === 16) {   // DP_QUERY_NEW (3.4 / 3.5)
                    reply(f.seq, 16, { protocol: 4, t: 1, data: { dps: { ...state } } });
                } else if (f.cmd === 7) {   // CONTROL (3.1 / 3.3)
                    if (j.devId !== devId || !j.dps) return hang();
                    apply(j.dps, f.seq, 7);
                } else if (f.cmd === 13) {   // CONTROL_NEW: 3.4/3.5 control, or a device22 query
                    if (v33 && device22) {
                        const asked = Object.keys(j.dps || {});
                        const dps = {};
                        for (const k of asked) if (k in state) dps[k] = state[k];
                        reply(f.seq, 13, { devId, dps, t: 1 }, { header: true });
                        continue;
                    }
                    if (j.protocol !== 5 || !j.data?.dps) return hang();
                    apply(j.data.dps, f.seq, 13);
                }
            }
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    function broadcastPacket(claimedIp = '127.0.0.1') {
        const json = Buffer.from(JSON.stringify({ ip: claimedIp, gwId: devId, active: 2, ability: 0, mode: 0, encrypt: true, productKey: 'keyjup78v54myhan', version }));
        if (version === '3.5') return lightFrame({ version: '3.5', key: UDPKEY, seq: 0, cmd: 0x13, body: json });
        if (version === '3.1') return lightFrame({ version: '3.1', key: null, seq: 0, cmd: 0x13, body: json });
        return lightFrame({ version: '3.3', key: null, seq: 0, cmd: 0x13, body: aesEcb(true, UDPKEY, json) });
    }
    async function broadcast(udpPort, claimedIp) {
        const s = dgram.createSocket('udp4');
        await new Promise((resolve) => s.bind(0, '127.0.0.1', resolve));
        await new Promise((resolve) => s.send(broadcastPacket(claimedIp), udpPort, '127.0.0.1', resolve));
        s.close();
    }
    return {
        port, state, commands, get connections() { return connections; }, broadcast, broadcastPacket,
        close: () => new Promise((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); }),
    };
}

module.exports = { startTuyaMock, UDPKEY };
