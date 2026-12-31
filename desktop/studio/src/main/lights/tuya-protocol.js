'use strict';
/*
 * The Tuya local protocol (Smart Life and Tuya Smart lights such as Lightinginside, 2026-12-31): pure functions, no sockets.
 * Written from tinytuya's source (jasonacox/tinytuya, core/*.py and BulbDevice.py), which is the reference most local
 * Tuya tools follow.
 *
 * Versions 3.1, 3.3, 3.4 and 3.5 (3.2 is 3.3 with "3.2" in the version header, asked like a "device22" light):
 *   3.1  55AA frames, CRC32. Only CONTROL is encrypted: AES-128-ECB with the Local Key, base64, then "3.1" + 16 hex chars
 *        of md5("data=" + base64 + "||lpv=3.1||" + key) (chars 8 to 23) in front. Everything else is plain JSON.
 *   3.3  55AA frames, CRC32. Every payload AES-128-ECB (PKCS7) with the Local Key; CONTROL and CONTROL_NEW get "3.3" and
 *        12 zero bytes in front of the ciphertext.
 *   3.4  55AA frames, HMAC-SHA256 footer. A session key is agreed first (below); then every payload, with "3.4" and 12 zero
 *        bytes inside the ciphertext for CONTROL_NEW, is AES-128-ECB with the session key, and the HMAC uses it too.
 *   3.5  6699 frames: AES-128-GCM, a fresh 12-byte IV per message, the 14 header bytes after the prefix as AAD, a 16-byte
 *        tag. Same session key steps as 3.4 (GCM instead of ECB); "3.5" and 12 zero bytes inside, as in 3.4.
 *
 * 55AA frame: prefix 0x000055AA, seq, cmd, length (payload + footer, + the 4-byte return code in replies), [return code],
 * payload, CRC32 or HMAC over everything before it, suffix 0x0000AA55. 6699 frame: prefix 0x00006699, 2 zero bytes, seq,
 * cmd, length (12 + ciphertext + 16), IV, ciphertext, tag, suffix 0x00009966; a reply's return code is the first 4
 * plaintext bytes.
 *
 * Session key (3.4/3.5): send SESS_KEY_NEG_START with a random 16-byte nonce (sealed with the Local Key); the light answers
 * SESS_KEY_NEG_RESP = its nonce + HMAC-SHA256(Local Key, our nonce), which proves it has the same key; we answer
 * SESS_KEY_NEG_FINISH = HMAC-SHA256(Local Key, its nonce). Session key = the XOR of both nonces encrypted with the Local
 * Key: AES-ECB without padding (3.4), or the 16 ciphertext bytes of AES-GCM with IV = our nonce's first 12 bytes (3.5).
 *
 * Discovery: lights broadcast their { gwId, ip, version, productKey, ... } on UDP 6666 (plain), 6667 (ECB) and 7000
 * (6699/GCM), sealed with md5("yGAdlopoPVldABfn"); a 6699 REQ_DEVINFO {"from":"app","ip":<ours>} sent to port 7000 makes
 * newer lights answer at once.
 *
 * Bulbs: two data-point sets (tinytuya BulbDevice). B (most lights today): 20 power, 21 mode (white|colour|scene|music),
 * 22 brightness 10-1000, 23 white 0-1000 (warm to cool), 24 colour "hhhhssssvvvv" (hue 0-360, saturation and value
 * 0-1000). A (older): 1 power, 2 mode, 3 brightness 25-255, 4 white 0-255, 5 colour "rrggbbhhhhssvv" (s, v 0-255).
 * C (dimmer only): 1 power, 2 brightness 25-255, 3 white 0-255. P: power only (1 or 20, such as a plug).
 */
const crypto = require('node:crypto');
const { rgbToHsv, hsvToRgb } = require('./color');

