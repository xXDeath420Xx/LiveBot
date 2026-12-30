/**
 * Dashboard change history (migration 566): who saved what on a server's dashboard, and putting a save back.
 *
 *   middleware      every POST/PUT/PATCH/DELETE under /api/guilds/:id/… and /manage/:id/… that succeeds gets a
 *                   row: the user, the page it was made from (the Referer's ?page=), the route and the names of
 *                   the fields sent. Values are NOT stored for these saves (they can hold anything: tokens,
 *                   message text, member lists). A save is a failure, and is not recorded, when it answers 4xx/5xx,
 *                   a JSON body with success:false or error, or a redirect carrying &error= / &err=.
 *   settings saves  the generic settings API (dashboard/routes/api/features/feature-config.js) records its own
 *                   row instead, with the exact before and after values of the fields that changed, and marks it
 *                   revertable. It sets res.locals.changeLogged so the middleware does not add a second row.
 *
 * Recording never throws and never delays the response.
 */
import logger from '../utils/logger.js';
import { channelTag } from './hidden-channels.js';
import { describeHeatSteps, describeHeatValues, heatValuesToStore } from './automod-heat.js';

const GUILD_ROUTE = /^\/(?:api\/guilds|manage)\/(\d{17,20})(?:\/|$)/;
// Requests that change nothing: previews, tests, searches, look-ups, scans, exports, the history itself.
const NOT_A_CHANGE = new RegExp('(?:^|/)(?:' + [
    'previews?', 'preview-alert', 'voice-preview', 'test', 'test-(?:send|alert|dm|message)', 'search', 'search-streamer', 'transcript-search',
    'semantic-clip-search', 'lookup', 'look', 'resolve', 'resolve-destinations', 'validate', 'recheck', 'render', 'refresh', 'refresh-guilds',
    'check', 'checkurl', 'scan', 'rescan', 'detect', 'count', 'ping', 'export', 'transcribe', 'dry-run', 'estimate', 'plan-action',
    'clear-cache', 'changes',
].join('|') + ')(?:/|$)', 'i');
const MAX_FIELDS = 12;

/**
 * Express middleware for /manage: requests a manage page makes to this site name the page they came from (here, and in
 * the redirects back to the page a form was saved on). Helmet's default, no-referrer, removed it everywhere. same-origin
 * still sends other sites nothing.
 */
export function manageReferrerPolicy(req, res, next) {
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
}

/** The ?page= of a same-site Referer on this server's manage page ('overview' for the bare page), else null. */
export function pageFromReferer(referer, guildId) {
    if (!referer) return null;
    try {
        const u = new URL(String(referer), 'https://x.invalid');
        if (!u.pathname.startsWith(`/manage/${guildId}`)) return null;
        const p = u.searchParams.get('page');
        return p && /^[a-z0-9-]{1,64}$/.test(p) ? p : 'overview';
    } catch {
        return null;
    }
}

/** "welcome/settings" from "/api/guilds/<id>/welcome/settings"; ids in the rest of the path become ":id". */
export function routeLabel(path, guildId) {
    const rest = String(path).replace(GUILD_ROUTE, '').replace(/\?.*$/, '');
    const tail = rest.split('/').filter(Boolean).map(s => (/^\d{5,}$/.test(s) ? ':id' : s)).join('/');
    return String(path).startsWith('/manage/') ? `form ${tail || 'settings'}` : (tail || 'settings');
}

/** Field names sent in a request body (top level only), for the summary. */
export function fieldNames(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
    return Object.keys(body).filter(k => !/^_csrf$|^csrf|^_method$/i.test(k));
}

/** "djRoleId" → "dj role", "update-leveling" → "update leveling". */
const plain = (s) => String(s).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase();
const VERBS = [[/^(?:delete|remove)(?:-|$)/, 'Removed'], [/^(?:add|create|new)(?:-|$)/, 'Added'], [/^(?:update|edit|save|set)(?:-|$)/, 'Changed']];
// Things an admin does from the dashboard rather than settings they save.
const RAN = /^(?:mass-|force-)|^(?:ban|kick|unban|warn|send|post|repost|publish|say|run|start|restart|stop|pause|resume|end|draw|reroll|apply|execute|execute-action|sync|sync-now|resync|resend|replay|sweep|cleanse|release-quarantine|restore|restore-backup|restore-one|undo|deploy|import|generate|create-backup)$/;

/**
 * What a save without stored values did, for an admin: "Changed music settings: enabled, dj role", "Added streamer",
 * "Removed reaction roles panels", "Ran mass ban". Field names only, never what was typed.
 */
