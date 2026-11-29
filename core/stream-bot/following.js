/*
 * Following list and follow-back check (competitor gaps #73 and #74, un-dropped 2026-11-23), and the follower list (gap #71,
 * Wave H): everyone who follows the streamer, with the follow date and how long they have followed. Read live from Twitch with
 * the streamer's own Stream bot grant; nothing is stored.
 *
 * Privacy promise (privacy page, 2026-11-23): the channels a streamer follows are read only while the following list or the
 * follow-back check is in use, are shown only to that streamer and are never stored. So this module:
 *   - reads Helix live: GET /channels/followed?user_id=<me> (user:read:follows) and GET /channels/followers?broadcaster_id=<me>
 *     (moderator:read:followers), 100 a page, plus GET /streams?user_id=… (no scope, 100 ids a call) for the live badge;
 *   - keeps a result only in this process's memory, per Stream bot profile, for at most CACHE_MS (3 minutes), so moving between
 *     tabs or exporting a CSV does not page Twitch again; nothing goes to the database, Redis, a file or a log;
 *   - logs only HTTP status codes and counts of pages, never a channel name, id or list.
 *
 *   createFollowing({ auth, fetchImpl?, clientId?, sleep?, now?, logger?, cacheMs?, maxFollowedPages?, maxFollowerPages?,
 *                     reserve?, deadlineMs?, verifyLimit? })
 *     .load(profileId, { refresh? })  → { me, fetchedAt, following, followBack }   (throws GrantError for the following list)
 *     .forget(profileId)              drop the cached result now
 *     .cacheSize()                    entries held (tests)
 *   compareFollows(followers, following) → { followYouOnly, youFollowOnly, mutual }   (pure; the follow-back sets)
 *   followersList(followers)             every follower once, newest first (pure; gap #71, the "Followers" tab and CSV)
 *   followedFor(iso, now)                '2 years 3 months' | '5 days' | 'today' (pure; the CSV's "Followed for")
 *   toCsv(rows, kind, { now })           the CSV export, built on the fly (pure; cells that start a formula are defused)
 *
 * Rate limits: Twitch gives a user token a bucket (Ratelimit-Limit / -Remaining / -Reset headers). When Remaining is down to
 * `reserve` the next page waits until Reset; a 429 waits for Reset and tries again (3 times); a 401 refreshes the token once.
 * One load per profile runs at a time (a second caller shares it), and a load stops at `deadlineMs` and says the list is partial.
 *
 * Tested in tests/studio-web-following.test.js (fake fetch, fake auth; no database, no network).
 */
import { GrantError } from './twitch-auth.js';

export const FOLLOWS_SCOPE = 'user:read:follows';
export const FOLLOWERS_SCOPE = 'moderator:read:followers';
export const CACHE_MS = 3 * 60_000;
const HELIX = 'https://api.twitch.tv/helix';
const MAX_CACHE_ENTRIES = 200;

const ok = (v) => v != null && v !== '';
const tms = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : 0; };
const chan = (id, login, name, at) => ({ id: String(id), login: String(login || ''), name: String(name || login || ''), followedAt: ok(at) ? String(at) : null });

/**
 * The follow-back sets. followers: who follows the streamer (followedAt = when they followed); following: who the streamer
 * follows (followedAt = when the streamer followed). Each list is newest first.
 *   followYouOnly   follows the streamer, the streamer does not follow back
 *   youFollowOnly   the streamer follows them, they do not follow the streamer
 *   mutual          both; followedAt is when the streamer followed, theyFollowedAt when they did
 */