const CMD = Object.freeze({
    SESS_KEY_NEG_START: 3, SESS_KEY_NEG_RESP: 4, SESS_KEY_NEG_FINISH: 5, CONTROL: 7, STATUS: 8, HEART_BEAT: 9,
    DP_QUERY: 10, CONTROL_NEW: 13, DP_QUERY_NEW: 16, UPDATEDPS: 18, REQ_DEVINFO: 0x25,
});
const NO_VERSION_HEADER = new Set([CMD.DP_QUERY, CMD.DP_QUERY_NEW, CMD.UPDATEDPS, CMD.HEART_BEAT, CMD.SESS_KEY_NEG_START, CMD.SESS_KEY_NEG_RESP, CMD.SESS_KEY_NEG_FINISH]);
const PREFIX_55AA = 0x000055aa;
const SUFFIX_55AA = 0x0000aa55;
const PREFIX_6699 = 0x00006699;
const SUFFIX_6699 = 0x00009966;
const VERSIONS = Object.freeze(['3.1', '3.2', '3.3', '3.4', '3.5']);
const UDP_KEY = crypto.createHash('md5').update('yGAdlopoPVldABfn').digest();
const PORTS = Object.freeze({ tcp: 6668, udp: [6666, 6667, 7000], request: 7000 });
const MAX_FRAME = 64 * 1024;

const DEVICE_ID = /^[A-Za-z0-9]{8,32}$/;
const LOCAL_KEY = /^[\x21-\x7e]{16}$/;

function normaliseVersion(v) {
    const s = String(v ?? '').trim();
    return VERSIONS.includes(s) ? s : null;
}

// ── crypto ──────────────────────────────────────────────────────────────────────────────────────────────────────────
function ecb(encrypt, key, data, pad = true) {
    const c = encrypt ? crypto.createCipheriv('aes-128-ecb', key, null) : crypto.createDecipheriv('aes-128-ecb', key, null);
    c.setAutoPadding(pad);
    return Buffer.concat([c.update(data), c.final()]);
}
const ecbEncrypt = (key, data, pad = true) => ecb(true, key, data, pad);
const ecbDecrypt = (key, data, pad = true) => ecb(false, key, data, pad);

function gcmEncrypt(key, iv, plain, aad = null) {
    const c = crypto.createCipheriv('aes-128-gcm', key, iv);
    if (aad) c.setAAD(aad);
    const ct = Buffer.concat([c.update(plain), c.final()]);
    return { ct, tag: c.getAuthTag() };
}
function gcmDecrypt(key, iv, ct, tag, aad = null) {
    const d = crypto.createDecipheriv('aes-128-gcm', key, iv);
    if (aad) d.setAAD(aad);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]);
}
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

let CRC_TABLE = null;
function crc32(buf) {
    if (!CRC_TABLE) {
        CRC_TABLE = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
            CRC_TABLE[n] = c >>> 0;
        }
    }
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
}

const versionHeader = (version) => Buffer.concat([Buffer.from(version, 'latin1'), Buffer.alloc(12)]);
const startsWithVersion = (buf) => buf.length >= 15 && buf[0] === 0x33 && buf[1] === 0x2e && buf[2] >= 0x30 && buf[2] <= 0x39;

// ── frames ──────────────────────────────────────────────────────────────────────────────────────────────────────────
/** A 55AA frame. hmacKey: HMAC-SHA256 footer (3.4); otherwise CRC32. retcode: for frames a light sends (tests, mocks). */
function pack55aa({ seq, cmd, payload = Buffer.alloc(0), hmacKey = null, retcode = null }) {
    const ret = retcode == null ? Buffer.alloc(0) : u32(retcode);
    const footerLen = (hmacKey ? 32 : 4) + 4;
    const header = Buffer.alloc(16);
    header.writeUInt32BE(PREFIX_55AA, 0);
    header.writeUInt32BE(seq >>> 0, 4);
    header.writeUInt32BE(cmd >>> 0, 8);
    header.writeUInt32BE(ret.length + payload.length + footerLen, 12);
    const body = Buffer.concat([header, ret, payload]);
    const check = hmacKey ? hmac(hmacKey, body) : u32(crc32(body));
    return Buffer.concat([body, check, u32(SUFFIX_55AA)]);
}