export function genericSummary(method, path, guildId, fields = []) {
    const segs = String(path).replace(GUILD_ROUTE, '').replace(/\?.*$/, '').split('/').filter((s) => s && !/^\d+$/.test(s));
    const last = segs.at(-1) || 'settings';
    let verb = String(method).toUpperCase() === 'DELETE' ? 'Removed' : 'Changed';
    let what = [...segs];
    if (RAN.test(last)) verb = 'Ran';
    else for (const [re, v] of VERBS) if (re.test(last)) { verb = v; what = [...segs.slice(0, -1), last.replace(re, '')]; break; }
    const subject = plain(what.join(' ')).replace(/\bconfigs?$/, 'settings') || 'settings';
    const names = [...new Set(fields.map((f) => plain(f).replace(/ ids?$/, '')).filter(Boolean))];
    const more = names.length > MAX_FIELDS ? ` and ${names.length - MAX_FIELDS} more` : '';
    return `${verb} ${subject}${names.length ? `: ${names.slice(0, MAX_FIELDS).join(', ')}${more}` : ''}`;
}

/** Did this response say the save failed? */
export function looksFailed(status, jsonBody, location) {
    if (status >= 400) return true;
    if (jsonBody && typeof jsonBody === 'object' && (jsonBody.success === false || (jsonBody.error && !jsonBody.success))) return true;
    if (status >= 300 && status < 400 && /[?&](?:error|err)=/.test(String(location || ''))) return true;
    return false;
}

let dbp = null;
async function db() {
    dbp ||= import('../utils/db.js').then(m => m.default);
    return dbp;
}
export function _setDb(pool) { dbp = Promise.resolve(pool); }

