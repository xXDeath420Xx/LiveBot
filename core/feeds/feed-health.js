/*
 * Per-source feed health (feed-latency work, 2026-11-21).
 *
 * Every feed source reports each check: reportOk(key) or reportFail(key, error). A "source" is whatever can
 * break on its own: one X account's timeline, the Bluesky Jetstream socket, YouTube WebSub, the Kick
 * webhook, the TikTok resolver for one profile.
 *
 * evaluate() (pure) turns that into DOWN / RECOVERED transitions. A source is DOWN when it has failed at
 * least `minFails` times in a row AND has not been OK for `downAfterMs` (per platform). The monitor logs
 *   [FeedHealth] Source down: <label>         at error level, once per outage
 *   [FeedHealth] Source recovered: <label>    at warn level
 * and the Loki rule FeedSourceDown (ops/logging/rules/fake/log-alerts.yaml) sends the first one to
 * #server-alerts. It also keeps feed_source_health (migration 487) current once a minute, so "last seen
 * OK" for every source can be read from the database.
 *
 * Self-healing (2026-11-22): a feed module can register a healer for its sources (registerHealer, see
 * core/feeds/self-heal.js): reconnect the Jetstream socket, re-subscribe YouTube WebSub, refresh the Kick / Twitch
 * subscriptions, re-resolve a TikTok profile. When a source first goes DOWN, the monitor runs its healer (bounded
 * retries with backoff) BEFORE alerting and logs
 *   [FeedHealth] Self-heal ok: <label>       (warn)  no alert; the source gets one more down-window to report OK
 *   [FeedHealth] Self-heal failed: <label>   (warn)  then the usual "[FeedHealth] Source down" error (the alert)
 * One heal per outage: a source that is still not OK after its grace window alerts without a second heal.
 */
import logger from '../../utils/logger.js';

/** How long a source may go without a good check before it counts as down (it also needs minFails in a row). */
export const DOWN_AFTER_MS = Object.freeze({
    twitter: 25 * 60_000,    // the X cookie fallback may read an account only every 20 min while its day budget is full (x-fallback.js)
    bluesky: 10 * 60_000,
    youtube: 60 * 60_000,
    tiktok: 90 * 60_000,
    kick: 15 * 60_000,
    twitch: 15 * 60_000,
    default: 30 * 60_000,
});
export const MIN_FAILS = 3;

const sources = new Map(); // key -> state

function entry(key, meta = {}) {
    let s = sources.get(key);
    if (!s) {
        s = { key, platform: meta.platform || String(key).split(':')[0], label: meta.label || key,
            lastOk: null, lastFail: null, fails: 0, lastError: null, down: false, downSince: null, checks: 0 };
        sources.set(key, s);
    }
    if (meta.label) s.label = meta.label;
    if (meta.platform) s.platform = meta.platform;
    if (meta.downAfterMs) s.downAfterMs = meta.downAfterMs; // per-source override of DOWN_AFTER_MS
    if (meta.servedBy) s.lastSource = String(meta.servedBy).slice(0, 16); // X: fxtwitter | x-web | rss | none (migration 507)
    return s;
}

export function reportOk(key, meta = {}, now = Date.now()) {
    const s = entry(key, meta);
    s.lastOk = now; s.fails = 0; s.lastError = null; s.checks++;
    s.healTried = false; s.healGraceUntil = null;   // the outage (if any) is over: a later one may heal again
    return s;
}

export function reportFail(key, error, meta = {}, now = Date.now()) {
    const s = entry(key, meta);
    s.lastFail = now; s.fails++; s.checks++;
    s.firstFail ??= now;
    s.lastError = String(error?.message || error || 'failed').slice(0, 240);
    return s;
}

/** Forget a source (its feed was removed). */
export function dropSource(key) { sources.delete(key); }

export function snapshot() {
    return [...sources.values()].map(s => ({ ...s }));
}

/**
 * Pure: decide transitions for the given states. Mutates each state's down/downSince.
 * A source that has never been OK counts from its first failure.
 */
export function evaluate(states, now = Date.now(), { downAfter = DOWN_AFTER_MS, minFails = MIN_FAILS } = {}) {
    const out = [];
    for (const s of states) {
        if (s.healing) continue;   // its healer is running: no transition until it has answered
        const limit = s.downAfterMs ?? downAfter[s.platform] ?? downAfter.default;
        const since = s.lastOk ?? s.firstFail;
        const isDown = s.fails >= minFails && since != null && now - since >= limit && !(s.healGraceUntil && now < s.healGraceUntil);
        if (isDown && !s.down) { s.down = true; s.downSince = now; out.push({ type: 'down', source: s }); }
        else if (!isDown && s.down && s.fails === 0) { s.down = false; out.push({ type: 'recovered', source: s, downFor: now - (s.downSince || now) }); s.downSince = null; }
    }
    return out;
}

