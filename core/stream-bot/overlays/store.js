/*
 * Stream bot overlays: every database read and write (tables from migrations/459_stream_bot_overlays.js).
 *
 *   createOverlayStore({ db, prefix = 'stream_bot_', encryption, botsOf })   botsOf(profileId) → { list, has } (viewers/bots.js): never a top supporter or in the credits
 *     list(profileId) / get(profileId, id) / count(profileId)
 *     create(profileId, { type, name, config }) → { overlay, key }     the key is returned once here and kept encrypted
 *     update(profileId, id, { name, config })   setState(profileId, id, state)   remove(profileId, id)
 *     copy(profileId, id) → { overlay, key } | null   the same settings and progress under another name, with its own key
 *     keyOf(profileId, id) → key | null          decrypted for the Overlays tab and CertiFried Studio (overlays.list)
 *     rotateKey(profileId, id) → key             the old key stops at once (its hash is gone)
 *     byKeyHash(hash) → overlay (with profileId) | null   only for an enabled profile
 *     touch(id)                                  last_seen_at, when a page connects
 *     widgets: streamMarks / lastStreamStart / eventsSince / countSince / latestEvent / biggestEvent / moderatorsSince   the event log, read only
 *     media: listMedia(profileId) / getMedia(profileId, fileId) / addMedia(profileId, row) / removeMedia(profileId, fileId)
 *     exportProfile(profileId) / deleteProfile(profileId)   /privacy (no key columns in the export)
 *
 * Every query carries profile_id, so a route can only reach the signed-in user's overlays. Rows come back without
 * key_hash or key_enc.
 */
import crypto from 'node:crypto';
import { newOverlayKey, keyHash, keyHint, isOverlayKeyShape } from './http.js';
import { isOverlayType, withDefaults, LIMITS } from './config.js';
import { copyName } from '../copy-name.js';
import { streamsOf, STREAM_MARKS } from '../session.js';

const parse = (v, d) => {
    if (v == null) return d;
    if (typeof v === 'object') return v;
    try { return JSON.parse(v); } catch { return d; }
};

// Labels name a viewer: a backfilled row with no viewer (core/stream-bot/backfill.js: a sub whose name was never stored)
// is left out rather than shown as "Anonymous". Live anonymous events (no dedupe key or a live one) still count.
const NAMED_OR_LIVE = "(actor_name IS NOT NULL OR COALESCE(dedupe_key, '') NOT LIKE 'bf:%')";