/** A 6699 frame (3.5): payload sealed with AES-GCM under key; retcode goes inside, in front of the payload. */
function pack6699({ seq, cmd, payload = Buffer.alloc(0), key, iv = crypto.randomBytes(12), retcode = null }) {
    const plain = retcode == null ? payload : Buffer.concat([u32(retcode), payload]);
    const header = Buffer.alloc(18);
    header.writeUInt32BE(PREFIX_6699, 0);
    header.writeUInt16BE(0, 4);
    header.writeUInt32BE(seq >>> 0, 6);
    header.writeUInt32BE(cmd >>> 0, 10);
    header.writeUInt32BE(12 + plain.length + 16, 14);
    const { ct, tag } = gcmEncrypt(key, iv, plain, header.subarray(4));
    return Buffer.concat([header, iv, ct, tag, u32(SUFFIX_6699)]);
}

/**
 * The first whole frame in buf → { frame: { kind, seq, cmd, body (55AA: after the header, before the footer; 6699: the
 * whole sealed part), header, footer }, rest } | { frame: null, rest } (needs more bytes). Junk before a prefix is dropped.
 * Throws bad_frame for an impossible length.
 */
function readFrame(buf) {
    let i = 0;
    while (i + 4 <= buf.length) {
        const p = buf.readUInt32BE(i);
        if (p === PREFIX_55AA || p === PREFIX_6699) break;
        i++;
    }
    if (i + 4 > buf.length) return { frame: null, rest: buf.subarray(Math.max(0, buf.length - 3)) };
    const b = buf.subarray(i);
    const is6699 = b.readUInt32BE(0) === PREFIX_6699;
    const headLen = is6699 ? 18 : 16;
    if (b.length < headLen) return { frame: null, rest: b };
    const len = b.readUInt32BE(is6699 ? 14 : 12);
    if (len > MAX_FRAME) throw codeErr('bad_frame', 'The light sent a frame that is too long');
    const total = headLen + len + (is6699 ? 4 : 0);
    if (b.length < total) return { frame: null, rest: b };
    const whole = b.subarray(0, total);
    const seq = whole.readUInt32BE(is6699 ? 6 : 4);
    const cmd = whole.readUInt32BE(is6699 ? 10 : 8);
    let frame;
    if (is6699) {
        if (whole.readUInt32BE(total - 4) !== SUFFIX_6699) throw codeErr('bad_frame', 'A 3.5 frame without its end mark');
        frame = { kind: '6699', seq, cmd, header: whole.subarray(0, 18), body: whole.subarray(18, total - 4), whole };
    } else {
        if (whole.readUInt32BE(total - 4) !== SUFFIX_55AA) throw codeErr('bad_frame', 'A frame without its end mark');
        frame = { kind: '55aa', seq, cmd, header: whole.subarray(0, 16), body: whole.subarray(16, total - 8), whole };
    }
    return { frame, rest: b.subarray(total) };
}

/** A light's return code: 4 bytes whose top 3 bytes are 0 (the payload itself never starts like that once sealed or as JSON). */
function splitRetcode(buf) {
    if (buf.length >= 4 && buf.readUInt32BE(0) < 256) return { retcode: buf.readUInt32BE(0), rest: buf.subarray(4) };
    return { retcode: null, rest: buf };
}

/**
 * Opens a frame from the light. key: the Local Key (3.1/3.3, and 3.4/3.5 while the session key is agreed) or the session
 * key. hmacKey is checked for 3.4 (55AA with a 32-byte footer). → { cmd, seq, retcode, payload (bytes after decrypting
 * and dropping the version header) }. Throws bad_key when the HMAC or GCM tag does not match, bad_frame otherwise.
 */
