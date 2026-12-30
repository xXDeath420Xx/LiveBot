/*
 * Developer event API (Wave H, gap #26): per-streamer keys that let the streamer's own tools (Crowd Control-style game mods,
 * Lumia, SAMMI, scripts) read stream bot events and do a few scoped things. Routes: dashboard/routes/studio-web-developer.js.
 *
 * Keys (table stream_bot_api_keys, migration 511):
 *   - made on Studio Web, Developer API; shown ONCE: 'cfk_' + 43 characters of base64url (32 random bytes);
 *   - only the sha256 of a key is stored, with the first 12 characters as a label ("cfk_AbCd1234…"); a key is never logged;
 *   - scopes from SCOPES; a read-only key has only *:read scopes; revoking sets revoked_at, and the key stops at once
 *     (resolve() reads the row each time; there is no cache to outlive a revoke). An event stream that is open is ended with it
 *     (hub.close), and asks again at every keep-alive: the key may have been revoked in another process, or the bot switched off;
 *   - last_used_at is written at most once a minute per key.
 *
 *   SCOPES, READ_ONLY, cleanScopes(list) → { ok, value, errors }
 *   newKey() → { key, prefix, hash }      hashKey(key) → hex     looksLikeKey(text)
 *   createKeyStore({ db, prefix?, now? }) → { available, create, list, revoke, resolve }
 *   safeEvent(pub) → the event as the API gives it: no raw payload, metadata reduced to SAFE_META
 *   createEventHub({ maxPerKey?, maxPerProfile? }) → { publish, subscribe, close, count }
 *   attachDevApi(box) → { keys, hub, recent(pid, n) } (box.devapi): wraps feed.publish to feed the hub.
 * Tested in tests/wave-h-devapi.test.js.
 */
import crypto from 'node:crypto';

export const SCOPES = Object.freeze({
    'events:read': 'Read your stream events (follows, subs, cheers, chat, raids …) live and the recent ones',
    'commands:read': 'Read your channel commands',
    'variables:read': 'Read your channel values ({sdb:…})',
    'variables:write': 'Change your channel values',
    'automations:run': 'Run one of your automations',
    'chat:send': 'Send a chat message to your Twitch or Kick chat',
});
export const SCOPE_KEYS = Object.freeze(Object.keys(SCOPES));
export const READ_ONLY = Object.freeze(SCOPE_KEYS.filter((s) => s.endsWith(':read')));
export const MAX_KEYS = 10;
const KEY_RE = /^cfk_[A-Za-z0-9_-]{43}$/;
const TOUCH_MS = 60_000;

export const looksLikeKey = (t) => KEY_RE.test(String(t || ''));
export const hashKey = (key) => crypto.createHash('sha256').update(String(key)).digest('hex');
export function newKey() {
    const key = `cfk_${crypto.randomBytes(32).toString('base64url')}`;
    return { key, prefix: key.slice(0, 12), hash: hashKey(key) };
}

export function cleanScopes(list) {
    const arr = Array.isArray(list) ? list : typeof list === 'string' ? list.split(/[\s,]+/) : [];
    const value = SCOPE_KEYS.filter((s) => arr.includes(s));
    const unknown = arr.filter((s) => s && !SCOPE_KEYS.includes(s));
    const errors = [];
    if (!value.length) errors.push('Pick at least one thing the key may do.');
    if (unknown.length) errors.push(`Unknown permission: ${String(unknown[0]).slice(0, 40)}.`);
    return { ok: !errors.length, value, errors };
}

export function createKeyStore({ db, prefix = 'stream_bot_', now = () => Date.now() } = {}) {
    const T = `\`${prefix}api_keys\``;
    const touched = new Map();
    const row = (r) => ({ id: Number(r.id), name: r.name, prefix: r.key_prefix, scopes: String(r.scopes || '').split(',').filter(Boolean),
        createdBy: r.created_by || null, createdAt: r.created_at, lastUsedAt: r.last_used_at || null, revokedAt: r.revoked_at || null });
    return {
        async available() { try { await db.query(`SELECT 1 FROM ${T} LIMIT 1`); return true; } catch { return false; } },
        async list(profileId) {
            const [rows] = await db.query(`SELECT id, name, key_prefix, scopes, created_by, created_at, last_used_at, revoked_at FROM ${T} WHERE profile_id = ? ORDER BY revoked_at IS NULL DESC, id DESC LIMIT 50`, [Number(profileId)]);
            return rows.map(row);
        },
        /** → { ok, id, key (shown once), prefix } or { ok: false, error }. */
        async create(profileId, { name, scopes, createdBy = null }) {
            const n = String(name || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 60);
            if (!n) return { ok: false, error: 'Give the key a name, such as the tool that will use it.' };
            const sc = cleanScopes(scopes);
            if (!sc.ok) return { ok: false, error: sc.errors[0] };
            const [[c]] = await db.query(`SELECT COUNT(*) AS n FROM ${T} WHERE profile_id = ? AND revoked_at IS NULL`, [Number(profileId)]);
            if (Number(c?.n) >= MAX_KEYS) return { ok: false, error: `You have ${MAX_KEYS} keys already. Revoke one you no longer use first.` };
            const k = newKey();
            const [r] = await db.query(`INSERT INTO ${T} (profile_id, name, key_prefix, key_hash, scopes, created_by) VALUES (?, ?, ?, ?, ?, ?)`,
                [Number(profileId), n, k.prefix, k.hash, sc.value.join(','), createdBy ? String(createdBy).slice(0, 100) : null]);
            return { ok: true, id: Number(r.insertId), key: k.key, prefix: k.prefix, name: n, scopes: sc.value };
        },
        async revoke(profileId, id) {
            const [r] = await db.query(`UPDATE ${T} SET revoked_at = CURRENT_TIMESTAMP WHERE id = ? AND profile_id = ? AND revoked_at IS NULL`, [Number(id), Number(profileId)]);
            return r.affectedRows > 0;
        },
        /** A presented key → { id, profileId, name, scopes } or null (unknown, malformed or revoked). */
        async resolve(key) {
            if (!looksLikeKey(key)) return null;
            const h = hashKey(key);
            const [rows] = await db.query(`SELECT id, profile_id, name, key_hash, scopes, revoked_at FROM ${T} WHERE key_hash = ? LIMIT 1`, [h]);
            const r = rows[0];
            if (!r || r.revoked_at) return null;
            const a = Buffer.from(String(r.key_hash)); const b = Buffer.from(h);
            if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
            const id = Number(r.id);
            if (now() - (touched.get(id) || 0) > TOUCH_MS) {
                touched.set(id, now());
                db.query(`UPDATE ${T} SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?`, [id]).catch(() => {});
            }
            return { id, profileId: Number(r.profile_id), name: r.name, scopes: String(r.scopes || '').split(',').filter(Boolean) };
        },
    };
}