export function createOverlayStore({ db, prefix = 'stream_bot_', encryption = null, botsOf = async () => null } = {}) {
    if (!db) throw new Error('createOverlayStore needs a db pool');
    if (!/^[a-z0-9_]{1,30}$/.test(prefix)) throw new Error('bad table prefix');
    const T = (n) => `\`${prefix}${n}\``;
    const q = async (sql, params = []) => (await db.query(sql, params))[0];
    const enc = (s) => (encryption ? JSON.stringify(encryption.encrypt(String(s))) : null);
    const dec = (s) => { if (!s || !encryption) return null; try { return encryption.decrypt(JSON.parse(s)); } catch { return null; } };

    const row = (r) => (!r ? null : {
        id: Number(r.id), profileId: Number(r.profile_id), type: r.type, name: r.name, keyHint: r.key_hint || null,
        config: withDefaults(r.type, parse(r.config, {})), state: parse(r.state, {}) || {},
        createdAt: r.created_at, updatedAt: r.updated_at, lastSeenAt: r.last_seen_at,
    });
    const mediaRow = (r) => (!r ? null : {
        id: r.file_id, name: r.name, kind: r.kind, ext: r.ext, mime: r.mime, size: Number(r.size), sha256: r.sha256, createdAt: r.created_at,
    });
    const cleanName = (n) => String(n ?? '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, LIMITS.name);

    const store = {
        prefix,
        botsOf,
        async list(profileId) {
            return (await q(`SELECT * FROM ${T('overlays')} WHERE profile_id = ? ORDER BY id`, [profileId])).map(row);
        },
        async count(profileId) {
            return Number((await q(`SELECT COUNT(*) AS n FROM ${T('overlays')} WHERE profile_id = ?`, [profileId]))[0].n);
        },
        async get(profileId, id) {
            return row((await q(`SELECT * FROM ${T('overlays')} WHERE profile_id = ? AND id = ?`, [profileId, id]))[0]);
        },
        async create(profileId, { type, name, config = null }) {
            if (!isOverlayType(type)) throw new Error('bad overlay type');
            const key = newOverlayKey();
            const r = await q(`INSERT INTO ${T('overlays')} (profile_id, type, name, key_hash, key_enc, key_hint, config, state) VALUES (?, ?, ?, ?, ?, ?, ?, '{}')`,
                [profileId, type, cleanName(name) || 'Overlay', keyHash(key), enc(key), keyHint(key), JSON.stringify(withDefaults(type, config || {}))]);
            return { overlay: await store.get(profileId, r.insertId), key };
        },
        async copy(profileId, id) {
            const all = await store.list(profileId);
            const o = all.find((x) => x.id === Number(id));
            if (!o) return null;
            const made = await store.create(profileId, { type: o.type, name: copyName(o.name, all.map((x) => x.name), LIMITS.name), config: o.config });
            if (Object.keys(o.state).length) await store.setState(profileId, made.overlay.id, o.state);
            return made;
        },
        async update(profileId, id, { name, config } = {}) {
            const sets = [], params = [];
            if (name !== undefined) { sets.push('name = ?'); params.push(cleanName(name) || 'Overlay'); }
            if (config !== undefined) { sets.push('config = ?'); params.push(JSON.stringify(config)); }
            if (!sets.length) return false;
            const r = await q(`UPDATE ${T('overlays')} SET ${sets.join(', ')} WHERE profile_id = ? AND id = ?`, [...params, profileId, id]);
            return r.affectedRows > 0;
        },
        async setState(profileId, id, state) {
            const r = await q(`UPDATE ${T('overlays')} SET state = ? WHERE profile_id = ? AND id = ?`, [JSON.stringify(state || {}).slice(0, 60_000), profileId, id]);
            return r.affectedRows > 0;
        },
        async remove(profileId, id) {
            return (await q(`DELETE FROM ${T('overlays')} WHERE profile_id = ? AND id = ?`, [profileId, id])).affectedRows > 0;
        },
        async keyOf(profileId, id) {
            const r = (await q(`SELECT key_enc, key_hash FROM ${T('overlays')} WHERE profile_id = ? AND id = ?`, [profileId, id]))[0];
            if (!r) return null;
            const k = dec(r.key_enc);
            return isOverlayKeyShape(k) && keyHash(k) === r.key_hash ? k : null;
        },
        async rotateKey(profileId, id) {
            const key = newOverlayKey();
            const r = await q(`UPDATE ${T('overlays')} SET key_hash = ?, key_enc = ?, key_hint = ? WHERE profile_id = ? AND id = ?`, [keyHash(key), enc(key), keyHint(key), profileId, id]);
            return r.affectedRows ? key : null;
        },
        async byKeyHash(hash) {
            if (!/^[0-9a-f]{64}$/.test(String(hash))) return null;
            return row((await q(`SELECT o.* FROM ${T('overlays')} o JOIN ${T('profiles')} p ON p.id = o.profile_id WHERE o.key_hash = ? AND p.enabled = 1 LIMIT 1`, [hash]))[0]);
        },
        async touch(id) {
            await q(`UPDATE ${T('overlays')} SET last_seen_at = CURRENT_TIMESTAMP WHERE id = ?`, [id]);
        },

        // ── the event log, read for widgets (credits, labels, tip jar) ──
        /** The newest "went live" and "offline" events of every linked channel, for session.js streamsOf(). */
        async streamMarks(profileId) {
            return (await q(`SELECT type, platform, channel_id, occurred_at FROM ${T('events')} WHERE profile_id = ? AND is_test = 0 AND type IN (?) ORDER BY occurred_at DESC, id DESC LIMIT 200`,
                [profileId, STREAM_MARKS])).reverse().map((r) => ({ type: r.type, platform: r.platform, channelId: r.channel_id, at: new Date(r.occurred_at) }));
        },
        /** When this stream began, or the last one (session.js streamsOf); null when there was none, or it ended before `notBefore`. */
        async lastStreamStart(profileId, notBefore = null) {
            const s = streamsOf(await store.streamMarks(profileId)).at(-1);
            return s && (s.live || !notBefore || (s.end ?? s.start) >= new Date(notBefore).getTime()) ? new Date(s.start) : null;
        },
        async countSince(profileId, since, until, type) {
            return Number((await q(`SELECT COUNT(*) AS n FROM ${T('events')} WHERE profile_id = ? AND type = ? AND is_test = 0 AND occurred_at >= ? AND occurred_at <= ?`, [profileId, type, since, until]))[0]?.n) || 0;
        },
        /** Events of these types since a time, oldest first: { type, platform, channelId, name, login, amount, currency, metadata, at }, and bot: true when a bot did it. */
        async eventsSince(profileId, since, types, limit = 2000) {
            if (!types.length) return [];
            const n = Math.min(5000, Math.max(1, Number(limit) || 2000));
            const rows = await q(`SELECT type, platform, channel_id, actor_name, actor_login, amount, currency, metadata, occurred_at FROM ${T('events')}
                WHERE profile_id = ? AND occurred_at >= ? AND is_test = 0 AND type IN (${types.map(() => '?').join(', ')}) ORDER BY occurred_at DESC, id DESC LIMIT ${n}`, [profileId, since, ...types]);
            const bots = await botsOf(profileId);
            return rows.reverse().map((r) => ({ type: r.type, platform: r.platform, ...(bots?.has(r.actor_login) ? { bot: true } : {}), channelId: r.channel_id ?? null, name: r.actor_name || null, login: r.actor_login || null,
                amount: r.amount == null ? null : Number(r.amount), currency: r.currency || null, metadata: parse(r.metadata, {}) || {}, at: r.occurred_at }));
        },
        /** The newest event of one of these types (labels), or null. Backfilled rows with no viewer (counts only) are skipped. `where` filters on the row after reading. */
        async latestEvent(profileId, types, { since = null, scan = 50, where = null } = {}) {
            const rows = await q(`SELECT type, platform, actor_name, amount, currency, metadata, occurred_at FROM ${T('events')}
                WHERE profile_id = ? AND is_test = 0 AND type IN (${types.map(() => '?').join(', ')})${since ? ' AND occurred_at >= ?' : ''} AND ${NAMED_OR_LIVE} ORDER BY occurred_at DESC, id DESC LIMIT ${Math.min(500, scan)}`,
                [profileId, ...types, ...(since ? [since] : [])]);
            for (const r of rows) {
                const e = { type: r.type, platform: r.platform, name: r.actor_name || null, amount: r.amount == null ? null : Number(r.amount), currency: r.currency || null, metadata: parse(r.metadata, {}) || {}, at: r.occurred_at };
                if (!where || where(e)) return e;
            }
            return null;
        },
        /**
         * Per platform, the earliest event of these types (Studio Web Stats: "Counted since <date>"): { twitch: Date, ... }.
         * Test events are left out. Backfilled history (backfill.js) counts: it is real data.
         */
        async earliestByPlatform(profileId, types) {
            if (!types.length) return {};
            const rows = await q(`SELECT platform, MIN(occurred_at) AS at FROM ${T('events')} WHERE profile_id = ? AND is_test = 0
                AND type IN (${types.map(() => '?').join(', ')}) GROUP BY platform`, [profileId, ...types]);
            return Object.fromEntries(rows.filter((r) => r.at).map((r) => [r.platform, new Date(r.at)]));
        },
        /** Moderators who chatted since a time, from the stored chat (only when the profile keeps chat; role kept as metadata._roles). */
        async moderatorsSince(profileId, since) {
            const rows = await q(`SELECT DISTINCT actor_name FROM ${T('events')} WHERE profile_id = ? AND type = 'chat' AND occurred_at >= ? AND is_test = 0
                AND metadata LIKE '%"moderator"%' AND actor_name IS NOT NULL LIMIT 300`, [profileId, since]);
            return rows.map((r) => String(r.actor_name).slice(0, 40));
        },
        /**
         * Who gave the most in all (top donor, top gifter; Studio Web 2026-11-22): the summed amount per viewer (and currency),
         * since a time or ever. { name, amount, currency } or null. Anonymous events (no name) are left out.
         */
        async topActor(profileId, types, since = null) {
            if (!types.length) return null;
            const bots = (await botsOf(profileId))?.list || [];
            const r = (await q(`SELECT actor_name, currency, SUM(amount) AS total FROM ${T('events')}
                WHERE profile_id = ? AND is_test = 0 AND type IN (${types.map(() => '?').join(', ')}) AND actor_name IS NOT NULL AND amount > 0${bots.length ? ` AND (actor_login IS NULL OR LOWER(actor_login) NOT IN (${bots.map(() => '?').join(', ')}))` : ''}${since ? ' AND occurred_at >= ?' : ''}
                GROUP BY actor_name, currency, platform = 'youtube' ORDER BY total DESC LIMIT 1`, [profileId, ...types, ...bots, ...(since ? [since] : [])]))[0];
            return r ? { name: String(r.actor_name).slice(0, 60), amount: Math.round(Number(r.total) * 100) / 100, currency: r.currency || null } : null;
        },
        /** The largest single event of a type (top cheer), since a time or ever. */
        async biggestEvent(profileId, type, since = null) {
            const r = (await q(`SELECT platform, actor_name, amount, currency, occurred_at FROM ${T('events')}
                WHERE profile_id = ? AND is_test = 0 AND type = ?${since ? ' AND occurred_at >= ?' : ''} AND ${NAMED_OR_LIVE} ORDER BY amount DESC, id DESC LIMIT 1`, [profileId, type, ...(since ? [since] : [])]))[0];
            return r ? { platform: r.platform, name: r.actor_name || null, amount: r.amount == null ? null : Number(r.amount), currency: r.currency || null, at: r.occurred_at } : null;
        },

        // ── media index ──
        async listMedia(profileId) {
            return (await q(`SELECT * FROM ${T('overlay_media')} WHERE profile_id = ? ORDER BY name`, [profileId])).map(mediaRow);
        },
        async getMedia(profileId, fileId) {
            if (!/^[0-9a-f]{16}$/.test(String(fileId))) return null;
            return mediaRow((await q(`SELECT * FROM ${T('overlay_media')} WHERE profile_id = ? AND file_id = ?`, [profileId, fileId]))[0]);
        },
        async addMedia(profileId, m) {
            await q(`INSERT INTO ${T('overlay_media')} (profile_id, file_id, name, kind, ext, mime, size, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [profileId, m.id, m.name, m.kind, m.ext, m.mime, m.size, m.sha256]);
        },
        async removeMedia(profileId, fileId) {
            return (await q(`DELETE FROM ${T('overlay_media')} WHERE profile_id = ? AND file_id = ?`, [profileId, fileId])).affectedRows > 0;
        },

        // ── privacy ──
        async exportProfile(profileId) {
            const overlays = (await q(`SELECT id, type, name, config, state, created_at, updated_at, last_seen_at FROM ${T('overlays')} WHERE profile_id = ? ORDER BY id`, [profileId]))
                .map((r) => ({ id: Number(r.id), type: r.type, name: r.name, config: parse(r.config, {}), state: parse(r.state, {}), created_at: r.created_at, updated_at: r.updated_at, last_seen_at: r.last_seen_at }));
            const media = (await q(`SELECT name, kind, mime, size, created_at FROM ${T('overlay_media')} WHERE profile_id = ? ORDER BY name`, [profileId]));
            return { overlays, overlay_media: media };
        },
        async deleteProfile(profileId) {
            const counts = {};
            for (const t of ['overlay_media', 'overlays']) {
                const r = await q(`DELETE FROM ${T(t)} WHERE profile_id = ?`, [profileId]);
                if (r.affectedRows) counts[`${prefix}${t}`] = r.affectedRows;
            }
            return counts;
        },
    };
    return store;
}

/** A random 16-hex file id (media files). */
export const newFileId = () => crypto.randomBytes(8).toString('hex');

export default { createOverlayStore, newFileId };