/** Insert one row. Resolves to the new id, or null when it could not be written. */
export async function recordChange({ guildId, user = null, page = null, method, route, summary, detail = null, revertable = false, revertOf = null }) {
    try {
        const pool = await db();
        const [r] = await pool.execute(
            `INSERT INTO dashboard_changes (guild_id, user_id, user_name, page, method, route, summary, detail, revertable, revert_of)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [String(guildId), user?.id ? String(user.id) : null, user ? String(user.global_name || user.username || '').slice(0, 100) || null : null,
                page ? String(page).slice(0, 64) : null, String(method).slice(0, 8), String(route).slice(0, 255),
                summary ? String(summary).slice(0, 2000) : null, detail ? JSON.stringify(detail) : null, revertable ? 1 : 0, revertOf]);
        return r?.insertId ?? null;
    } catch (err) {
        logger.debug(`[DashboardChanges] not recorded: ${err.message}`);
        return null;
    }
}

/** Express middleware: records successful saves under a server's dashboard. */
export function changeLogMiddleware() {
    return (req, res, next) => {
        if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
        const m = GUILD_ROUTE.exec(req.path);
        if (!m || !req.user || NOT_A_CHANGE.test(req.path)) return next();
        const guildId = m[1];
        let jsonBody = null;
        const json = res.json.bind(res);
        res.json = (body) => { jsonBody = body; return json(body); };
        res.on('finish', () => {
            const fields = fieldNames(req.body);   // read late: multipart bodies are parsed by the route
            if (res.locals.changeLogged || looksFailed(res.statusCode, jsonBody, res.get('Location'))) return;
            const route = routeLabel(req.path, guildId);
            recordChange({
                guildId, user: req.user, page: pageFromReferer(req.get('Referer'), guildId),
                method: req.method, route, summary: res.locals.changeSummary || genericSummary(req.method, req.path, guildId, fields),
            });
        });
        next();
    };
}

/**
 * Why an entry of the history has no Revert, in words; null when it has one, was reverted, or says so itself. Only
 * saves that kept their old values can be put back (the settings pages of feature-config.js).
 */
export function noUndoReason({ revertable, reverted_at: revertedAt, summary } = {}) {
    const text = String(summary || '');
    if (revertable || revertedAt || /cannot be reverted/.test(text)) return null;
    if (/^Changed\b/.test(text)) return 'Cannot be undone here: the old values were not kept. Change it back on its page.';
    if (/^Added\b/.test(text)) return 'Cannot be undone here. Remove it on its page if you do not want it.';
    if (/^Removed\b/.test(text)) return 'Cannot be undone here: what was removed was not kept.';
    return 'Cannot be undone here.';
}

/** Newest first. page null = every page. */
export async function listChanges(guildId, { page = null, limit = 20, beforeId = null } = {}) {
    const pool = await db();
    const n = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const where = ['guild_id = ?'];
    const args = [String(guildId)];
    if (page) { where.push('page = ?'); args.push(String(page)); }
    if (beforeId) { where.push('id < ?'); args.push(Number(beforeId)); }
    const [rows] = await pool.query(
        `SELECT id, user_id, user_name, page, method, route, summary, revertable, revert_of, reverted_at, reverted_by, created_at
         FROM dashboard_changes WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${n}`, args);
    return rows.map(r => ({ ...r, revertable: !!r.revertable && !r.reverted_at, no_undo: noUndoReason(r) }));
}

export async function getChange(guildId, id) {
    const pool = await db();
    const [rows] = await pool.execute('SELECT * FROM dashboard_changes WHERE guild_id = ? AND id = ?', [String(guildId), Number(id)]);
    const r = rows[0];
    if (!r) return null;
    let detail = null;
    try { detail = r.detail ? JSON.parse(r.detail) : null; } catch { detail = null; }
    return { ...r, detail };
}

export async function markReverted(guildId, id, userId) {
    const pool = await db();
    const [r] = await pool.execute('UPDATE dashboard_changes SET reverted_at = NOW(), reverted_by = ? WHERE guild_id = ? AND id = ? AND reverted_at IS NULL',
        [userId ? String(userId) : null, String(guildId), Number(id)]);
    return (r?.affectedRows ?? 0) > 0;
}

// ── Settings saves: before/after ──────────────────────────────────────────────

const LIST_TYPES = new Set(['channels', 'roles', 'days', 'checks']);
const isList = (field) => !!field && (LIST_TYPES.has(field.type) || !!field.list);

/** A stored list as an array: JSON array text, a real array, or the comma-separated text of older rows. */
export function listOf(v) {
    if (v == null || v === '') return [];
    if (Array.isArray(v)) return v.map(String);
    const s = String(v).trim();
    if (s.startsWith('[')) { try { const a = JSON.parse(s); if (Array.isArray(a)) return a.map(String); } catch { /* plain text */ } }
    return s.split(',').map((x) => x.trim()).filter(Boolean);
}

const norm = (field, v) => {
    if (isList(field)) return listOf(v).join(',') || null;
    if (field?.type === 'steps') return describeHeatSteps(v);   // stored in two forms that mean the same
    if (field?.type === 'numbers') return heatValuesToStore(v) ?? null;
    if (v == null || v === '') return null;
    if (typeof v === 'boolean') return v ? '1' : '0';
    if (field?.type === 'number' && Number.isFinite(Number(v))) return String(Number(v));   // DECIMAL columns read back as '0.0500'
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
};
/** Same setting value, whatever shape it is stored in (1 / true, 0.05 / '0.0500', "[]" / empty, a JSON list / comma text). */
export const sameValue = (a, b, field = null) => norm(field, a) === norm(field, b);

const fieldOf = (spec, key) => (spec?.fields || []).find((f) => f.key === key) || null;

/** The fields of a settings save whose value changed: { before: {k}, after: {k} } (empty when nothing did). */
export function diffFields(keys, before, after, spec = null) {
    const b = {}; const a = {};
    for (const k of keys) {
        if (sameValue(before?.[k], after?.[k], fieldOf(spec, k))) continue;
        b[k] = before?.[k] ?? null;
        a[k] = after?.[k] ?? null;
    }
    return { before: b, after: a };
}

/** One value as the page shows it: on/off, #channel, @role, the option's name, 5 for a stored 0.05 %, "text", empty. */
export function showValue(field, v, guild = null) {
    const t = field?.type;
    if (t === 'toggle') return v === true || v === 1 || v === '1' || v === 'true' ? 'on' : 'off';
    if (isList(field)) {
        const name = t === 'channels' ? (id) => channelTag(guild?.channels?.cache?.get(id), `#${id}`)
            : t === 'roles' ? (id) => `@${guild?.roles?.cache?.get(id)?.name || id}`
                : (x) => field.options?.find((o) => String(o.value) === x)?.label || x;
        return listOf(v).map(name).join(', ') || 'empty';
    }
    if (t === 'steps') return describeHeatSteps(v);
    if (t === 'numbers') return describeHeatValues(v);
    if (v == null || v === '') return 'empty';
    if (t === 'channel') return channelTag(guild?.channels?.cache?.get(String(v)), `#${v}`);
    if (t === 'role') return `@${guild?.roles?.cache?.get(String(v))?.name || v}`;
    if (t === 'select') return String(field.options?.find((o) => String(o.value) === String(v))?.label || v);
    if (t === 'number') {
        const n = Number(v);
        return Number.isFinite(n) ? String(Math.round(n * (field.scale || 1) * 1000) / 1000) : String(v);
    }
    if (t === 'color' || t === 'time' || t === 'timezone' || t === 'voice') return String(v);
    const s = (typeof v === 'object' ? JSON.stringify(v) : String(v)).replace(/\s+/g, ' ');
    return s.length > 60 ? `"${s.slice(0, 57)}..."` : `"${s}"`;
}

/** "Read chat aloud: off → on; Caption channel: #a → #b" */
export function settingsSummary(spec, diff, guild = null) {
    const parts = Object.keys(diff.after).map((k) => {
        const f = fieldOf(spec, k);
        return `${f?.label || k}: ${showValue(f, diff.before[k], guild)} → ${showValue(f, diff.after[k], guild)}`;
    });
    return parts.length ? `${spec?.label || 'Settings'}: ${parts.join('; ')}` : null;
}

export default {
    changeLogMiddleware, manageReferrerPolicy, recordChange, listChanges, getChange, markReverted, diffFields, settingsSummary, showValue,
    pageFromReferer, routeLabel, fieldNames, genericSummary, looksFailed, sameValue, listOf, noUndoReason,
};
