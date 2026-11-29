/*
 * Activity log (Wave H, gap #54): who changed which command, filter, reward, automation or setting, with a short before/after.
 * Table stream_bot_activity_log (migration 511), kept 180 days (data_retention_policy).
 *
 * Who did it comes from an AsyncLocalStorage "actor" for the work in hand:
 *   - every signed-in Studio Web / stream bot request runs inside activityActorMiddleware (owner, or editor when an editor
 *     works on someone else's channel; dashboard/server.js), so writes made while handling it are attributed;
 *   - chat command edits (#44) run inside withActor({ kind: 'chat', … });
 *   - imports, packs, developer keys and Studio's AI tools pass their own actor.
 * Writes made with no actor (timers, restarts, the bot's own state) are not logged.
 *
 *   createActivityLog({ db, prefix?, now?, logger? })
 *     .record({ profileId, actor?, area, action, target?, before?, after?, note? })   never throws; false when not stored
 *     .list(profileId, { area?, kind?, limit?, beforeId? }) → rows (newest first)
 *     .available()                                         the table exists (cached)
 *   withActor(actor, fn) / currentActor()                   the AsyncLocalStorage context
 *   actorFromRequest(req)                                   { kind: 'owner' | 'editor', id, name }
 *   detailOf(before, after)                                 the stored JSON text: secrets masked, each side cut to fit
 *   recordActivity(entry)                                   the process-wide log on the real pool (lazy); never throws
 *
 * Secrets never reach the log: keys that look like a secret (token, secret, password, key_enc, apiKey …) are masked, and
 * values longer than MAX_VALUE are cut. Tested in tests/wave-h-activity.test.js.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export const ACTOR_KINDS = Object.freeze(['owner', 'editor', 'chat', 'import', 'pack', 'api', 'mcp', 'system']);
export const ACTOR_LABELS = Object.freeze({ owner: 'You', editor: 'Editor', chat: 'Chat', import: 'Import', pack: 'Pack', api: 'Developer key', mcp: 'Studio AI tools', system: 'CertiFried' });
export const AREAS = Object.freeze({
    commands: 'Commands', timers: 'Timers', filters: 'Chat filters', moderation: 'Moderation', rewards: 'Channel point rewards',
    automations: 'Automations', giveaways: 'Giveaways', settings: 'Settings', editors: 'Editors', api: 'Developer API',
    relay: 'Chat relay', packs: 'Packs', import: 'Imports', points: 'Points', quotes: 'Quotes', counters: 'Counters',
});
export const ACTIONS = Object.freeze(['add', 'edit', 'delete', 'on', 'off', 'import', 'export', 'invite', 'accept', 'revoke', 'run', 'send', 'set', 'give', 'take']);
const SECRET_KEY = /(token|secret|password|passwd|key_enc|apikey|api_key|authorization|cookie|private|credential|refresh)/i;
export const MAX_VALUE = 300;
export const MAX_SIDE = 4000;

const als = new AsyncLocalStorage();
export function withActor(actor, fn) { return als.run(cleanActor(actor), fn); }
export function currentActor() { return als.getStore() || null; }

export function cleanActor(a) {
    if (!a || typeof a !== 'object') return null;
    const kind = ACTOR_KINDS.includes(a.kind) ? a.kind : 'system';
    const s = (v, n) => (v == null || v === '' ? null : String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, n));
    return { kind, id: s(a.id, 64), name: s(a.name, 100) };
}

/** The actor for a signed-in request: the editor when an editor works on another streamer's channel (editors.js sets req.cfEditor). */
export function actorFromRequest(req) {
    const u = req?.user;
    if (!u?.id) return null;
    if (req.cfEditor?.by) return cleanActor({ kind: 'editor', id: req.cfEditor.by.id, name: req.cfEditor.by.name });
    return cleanActor({ kind: 'owner', id: u.id, name: u.global_name || u.username || null });
}

/** Express middleware: the rest of this request (and the promises it starts) runs with the signed-in actor. */
export function activityActorMiddleware(req, res, next) {
    const actor = actorFromRequest(req);
    if (!actor) return next();
    return als.run(actor, () => next());
}