export function compareFollows(followers = [], following = []) {
    const theirs = new Map();
    // The first row for an id wins (a row can repeat across Helix page boundaries).
    for (const f of followers) if (f && ok(f.id) && !theirs.has(String(f.id))) theirs.set(String(f.id), f);
    const mine = new Map();
    for (const f of following) if (f && ok(f.id) && !mine.has(String(f.id))) mine.set(String(f.id), f);
    const followYouOnly = [];
    const youFollowOnly = [];
    const mutual = [];
    for (const [id, f] of theirs) if (!mine.has(id)) followYouOnly.push(f);
    for (const [id, f] of mine) {
        const t = theirs.get(id);
        if (t) mutual.push({ ...f, theyFollowedAt: t.followedAt || null });
        else youFollowOnly.push(f);
    }
    const newest = (a, b) => tms(b.followedAt) - tms(a.followedAt);
    return { followYouOnly: followYouOnly.sort(newest), youFollowOnly: youFollowOnly.sort(newest), mutual: mutual.sort(newest) };
}

/** Every follower once (the first row for an id wins), newest first. */
export function followersList(followers = []) {
    const seen = new Set();
    const out = [];
    for (const f of followers) if (f && ok(f.id) && !seen.has(String(f.id))) { seen.add(String(f.id)); out.push(f); }
    return out.sort((a, b) => tms(b.followedAt) - tms(a.followedAt));
}

/** How long ago a follow date was, in plain words (the same wording as the page). '' for no date. */
export function followedFor(iso, now = Date.now()) {
    const t = tms(iso);
    if (!t) return '';
    const days = Math.floor((now - t) / 86_400_000);
    if (days < 1) return 'today';
    if (days < 31) return `${days} ${days === 1 ? 'day' : 'days'}`;
    const months = Math.floor(days / 30.44);
    if (months < 12) return `${months} ${months === 1 ? 'month' : 'months'}`;
    const y = Math.floor(months / 12);
    const m = months % 12;
    return `${y} ${y === 1 ? 'year' : 'years'}${m ? ` ${m} ${m === 1 ? 'month' : 'months'}` : ''}`;
}

/** One CSV cell: always quoted; a cell that a spreadsheet would read as a formula gets a leading apostrophe. */
function cell(v) {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
}

export const CSV_KINDS = Object.freeze({
    following: { file: 'following', dateLabel: 'You followed' },
    followYouOnly: { file: 'follow-you-not-followed-back', dateLabel: 'They followed' },
    youFollowOnly: { file: 'you-follow-not-following-you', dateLabel: 'You followed' },
    mutual: { file: 'mutual-follows', dateLabel: 'You followed' },
    followers: { file: 'followers', dateLabel: 'They followed' },
});

/** rows → CSV text (CRLF, with a header). kind: a CSV_KINDS key. */
export function toCsv(rows = [], kind = 'following', { now = Date.now() } = {}) {
    const k = CSV_KINDS[kind] || CSV_KINDS.following;
    const head = ['Channel', 'Display name', k.dateLabel];
    if (kind === 'followers') head.push('Followed for');
    if (kind === 'mutual') head.push('They followed');
    if (kind === 'following' || kind === 'mutual' || kind === 'youFollowOnly') head.push('Live now');
    head.push('Link');
    const lines = [head.map(cell).join(',')];
    for (const r of rows) {
        const line = [r.login, r.name, r.followedAt || ''];
        if (kind === 'followers') line.push(followedFor(r.followedAt, now));
        if (kind === 'mutual') line.push(r.theyFollowedAt || '');
        if (kind === 'following' || kind === 'mutual' || kind === 'youFollowOnly') line.push(r.live ? 'yes' : '');
        line.push(/^[a-z0-9_]{1,25}$/i.test(r.login) ? `https://www.twitch.tv/${r.login.toLowerCase()}` : '');
        lines.push(line.map(cell).join(','));
    }
    return `${lines.join('\r\n')}\r\n`;
}

