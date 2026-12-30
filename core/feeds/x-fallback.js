/*
 * X (Twitter) cookie fallback (2026-11-23; design: x-fallback-research.md §4, owner decision 2026-11-23).
 *
 * When FxTwitter fails for an account (utils/platforms/twitter-api.js, after its own retries), the feed may read the
 * account's timeline once through X's own web API, signed in with the session cookie (auth_token + ct0) of the
 * owner's throwaway X account. The owner pastes the cookie on /super-admin/x-feeds; nobody else ever sees it.
 * twid (the account id cookie) is pasted too: rettiwt signs in with it, and X retired the v1.1 verify_credentials /
 * settings endpoints that could look it up (both answer 404, X code 34, since at least 2026-11-23).
 *
 *   chain   cache -> FxTwitter -> this fallback -> TWITTER_RSS_MIRRORS (normally empty) -> skip with a reason
 *   client  rettiwt-api (pinned, ISC): it keeps X's GraphQL query ids, feature flags and the x-client-transaction-id
 *           header current, so a change on X's side is an `npm update`, not a patch of ours
 *   budget  at most one fetch per account every 3 minutes, 20 requests per 15 minutes and 600 per day in total, across
 *           every process (x_fallback_calls, migration 507), each request after a random 0.4-2.5 s pause; one request
 *           at a time per process
 *   share   (2026-12-11) the 3 minutes per account stretch when the day budget cannot cover every account: each account
 *           gets a max-min fair share of 90% of perDay, so its fetches are spaced evenly (fairSpacingMs). Before this,
 *           with FxTwitter's timeline down for everyone, 3 feeds polled every 5 minutes asked ~900 a day, the 600 cap
 *           filled, and whichever account asked when a slot freed won: the others went 20+ minutes unread and
 *           FeedHealth reported them down ("FxTwitter 404; fallback_rate_budget") over and over
 *   429    no request until X's reset time (x-rate-limit-reset, else 15 minutes); also when a response says only
 *           one request is left in the window
 *   auth    401 / 403 / X's "could not authenticate", "bad token", "csrf", "account locked" or "suspended" codes: the
 *           session is stopped (status needs_new_cookie, "X session expired: paste a new cookie") and nothing is sent
 *           to X again, not even by Test now, until a new cookie is saved. The owner's log says so once (core/owner-log.js)
 *   off     the switch (x_fallback_session.enabled) is off until the owner turns it on; never on staging (CF_STAGING=1)
 *
 * The cookie is sealed with utils/secret-field.js (AES-256-GCM, BOT_ENCRYPTION_KEY). It is opened only here, right
 * before a request, and is never logged, returned by an API, or put in an error: errors from X are reduced to a
 * class (ERR below) before anything else sees them, because an axios error carries the request headers.
 */
import { createRequire } from 'node:module';
import { Mutex } from 'async-mutex';
import logger from '../../utils/logger.js';
import { sealSecret, openSecret } from '../../utils/secret-field.js';
import { ownerLog } from '../owner-log.js';

export const LIMITS = Object.freeze({
    perAccountMs: 3 * 60_000,
    windowMs: 15 * 60_000,
    perWindow: 20,
    dayMs: 24 * 3600_000,
    perDay: 600,
    fairShare: 0.9,          // spacing is planned against 90% of perDay, so the hard cap keeps headroom
    rateWindowMs: 2 * 3600_000,   // an account's current rate = its requests in the last 2 hours, x12 for a day
    activeAskMs: 10 * 60_000,     // an account that asked this recently is still polling (it competes for scarce slots)
    jitterMinMs: 400,
    jitterMaxMs: 2500,
    rateLimitDefaultMs: 15 * 60_000,
    timeoutMs: 15_000,
});

export const STATUS = Object.freeze({
    NOT_CONFIGURED: 'not_configured', UNTESTED: 'untested', OK: 'ok', RATE_LIMITED: 'rate_limited', NEEDS_NEW_COOKIE: 'needs_new_cookie',
});

