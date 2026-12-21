/*
 * Viewer opt-outs (2026-12-20, migration 548): a Twitch, Kick or YouTube viewer stops FUTURE collection on
 * /privacy/viewer (dashboard/routes/privacy-viewer.js), with no CertiFried account. Two levels:
 *
 *   'chat'  Don't keep my chat. Their chat lines are not stored (the stream bot's event log and searchable chat history,
 *           Twitch chat samples and chat notifications), not copied to Discord by the chat relay or to a streamer's
 *           developer apps, and the text they type with a sub, Bits or a redemption is not stored. Points, watch time and
 *           commands work as before.
 *   'all'   Don't track me. Everything in 'chat', plus: no viewer record (points, watch time, rank), no Twitch analytics rows
 *           (chatter sightings, follows, subs, Bits, redemptions, role changes, account lookups), no Tokes profile or game
 *           stats, and the bot ignores their commands. Their follows, subs, Bits and raids still alert, as "Anonymous".
 *           Other people's events that name them are stored with their name removed.
 *
 * Moderation still runs on everyone (the stream bot's spam filters and mod commands, AutoMod, KumaBot Defender, Kick automod)
 * and its records are kept, as the privacy policy says. An opt-out is not undone by deleting data: the row is the only thing
 * kept, so the opt-out keeps working.
 *
 * Each process keeps the list in memory. startViewerOptOuts() (index.js, services/dashboard/run.js) loads it and reloads it
 * every 5 minutes; a change on the page reloads it in every process at once through the cache bus. Before it has loaded
 * (or when it was never started, as in tests and scripts) every check answers "not opted out": importing this module opens
 * no database connection.
 *
 *   levelOf(platform, id)       → null | 'chat' | 'all'   (sync)
 *   levelOfLogin(platform, l)   the same by login (lower case), for a person an event names only by login
 *   keepsChat(platform, id)     → false for 'chat' and 'all'
 *   tracks(platform, id)        → false for 'all'
 *   ready()                     → resolves after the first load (or at once when not started); never rejects
 *   getFor(accounts)            → { 'twitch:123': 'chat', ... }   (a database read, for the page)
 *   setFor(accounts, level)     level 'chat' | 'all' | null (null removes the row); then every process reloads
 *   anonymous(user)             the user object an 'all' viewer's events carry instead of theirs
 * Tested in tests/viewer-optouts.test.js.
 */
import { registerInvalidator, publishInvalidate } from './cache-bus.js';

export const LEVELS = Object.freeze(['chat', 'all']);
export const PLATFORMS = Object.freeze(['twitch', 'kick', 'youtube']);
export const ANONYMOUS = 'Anonymous';
const RELOAD_MS = 5 * 60_000;
const RETRY_MS = 30_000;
const INVALIDATOR = 'core/viewer-optouts.js#reloadViewerOptOuts';

let levels = new Map();          // 'platform:id' -> 'chat' | 'all'
let byLogin = new Map();         // 'platform:login' -> 'chat' | 'all' (lower case)
let loaded = false;
let started = false;
let firstLoad = null;
let timer = null;
let db = null;                   // injected for tests; otherwise utils/db.js, imported on first load

const key = (platform, id) => `${String(platform || '').toLowerCase()}:${String(id ?? '')}`;
const validId = (platform, id) => (platform === 'youtube' ? /^UC[A-Za-z0-9_-]{22}$/ : /^\d{1,20}$/).test(String(id ?? ''));

/** The accounts a request names, cleaned: only Twitch, Kick and YouTube, with a well-formed id, one each. */
export function cleanAccounts(accounts) {
    const out = [];
    const seen = new Set();
    for (const a of Array.isArray(accounts) ? accounts : []) {
        const platform = String(a?.platform || '').toLowerCase();
        if (!PLATFORMS.includes(platform) || !validId(platform, a?.id)) continue;
        const k = key(platform, a.id);
        if (seen.has(k)) continue;
        seen.add(k);
        const login = typeof a.login === 'string' && /^[A-Za-z0-9_.-]{1,100}$/.test(a.login) ? a.login.toLowerCase() : null;
        out.push({ platform, id: String(a.id), login });
    }
    return out;
}

export function levelOf(platform, id) {
    if (id == null || id === '') return null;
    return levels.get(key(platform, id)) || null;
}
/** By login (lower case), for people an event names only by login (a Kick @mention). */
export function levelOfLogin(platform, login) {
    if (!login) return null;
    return byLogin.get(key(platform, String(login).toLowerCase().replace(/^@/, ''))) || null;
}
export const keepsChat = (platform, id) => levelOf(platform, id) === null;
export const tracks = (platform, id) => levelOf(platform, id) !== 'all';

