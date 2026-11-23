/*
 * Web Push without a dependency: message encryption (RFC 8291, aes128gcm per RFC 8188) and VAPID (RFC 8292), with
 * node:crypto only. Pure; checked against the RFC 8291 example in tests/web-push.test.js.
 *
 *   generateVapidKeys() → { publicKey, privateKey }            base64url: 65-byte uncompressed P-256 point, 32-byte scalar
 *   encryptPayload(plaintext, { p256dh, auth }, { salt?, senderPrivateKey?, recordSize? }) → Buffer (the request body)
 *   vapidAuthorization(endpoint, { publicKey, privateKey, subject }, { now?, ttlSec? }) → 'vapid t=<jwt>, k=<publicKey>'
 *   allowedEndpoint(url) → bool                                https push services only (FCM, Mozilla, Apple, Windows)
 */
import crypto from 'node:crypto';

export const b64u = Object.freeze({
    enc: (buf) => Buffer.from(buf).toString('base64url'),
    dec: (s) => Buffer.from(String(s || ''), 'base64url'),
});
const hkdf = (salt, ikm, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, len));
const pad32 = (b) => (b.length >= 32 ? b.subarray(b.length - 32) : Buffer.concat([Buffer.alloc(32 - b.length), b]));

export const MAX_PLAINTEXT = 3000;   // one record of 4096 bytes holds 4079; payloads here are a few hundred

export function generateVapidKeys() {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    return { publicKey: b64u.enc(ecdh.getPublicKey()), privateKey: b64u.enc(pad32(ecdh.getPrivateKey())) };
}

export function encryptPayload(plaintext, { p256dh, auth } = {}, { salt = crypto.randomBytes(16), senderPrivateKey = null, recordSize = 4096 } = {}) {
    const uaPublic = b64u.dec(p256dh);
    const authSecret = b64u.dec(auth);
    if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) throw new Error('bad p256dh key');
    if (authSecret.length !== 16) throw new Error('bad auth secret');
    const data = Buffer.from(plaintext);
    if (data.length > MAX_PLAINTEXT) throw new Error('payload too large');
    const saltBuf = Buffer.from(salt);
    if (saltBuf.length !== 16) throw new Error('bad salt');

    const ecdh = crypto.createECDH('prime256v1');
    if (senderPrivateKey) ecdh.setPrivateKey(b64u.dec(senderPrivateKey)); else ecdh.generateKeys();
    const asPublic = ecdh.getPublicKey();
    const shared = ecdh.computeSecret(uaPublic);
    const ikm = hkdf(authSecret, shared, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32);
    const cek = hkdf(saltBuf, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
    const nonce = hkdf(saltBuf, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);

    const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
    const body = Buffer.concat([cipher.update(Buffer.concat([data, Buffer.from([0x02])])), cipher.final(), cipher.getAuthTag()]);
    const header = Buffer.alloc(21);
    saltBuf.copy(header, 0);
    header.writeUInt32BE(recordSize, 16);
    header[20] = asPublic.length;
    return Buffer.concat([header, asPublic, body]);
}

export function vapidAuthorization(endpoint, { publicKey, privateKey, subject }, { now = Date.now(), ttlSec = 12 * 3600 } = {}) {
    const pub = b64u.dec(publicKey);
    if (pub.length !== 65) throw new Error('bad VAPID public key');
    const aud = new URL(endpoint).origin;
    const head = b64u.enc(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
    const claims = b64u.enc(JSON.stringify({ aud, exp: Math.floor(now / 1000) + Math.min(ttlSec, 24 * 3600), sub: subject }));
    const key = crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: b64u.enc(pad32(b64u.dec(privateKey))), x: b64u.enc(pub.subarray(1, 33)), y: b64u.enc(pub.subarray(33, 65)) }, format: 'jwk' });
    const sig = crypto.sign('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' });
    return `vapid t=${head}.${claims}.${b64u.enc(sig)}, k=${publicKey}`;
}

const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^[a-z0-9-]+\.push\.services\.mozilla\.com$/,
    /^web\.push\.apple\.com$/, /^[a-z0-9-]+\.push\.apple\.com$/, /^[a-z0-9-]+\.notify\.windows\.com$/];
export function allowedEndpoint(url) {
    let u;
    try { u = new URL(String(url)); } catch { return false; }
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false;
    if (String(url).length > 1000) return false;
    return PUSH_HOSTS.some((re) => re.test(u.hostname));
}

/** 'android' | 'ios' | 'desktop' from a User-Agent, for the device list only. */
export function deviceKind(ua = '', endpoint = '') {
    const s = String(ua);
    if (/iPhone|iPad|iPod/.test(s) || /web\.push\.apple\.com/.test(String(endpoint)) && /Mobile/.test(s)) return 'ios';
    if (/Android/.test(s)) return 'android';
    return 'desktop';
}

export default { b64u, generateVapidKeys, encryptPayload, vapidAuthorization, allowedEndpoint, deviceKind, MAX_PLAINTEXT };