function openFrame(frame, { version, key, fromLight = true }) {
    // The session key steps carry raw bytes: never look for a version header in them.
    const strip = (buf) => (frame.cmd >= CMD.SESS_KEY_NEG_START && frame.cmd <= CMD.SESS_KEY_NEG_FINISH ? buf : stripVersion(buf));
    const split = (buf) => (fromLight ? splitRetcode(buf) : { retcode: null, rest: buf });
    if (frame.kind === '6699') {
        if (frame.body.length < 28) throw codeErr('bad_frame', 'A 3.5 frame that is too short');
        const iv = frame.body.subarray(0, 12);
        const tag = frame.body.subarray(frame.body.length - 16);
        const ct = frame.body.subarray(12, frame.body.length - 16);
        let plain;
        try { plain = gcmDecrypt(key, iv, ct, tag, frame.header.subarray(4)); } catch { throw codeErr('bad_key', 'The light\'s answer could not be opened with this Local Key'); }
        const { retcode, rest } = split(plain);
        return { cmd: frame.cmd, seq: frame.seq, retcode, payload: strip(rest) };
    }
    const hmacFooter = version === '3.4';
    const footerLen = hmacFooter ? 36 : 8;
    const whole = frame.whole;
    const body = whole.subarray(0, whole.length - footerLen);
    const check = whole.subarray(whole.length - footerLen, whole.length - 4);
    if (hmacFooter) {
        if (!crypto.timingSafeEqual(hmac(key, body), check)) throw codeErr('bad_key', 'The light\'s answer did not match this Local Key');
    } else if (crc32(body) !== check.readUInt32BE(0)) throw codeErr('bad_frame', 'A frame with a wrong checksum');
    const inner = whole.subarray(16, whole.length - footerLen);
    const { retcode, rest } = split(inner);
    let payload = rest;
    if (version === '3.4') {
        if (payload.length) {
            try { payload = ecbDecrypt(key, payload); } catch { throw codeErr('bad_key', 'The light\'s answer could not be opened with this Local Key'); }
        }
        payload = strip(payload);
    } else if (version === '3.3' || version === '3.2') {
        payload = strip(payload);
        // Only whole AES blocks can be a sealed answer; anything else is plain text (an error line from another version's light).
        if (payload.length && payload[0] !== 0x7b && payload.length % 16 === 0) {
            try { payload = ecbDecrypt(key, payload); } catch { throw codeErr('bad_key', 'The light\'s answer could not be opened with this Local Key'); }
        }
    } else if (version === '3.1') {
        if (payload.length && payload[0] !== 0x7b && startsWithVersion(payload)) {
            const b64 = payload.subarray(19).toString('latin1');
            try { payload = ecbDecrypt(key, Buffer.from(b64, 'base64')); } catch { throw codeErr('bad_key', 'The light\'s answer could not be opened with this Local Key'); }
        }
    }
    return { cmd: frame.cmd, seq: frame.seq, retcode, payload };
}

const stripVersion = (buf) => (startsWithVersion(buf) ? buf.subarray(15) : buf);

/** A frame to the light. key: the Local Key, or the session key once agreed (3.4/3.5). payload: Buffer or object (JSON). */
function sealFrame({ version, key, seq, cmd, payload, localKey = key, iv }) {
    let raw = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload ?? {}), 'utf8');
    if (version === '3.5') {
        if (!NO_VERSION_HEADER.has(cmd)) raw = Buffer.concat([versionHeader('3.5'), raw]);
        return pack6699({ seq, cmd, payload: raw, key, iv });
    }
    if (version === '3.4') {
        if (!NO_VERSION_HEADER.has(cmd)) raw = Buffer.concat([versionHeader('3.4'), raw]);
        return pack55aa({ seq, cmd, payload: ecbEncrypt(key, raw), hmacKey: key });
    }
    if (version === '3.3' || version === '3.2') {
        let enc = ecbEncrypt(key, raw);
        if (!NO_VERSION_HEADER.has(cmd)) enc = Buffer.concat([versionHeader(version), enc]);
        return pack55aa({ seq, cmd, payload: enc });
    }
    // 3.1: only CONTROL is sealed
    if (cmd === CMD.CONTROL) {
        const b64 = ecbEncrypt(localKey, raw).toString('base64');
        const md5 = crypto.createHash('md5').update(`data=${b64}||lpv=3.1||`).update(localKey).digest('hex').slice(8, 24);
        raw = Buffer.from(`3.1${md5}${b64}`, 'latin1');
    }
    return pack55aa({ seq, cmd, payload: raw });
}

