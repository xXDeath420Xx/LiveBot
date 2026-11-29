/*
 * Automation packs (Wave H, gap #23): the file format. Pure apart from node:crypto.
 *
 * A pack is one JSON file:
 *   { format: 'certifried-pack', version: 1, name, description, createdAt, counts: { automations, overlays, rewards, timers, commands },
 *     locks: { password: bool, channel: bool }, content: {…} | null, sealed: { iv, tag, data, salt? } | null, signature }
 *
 *   signature  'hmac-sha256:<hex>' over the canonical JSON of everything else (keys sorted), with a key derived from this server's
 *              BOT_ENCRYPTION_KEY (HKDF-SHA256, info 'certifried-pack-v1'). It says "made by CertiFried and not changed since";
 *              only this server can check it. A pack without one, or whose signature does not match (edited by hand, or made
 *              on another server), can still be imported after a warning in the preview.
 *   password   content sealed with AES-256-GCM under scrypt(password, salt) (N 2^15, r 8, p 1).
 *   channel    content sealed under a key derived from the server key and the exporting stream bot profile's id
 *              (info 'certifried-pack-lock-v1:<id>'), so only that profile on this server can open it. Both locks can be used
 *              together (channel inside, password outside).
 *
 *   derivedKey(rootHex, info) / packKeys(rootHex?)          the keys (rootHex defaults to process.env.BOT_ENCRYPTION_KEY)
 *   canonical(value)                                        stable JSON (sorted keys)
 *   buildPack({ name, description, content, password?, lockProfileId?, now?, keys })  → pack object
 *   openPack(raw, { password?, profileId?, keys })          → { ok, pack, content, signature: 'valid'|'missing'|'mismatch', locks }
 *                                                            | { ok: false, code, message }
 * Tested in tests/wave-h-packs.test.js.
 */
import crypto from 'node:crypto';

export const PACK_FORMAT = 'certifried-pack';
export const PACK_VERSION = 1;
export const PACK_MAX_BYTES = 4 * 1024 * 1024;
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export function derivedKey(rootHex, info) {
    if (!/^[0-9a-fA-F]{64}$/.test(String(rootHex || ''))) throw new Error('the server encryption key is not set');
    return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(rootHex, 'hex'), Buffer.from('certifried'), Buffer.from(info), 32));
}
export function packKeys(rootHex = process.env.BOT_ENCRYPTION_KEY) {
    return { sign: derivedKey(rootHex, 'certifried-pack-v1'), lock: (profileId) => derivedKey(rootHex, `certifried-pack-lock-v1:${Number(profileId)}`) };
}

export function canonical(v) {
    if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
    if (v && typeof v === 'object') return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
    return JSON.stringify(v ?? null);
}

function sign(pack, key) {
    const { signature, ...rest } = pack;
    return `hmac-sha256:${crypto.createHmac('sha256', key).update(canonical(rest)).digest('hex')}`;
}

function seal(text, key, salt = null) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([c.update(Buffer.from(text, 'utf8')), c.final()]);
    return { alg: 'A256GCM', iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64'), ...(salt ? { salt: salt.toString('base64'), kdf: 'scrypt' } : {}) };
}
function unseal(s, key) {
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(String(s.iv), 'base64'));
    d.setAuthTag(Buffer.from(String(s.tag), 'base64'));
    return Buffer.concat([d.update(Buffer.from(String(s.data), 'base64')), d.final()]).toString('utf8');
}
const passwordKey = (password, salt) => crypto.scryptSync(String(password).normalize('NFKC'), salt, 32, SCRYPT);

export function countsOf(content) {
    const n = (k) => (Array.isArray(content?.[k]) ? content[k].length : 0);
    return { automations: n('automations'), overlays: n('overlays'), rewards: n('rewards'), timers: n('timers'), commands: n('commands') };
}

