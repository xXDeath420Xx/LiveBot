/**
 * Proxy members: the database side (migration 564). Every write drops the owner's cached system in every process (cache
 * bus), so a change on the dashboard reaches the bot at once.
 *
 *   loadSystem(userId)            { system, members, fronters } | null (cached 60 s, misses too: most people have no system)
 *   getSystem / ensureSystem / updateSystem(userId, patch)
 *   listMembers(userId) / findMember(userId, nameOrId) / addMember(userId, fields) / updateMember(userId, id, patch)
 *   deleteMember(userId, id)      also takes them off the front and out of autoproxy
 *   getFronters(userId)           members at the front, earliest first (with `since`)
 *   setFront(userId, ids) / addFront / removeFront / clearFront  each records a switch when the front really changed
 *   recentSwitches(userId, limit)
 *   recordMessage(row) / findMessage(messageId) / lastMessage(userId, channelId) / forgetMessage(messageId)
 *   publicFront(userId)           { names, members, since } when the system shows its front to others, else null
 *   MEMBER_CEILING                a safety ceiling against runaway scripts, far above any real system
 */
import pool from '../../utils/db.js';
import { registerInvalidator, publishInvalidate } from '../cache-bus.js';
import { cleanName, cleanColor, AUTOPROXY_MODES } from './logic.js';

export const MEMBER_CEILING = 5000;
const TTL_MS = 60_000;
const cache = new Map();   // userId -> { at, value }
let db = pool;
const listeners = new Set();

/** Called with (userId) after the front changes (overlays and stream variables listen). */
export function onFrontChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function frontChanged(userId) { for (const fn of listeners) { try { fn(String(userId)); } catch { /* a listener never breaks a write */ } } }

// reason 'latch' (autoproxy latch moved on a proxied message): the cache drops it, but the front did not change, so overlays are left alone
function invalidateLocal(userId, reason) { cache.delete(String(userId)); if (reason !== 'latch') frontChanged(userId); }
export function invalidateSystem(userId) { invalidateLocal(userId); publishInvalidate('core/proxy/store.js#invalidateSystem', [String(userId)]); }
registerInvalidator('core/proxy/store.js#invalidateSystem', invalidateLocal);

export function _setDb(next) { db = next ?? pool; cache.clear(); }

const q = async (sql, params = []) => (await db.query(sql, params))[0];

export async function getSystem(userId) {
    return (await q('SELECT * FROM proxy_systems WHERE user_id = ?', [String(userId)]))[0] || null;
}

export async function ensureSystem(userId) {
    await q('INSERT IGNORE INTO proxy_systems (user_id) VALUES (?)', [String(userId)]);
    return getSystem(userId);
}

const SYSTEM_FIELDS = {
    name: (v) => (v == null || v === '' ? null : cleanName(v).slice(0, 100)),
    tag: (v) => (v == null || v === '' ? null : cleanName(v).slice(0, 40)),
    autoproxy_mode: (v) => (AUTOPROXY_MODES.includes(v) ? v : 'off'),
    autoproxy_member_id: (v) => (v == null || v === '' ? null : Number(v) || null),
    latch_member_id: (v) => (v == null || v === '' ? null : Number(v) || null),
    front_public: (v) => (v ? 1 : 0),
};

export async function updateSystem(userId, patch = {}) {
    await ensureSystem(userId);
    const sets = []; const params = [];
    for (const [k, clean] of Object.entries(SYSTEM_FIELDS)) {
        if (!(k in patch)) continue;
        sets.push(`${k} = ?`); params.push(clean(patch[k]));
    }
    if (sets.length) await q(`UPDATE proxy_systems SET ${sets.join(', ')} WHERE user_id = ?`, [...params, String(userId)]);
    invalidateSystem(userId);
    return getSystem(userId);
}

export async function listMembers(userId) {
    return q('SELECT * FROM proxy_members WHERE user_id = ? ORDER BY name', [String(userId)]);
}

export async function findMember(userId, nameOrId) {
    const raw = String(nameOrId ?? '').trim();
    if (!raw) return null;
    if (/^\d+$/.test(raw)) {
        const byId = (await q('SELECT * FROM proxy_members WHERE user_id = ? AND id = ?', [String(userId), Number(raw)]))[0];
        if (byId) return byId;
    }
    return (await q('SELECT * FROM proxy_members WHERE user_id = ? AND name = ?', [String(userId), cleanName(raw)]))[0] || null;
}

const MEMBER_FIELDS = {
    name: (v) => cleanName(v),
    display_name: (v) => (v == null || v === '' ? null : cleanName(v)),
    pronouns: (v) => (v == null || v === '' ? null : String(v).replace(/[\r\n]+/g, ' ').trim().slice(0, 40)),
    description: (v) => (v == null || v === '' ? null : String(v).trim().slice(0, 1000)),
    color: (v) => cleanColor(v),
    avatar_file: (v) => (v == null || v === '' ? null : String(v).slice(0, 120)),
    prefix: (v) => (v == null || v === '' ? null : String(v).slice(0, 40)),
    suffix: (v) => (v == null || v === '' ? null : String(v).slice(0, 40)),
};