/** Metadata the API may pass on (everything else, including raw payloads, ids of moderators' tokens and IPs, is left out). */
export const SAFE_META = Object.freeze(['tier', 'months', 'streak', 'count', 'isGift', 'anonymous', 'viewers', 'reward', 'rewardId', 'level', 'total', 'goal',
    'title', 'winner', 'kind', 'powerUp', 'powerUpTitle', 'charity', 'messageId', 'reply', 'category', 'game', 'key', 'value', 'oldValue', 'emote', 'action']);

export function safeEvent(pub) {
    if (!pub || typeof pub !== 'object' || pub.test || String(pub.type || '').startsWith('_')) return null;
    const meta = {};
    for (const k of SAFE_META) if (pub.metadata && pub.metadata[k] !== undefined && pub.metadata[k] !== null && typeof pub.metadata[k] !== 'object') meta[k] = pub.metadata[k];
    const u = pub.user;
    return {
        id: pub.id ?? null, type: String(pub.type), platform: pub.platform || null, channelId: pub.channelId ?? null,
        user: u ? { id: u.id ?? null, login: u.login ?? null, name: u.name ?? null, roles: Array.isArray(u.roles) ? u.roles.slice(0, 6) : [] } : null,
        amount: pub.amount ?? null, currency: pub.currency ?? null, message: pub.message == null ? null : String(pub.message).slice(0, 1000),
        metadata: meta, occurredAt: pub.occurredAt instanceof Date ? pub.occurredAt.toISOString() : (pub.occurredAt || new Date().toISOString()),
    };
}

/** Listeners per profile for the SSE stream (its own map: the dashboard feed has a small cap of its own). */
export function createEventHub({ maxPerKey = 2, maxPerProfile = 6, recentMax = 50 } = {}) {
    const listeners = new Map();   // pid -> Set<{ keyId, fn }>
    const recent = new Map();      // pid -> [event]
    return {
        publish(profileId, pub) {
            const ev = safeEvent(pub);
            if (!ev) return;
            const pid = Number(profileId);
            const list = recent.get(pid) || [];
            list.push(ev);
            recent.set(pid, list.slice(-recentMax));
            for (const l of listeners.get(pid) || []) { try { l.fn(ev); } catch { /* one bad listener never stops the rest */ } }
        },
        /** → off(), or null when this key or profile has too many open streams. end() closes the stream for good (close). */
        subscribe(profileId, keyId, fn, end = () => {}) {
            const pid = Number(profileId);
            const set = listeners.get(pid) || new Set();
            if (set.size >= maxPerProfile || [...set].filter((l) => l.keyId === keyId).length >= maxPerKey) return null;
            const l = { keyId, fn, end };
            set.add(l);
            listeners.set(pid, set);
            return () => { set.delete(l); if (!set.size) listeners.delete(pid); };
        },
        /** End every open stream of a key. */
        close(profileId, keyId) { for (const l of [...(listeners.get(Number(profileId)) || [])]) if (l.keyId === keyId) { try { l.end(); } catch { /* closed already */ } } },
        recent(profileId, n = 50) { return (recent.get(Number(profileId)) || []).slice(-Math.max(1, Math.min(recentMax, n))).reverse(); },
        count(profileId) { return listeners.get(Number(profileId))?.size || 0; },
    };
}

/** Attach to the stream bot (core/stream-bot/index.js build(), after Wave G). */
export async function attachDevApi(box) {
    const { store, feed, pool } = box;
    const keys = createKeyStore({ db: pool, prefix: store.prefix || 'stream_bot_' });
    const hub = createEventHub();
    const publish = feed.publish.bind(feed);
    feed.publish = (profileId, ev) => {
        publish(profileId, ev);
        // core/viewer-optouts.js: an opted-out viewer's chat does not go to the streamer's apps, nor the text of their other events.
        if (ev?.metadata?.privacy && ev.type === 'chat') return;
        const out = ev?.metadata?.privacy ? { ...ev, message: null } : ev;
        try { hub.publish(profileId, out); } catch { /* best effort */ }
    };
    return { keys, hub };
}

export default { SCOPES, READ_ONLY, cleanScopes, newKey, hashKey, createKeyStore, safeEvent, createEventHub, attachDevApi };