let timer = null;

/** Start the once-a-minute evaluation. `db` is for tests; the default is the shared pool. */
export function startFeedHealthMonitor({ intervalMs = 60_000, db = null } = {}) {
    if (timer) return;
    restoreDown(db).catch(err => logger.debug(`[FeedHealth] restore failed: ${err.message}`));
    timer = setInterval(() => { tick(db).catch(err => logger.debug(`[FeedHealth] tick failed: ${err.message}`)); }, intervalMs);
    timer.unref?.();
}

export function stopFeedHealthMonitor() {
    if (timer) clearInterval(timer);
    timer = null;
}

/**
 * Sources down when the process last stopped (feed_source_health.is_down = 1) start out down again. State is
 * in memory, so before this a restart forgot the outage: the "Source recovered" line never fired when the fix
 * arrived with a restart (every Kick fast-lane outage on 2026-11-21 ended that way), and a source still
 * failing after a restart alerted "down" a second time. Down rows not reported again within 6 h are dropped.
 */
export async function restoreDown(db = null, now = Date.now()) {
    const conn = db || (await import('../../utils/db.js')).default;
    let rows;
    try {
        [rows] = await conn.execute(`SELECT source_key, platform, label, last_ok_ms, last_fail_ms, consecutive_failures, last_error, down_since_ms
                                       FROM feed_source_health WHERE is_down = 1`);
    } catch (err) {
        if (err.code === 'ER_NO_SUCH_TABLE') return 0;
        throw err;
    }
    let n = 0;
    for (const r of rows) {
        const lastSeen = Math.max(Number(r.last_ok_ms) || 0, Number(r.last_fail_ms) || 0);
        if (lastSeen && now - lastSeen > 6 * 3600_000) continue;
        const known = sources.has(r.source_key);
        const s = entry(r.source_key, { platform: r.platform, label: r.label });
        if (s.down) continue;
        s.down = true;
        s.downSince = Number(r.down_since_ms) || now;
        if (!known) {
            // not reported yet in this process: carry the failure streak so a still-failing source stays down quietly
            s.lastOk = r.last_ok_ms != null ? Number(r.last_ok_ms) : null;
            s.lastFail = r.last_fail_ms != null ? Number(r.last_fail_ms) : null;
            s.fails = Number(r.consecutive_failures) || 0;
            s.firstFail = s.downSince;
            s.lastError = r.last_error || null;
        }
        n++;
    }
    return n;
}

// ---------------------------------------------------------------- self-healing
const healers = [];   // { match: (key, state) => boolean, heal: (state) => Promise<any>, name }
export const HEAL_DEFAULTS = Object.freeze({ attempts: 3, delaysMs: [5_000, 20_000], timeoutMs: 60_000 });
let healOpts = { ...HEAL_DEFAULTS };

/**
 * Register a recovery for some sources. `match` is a source key ('bluesky:jetstream'), a key prefix ending in ':'
 * ('tiktok:') or a function (key, state) => boolean. `heal(state)` resolves when the recovery worked and throws (or
 * resolves false) when it did not. The first matching healer is used. Returns a function that unregisters it.
 */
export function registerHealer(match, heal, name = String(match)) {
    const test = typeof match === 'function' ? match
        : String(match).endsWith(':') ? (key) => String(key).startsWith(match) : (key) => key === match;
    const h = { match: test, heal, name };
    healers.push(h);
    return () => { const i = healers.indexOf(h); if (i >= 0) healers.splice(i, 1); };
}

export function healerFor(key, state = null) {
    return healers.find(h => { try { return h.match(key, state); } catch { return false; } }) || null;
}

const sleep = (ms) => new Promise(r => { const t = setTimeout(r, ms); t.unref?.(); });

/** Run one healer with bounded retries and backoff. Resolves { ok, attempts, error }. Never throws. */
export async function runHeal(h, s, { attempts = healOpts.attempts, delaysMs = healOpts.delaysMs, timeoutMs = healOpts.timeoutMs } = {}) {
    let error = null;
    for (let i = 1; i <= attempts; i++) {
        try {
            let timer;
            const r = await Promise.race([
                Promise.resolve().then(() => h.heal(s)),
                new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs); timer.unref?.(); }),
            ]).finally(() => clearTimeout(timer));
            if (r !== false) return { ok: true, attempts: i, error: null };
            error = 'the recovery reported no success';
        } catch (err) { error = String(err?.message || err).slice(0, 200); }
        if (i < attempts) await sleep(delaysMs[Math.min(i - 1, delaysMs.length - 1)] ?? 0);
    }
    return { ok: false, attempts, error };
}