/** Why the fallback did not serve. These classes are all the dashboard and feed health ever see of an error. */
export const ERR = Object.freeze({
    NOT_CONFIGURED: 'fallback_not_configured',
    DISABLED: 'fallback_disabled',
    STAGING: 'fallback_staging',
    SESSION: 'fallback_session_invalid',
    LOCKED: 'fallback_account_locked',
    UNREADABLE: 'fallback_cookie_unreadable',
    RATE_LIMITED: 'fallback_rate_limited',
    BUDGET: 'fallback_rate_budget',
    COOLDOWN: 'fallback_cooldown',
    NOT_FOUND: 'fallback_user_not_found',
    NEEDS_TWID: 'fallback_needs_twid',
    ENDPOINT_GONE: 'fallback_x_endpoint_gone',
    UPSTREAM: 'fallback_upstream_error',
});
const STOPS_SESSION = new Set([ERR.SESSION, ERR.LOCKED, ERR.UNREADABLE]);
const WHY_STOPPED = Object.freeze({
    [ERR.SESSION]: 'X does not accept the saved sign-in of the spare X account any more.',
    [ERR.LOCKED]: 'X has locked or suspended the spare X account.',
    [ERR.UNREADABLE]: 'The saved sign-in of the spare X account cannot be read.',
});
/** What the owner's log says then. The session is stopped once, so it is said once; only the owner can sign in again. */
export const stoppedEntry = (cls) => ({
    title: 'X refused the spare account',
    description: `${WHY_STOPPED[cls]} Until a new sign-in is saved, posts from X are read only the free way, which fails most of the time: they come late or not at all, in every server with an X feed.`,
    fields: [['Where', 'Super admin, X feeds (/super-admin/x-feeds)', false]],
    footer: 'core/feeds/x-fallback.js',
});

/** An X failure reduced to its class. The message is the class: nothing from the request or X's answer. */
export class XFallbackError extends Error {
    constructor(cls, { status = null, codes = [], resetMs = null, where = null } = {}) {
        super(cls);
        this.name = 'XFallbackError';
        this.cls = cls;
        this.status = status;
        this.codes = codes;
        this.resetMs = resetMs;
        this.where = where;   // which X request failed: homepage (transaction id) | graphql | other (never a URL with values)
    }
}