// ── session key (3.4 / 3.5) ─────────────────────────────────────────────────────────────────────────────────────────
/** The light's SESS_KEY_NEG_RESP payload (already opened) → its nonce, after checking it proves the same Local Key. */
function checkNegotiation(payload, localKey, localNonce) {
    if (!payload || payload.length < 48) throw codeErr('bad_key', 'The light did not agree a session (is the Local Key right?)');
    const remoteNonce = payload.subarray(0, 16);
    if (!crypto.timingSafeEqual(hmac(localKey, localNonce), payload.subarray(16, 48))) {
        throw codeErr('bad_key', 'The Local Key does not match this light');
    }
    return Buffer.from(remoteNonce);
}
function sessionKey(version, localKey, localNonce, remoteNonce) {
    const x = Buffer.alloc(16);
    for (let i = 0; i < 16; i++) x[i] = localNonce[i] ^ remoteNonce[i];
    if (version === '3.5') return gcmEncrypt(localKey, localNonce.subarray(0, 12), x).ct.subarray(0, 16);
    return ecbEncrypt(localKey, x, false);
}

// ── JSON payloads ───────────────────────────────────────────────────────────────────────────────────────────────────
const seconds = (now) => Math.floor(now / 1000);
/** The status query: { cmd, payload } for a version (device22: the 3.3 lights that only answer CONTROL_NEW with dps). */
function queryMessage(version, devId, now = Date.now(), { device22 = false, dps = null } = {}) {
    if (version === '3.4' || version === '3.5') return { cmd: CMD.DP_QUERY_NEW, payload: {} };
    if (device22 || version === '3.2') return { cmd: CMD.CONTROL_NEW, payload: { devId, uid: devId, t: String(seconds(now)), dps: dps || { 1: null } } };
    return { cmd: CMD.DP_QUERY, payload: { gwId: devId, devId, uid: devId, t: String(seconds(now)) } };
}
function controlMessage(version, devId, dps, now = Date.now()) {
    if (version === '3.4' || version === '3.5') return { cmd: CMD.CONTROL_NEW, payload: { protocol: 5, t: seconds(now), data: { dps } } };
    return { cmd: CMD.CONTROL, payload: { devId, uid: devId, t: String(seconds(now)), dps } };
}
/** The data points in a light's JSON answer, or null. Also reports the 3.3 "data unvalid" answer (device22). */
function parseDps(payload) {
    const text = Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload || '');
    if (/data unvalid/i.test(text)) return { device22: true, dps: null };
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end < start) return { dps: null };
    let j;
    try { j = JSON.parse(text.slice(start, end + 1)); } catch { return { dps: null }; }   // some lights pad with zero bytes
    const dps = (j && typeof j.dps === 'object' && j.dps) || (j && j.data && typeof j.data.dps === 'object' && j.data.dps) || null;
    return { dps: dps ? { ...dps } : null };
}

// ── discovery ───────────────────────────────────────────────────────────────────────────────────────────────────────
/** A UDP broadcast → { gwId, ip, version, productKey } | null (anything else, such as other apps' requests, is null). */
function parseBroadcast(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 24 || buf.length > 4096) return null;
    let frame;
    try { ({ frame } = readFrame(buf)); } catch { return null; }
    if (!frame) return null;
    let text;
    try {
        if (frame.kind === '6699') {
            text = openFrame(frame, { version: '3.5', key: UDP_KEY }).payload.toString('utf8');
        } else {
            const inner = splitRetcode(frame.body).rest;
            text = inner[0] === 0x7b ? inner.toString('utf8') : ecbDecrypt(UDP_KEY, inner).toString('utf8');
        }
    } catch { return null; }
    const start = text.indexOf('{');
    if (start < 0) return null;
    let j;
    try { j = JSON.parse(text.slice(start, text.lastIndexOf('}') + 1)); } catch { return null; }
    if (!j || j.from === 'app' || typeof j.gwId !== 'string' || !DEVICE_ID.test(j.gwId)) return null;
    return {
        gwId: j.gwId, ip: typeof j.ip === 'string' ? j.ip : null, version: normaliseVersion(j.version),
        productKey: typeof j.productKey === 'string' ? j.productKey.replace(/[^A-Za-z0-9]/g, '').slice(0, 32) : null,
    };
}
/** The "who is there" request newer lights answer on port 7000. */
function discoveryRequest(ip, seq = 0) {
    return pack6699({ seq, cmd: CMD.REQ_DEVINFO, payload: Buffer.from(JSON.stringify({ from: 'app', ip: String(ip || '') })), key: UDP_KEY });
}
/** A broadcast as a light sends it (for the mock light in tests). */
function broadcastFrame({ gwId, ip, version = '3.3', productKey = 'keyxxxxxxxxxxxxx' }) {
    const json = Buffer.from(JSON.stringify({ ip, gwId, active: 2, ability: 0, mode: 0, encrypt: true, productKey, version }));
    if (version === '3.5') return pack6699({ seq: 0, cmd: 0x13, payload: json, key: UDP_KEY, retcode: 0 });
    if (version === '3.1') return pack55aa({ seq: 0, cmd: 0x13, payload: json, retcode: 0 });
    return pack55aa({ seq: 0, cmd: 0x13, payload: ecbEncrypt(UDP_KEY, json), retcode: 0 });
}