function logDown(s) {
    logger.error(`[FeedHealth] Source down: ${s.label}`, {
        source: s.key, platform: s.platform, fails: s.fails,
        last_ok: s.lastOk ? new Date(s.lastOk).toISOString() : 'never', error: s.lastError,
    });
}

/**
 * A source just went down and has a healer it has not tried in this outage: take the down state back, heal, and only
 * alert when healing fails. Resolves when done (tick() does not wait for it).
 */
export async function healThenAlert(s, h, opts = {}) {
    const limit = s.downAfterMs ?? DOWN_AFTER_MS[s.platform] ?? DOWN_AFTER_MS.default;
    s.down = false; s.downSince = null; s.healing = true; s.healTried = true;
    const r = await runHeal(h, s, opts);
    s.healing = false;
    const meta = { source: s.key, platform: s.platform, healer: h.name, attempts: r.attempts };
    if (r.ok) {
        s.healGraceUntil = Date.now() + limit;
        logger.warn(`[FeedHealth] Self-heal ok: ${s.label}`, meta);
        return true;
    }
    logger.warn(`[FeedHealth] Self-heal failed: ${s.label}`, { ...meta, heal_error: r.error });
    s.down = true; s.downSince = Date.now();
    logDown(s);
    return false;
}

export async function tick(db = null, now = Date.now()) {
    const list = [...sources.values()];
    for (const t of evaluate(list, now)) {
        const s = t.source;
        if (t.type === 'down') {
            const h = s.healTried ? null : healerFor(s.key, s);
            if (h) healThenAlert(s, h).catch(err => { s.healing = false; logger.debug(`[FeedHealth] heal crashed: ${err.message}`); });
            else logDown(s);
        } else {
            logger.warn(`[FeedHealth] Source recovered: ${s.label}`, { source: s.key, platform: s.platform, down_min: Math.round(t.downFor / 60_000) });
        }
    }
    await persist(list, db);
}

let lastSourceColumn = true;   // feed_source_health.last_source (migration 507); dropped from the write if missing

async function persist(list, db) {
    if (!list.length) return;
    try {
        const conn = db || (await import('../../utils/db.js')).default;
        const rows = list.slice(0, 500);
        const withSource = lastSourceColumn;
        const values = rows.map(() => (withSource ? '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)' : '(?, ?, ?, ?, ?, ?, ?, ?, ?)')).join(',');
        const args = rows.flatMap(s => [s.key.slice(0, 191), String(s.platform).slice(0, 16), String(s.label).slice(0, 191),
            s.lastOk, s.lastFail, s.fails, s.lastError, s.down ? 1 : 0, s.downSince, ...(withSource ? [s.lastSource ?? null] : [])]);
        await conn.execute(
            `INSERT INTO feed_source_health (source_key, platform, label, last_ok_ms, last_fail_ms, consecutive_failures, last_error, is_down, down_since_ms${withSource ? ', last_source' : ''})
             VALUES ${values}
             ON DUPLICATE KEY UPDATE platform = VALUES(platform), label = VALUES(label), last_ok_ms = COALESCE(VALUES(last_ok_ms), last_ok_ms),
               last_fail_ms = COALESCE(VALUES(last_fail_ms), last_fail_ms), consecutive_failures = VALUES(consecutive_failures),
               last_error = VALUES(last_error), is_down = VALUES(is_down), down_since_ms = VALUES(down_since_ms)${withSource ? ', last_source = COALESCE(VALUES(last_source), last_source)' : ''}`, args);
    } catch (err) {
        if (err.code === 'ER_BAD_FIELD_ERROR' && lastSourceColumn) { lastSourceColumn = false; return persist(list, db); }
        if (err.code !== 'ER_NO_SUCH_TABLE') logger.debug(`[FeedHealth] persist failed: ${err.message}`);
    }
}

/** For tests. */
export function _reset() { sources.clear(); stopFeedHealthMonitor(); healers.length = 0; healOpts = { ...HEAL_DEFAULTS }; lastSourceColumn = true; }
export function _setHealOptions(o) { healOpts = { ...HEAL_DEFAULTS, ...o }; }