export function buildPack({ name, description = '', content, password = null, lockProfileId = null, now = () => Date.now(), keys = packKeys() } = {}) {
    const pack = {
        format: PACK_FORMAT, version: PACK_VERSION,
        name: String(name || 'My pack').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80) || 'My pack',
        description: String(description || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300),
        createdAt: new Date(now()).toISOString(), counts: countsOf(content),
        locks: { password: !!password, channel: lockProfileId != null }, content: null, sealed: null,
    };
    let text = JSON.stringify(content);
    if (lockProfileId != null) text = JSON.stringify({ channelSealed: seal(text, keys.lock(lockProfileId)) });
    if (password) {
        const salt = crypto.randomBytes(16);
        pack.sealed = seal(text, passwordKey(password, salt), salt);
    } else if (lockProfileId != null) {
        pack.sealed = JSON.parse(text).channelSealed;
    } else {
        pack.content = content;
    }
    pack.signature = sign(pack, keys.sign);
    return pack;
}

const fail = (code, message) => ({ ok: false, code, message });

export function openPack(raw, { password = null, profileId = null, keys = packKeys() } = {}) {
    let pack = raw;
    if (Buffer.isBuffer(raw) || typeof raw === 'string') {
        const s = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
        if (Buffer.byteLength(s) > PACK_MAX_BYTES) return fail('too_big', 'That pack is larger than 4 MB.');
        try { pack = JSON.parse(s.replace(/^﻿/, '')); } catch { return fail('bad_json', 'That file is not a pack (it is not valid JSON).'); }
    }
    if (!pack || typeof pack !== 'object' || pack.format !== PACK_FORMAT) return fail('not_pack', 'That file is not a CertiFried pack.');
    if (Number(pack.version) !== PACK_VERSION) return fail('version', 'That pack was made by a newer CertiFried. Try again after the next update.');
    let signature = 'missing';
    if (typeof pack.signature === 'string' && pack.signature.startsWith('hmac-sha256:')) {
        const want = Buffer.from(sign(pack, keys.sign));
        const got = Buffer.from(pack.signature);
        signature = want.length === got.length && crypto.timingSafeEqual(want, got) ? 'valid' : 'mismatch';
    }
    const locks = { password: !!pack.locks?.password, channel: !!pack.locks?.channel };
    let content = pack.content;
    if (pack.sealed) {
        let text;
        try {
            if (pack.sealed.kdf === 'scrypt') {
                if (!password) return fail('needs_password', 'This pack is locked with a password. Type it and try again.');
                text = unseal(pack.sealed, passwordKey(password, Buffer.from(String(pack.sealed.salt), 'base64')));
                const inner = JSON.parse(text);
                if (inner && inner.channelSealed) {
                    if (profileId == null) return fail('channel_locked', 'This pack is locked to the channel that made it.');
                    text = unseal(inner.channelSealed, keys.lock(profileId));
                }
            } else {
                if (profileId == null) return fail('channel_locked', 'This pack is locked to the channel that made it.');
                text = unseal(pack.sealed, keys.lock(profileId));
            }
        } catch (err) {
            if (pack.sealed.kdf === 'scrypt' && !/channel/.test(String(err?.message))) {
                // A wrong password and a channel lock that is not yours both fail the authentication tag; tell them apart.
                try { unseal(pack.sealed, passwordKey(password, Buffer.from(String(pack.sealed.salt), 'base64'))); } catch { return fail('bad_password', 'That password does not open this pack.'); }
            }
            return fail('channel_locked', 'This pack is locked to another channel, so it cannot be opened here.');
        }
        try { content = JSON.parse(text); } catch { return fail('bad_content', 'The pack\'s contents could not be read.'); }
    }
    if (!content || typeof content !== 'object' || Array.isArray(content)) return fail('bad_content', 'The pack has nothing in it.');
    return { ok: true, pack: { name: pack.name, description: pack.description || '', createdAt: pack.createdAt || null, counts: pack.counts || countsOf(content) }, content, signature, locks };
}

export default { buildPack, openPack, packKeys, derivedKey, canonical, countsOf, PACK_FORMAT, PACK_VERSION, PACK_MAX_BYTES };
