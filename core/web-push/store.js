/*
 * Web Push: subscriptions (one per device) and per-user notification settings (migration 485).
 *
 *   createPushStore({ db, encryption })
 *
 * push_subscriptions keeps the push service endpoint and the device keys encrypted (utils/encryption.js); the
 * endpoint's SHA-256 is the unique key. push_preferences holds { categories: { name: bool }, guilds: { id: { name: bool } } }.
 * Both are keyed by discord_user_id, so /privacy export finds them (secret-like columns redacted) and delete removes them
 * (core/privacy-tables.js DELETE_PLAN).
 */
import crypto from 'node:crypto';

const parse = (v, fb) => { if (v == null) return fb; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return fb; } };
export const endpointHash = (endpoint) => crypto.createHash('sha256').update(String(endpoint)).digest('hex');

export function createPushStore({ db, encryption } = {}) {
    if (!db) throw new Error('createPushStore needs a db pool');
    const q = async (sql, params = []) => (await db.query(sql, params))[0];
    const enc = (s) => JSON.stringify(encryption.encrypt(String(s)));
    const dec = (s) => { try { return encryption.decrypt(JSON.parse(s)); } catch { return null; } };
    let ready = null;

    const device = (r) => ({ id: Number(r.id), label: r.device_label || null, kind: r.device_kind || 'desktop', createdAt: r.created_at, lastSeenAt: r.last_seen_at,
        lastSuccessAt: r.last_success_at, failures: Number(r.failures || 0) });

    return {
        async available() {
            if (ready === true) return true;
            try { await q('SELECT 1 FROM push_subscriptions LIMIT 0'); ready = true; } catch { ready = false; }
            return ready;
        },
        async upsert(userId, { endpoint, p256dh, auth, label = null, kind = 'desktop' }) {
            const h = endpointHash(endpoint);
            await q(`INSERT INTO push_subscriptions (discord_user_id, endpoint_hash, endpoint_encrypted, keys_encrypted, device_label, device_kind, last_seen_at)
                     VALUES (?, ?, ?, ?, ?, ?, NOW())
                     ON DUPLICATE KEY UPDATE discord_user_id = VALUES(discord_user_id), keys_encrypted = VALUES(keys_encrypted),
                         device_label = COALESCE(VALUES(device_label), device_label), device_kind = VALUES(device_kind), last_seen_at = NOW(), failures = 0`,
            [String(userId), h, enc(endpoint), enc(JSON.stringify({ p256dh, auth })), label ? String(label).slice(0, 60) : null, kind]);
            const [r] = await q('SELECT id FROM push_subscriptions WHERE endpoint_hash = ?', [h]);
            return Number(r?.id) || null;
        },
        async devices(userId) {
            return (await q('SELECT id, device_label, device_kind, created_at, last_seen_at, last_success_at, failures FROM push_subscriptions WHERE discord_user_id = ? ORDER BY created_at', [String(userId)])).map(device);
        },
        async removeDevice(userId, id) {
            const r = await q('DELETE FROM push_subscriptions WHERE id = ? AND discord_user_id = ?', [id, String(userId)]);
            return Number(r?.affectedRows || 0);
        },
        async removeEndpoint(userId, endpoint) {
            const r = await q('DELETE FROM push_subscriptions WHERE endpoint_hash = ? AND discord_user_id = ?', [endpointHash(endpoint), String(userId)]);
            return Number(r?.affectedRows || 0);
        },
        async hasEndpoint(userId, endpoint) {
            const [r] = await q('SELECT id FROM push_subscriptions WHERE endpoint_hash = ? AND discord_user_id = ?', [endpointHash(endpoint), String(userId)]);
            return r ? Number(r.id) : null;
        },
        /** Decrypted targets for sending; never returned to a browser. */
        async targets(userId) {
            const rows = await q('SELECT id, endpoint_encrypted, keys_encrypted FROM push_subscriptions WHERE discord_user_id = ? LIMIT 20', [String(userId)]);
            const out = [];
            for (const r of rows) {
                const endpoint = dec(r.endpoint_encrypted);
                const keys = parse(dec(r.keys_encrypted), null);
                if (endpoint && keys?.p256dh && keys?.auth) out.push({ id: Number(r.id), endpoint, p256dh: keys.p256dh, auth: keys.auth });
            }
            return out;
        },
        async markSuccess(id) { await q('UPDATE push_subscriptions SET last_success_at = NOW(), last_seen_at = NOW(), failures = 0 WHERE id = ?', [id]); },
        async markFailure(id) { await q('UPDATE push_subscriptions SET failures = failures + 1 WHERE id = ?', [id]); },
        async removeById(id) { await q('DELETE FROM push_subscriptions WHERE id = ?', [id]); },

        async getPrefs(userId) {
            const [r] = await q('SELECT prefs FROM push_preferences WHERE discord_user_id = ?', [String(userId)]);
            return parse(r?.prefs, null);
        },
        async setPrefs(userId, prefs) {
            await q('INSERT INTO push_preferences (discord_user_id, prefs) VALUES (?, ?) ON DUPLICATE KEY UPDATE prefs = VALUES(prefs)', [String(userId), JSON.stringify(prefs)]);
        },
        /** Users who switched `category` on for this server and have at least one device. */
        async guildSubscribers(guildId, category) {
            const rows = await q(`SELECT p.discord_user_id FROM push_preferences p
                                   WHERE JSON_EXTRACT(p.prefs, ?) = TRUE   -- MariaDB: JSON_VALUE gives '1' for true; JSON_EXTRACT = TRUE is the tested form
                                     AND EXISTS (SELECT 1 FROM push_subscriptions s WHERE s.discord_user_id = p.discord_user_id) LIMIT 200`,
            [`$.guilds."${String(guildId).replace(/[^0-9]/g, '')}".${String(category).replace(/[^a-z_]/g, '')}`]);
            return rows.map((r) => String(r.discord_user_id));
        },
    };
}

export default { createPushStore, endpointHash };