function mask(value, depth = 0) {
    if (value == null) return value;
    if (typeof value === 'string') return value.length > MAX_VALUE ? `${value.slice(0, MAX_VALUE)}…` : value;
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (depth > 4) return '…';
    if (Array.isArray(value)) return value.slice(0, 30).map((v) => mask(v, depth + 1));
    if (typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value).slice(0, 60)) out[k] = SECRET_KEY.test(k) ? (v == null || v === '' ? v : '(hidden)') : mask(v, depth + 1);
        return out;
    }
    return String(value).slice(0, MAX_VALUE);
}

function side(v) {
    if (v === undefined) return undefined;
    const m = mask(v);
    let text = JSON.stringify(m);
    if (text && text.length > MAX_SIDE) text = JSON.stringify(`${text.slice(0, MAX_SIDE)}…`);
    return text == null ? undefined : JSON.parse(text);
}

/** Only the top-level fields that changed, when both sides are plain objects (so a big settings object stays small). */
function changedOnly(before, after) {
    if (!before || !after || typeof before !== 'object' || typeof after !== 'object' || Array.isArray(before) || Array.isArray(after)) return [before, after];
    const b = {}; const a = {};
    for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) { b[k] = before[k]; a[k] = after[k]; }
    }
    return [b, a];
}

export function detailOf(before, after, note = null) {
    const [b, a] = changedOnly(before, after);
    const d = {};
    const sb = side(b); const sa = side(a);
    if (sb !== undefined) d.before = sb;
    if (sa !== undefined) d.after = sa;
    if (note) d.note = String(note).slice(0, 300);
    return Object.keys(d).length ? JSON.stringify(d) : null;
}

export function createActivityLog({ db, prefix = 'stream_bot_', now = () => Date.now(), logger = null } = {}) {
    const T = `\`${prefix}activity_log\``;
    let ready = null; let readyAt = 0;
    async function available() {
        if (ready !== null && now() - readyAt < 60_000) return ready;
        try { await db.query(`SELECT 1 FROM ${T} LIMIT 1`); ready = true; } catch { ready = false; }
        readyAt = now();
        return ready;
    }
    return {
        available,
        async record({ profileId, actor = null, area, action, target = null, before, after, note = null } = {}) {
            try {
                const who = cleanActor(actor) || currentActor();
                if (!who || !profileId || !AREAS[area] || !ACTIONS.includes(action)) return false;
                if (!(await available())) return false;
                await db.query(`INSERT INTO ${T} (profile_id, actor_kind, actor_id, actor_name, area, action, target, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                    [Number(profileId), who.kind, who.id, who.name, area, action, target == null ? null : String(target).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 120), detailOf(before, after, note)]);
                return true;
            } catch (err) {
                try { logger?.warn?.('[StreamBotActivity] could not record', { area, action, error: err?.message }); } catch { /* ignore */ }
                return false;
            }
        },
        async list(profileId, { area = null, kind = null, limit = 50, beforeId = null } = {}) {
            if (!(await available())) return [];
            const where = ['profile_id = ?']; const params = [Number(profileId)];
            if (area && AREAS[area]) { where.push('area = ?'); params.push(area); }
            if (kind && ACTOR_KINDS.includes(kind)) { where.push('actor_kind = ?'); params.push(kind); }
            if (beforeId && /^\d{1,18}$/.test(String(beforeId))) { where.push('id < ?'); params.push(String(beforeId)); }
            const n = Math.min(200, Math.max(1, Number(limit) || 50));
            const [rows] = await db.query(`SELECT id, actor_kind, actor_id, actor_name, area, action, target, detail, created_at FROM ${T} WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${n}`, params);
            return rows.map((r) => {
                let detail = null;
                try { detail = r.detail ? JSON.parse(r.detail) : null; } catch { detail = null; }
                return { id: String(r.id), kind: r.actor_kind, actorId: r.actor_id, actor: r.actor_name, area: r.area, action: r.action, target: r.target, detail, at: r.created_at };
            });
        },
    };
}

let shared = null;
/** The process-wide log on the real pool. */
export async function activityLog() {
    if (shared) return shared;
    const [{ default: pool }, { default: logger }] = await Promise.all([import('../../../utils/db.js'), import('../../../utils/logger.js')]);
    shared ||= createActivityLog({ db: pool, logger });
    return shared;
}
/** For tests: use this log instead of the real one. */
export function setActivityLog(log) { shared = log; }
export async function recordActivity(entry) {
    try { return await (await activityLog()).record(entry); } catch { return false; }
}

export default { createActivityLog, activityLog, recordActivity, withActor, currentActor, actorFromRequest, activityActorMiddleware, detailOf, AREAS, ACTOR_KINDS };