/** What an 'all' viewer's events carry instead of their account: no id, no login, the roles kept (alerts and filters use them). */
export function anonymous(user) {
    return { id: null, login: null, name: ANONYMOUS, roles: Array.isArray(user?.roles) ? [...user.roles] : [] };
}

async function pool() {
    if (db) return db;
    const m = await import('../utils/db.js');
    db = m.default || m.pool || m;
    return db;
}

/** The whole list from the table. A missing table (migration 548 not run) is an empty list. */
async function loadOnce() {
    const d = await pool();
    let rows;
    try {
        [rows] = await d.query('SELECT platform, platform_user_id, login, level FROM viewer_privacy_optouts');
    } catch (err) {
        if (err?.code === 'ER_NO_SUCH_TABLE' || err?.errno === 1146) rows = [];
        else throw err;
    }
    const next = new Map();
    const names = new Map();
    for (const r of rows || []) {
        if (!LEVELS.includes(r.level)) continue;
        next.set(key(r.platform, r.platform_user_id), r.level);
        if (r.login) names.set(key(r.platform, String(r.login).toLowerCase()), r.level);
    }
    levels = next;
    byLogin = names;
    loaded = true;
    return next.size;
}

export async function reloadViewerOptOutsLocal() {
    try { return await loadOnce(); } catch (err) {
        try { (await import('../utils/logger.js')).default.warn('[ViewerOptOuts] the opt-out list did not load', { error: err?.message }); } catch { /* ignore */ }
        return null;
    }
}
registerInvalidator(INVALIDATOR, () => { reloadViewerOptOutsLocal(); });

/** Load now and keep it fresh. Safe to call twice. */
export function startViewerOptOuts() {
    if (started) return firstLoad;
    started = true;
    const tick = async () => {
        const n = await reloadViewerOptOutsLocal();
        timer = setTimeout(tick, n === null && !loaded ? RETRY_MS : RELOAD_MS);
        timer.unref?.();
        return n;
    };
    firstLoad = tick();
    return firstLoad;
}
export function stopViewerOptOuts() { if (timer) clearTimeout(timer); timer = null; started = false; firstLoad = null; }
export const ready = () => (firstLoad ? firstLoad.then(() => undefined, () => undefined) : Promise.resolve());
export const isLoaded = () => loaded;

export async function getFor(accounts) {
    const list = cleanAccounts(accounts);
    const out = {};
    if (!list.length) return out;
    const d = await pool();
    const where = list.map(() => '(platform = ? AND platform_user_id = ?)').join(' OR ');
    const [rows] = await d.query(`SELECT platform, platform_user_id, level FROM viewer_privacy_optouts WHERE ${where}`, list.flatMap((a) => [a.platform, a.id]));
    for (const r of rows || []) if (LEVELS.includes(r.level)) out[key(r.platform, r.platform_user_id)] = r.level;
    return out;
}

export async function setFor(accounts, level) {
    const list = cleanAccounts(accounts);
    if (level !== null && !LEVELS.includes(level)) throw new Error('unknown opt-out level');
    if (!list.length) return 0;
    const d = await pool();
    for (const a of list) {
        if (level === null) await d.query('DELETE FROM viewer_privacy_optouts WHERE platform = ? AND platform_user_id = ?', [a.platform, a.id]);
        else await d.query('INSERT INTO viewer_privacy_optouts (platform, platform_user_id, login, level) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE login = VALUES(login), level = VALUES(level)', [a.platform, a.id, a.login, level]);
        if (level === null) levels.delete(key(a.platform, a.id)); else levels.set(key(a.platform, a.id), level);
        if (a.login) { if (level === null) byLogin.delete(key(a.platform, a.login)); else byLogin.set(key(a.platform, a.login), level); }
    }
    publishInvalidate(INVALIDATOR, []);
    return list.length;
}

/** Tests: a fixed list (marks it loaded) and an optional fake database. */
export function setViewerOptOutsForTests(entries = {}, fakeDb = undefined, logins = {}) {
    levels = new Map(Object.entries(entries));
    byLogin = new Map(Object.entries(logins));
    loaded = true;
    if (fakeDb !== undefined) db = fakeDb;
}
export function resetViewerOptOutsForTests() { levels = new Map(); byLogin = new Map(); loaded = false; db = null; stopViewerOptOuts(); }

export default { LEVELS, PLATFORMS, ANONYMOUS, levelOf, levelOfLogin, keepsChat, tracks, anonymous, cleanAccounts, ready, isLoaded, getFor, setFor, startViewerOptOuts, stopViewerOptOuts };