export class ProxyError extends Error {
    constructor(code, message) { super(message); this.code = code; }
}

/** The member another member's brackets clash with (same prefix and suffix, case ignored), if any. */
async function bracketClash(userId, prefix, suffix, exceptId = null) {
    if (!prefix && !suffix) return null;
    const rows = await listMembers(userId);
    const norm = (s) => String(s || '').toLowerCase();
    return rows.find((m) => Number(m.id) !== Number(exceptId) && norm(m.prefix) === norm(prefix) && norm(m.suffix) === norm(suffix)) || null;
}

export async function addMember(userId, fields = {}) {
    await ensureSystem(userId);
    const name = cleanName(fields.name);
    if (!name) throw new ProxyError('no_name', 'A member needs a name.');
    const [{ n }] = await q('SELECT COUNT(*) n FROM proxy_members WHERE user_id = ?', [String(userId)]);
    if (Number(n) >= MEMBER_CEILING) throw new ProxyError('ceiling', `A system can have up to ${MEMBER_CEILING} members.`);
    if (await findMember(userId, name)) throw new ProxyError('exists', `There is already a member called ${name}.`);
    const clash = await bracketClash(userId, fields.prefix, fields.suffix);
    if (clash) throw new ProxyError('brackets', `${clash.name} already uses those brackets.`);
    const cols = ['user_id']; const vals = [String(userId)];
    for (const [k, clean] of Object.entries(MEMBER_FIELDS)) {
        if (!(k in fields)) continue;
        cols.push(k); vals.push(clean(fields[k]));
    }
    const res = await q(`INSERT INTO proxy_members (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, vals);
    invalidateSystem(userId);
    return (await q('SELECT * FROM proxy_members WHERE id = ?', [res.insertId]))[0];
}

export async function updateMember(userId, id, patch = {}) {
    const current = await findMember(userId, id);
    if (!current) throw new ProxyError('not_found', 'That member is not in your system.');
    if ('name' in patch) {
        const name = cleanName(patch.name);
        if (!name) throw new ProxyError('no_name', 'A member needs a name.');
        const other = await findMember(userId, name);
        if (other && Number(other.id) !== Number(current.id)) throw new ProxyError('exists', `There is already a member called ${name}.`);
    }
    if ('prefix' in patch || 'suffix' in patch) {
        const prefix = 'prefix' in patch ? patch.prefix : current.prefix;
        const suffix = 'suffix' in patch ? patch.suffix : current.suffix;
        const clash = await bracketClash(userId, prefix, suffix, current.id);
        if (clash) throw new ProxyError('brackets', `${clash.name} already uses those brackets.`);
    }
    const sets = []; const params = [];
    for (const [k, clean] of Object.entries(MEMBER_FIELDS)) {
        if (!(k in patch)) continue;
        sets.push(`${k} = ?`); params.push(clean(patch[k]));
    }
    if (sets.length) await q(`UPDATE proxy_members SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`, [...params, current.id, String(userId)]);
    invalidateSystem(userId);
    return (await q('SELECT * FROM proxy_members WHERE id = ?', [current.id]))[0];
}

export async function deleteMember(userId, id) {
    const current = await findMember(userId, id);
    if (!current) throw new ProxyError('not_found', 'That member is not in your system.');
    const wasFronting = (await q('SELECT 1 FROM proxy_fronters WHERE user_id = ? AND member_id = ?', [String(userId), current.id])).length > 0;
    await q('DELETE FROM proxy_fronters WHERE user_id = ? AND member_id = ?', [String(userId), current.id]);
    await q(`UPDATE proxy_systems SET
               autoproxy_member_id = IF(autoproxy_member_id = ?, NULL, autoproxy_member_id),
               latch_member_id = IF(latch_member_id = ?, NULL, latch_member_id)
             WHERE user_id = ?`, [current.id, current.id, String(userId)]);
    await q('DELETE FROM proxy_members WHERE id = ? AND user_id = ?', [current.id, String(userId)]);
    if (wasFronting) await recordSwitch(userId);
    invalidateSystem(userId);
    return current;
}

export async function getFronters(userId) {
    return q(`SELECT m.*, f.since FROM proxy_fronters f JOIN proxy_members m ON m.id = f.member_id
               WHERE f.user_id = ? ORDER BY f.since, m.id`, [String(userId)]);
}

async function recordSwitch(userId) {
    const names = (await getFronters(userId)).map((m) => m.display_name || m.name).join(', ').slice(0, 1000);
    await q('INSERT INTO proxy_switches (user_id, member_names) VALUES (?, ?)', [String(userId), names]);
    await q('UPDATE proxy_systems SET front_changed_at = CURRENT_TIMESTAMP WHERE user_id = ?', [String(userId)]);
}

async function ownIds(userId, ids) {
    const want = [...new Set((ids || []).map(Number).filter(Boolean))];
    if (!want.length) return [];
    const rows = await q(`SELECT id FROM proxy_members WHERE user_id = ? AND id IN (${want.map(() => '?').join(',')})`, [String(userId), ...want]);
    const mine = new Set(rows.map((r) => Number(r.id)));
    return want.filter((id) => mine.has(id));
}

/** Replace the front with exactly these members (in this order). Members already fronting keep their `since`. */
export async function setFront(userId, ids) {
    await ensureSystem(userId);
    const next = await ownIds(userId, ids);
    const before = (await getFronters(userId)).map((m) => Number(m.id));
    const same = before.length === next.length && before.every((id) => next.includes(id));
    if (same) return getFronters(userId);
    const keep = new Set(before.filter((id) => next.includes(id)));
    if (before.length) {
        const drop = before.filter((id) => !keep.has(id));
        if (drop.length) await q(`DELETE FROM proxy_fronters WHERE user_id = ? AND member_id IN (${drop.map(() => '?').join(',')})`, [String(userId), ...drop]);
    }
    // Newcomers are a second apart in order, so "earliest first" keeps the order they were given in.
    let i = 0;
    for (const id of next) {
        if (keep.has(id)) continue;
        await q('INSERT IGNORE INTO proxy_fronters (user_id, member_id, since) VALUES (?, ?, CURRENT_TIMESTAMP + INTERVAL ? SECOND)', [String(userId), id, i++]);
    }
    await recordSwitch(userId);
    invalidateSystem(userId);
    return getFronters(userId);
}

export async function addFront(userId, id) {
    const now = (await getFronters(userId)).map((m) => Number(m.id));
    return setFront(userId, [...now, Number(id)]);
}

export async function removeFront(userId, id) {
    const now = (await getFronters(userId)).map((m) => Number(m.id));
    return setFront(userId, now.filter((x) => x !== Number(id)));
}

export async function clearFront(userId) { return setFront(userId, []); }

export async function recentSwitches(userId, limit = 10) {
    return q('SELECT member_names, switched_at FROM proxy_switches WHERE user_id = ? ORDER BY switched_at DESC, id DESC LIMIT ?',
        [String(userId), Math.max(1, Math.min(100, Number(limit) || 10))]);
}

/** Everything the message handler needs about one account, cached. Null when the account has no members. */
export async function loadSystem(userId) {
    const key = String(userId);
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
    const members = await listMembers(key);
    const value = members.length ? { system: await getSystem(key), members, fronters: await getFronters(key) } : null;
    cache.set(key, { at: Date.now(), value });
    if (cache.size > 20000) cache.delete(cache.keys().next().value);
    return value;
}

export async function setLatch(userId, memberId) {
    await q('UPDATE proxy_systems SET latch_member_id = ? WHERE user_id = ?', [memberId == null ? null : Number(memberId), String(userId)]);
    const hit = cache.get(String(userId));
    if (hit?.value?.system) hit.value.system.latch_member_id = memberId == null ? null : Number(memberId);
    publishInvalidate('core/proxy/store.js#invalidateSystem', [String(userId), 'latch']);
}

export async function bumpMember(memberId) {
    await q('UPDATE proxy_members SET message_count = message_count + 1, last_used_at = CURRENT_TIMESTAMP WHERE id = ?', [Number(memberId)]);
}

export async function recordMessage(r) {
    await q(`INSERT IGNORE INTO proxy_messages (message_id, guild_id, channel_id, thread_id, webhook_id, user_id, member_id, member_name, original_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [String(r.messageId), String(r.guildId), String(r.channelId), r.threadId ? String(r.threadId) : null, String(r.webhookId),
        String(r.userId), r.memberId == null ? null : Number(r.memberId), String(r.memberName || '').slice(0, 80), r.originalId ? String(r.originalId) : null]);
}

export async function findMessage(messageId) {
    return (await q('SELECT * FROM proxy_messages WHERE message_id = ?', [String(messageId)]))[0] || null;
}

/** The sender's latest proxied message in a channel (or thread) in the last day. */
export async function lastMessage(userId, channelId) {
    return (await q(`SELECT * FROM proxy_messages WHERE user_id = ? AND (thread_id = ? OR (thread_id IS NULL AND channel_id = ?))
                      AND created_at > NOW() - INTERVAL 1 DAY ORDER BY created_at DESC LIMIT 1`, [String(userId), String(channelId), String(channelId)]))[0] || null;
}

export async function forgetMessage(messageId) {
    await q('DELETE FROM proxy_messages WHERE message_id = ?', [String(messageId)]);
}

/** The front as others may see it: null when the system keeps it private or nobody is set. */
export async function publicFront(userId, { includePrivate = false } = {}) {
    const system = await getSystem(userId);
    if (!system || (!system.front_public && !includePrivate)) return null;
    const members = await getFronters(userId);
    return { system, members, since: system.front_changed_at };
}

export default {
    MEMBER_CEILING, ProxyError, onFrontChange, invalidateSystem, getSystem, ensureSystem, updateSystem, listMembers, findMember,
    addMember, updateMember, deleteMember, getFronters, setFront, addFront, removeFront, clearFront, recentSwitches, loadSystem,
    setLatch, bumpMember, recordMessage, findMessage, lastMessage, forgetMessage, publicFront,
};