// ── bulbs ───────────────────────────────────────────────────────────────────────────────────────────────────────────
const SCHEMAS = Object.freeze({
    B: { power: '20', mode: '21', bright: '22', temp: '23', colour: '24', bMin: 10, bMax: 1000, tMax: 1000, format: 'hsv16' },
    A: { power: '1', mode: '2', bright: '3', temp: '4', colour: '5', bMin: 25, bMax: 255, tMax: 255, format: 'rgb8' },
    C: { power: '1', mode: null, bright: '2', temp: '3', colour: null, bMin: 25, bMax: 255, tMax: 255, format: null },
    P: { power: '1', mode: null, bright: null, temp: null, colour: null, format: null },
    P20: { power: '20', mode: null, bright: null, temp: null, colour: null, format: null },
});
const WHITE = Object.freeze({ min: 2700, max: 6500 });

/** Which data-point set a light uses, from its status (tinytuya detect_bulb, plus power-only switches). */
function detectSchema(dps) {
    if (!dps || typeof dps !== 'object') return null;
    const has = (k) => Object.prototype.hasOwnProperty.call(dps, k);
    if (has('20') && (has('21') || has('22') || has('24'))) return 'B';
    if (has('1') && has('2') && typeof dps['2'] === 'string') return 'A';
    if (has('1') && has('2') && typeof dps['1'] === 'boolean' && typeof dps['2'] === 'number') return 'C';
    if (has('20') && typeof dps['20'] === 'boolean') return 'P20';
    if (has('1') && typeof dps['1'] === 'boolean') return 'P';
    return null;
}
function capsOf(schema, dps = null) {
    const s = SCHEMAS[schema] || SCHEMAS.B;
    const has = (k) => k && (!dps || Object.prototype.hasOwnProperty.call(dps, k));
    return {
        power: true, brightness: !!has(s.bright), color: !!has(s.colour),
        white: has(s.temp) ? { ...WHITE } : null, scenes: [], effects: [],
    };
}

const pctToRaw = (pct, min, max) => Math.round(min + ((clampN(pct, 1, 100) - 1) / 99) * (max - min));
const rawToPct = (raw, min, max) => Math.round(1 + ((clampN(raw, min, max) - min) / (max - min)) * 99);
const kelvinToRaw = (k, tMax) => Math.round(((clampN(k, WHITE.min, WHITE.max) - WHITE.min) / (WHITE.max - WHITE.min)) * tMax);
const rawToKelvin = (raw, tMax) => Math.round(WHITE.min + (clampN(raw, 0, tMax) / tMax) * (WHITE.max - WHITE.min));

/** hue 0-359, sat and val 0-100 → the colour string of the set. */
function encodeColour(format, { h, s, v }) {
    const hex = (n, w) => Math.round(n).toString(16).padStart(w, '0').slice(-w);
    if (format === 'hsv16') return `${hex(clampN(h, 0, 360), 4)}${hex(clampN(s, 0, 100) * 10, 4)}${hex(clampN(v, 0, 100) * 10, 4)}`;
    const rgb = hsvToRgb(h, s, v);
    return `${hex(rgb.r, 2)}${hex(rgb.g, 2)}${hex(rgb.b, 2)}${hex(clampN(h, 0, 360), 4)}${hex(clampN(s, 0, 100) * 2.55, 2)}${hex(clampN(v, 0, 100) * 2.55, 2)}`;
}
/** The colour string → { h, s, v } (0-359, 0-100, 0-100) | null. */
function decodeColour(text) {
    const t = String(text || '').trim().toLowerCase();
    if (/^[0-9a-f]{12}$/.test(t)) return { h: parseInt(t.slice(0, 4), 16) % 360, s: Math.round(Math.min(1000, parseInt(t.slice(4, 8), 16)) / 10), v: Math.round(Math.min(1000, parseInt(t.slice(8, 12), 16)) / 10) };
    if (/^[0-9a-f]{14}$/.test(t)) return { h: parseInt(t.slice(6, 10), 16) % 360, s: Math.round(parseInt(t.slice(10, 12), 16) / 2.55), v: Math.round(parseInt(t.slice(12, 14), 16) / 2.55) };
    return null;
}