/** Pure: which kind of X request a URL is, for diagnostics; never returns the URL itself. */
export function requestKind(url) {
    const u = String(url || '');
    if (!u) return null;
    if (/x\.com\/(i\/jf|x\/migrate)|^https?:\/\/(www\.)?x\.com\/?$/.test(u)) return 'homepage';
    if (/\/graphql\//.test(u)) return 'graphql';
    if (/\/1\.1\//.test(u)) return 'v1.1';
    return 'other';
}

// X's error codes (developer.x.com "error codes"): 64 your account is suspended, 326 account temporarily locked,
// 32 could not authenticate, 89 invalid or expired token, 99 / 215 bad authentication data, 220 / 239 credentials
// not allowed / bad guest token, 353 the csrf cookie and header do not match; 88 rate limit; 50 / 63 the TARGET
// account does not exist / is suspended; 34 "Sorry, that page does not exist": the ENDPOINT is gone (X retired it, or
// rotated a GraphQL query id): rettiwt-api needs an update (2026-11-23: v1.1 verify_credentials and settings.json
// both answer 404 / 34).
const LOCK_CODES = new Set([64, 326]);
const AUTH_CODES = new Set([32, 89, 99, 215, 220, 239, 353]);
const GONE_CODES = new Set([50, 63]);

/** Pure: the class of an X answer. A 403 that X does not explain is treated as an auth failure (stop, ask). */
export function classifyX(status, codes = []) {
    if (status === 429 || codes.includes(88)) return ERR.RATE_LIMITED;
    if (codes.some(c => LOCK_CODES.has(c))) return ERR.LOCKED;
    if (status === 401 || status === 403 || codes.some(c => AUTH_CODES.has(c))) return ERR.SESSION;
    if (codes.includes(34)) return ERR.ENDPOINT_GONE;
    if (codes.some(c => GONE_CODES.has(c))) return ERR.NOT_FOUND;
    return ERR.UPSTREAM;
}

/**
 * Pure: the twid cookie as DevTools shows it ("u%3D123", "u=123", quoted, or just the digits) -> 'u%3D123', else null.
 * rettiwt-api signs in with it, and X no longer offers a way to look it up (verify_credentials is gone).
 */
export function parseTwid(v) {
    const s = String(v ?? '').trim().replace(/^twid\s*=\s*/i, '').replace(/;+\s*$/, '').replace(/^["']|["']$/g, '');
    const m = s.match(/^(?:u(?:%3D|=))?(\d{1,25})$/i);
    return m ? `u%3D${m[1]}` : null;
}

function headerOf(headers, name) {
    if (!headers) return undefined;
    if (typeof headers.get === 'function') return headers.get(name);
    return headers[name] ?? headers[name.toLowerCase()];
}

/** Any thrown value -> XFallbackError, keeping only the status, X's numeric codes and the rate-limit reset. */
export function toXError(err) {
    if (err instanceof XFallbackError) return err;
    const res = err?.response;
    const status = Number(res?.status ?? (typeof err?.status === 'number' ? err.status : 0)) || null;
    const raw = res?.data?.errors ?? err?.details ?? [];
    const codes = (Array.isArray(raw) ? raw : []).map(e => Number(e?.code)).filter(Number.isFinite);
    const reset = Number(headerOf(res?.headers, 'x-rate-limit-reset'));
    return new XFallbackError(classifyX(status, codes), { status, codes, resetMs: reset > 0 ? reset * 1000 : null, where: requestKind(err?.config?.url) });
}

/**
 * Pure: how far apart `handle`'s fetches must be, given the recent requests ({ handle, at }).
 * Max-min fair share ("water-filling") of fairShare x perDay over each other account's CURRENT rate (its requests in
 * the last rateWindowMs, as a daily rate): accounts that ask less than an even share (a slow watcher, a one-off
 * lookup) keep what they ask, and the rest is split evenly among the busy accounts, `handle` always among them.
 * The current rate, not the day's count: right after FxTwitter breaks the day holds little, and day counts would let
 * every account poll flat out until the day cap filled (the failure this replaces). Never less than perAccountMs.
 * One request per fetch is assumed (the user lookup is cached).
 *
 * Demand is the larger of an account's requests and its ASKS ({ handle, at }: every feed read that reached the
 * fallback, refused or not). Requests alone undercount a starved account: one the day cap keeps refusing sends
 * nothing, looks light, and the account that already wins the freed slots gets an ever larger share (live
 * 2026-12-11 11:3x-11:5x: @pine_quill read every ~5 min while @mapletide18 went 70+ minutes unread).
 */
export function fairSpacingMs(calls, handle, now, limits = LIMITS, asks = []) {
    const windowMs = limits.rateWindowMs ?? 2 * 3600_000;
    // daily rate of each OTHER account over `spanMs`
    const rates = (list, spanMs) => {
        const m = new Map();
        for (const c of list) if (c.handle !== handle && now - c.at < windowMs) m.set(c.handle, (m.get(c.handle) || 0) + 1);
        for (const [h, n] of m) m.set(h, n * limits.dayMs / spanMs);
        return m;
    };
    const used = rates(calls, windowMs);   // the request log is shared and kept: it always covers the whole window
    // asks are kept in memory from the process start: right after a restart they cover minutes, not 2 hours, so
    // they are rated over the span actually seen (at least 10 minutes), or a starved account would look idle for an hour
    const recent = asks.filter(a => now - a.at < windowMs);
    if (recent.length) {
        const seenMs = Math.min(windowMs, Math.max(10 * 60_000, now - Math.min(...recent.map(a => a.at))));
        for (const [h, r] of rates(recent, seenMs)) used.set(h, Math.max(r, used.get(h) || 0));
    }
    let left = limits.perDay * (limits.fairShare ?? 1);
    let sharers = used.size + 1;
    for (const n of [...used.values()].sort((a, b) => a - b)) {
        if (n > left / sharers) break;   // this one and every busier one take an even share of what is left
        left -= n; sharers--;
    }
    const perDay = left / sharers;
    return Math.max(limits.perAccountMs, perDay > 0 ? Math.ceil(limits.dayMs / perDay) : limits.dayMs);
}

/**
 * Pure: may `handle` be fetched now, given the requests of the last day ({ handle, at })? `cost` requests are needed.
 * `asks` are the recent feed reads that reached the fallback, served or not (see fairSpacingMs).
 */
export function checkBudget(calls, handle, now, limits = LIMITS, cost = 1, asks = []) {
    const spacing = fairSpacingMs(calls, handle, now, limits, asks);
    const mine = calls.filter(c => c.handle === handle && now - c.at < spacing);
    if (mine.length) return { ok: false, reason: ERR.COOLDOWN, retryAt: Math.max(...mine.map(c => c.at)) + spacing };
    const win = calls.filter(c => now - c.at < limits.windowMs).map(c => c.at).sort((a, b) => a - b);
    if (win.length + cost > limits.perWindow) return { ok: false, reason: ERR.BUDGET, retryAt: win[Math.max(0, win.length + cost - limits.perWindow - 1)] + limits.windowMs };
    const day = calls.filter(c => now - c.at < limits.dayMs).map(c => c.at).sort((a, b) => a - b);
    if (day.length + cost > limits.perDay) return { ok: false, reason: ERR.BUDGET, retryAt: day[Math.max(0, day.length + cost - limits.perDay - 1)] + limits.dayMs };

    // Scarce slots go to whoever has waited longest. When fewer requests are left than accounts that are asking right
    // now and have waited longer than `handle`, they take them first; otherwise the account the cron happens to ask
    // first wins every freed slot (live 2026-12-11: @hazelwren, asked last, was read half as often as the others).
    const free = Math.min(limits.perDay - day.length, limits.perWindow - win.length) - cost + 1;
    const activeMs = limits.activeAskMs ?? 10 * 60_000;
    const lastServed = (h) => calls.reduce((m, c) => (c.handle === h && c.at > m ? c.at : m), -Infinity);
    const mineLast = lastServed(handle);
    const waitingLonger = new Set();
    for (const a of asks) {
        if (a.handle === handle || waitingLonger.has(a.handle) || now - a.at >= activeMs) continue;
        const theirs = lastServed(a.handle);
        if (theirs < mineLast && now - theirs >= limits.perAccountMs) waitingLonger.add(a.handle);
    }
    if (waitingLonger.size >= free) return { ok: false, reason: ERR.BUDGET, retryAt: now + 60_000 };
    return { ok: true };
}

/**
 * Pure: "auth_token=abc;" / quoted / padded pastes -> the bare values, validated. Never echoes a value in `error`.
 * twid is optional here (it can be added on its own later); `twid` in the result is null when it was not given.
 */
export function parseCookieInput({ authToken, ct0, twid } = {}) {
    const clean = (v, name) => String(v ?? '').trim().replace(/^["']|["']$/g, '').replace(new RegExp(`^${name}\\s*=\\s*`, 'i'), '').replace(/;+\s*$/, '').trim();
    const a = clean(authToken, 'auth_token');
    const c = clean(ct0, 'ct0');
    const tRaw = String(twid ?? '').trim();
    const t = tRaw ? parseTwid(tRaw) : null;
    if (tRaw && !t) return { ok: false, error: 'twid does not look right: copy only the Value column of the twid cookie (it looks like u%3D followed by digits).' };
    if (!/^[A-Za-z0-9]{20,128}$/.test(a)) return { ok: false, error: 'auth_token does not look right: copy only the Value column of the auth_token cookie.' };
    if (!/^[A-Za-z0-9]{16,512}$/.test(c)) return { ok: false, error: 'ct0 does not look right: copy only the Value column of the ct0 cookie.' };
    return { ok: true, authToken: a, ct0: c, twid: t };
}

// ---------------------------------------------------------------- tweet shape (same as fxStatusToTweet's)
const decodeEntities = (s) => String(s || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

/** X's text with t.co links expanded and the trailing media link dropped, as FxTwitter's `text` has them. */
function expandText(t) {
    let text = t.fullText || '';
    const raw = t.raw || {};
    const ents = [...(raw.legacy?.entities?.urls || []), ...(raw.note_tweet?.note_tweet_results?.result?.entity_set?.urls || [])];
    for (const u of ents) if (u?.url && u?.expanded_url) text = text.split(u.url).join(u.expanded_url);
    for (const m of raw.legacy?.entities?.media || []) if (m?.url) text = text.split(m.url).join('');
    return decodeEntities(text).trim();
}

/**
 * A rettiwt Tweet -> the tweet shape the callers use (fxStatusToTweet's). A repost keeps the original author and id,
 * marked is_retweet, as FxTwitter's reposted_by does.
 */
export function xTweetToTweet(t, username) {
    const orig = t.retweetedTweet || t;
    const by = orig.tweetBy || {};
    const screenName = by.userName || username;
    const media = (orig.media || []).map(m => (String(m.type).toUpperCase() === 'PHOTO'
        ? { type: 'photo', url: m.url }
        : { type: 'video', url: m.url, thumbnail: m.thumbnailUrl || null })).filter(m => m.url);
    return {
        id: String(orig.id),
        text: expandText(orig),
        author: { username: screenName, name: by.fullName || screenName, avatar: by.profileImage || null },
        created_at: new Date(orig.createdAt || Date.now()).toISOString(),
        url: orig.url || `https://x.com/${screenName}/status/${orig.id}`,
        media,
        is_retweet: !!t.retweetedTweet,
        is_reply: !!orig.replyTo,
        metrics: { likes: orig.likeCount || 0, retweets: orig.retweetCount || 0, replies: orig.replyCount || 0 },
        source: 'x-web',
    };
}

/** Pure: the pinned tweet's id in a raw UserTweets answer (X lists it first, before the timeline itself). */
export function pinnedIdFrom(data) {
    const ins = data?.data?.user?.result?.timeline?.timeline?.instructions
        || data?.data?.user?.result?.timeline_v2?.timeline?.instructions || [];
    for (const i of ins) {
        if (i?.type !== 'TimelinePinEntry') continue;
        const r = i.entry?.content?.itemContent?.tweet_results?.result;
        const id = r?.rest_id || r?.tweet?.rest_id;
        if (id) return String(id);
    }
    return null;
}

/** Drop the pinned tweet where X puts it (its first appearance); a pinned tweet that is also new stays in place. */
export function withoutPinned(list, pinnedId) {
    if (!pinnedId) return list;
    const i = list.findIndex(t => String(t.id) === pinnedId);
    return i < 0 ? list : [...list.slice(0, i), ...list.slice(i + 1)];
}

// ---------------------------------------------------------------- the X client (rettiwt-api)
const require = createRequire(import.meta.url);
let rettiwtModule = null;
function rettiwt() { rettiwtModule ||= require('rettiwt-api'); return rettiwtModule; }

/** The default client: rettiwt-api in user mode, no retries, every failure reduced by toXError. */
export async function rettiwtClient({ authToken, ct0, twid }, { timeoutMs = LIMITS.timeoutMs } = {}) {
    const { Rettiwt } = rettiwt();
    let lastPinned = null;
    let lastRate = null;
    const apiKey = Buffer.from(`auth_token=${authToken};ct0=${ct0};twid=${twid};`, 'utf8').toString('base64');
    const api = new Rettiwt({
        apiKey, timeout: timeoutMs, maxRetries: 0, logging: false,
        errorHandler: { handle(err) { throw toXError(err); } },
        responseMiddleware(res) {
            const remaining = Number(headerOf(res?.headers, 'x-rate-limit-remaining'));
            const reset = Number(headerOf(res?.headers, 'x-rate-limit-reset'));
            lastRate = Number.isFinite(remaining) && reset > 0 ? { remaining, resetMs: reset * 1000 } : null;
            lastPinned = pinnedIdFrom(res?.data);
        },
    });
    const call = async (fn) => { try { return await fn(); } catch (err) { throw toXError(err); } };
    return {
        async userId(handle) {
            const u = await call(() => api.user.details(handle));
            return u?.id ? String(u.id) : null;
        },
        async timeline(id, count) {
            lastPinned = null; lastRate = null;
            const page = await call(() => api.user.timeline(id, count));
            return { tweets: page?.list || [], pinnedId: lastPinned, rate: lastRate };
        },
        rate: () => lastRate,
    };
}

// ---------------------------------------------------------------- storage
const SESSION_COLUMNS = new Set(['enabled', 'cookie_sealed', 'saved_at', 'status', 'last_ok_at', 'last_error', 'last_error_at',
    'rate_limited_until', 'last_test_result', 'last_test_at']);

/** x_fallback_session + x_fallback_calls (migration 507). `db` defaults to the shared pool, loaded lazily. */
export function dbStore(db = null) {
    const conn = async () => db || (await import('../../utils/db.js')).default;
    return {
        async load() {
            const [rows] = await (await conn()).execute('SELECT * FROM x_fallback_session WHERE id = 1');
            return rows[0] || null;
        },
        async patch(fields) {
            const keys = Object.keys(fields).filter(k => SESSION_COLUMNS.has(k));
            if (!keys.length) return;
            const c = await conn();
            await c.execute('INSERT IGNORE INTO x_fallback_session (id) VALUES (1)');
            await c.execute(`UPDATE x_fallback_session SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = 1`, keys.map(k => fields[k] ?? null));
        },
        async calls(sinceMs) {
            const [rows] = await (await conn()).execute('SELECT handle, called_ms FROM x_fallback_calls WHERE called_ms >= ? ORDER BY called_ms', [sinceMs]);
            return rows.map(r => ({ handle: r.handle, at: Number(r.called_ms) }));
        },
        async addCall(handle, at, outcome = 'pending') {
            const [r] = await (await conn()).execute('INSERT INTO x_fallback_calls (handle, called_ms, outcome) VALUES (?, ?, ?)', [String(handle).slice(0, 32), at, outcome]);
            return r?.insertId ?? null;
        },
        async setOutcome(id, outcome) {
            if (id == null) return;
            await (await conn()).execute('UPDATE x_fallback_calls SET outcome = ? WHERE id = ?', [String(outcome).slice(0, 40), id]);
        },
    };
}

// ---------------------------------------------------------------- state
const SESSION_TTL_MS = 10_000;
const defaults = {
    store: null,
    clientFactory: rettiwtClient,
    now: () => Date.now(),
    wait: (ms) => new Promise(r => { const t = setTimeout(r, ms); t.unref?.(); }),
    rand: Math.random,
    env: process.env,
    limits: LIMITS,
    log: logger,
    tellOwner: (cls) => ownerLog('system.xSessionStopped', () => stoppedEntry(cls)),
};
let deps = { ...defaults };
let sessionCache = null;    // { at, row }
let clientCache = null;     // { key: cookie_sealed, client }
const userIds = new Map();  // handle -> X user id (ids never change)
const lock = new Mutex();
// feed reads that reached the fallback's budget check, served or refused (fairSpacingMs). In memory: the X feeds
// are read by one process (core/twitter-feed.js in the main bot), and the shared request log still caps the rest.
let asks = [];

function recordAsk(handle, now) {
    const windowMs = deps.limits.rateWindowMs ?? 2 * 3600_000;
    asks = asks.filter(a => now - a.at < windowMs);
    asks.push({ handle, at: now });
    return asks;
}

function store() { return deps.store || (deps.store = dbStore()); }
function invalidate() { sessionCache = null; }

/** Tests: replace dependencies ({ store, clientFactory, now, wait, rand, env, limits, log, tellOwner }). */
export function _configureForTests(next = {}) { deps = { ...defaults, ...next }; sessionCache = null; clientCache = null; userIds.clear(); asks = []; }

async function session(fresh = false) {
    const now = deps.now();
    if (!fresh && sessionCache && now - sessionCache.at < SESSION_TTL_MS) return sessionCache.row;
    let row = null;
    try { row = await store().load(); } catch (err) {
        if (err?.code !== 'ER_NO_SUCH_TABLE') deps.log.debug(`[XFallback] session read failed: ${err?.code || 'error'}`);
        row = null;
    }
    sessionCache = { at: now, row };
    return row;
}

async function patch(fields) {
    try { await store().patch(fields); } catch (err) { deps.log.debug(`[XFallback] session write failed: ${err?.code || 'error'}`); }
    invalidate();
}

const fail = (reason, extra = {}) => ({ ok: false, tweets: [], reason, ...extra });

/** Stop / pause / note after an X failure. Returns the failure result. */
async function onXFailure(e, handle, step = null) {
    const now = deps.now();
    const at = new Date(now);
    if (STOPS_SESSION.has(e.cls)) {
        clientCache = null;
        await patch({ status: STATUS.NEEDS_NEW_COOKIE, last_error: e.cls, last_error_at: at });
        deps.log.warn(`[XFallback] X session stopped (${e.cls}): paste a new cookie on /super-admin/x-feeds. Nothing is sent to X until then.`);
        void deps.tellOwner(e.cls);
    } else if (e.cls === ERR.RATE_LIMITED) {
        const until = e.resetMs && e.resetMs > now ? e.resetMs : now + deps.limits.rateLimitDefaultMs;
        await patch({ status: STATUS.RATE_LIMITED, rate_limited_until: until, last_error: e.cls, last_error_at: at });
        deps.log.warn(`[XFallback] X rate limit: no fallback requests until ${new Date(until).toISOString()}`);
    } else if (e.cls === ERR.NOT_FOUND) {
        userIds.delete(handle);
    } else if (e.cls === ERR.NEEDS_TWID) {
        await patch({ last_error: e.cls, last_error_at: at });   // nothing was sent: the owner has to paste the twid cookie
    } else {
        await patch({ last_error: e.cls, last_error_at: at });
        // sanitized diagnostics only: the step, the kind of request, the HTTP status and X's numeric codes
        deps.log.warn(`[XFallback] @${handle}: ${e.cls} at ${step || 'setup'}${e.where ? ` (${e.where} request)` : ''}${e.status ? `, HTTP ${e.status}` : ''}${e.codes?.length ? `, X codes ${e.codes.join(',')}` : ''}`);
    }
    return fail(e.cls);
}

/**
 * The saved cookie, opened. A value no key opens (or a broken one) stops the session like an expired cookie. A cookie
 * saved without twid (before 2026-11-23 it was looked up from verify_credentials, which X has retired) cannot sign in:
 * fallback_needs_twid, and nothing is sent.
 */
async function openCookie(row) {
    let parsed;
    try {
        parsed = JSON.parse(await openSecret(row.cookie_sealed));
        if (!parsed?.a || !parsed?.c) throw new Error('incomplete');
    } catch { throw new XFallbackError(ERR.UNREADABLE); }
    const twid = parseTwid(parsed.t);
    if (!twid) throw new XFallbackError(ERR.NEEDS_TWID);
    return { authToken: parsed.a, ct0: parsed.c, twid };
}

/**
 * One fallback read of `handle`'s timeline. Resolves { ok: true, tweets } or { ok: false, tweets: [], reason, retryAt? }.
 * Never throws. `purpose` 'test' (the dashboard's Test now) works while the switch is off.
 */
export async function fetchViaXFallback(handle, count = 20, { purpose = 'feed' } = {}) {
    const h = String(handle || '').replace(/^@/, '').toLowerCase();
    if (!/^[a-z0-9_]{1,15}$/.test(h)) return fail(ERR.NOT_FOUND);
    if (deps.env.CF_STAGING === '1') return fail(ERR.STAGING);

    const pre = await session();
    if (!pre?.cookie_sealed) return fail(ERR.NOT_CONFIGURED);
    if (purpose !== 'test' && !Number(pre.enabled)) return fail(ERR.DISABLED);
    if (pre.status === STATUS.NEEDS_NEW_COOKIE) return fail(pre.last_error || ERR.SESSION);
    if (Number(pre.rate_limited_until) > deps.now()) return fail(ERR.RATE_LIMITED, { retryAt: Number(pre.rate_limited_until) });

    return lock.runExclusive(async () => {
        // again inside the lock, from the database: another request (or process) may just have stopped the session
        const row = await session(true);
        if (!row?.cookie_sealed) return fail(ERR.NOT_CONFIGURED);
        if (purpose !== 'test' && !Number(row.enabled)) return fail(ERR.DISABLED);
        if (row.status === STATUS.NEEDS_NEW_COOKIE) return fail(row.last_error || ERR.SESSION);
        const now = deps.now();
        if (Number(row.rate_limited_until) > now) return fail(ERR.RATE_LIMITED, { retryAt: Number(row.rate_limited_until) });

        let client = clientCache?.key === row.cookie_sealed ? clientCache.client : null;
        let creds = null;
        if (!client) {
            try { creds = await openCookie(row); } catch (err) { return onXFailure(toXError(err), h, 'cookie'); }
        }
        const cost = 1 + (userIds.has(h) ? 0 : 1);
        let calls;
        try { calls = await store().calls(now - deps.limits.dayMs); } catch { return fail(ERR.NOT_CONFIGURED); }
        const budget = checkBudget(calls, h, now, deps.limits, cost, purpose === 'test' ? asks : recordAsk(h, now));
        if (!budget.ok) return fail(budget.reason, { retryAt: budget.retryAt });

        let step = 'setup';
        const send = async (name, fn) => {
            step = name;
            const { jitterMinMs: lo, jitterMaxMs: hi } = deps.limits;
            await deps.wait(Math.round(lo + deps.rand() * (hi - lo)));
            const id = await store().addCall(h, deps.now()).catch(() => null);
            try {
                const out = await fn();
                await store().setOutcome(id, 'ok').catch(() => {});
                return out;
            } catch (err) {
                const e = toXError(err);
                // outcome: class@step, e.g. fallback_upstream_error@timeline (x_fallback_calls.outcome, 40 chars)
                await store().setOutcome(id, `${e.cls}@${name}`.slice(0, 40)).catch(() => {});
                throw e;
            }
        };

        try {
            if (!client) {
                step = 'client';
                client = await deps.clientFactory(creds);
                clientCache = { key: row.cookie_sealed, client };
            }
            let uid = userIds.get(h);
            if (!uid) {
                uid = await send('user lookup', () => client.userId(h));
                if (!uid) return await onXFailure(new XFallbackError(ERR.NOT_FOUND), h);
                userIds.set(h, uid);
            }
            const page = await send('timeline', () => client.timeline(uid, Math.max(5, Math.min(Number(count) || 20, 40))));
            const tweets = withoutPinned((page.tweets || []).map(t => xTweetToTweet(t, h)), page.pinnedId).slice(0, Math.max(1, Number(count) || 20));
            const fields = { status: STATUS.OK, last_ok_at: new Date(deps.now()) };
            if (page.rate && page.rate.remaining <= 1 && page.rate.resetMs > deps.now()) fields.rate_limited_until = page.rate.resetMs;
            else if (row.rate_limited_until) fields.rate_limited_until = null;
            await patch(fields);
            deps.log.info(`[XFallback] served @${h}: ${tweets.length} posts${purpose === 'test' ? ' (Test now)' : ' (FxTwitter failed)'}`);
            return { ok: true, tweets };
        } catch (err) {
            return onXFailure(toXError(err), h, step);
        }
    });
}

/**
 * Dashboard "Test now": one fallback read of a tracked account (the first that is not cooling down). Records the
 * result class on the session. Resolves { ok, result, handle }: never a message from X.
 */
export async function testXFallback(handles = []) {
    const list = [...new Set(handles.map(x => String(x || '').replace(/^@/, '').toLowerCase()).filter(x => /^[a-z0-9_]{1,15}$/.test(x)))];
    if (!list.length) return { ok: false, result: 'no_tracked_account', handle: null };
    let last = null;
    for (const h of list) {
        const r = await fetchViaXFallback(h, 1, { purpose: 'test' });
        last = { ok: r.ok, result: r.ok ? 'ok' : r.reason, handle: h, posts: r.tweets.length };
        if (r.ok || (r.reason !== ERR.COOLDOWN && r.reason !== ERR.NOT_FOUND)) break;
    }
    await patch({ last_test_result: last.result, last_test_at: new Date(deps.now()) });
    return last;
}

/**
 * Save a pasted cookie (sealed): auth_token + ct0 + twid. Resets the session to "untested"; the switch is left as it
 * was. Only twid given (auth_token and ct0 left empty) adds it to the cookie already saved.
 */
export async function saveCookie(input = {}) {
    const blank = (v) => !String(v ?? '').trim();
    let value;
    if (blank(input.authToken) && blank(input.ct0) && !blank(input.twid)) {
        const t = parseTwid(input.twid);
        if (!t) return { ok: false, error: 'twid does not look right: copy only the Value column of the twid cookie (it looks like u%3D followed by digits).' };
        const row = await session(true);
        if (!row?.cookie_sealed) return { ok: false, error: 'Paste auth_token and ct0 too: no cookie is saved yet.' };
        let old;
        try { old = JSON.parse(await openSecret(row.cookie_sealed)); } catch { old = null; }
        if (!old?.a || !old?.c) return { ok: false, error: 'The saved cookie could not be read: paste all three values.' };
        value = { a: old.a, c: old.c, t };
    } else {
        const p = parseCookieInput(input);
        if (!p.ok) return p;
        if (!p.twid) return { ok: false, error: 'Paste twid too: X no longer lets us look it up from auth_token and ct0.' };
        value = { a: p.authToken, c: p.ct0, t: p.twid };
    }
    const sealed = await sealSecret(JSON.stringify(value));
    const savedAt = new Date(deps.now());
    await store().patch({ cookie_sealed: sealed, saved_at: savedAt, status: STATUS.UNTESTED, last_error: null, last_error_at: null,
        rate_limited_until: null, last_test_result: null, last_test_at: null });
    invalidate(); clientCache = null; userIds.clear();
    deps.log.info('[XFallback] a new X session cookie was saved (value not logged)');
    return { ok: true, savedAt: savedAt.toISOString() };
}

/** Forget the cookie and switch the fallback off. */
export async function clearCookie() {
    await store().patch({ cookie_sealed: null, saved_at: null, enabled: 0, status: STATUS.NOT_CONFIGURED, last_error: null,
        last_error_at: null, rate_limited_until: null, last_test_result: null, last_test_at: null });
    invalidate(); clientCache = null; userIds.clear();
    deps.log.info('[XFallback] the X session cookie was removed');
    return { ok: true };
}

export async function setEnabled(on) {
    await store().patch({ enabled: on ? 1 : 0 });
    invalidate();
    deps.log.info(`[XFallback] fallback switched ${on ? 'on' : 'off'}`);
    return { ok: true, enabled: !!on };
}

const iso = (v) => (v ? new Date(v).toISOString() : null);

/** What the dashboard may show: no cookie, not even masked. */
export async function publicStatus() {
    const row = await session(true);
    const now = deps.now();
    let calls = [];
    try { calls = await store().calls(now - deps.limits.dayMs); } catch { calls = []; }
    const until = Number(row?.rate_limited_until) || null;
    return {
        configured: !!row?.cookie_sealed,
        enabled: !!Number(row?.enabled),
        status: row?.cookie_sealed ? (row.status || STATUS.UNTESTED) : STATUS.NOT_CONFIGURED,
        savedAt: iso(row?.saved_at),
        lastOkAt: iso(row?.last_ok_at),
        lastError: row?.last_error || null,
        lastErrorAt: iso(row?.last_error_at),
        pausedUntil: until && until > now ? new Date(until).toISOString() : null,
        lastTestResult: row?.last_test_result || null,
        lastTestAt: iso(row?.last_test_at),
        staging: deps.env.CF_STAGING === '1',
        budget: {
            last15m: calls.filter(c => now - c.at < deps.limits.windowMs).length,
            last24h: calls.length,
            perWindow: deps.limits.perWindow, perDay: deps.limits.perDay, perAccountMin: Math.round(deps.limits.perAccountMs / 60_000),
        },
    };
}

export default { fetchViaXFallback, testXFallback, saveCookie, clearCookie, setEnabled, publicStatus, ERR, STATUS, LIMITS };