export function createFollowing({
    auth, fetchImpl = (...a) => fetch(...a), clientId = process.env.TWITCH_CLIENT_ID, sleep = (t) => new Promise((r) => { const h = setTimeout(r, t); h.unref?.(); }),
    now = () => Date.now(), logger = null, cacheMs = CACHE_MS, maxFollowedPages = 100, maxFollowerPages = 500, reserve = 5, deadlineMs = 50_000,
    verifyLimit = 300,
} = {}) {
    if (!auth?.token) throw new Error('createFollowing needs the Stream bot grant auth');
    const ttl = Math.max(0, Math.min(cacheMs, 5 * 60_000));   // never more than a few minutes, whatever a caller passes
    const cache = new Map();      // profileId -> { at, value }   (memory only)
    const inflight = new Map();   // profileId -> Promise
    // Status codes and page counts only: never a channel, an id or a token.
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotFollowing] ${msg}`, meta); } catch { /* ignore */ } };

    const waitFor = (res) => {
        const reset = Number(res.headers?.get?.('ratelimit-reset'));
        return Number.isFinite(reset) && reset > 0 ? Math.min(60_000, Math.max(250, reset * 1000 - now() + 250)) : 2_000;
    };

    /** One Helix GET with the grant's token: 401 → refresh once, 429 → wait for the reset (3 tries), low bucket → wait. */
    function helix(profileId, need, run) {
        let tok = null;
        return async function get(path, qs) {
            if (!tok) tok = await auth.token(profileId, { need });
            let res;
            for (let attempt = 0; ; attempt++) {
                res = await fetchImpl(`${HELIX}${path}?${qs}`, { headers: { 'Client-Id': clientId || '', Authorization: `Bearer ${tok.token}` } });
                if (res.status === 401 && attempt === 0) { tok = await auth.token(profileId, { need, force: true }); continue; }
                if (res.status === 429 && attempt < 3) {
                    const w = waitFor(res);
                    log('info', 'Twitch rate limit, waiting', { ms: w });
                    if (now() + w > run.deadline) break;
                    await sleep(w);
                    continue;
                }
                break;
            }
            if (!res.ok) {
                log('warn', 'Twitch refused a read', { path, status: res.status });
                const e = new Error(res.status === 429 ? 'Twitch is limiting requests right now. Try again in a minute.' : `Twitch answered HTTP ${res.status}.`);
                e.status = res.status;
                throw e;
            }
            const left = Number(res.headers?.get?.('ratelimit-remaining'));
            if (Number.isFinite(left) && left <= reserve) await sleep(waitFor(res));
            return { body: await res.json().catch(() => ({})), me: tok };
        };
    }

    /** Page a Helix list until it ends, maxPages, or the deadline. */
    async function pageAll(get, path, base, map, maxPages, run) {
        const out = [];
        let cursor = null;
        let total = null;
        let truncated = false;
        for (let page = 0; ; page++) {
            if (page >= maxPages || now() > run.deadline) { truncated = true; break; }
            const qs = new URLSearchParams({ ...base, first: '100' });
            if (cursor) qs.set('after', cursor);
            const { body } = await get(path, qs);
            const rows = Array.isArray(body?.data) ? body.data : [];
            if (total == null && Number.isFinite(Number(body?.total))) total = Number(body.total);
            for (const r of rows) { const c = map(r); if (c) out.push(c); }
            cursor = body?.pagination?.cursor || null;
            if (!cursor || !rows.length) break;
        }
        return { list: out, total: total ?? out.length, truncated };
    }

    async function liveOf(get, ids, run) {
        const live = new Map();
        for (let i = 0; i < ids.length; i += 100) {
            if (now() > run.deadline) break;
            const qs = new URLSearchParams({ type: 'live', first: '100' });
            for (const id of ids.slice(i, i + 100)) qs.append('user_id', id);
            const { body } = await get('/streams', qs);
            for (const s of Array.isArray(body?.data) ? body.data : []) {
                live.set(String(s.user_id), { viewers: Number(s.viewer_count) || 0, game: String(s.game_name || '').slice(0, 100), startedAt: s.started_at || null });
            }
        }
        return live;
    }

    async function loadNow(profileId) {
        const run = { deadline: now() + deadlineMs };
        // The following list needs user:read:follows; a GrantError (no grant, needs reauth, missing scope) goes to the caller.
        const getFollows = helix(profileId, [FOLLOWS_SCOPE], run);
        const first = await auth.token(profileId, { need: [FOLLOWS_SCOPE] });
        const me = { id: String(first.userId), login: first.login || null };
        const followed = await pageAll(getFollows, '/channels/followed', { user_id: me.id },
            (r) => (ok(r.broadcaster_id) ? chan(r.broadcaster_id, r.broadcaster_login, r.broadcaster_name, r.followed_at) : null), maxFollowedPages, run);
        let live = new Map();
        try { live = await liveOf(getFollows, followed.list.map((c) => c.id), run); } catch (err) { log('warn', 'live check failed', { status: err?.status || null }); }
        for (const c of followed.list) c.live = live.get(c.id) || null;
        followed.list.sort((a, b) => tms(b.followedAt) - tms(a.followedAt));
        const following = { total: followed.total, count: followed.list.length, truncated: followed.truncated, liveCount: live.size, channels: followed.list };

        // The follow-back check also needs moderator:read:followers. Missing it is reported, not thrown: the list still shows.
        let followBack;
        try {
            const getFollowers = helix(profileId, [FOLLOWERS_SCOPE], run);
            const fl = await pageAll(getFollowers, '/channels/followers', { broadcaster_id: me.id },
                (r) => (ok(r.user_id) ? chan(r.user_id, r.user_login, r.user_name, r.followed_at) : null), maxFollowerPages, run);
            const sets = compareFollows(fl.list, followed.list);
            let partial = fl.truncated || followed.truncated;
            if (fl.truncated && !followed.truncated && sets.youFollowOnly.length <= verifyLimit) {
                // Not every follower was read (a very large channel): ask Twitch about each "you follow, they don't" one directly.
                const still = [];
                for (const c of sets.youFollowOnly) {
                    if (now() > run.deadline) { still.push(c); continue; }
                    const { body } = await getFollowers('/channels/followers', new URLSearchParams({ broadcaster_id: me.id, user_id: c.id }));
                    const hit = Array.isArray(body?.data) ? body.data[0] : null;
                    if (hit) sets.mutual.push({ ...c, theyFollowedAt: hit.followed_at || null });
                    else still.push(c);
                }
                sets.youFollowOnly = still;
                sets.mutual.sort((a, b) => tms(b.followedAt) - tms(a.followedAt));
                // "Follow you" can still miss followers that were not read, so the result stays marked partial.
                partial = true;
            }
            const all = followersList(fl.list);
            followBack = {
                ok: true, followersTotal: fl.total, followersRead: fl.list.length, partial,
                counts: { followYouOnly: sets.followYouOnly.length, youFollowOnly: sets.youFollowOnly.length, mutual: sets.mutual.length, followers: all.length },
                lists: { ...sets, followers: all },
            };
        } catch (err) {
            if (err instanceof GrantError || err?.code === 'missing_scope' || err?.code === 'no_grant' || err?.code === 'needs_reauth') {
                followBack = { ok: false, error: err.code || 'grant', missing: err.missing || [] };
            } else {
                followBack = { ok: false, error: 'twitch', message: String(err?.message || 'Twitch did not answer.').slice(0, 200) };
            }
        }
        return { me, fetchedAt: new Date(now()).toISOString(), following, followBack };
    }

    function sweep() {
        const t = now();
        for (const [k, v] of cache) if (t - v.at >= ttl) cache.delete(k);
        while (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
    }

    return {
        async load(profileId, { refresh = false } = {}) {
            const key = String(profileId);
            sweep();
            const hit = cache.get(key);
            if (hit && !refresh) return { ...hit.value, cached: true, cacheAgeMs: now() - hit.at };
            if (inflight.has(key)) return inflight.get(key);
            const p = loadNow(key).then((value) => {
                if (ttl > 0) { cache.set(key, { at: now(), value }); sweep(); }
                return { ...value, cached: false, cacheAgeMs: 0 };
            }).finally(() => inflight.delete(key));
            inflight.set(key, p);
            return p;
        },
        forget(profileId) { cache.delete(String(profileId)); },
        cacheSize() { sweep(); return cache.size; },
        cacheMs: ttl,
    };
}

export default { createFollowing, compareFollows, followersList, followedFor, toCsv, CSV_KINDS, FOLLOWS_SCOPE, FOLLOWERS_SCOPE, CACHE_MS };