/** A light's data points → the manager's state { on, brightness, color, kelvin }. */
function stateFromDps(schema, dps) {
    const s = SCHEMAS[schema] || SCHEMAS.B;
    const out = { on: dps?.[s.power] === true, brightness: 100, color: null, kelvin: null };
    const mode = s.mode ? String(dps?.[s.mode] || '') : 'white';
    if (s.colour && mode === 'colour') {
        const c = decodeColour(dps?.[s.colour]);
        if (c) { out.color = hsvToRgb(c.h, c.s, 100); out.brightness = Math.max(1, c.v); return out; }
    }
    if (s.bright && Number.isFinite(Number(dps?.[s.bright]))) out.brightness = rawToPct(Number(dps[s.bright]), s.bMin, s.bMax);
    if (s.temp && Number.isFinite(Number(dps?.[s.temp]))) out.kelvin = rawToKelvin(Number(dps[s.temp]), s.tMax);
    return out;
}

/**
 * The manager's wanted state → the data points to send. last: the light's last known data points (so a brightness on a
 * light showing a colour keeps the colour). Off sends only the power point.
 */
function dpsForState(schema, want = {}, last = {}) {
    const s = SCHEMAS[schema] || SCHEMAS.B;
    const dps = {};
    if (want.on === false) { dps[s.power] = false; return dps; }
    if (want.on === true) dps[s.power] = true;
    const b = Number.isFinite(want.brightness) ? clampN(want.brightness, 1, 100) : null;
    if (Number.isFinite(want.kelvin) && s.temp) {
        if (s.mode) dps[s.mode] = 'white';
        dps[s.temp] = kelvinToRaw(want.kelvin, s.tMax);
        if (b !== null && s.bright) dps[s.bright] = pctToRaw(b, s.bMin, s.bMax);
    } else if (want.color && s.colour) {
        const hsv = rgbToHsv(want.color);
        dps[s.mode] = 'colour';
        dps[s.colour] = encodeColour(s.format, { h: hsv.h, s: hsv.s, v: b !== null ? b : Math.max(1, hsv.v) });
    } else if (b !== null && s.bright) {
        const lastColour = s.colour && String(last?.[s.mode] || '') === 'colour' ? decodeColour(last?.[s.colour]) : null;
        if (lastColour) dps[s.colour] = encodeColour(s.format, { ...lastColour, v: b });
        else {
            // In a scene or music mode the brightness point does nothing: go to white first (as tinytuya does).
            if (s.mode && ['scene', 'music'].includes(String(last?.[s.mode] || ''))) dps[s.mode] = 'white';
            dps[s.bright] = pctToRaw(b, s.bMin, s.bMax);
        }
    }
    return dps;
}

// ── small helpers ───────────────────────────────────────────────────────────────────────────────────────────────────
function u32(n) { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0, 0); return b; }
function clampN(n, lo, hi) { const v = Number(n); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo; }
function codeErr(code, message) { const e = new Error(message || code); e.code = code; return e; }

module.exports = {
    CMD, VERSIONS, PORTS, UDP_KEY, DEVICE_ID, LOCAL_KEY, SCHEMAS, WHITE, NO_VERSION_HEADER,
    normaliseVersion, crc32, ecbEncrypt, ecbDecrypt, gcmEncrypt, gcmDecrypt, hmac,
    pack55aa, pack6699, readFrame, openFrame, sealFrame, splitRetcode,
    checkNegotiation, sessionKey, queryMessage, controlMessage, parseDps,
    parseBroadcast, discoveryRequest, broadcastFrame,
    detectSchema, capsOf, stateFromDps, dpsForState, encodeColour, decodeColour,
};
