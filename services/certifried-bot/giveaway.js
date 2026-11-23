/**
 * Chat giveaways: viewers type !<keyword> to enter the channel's active
 * giveaway. Cached active-giveaway lookup (10s TTL, dashboard-busted) so the
 * per-message check is cheap. Entry insert is INSERT IGNORE — the bot replies
 * only on a user's FIRST entry to avoid spam.
 *
 * Studio Web giveaways (2026-11-22; the StreamElements / Streamlabs "!join" giveaway, on Twitch and Kick):
 *   rules (tokes_giveaways.rules JSON, migration 501; cleanGiveawayRules)
 *     eligible        'everyone' | 'subscribers' (subscribers, VIPs and moderators may enter)
 *     subLuck         1-10 tickets for a subscriber (everyone else has 1)
 *     skipWinnersDays 0-90: a viewer who won one of this channel's giveaways in that many days cannot enter
 *     followersOnly   Twitch only (Studio Web gaps part 3): the viewer must follow the channel, checked once per viewer per
 *                     giveaway at !join time (makeTwitchFollowCheck; moderator:read:followers); fails closed
 *     minFollowDays   0-365: and have followed for at least that many days
 *   entryDecision(rules, roles, { wonRecently })   → 'ok' | 'not_eligible' | 'recent_winner'   (pure)
 *   followDecision(rules, followedAt, now)         → 'ok' | 'not_follower' | 'too_new'   (pure)
 *   refusalLine(decision, rules, username)         the one chat line a refused viewer gets
 *   pickWeighted(entries, rand)                    → one entry, more tickets more likely; won ones skipped (pure)
 *   makeGiveaways({ pool })                        the live lookups, entry, and the dashboard's open / close / draw / history
 * An entry is only written while the giveaway is still active (the INSERT reads its status), so a cached lookup never lets
 * anyone in after Close. A draw can be repeated: each winner is marked (won_at) and the next draw skips them.
 * Tested in tests/studio-web-gaps.test.js (pure) and tests/studio-web-giveaways-db.test.js (MariaDB).
 */
import realPool from '../../utils/db.js';

const CACHE_TTL_MS = 10_000;
export const GIVEAWAY_LIMITS = Object.freeze({ title: 200, keyword: 30, subLuck: [1, 10], skipWinnersDays: [0, 90], minFollowDays: [0, 365], history: 25, entrants: 100 });
export const ELIGIBLE = Object.freeze(['everyone', 'subscribers']);
export const DEFAULT_RULES = Object.freeze({ eligible: 'everyone', subLuck: 1, skipWinnersDays: 0, followersOnly: false, minFollowDays: 0 });

const clampInt = (v, [lo, hi], d) => { const n = Math.round(Number(v)); return v === '' || v == null || !Number.isFinite(n) ? d : Math.min(hi, Math.max(lo, n)); };

/** A dashboard's new giveaway: { ok, errors[], value: { title, keyword, rules } }. The keyword is the command without its prefix. */
export function cleanGiveaway(input = {}) {
    const r = input && typeof input === 'object' ? input : {};
    const errors = [];
    const title = String(r.title ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, GIVEAWAY_LIMITS.title);
    const keyword = String(r.keyword ?? 'join').trim().replace(/^[!?.#$%&*~+-]+/, '').toLowerCase();
    if (!title) errors.push('Give the giveaway a title, such as the prize.');
    if (!/^[a-z0-9_]{1,30}$/.test(keyword)) errors.push('The keyword may use 1 to 30 letters, numbers or _ (viewers type it after your command prefix, for example !join).');
    return { ok: !errors.length, errors, value: { title, keyword, rules: cleanGiveawayRules(r.rules || r) } };
}
export function cleanGiveawayRules(input = {}) {
    const r = input && typeof input === 'object' ? input : {};
    return {
        eligible: ELIGIBLE.includes(r.eligible) ? r.eligible : DEFAULT_RULES.eligible,
        subLuck: clampInt(r.subLuck, GIVEAWAY_LIMITS.subLuck, DEFAULT_RULES.subLuck),
        skipWinnersDays: clampInt(r.skipWinnersDays, GIVEAWAY_LIMITS.skipWinnersDays, DEFAULT_RULES.skipWinnersDays),
        followersOnly: r.followersOnly === true || r.followersOnly === 'true',
        minFollowDays: clampInt(r.minFollowDays, GIVEAWAY_LIMITS.minFollowDays, DEFAULT_RULES.minFollowDays),
    };
}

/** followedAt (ISO or null) against the rules: 'ok' | 'not_follower' | 'too_new'. */
export function followDecision(rules, followedAt, now = Date.now()) {
    const r = rulesOf(rules);
    if (!r.followersOnly) return 'ok';
    const t = followedAt ? Date.parse(followedAt) : NaN;
    if (!Number.isFinite(t)) return 'not_follower';
    return now - t >= r.minFollowDays * 86_400_000 ? 'ok' : 'too_new';
}

/** The one chat line a refused viewer gets (once per giveaway), or null. */
export function refusalLine(decision, rules, username) {
    const r = rulesOf(rules);
    const at = `@${username}`;
    switch (decision) {
        case 'not_eligible': return `${at} this giveaway is for subscribers.`;
        case 'recent_winner': return `${at} you won a giveaway here recently, so this one is for someone else.`;
        case 'not_follower': return `${at} this giveaway is for followers. Follow the channel, then type the keyword again.`;
        case 'too_new': return `${at} this giveaway is for viewers who have followed for at least ${r.minFollowDays} day${r.minFollowDays === 1 ? '' : 's'}.`;
        case 'follow_check_failed': return `${at} I could not check your follow just now, so you are not entered yet. Try again in a minute.`;
        default: return null;
    }
}
export function rulesOf(raw) {
    if (!raw) return { ...DEFAULT_RULES };
    try { return cleanGiveawayRules(typeof raw === 'string' ? JSON.parse(raw) : raw); } catch { return { ...DEFAULT_RULES }; }
}

/** May this chatter enter? roles: { broadcaster, mod, vip, sub }. */
export function entryDecision(rules, roles = {}, { wonRecently = false } = {}) {
    const r = rulesOf(rules);
    if (r.eligible === 'subscribers' && !(roles.sub || roles.vip || roles.mod || roles.broadcaster)) return 'not_eligible';
    if (wonRecently) return 'recent_winner';
    return 'ok';
}
export const ticketsFor = (rules, roles = {}) => (roles.sub ? rulesOf(rules).subLuck : 1);

/** One entry, weighted by tickets; entries that already won (wonAt) are skipped. null when nobody is left. */
export function pickWeighted(entries = [], rand = Math.random) {
    const pool = (Array.isArray(entries) ? entries : []).filter((e) => e && !e.wonAt).map((e) => ({ e, w: Math.max(1, Math.round(Number(e.tickets) || 1)) }));
    const total = pool.reduce((n, x) => n + x.w, 0);
    if (!total) return null;
    let at = Math.min(total - 1e-9, Math.max(0, Number(rand()) || 0) * total);
    for (const x of pool) { if (at < x.w) return x.e; at -= x.w; }
    return pool[pool.length - 1].e;
}

export function makeGiveaways({ pool, ttlMs = CACHE_TTL_MS, rand = Math.random, followCheck = null, now = () => Date.now() }) {
    const cache = new Map(); // channelPk -> { giveaway|null, expiresAt }
    const told = new Map();  // `${giveawayId}:${userId}` -> true: a "not this time" reply goes out once per giveaway
    const follows = new Map(); // `${giveawayId}:${userId}` -> followedAt|null: one follow lookup per viewer per giveaway

    /**
     * Followers-only (rules.followersOnly): one Helix lookup per viewer per giveaway, kept for the giveaway. Fails closed: no
     * checker, a missing scope or an API error refuses the entry ('follow_check_failed'), and only real answers are kept.
     */
    async function followGate(g, channelPk, userId, roles) {
        if (!g.rules.followersOnly || roles.broadcaster) return 'ok';
        const k = `${g.id}:${userId}`;
        if (!follows.has(k)) {
            if (typeof followCheck !== 'function') return 'follow_check_failed';
            let r;
            try { r = await followCheck(channelPk, String(userId)); } catch { return 'follow_check_failed'; }
            if (!r || typeof r.follows !== 'boolean') return 'follow_check_failed';
            if (r.follows && !Number.isFinite(Date.parse(r.followedAt))) return 'follow_check_failed';
            if (follows.size > 50_000) follows.clear();
            follows.set(k, r.follows ? String(r.followedAt) : null);
        }
        return followDecision(g.rules, follows.get(k), now());
    }

    async function getActive(channelPk) {
        const key = Number(channelPk);
        const cached = cache.get(key);
        if (cached && cached.expiresAt > Date.now()) return cached.giveaway;
        const [[row]] = await pool.execute(
            "SELECT id, keyword, title, rules FROM tokes_giveaways WHERE channel_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1",
            [key]
        );
        const giveaway = row ? { ...row, rules: rulesOf(row.rules) } : null;
        cache.set(key, { giveaway, expiresAt: Date.now() + ttlMs });
        return giveaway;
    }

    async function wonSince(channelPk, userId, days) {
        if (!days) return false;
        const [[row]] = await pool.execute(
            `SELECT 1 AS hit FROM tokes_giveaway_entries e JOIN tokes_giveaways g ON g.id = e.giveaway_id
             WHERE g.channel_id = ? AND e.platform_user_id = ? AND e.won_at IS NOT NULL AND e.won_at >= (NOW() - INTERVAL ? DAY) LIMIT 1`,
            [Number(channelPk), String(userId), Number(days)]
        );
        return !!row;
    }

    /**
     * Try to enter; returns 'entered' | 'already' | 'not_eligible' | 'recent_winner' | 'not_follower' | 'too_new' |
     * 'follow_check_failed' | 'closed' | null (no active giveaway /
     * keyword mismatch). roles: { broadcaster, mod, vip, sub } (absent: an ordinary viewer).
     */
    async function tryEnter(channelPk, commandName, userId, username, roles = {}) {
        const g = await getActive(channelPk);
        if (!g || String(g.keyword).toLowerCase() !== String(commandName).toLowerCase()) return null;
        const decision = entryDecision(g.rules, roles, { wonRecently: await wonSince(channelPk, userId, g.rules.skipWinnersDays) });
        if (decision !== 'ok') return decision;
        const follow = await followGate(g, channelPk, userId, roles);
        if (follow !== 'ok') return follow;
        const [r] = await pool.execute(
            `INSERT IGNORE INTO tokes_giveaway_entries (giveaway_id, platform_user_id, username, tickets, is_sub)
             SELECT id, ?, ?, ?, ? FROM tokes_giveaways WHERE id = ? AND status = 'active'`,
            [String(userId), String(username || '').slice(0, 100), ticketsFor(g.rules, roles), roles.sub ? 1 : 0, g.id]
        );
        if (r.affectedRows) return 'entered';
        // Nothing written: already in, or it closed since the lookup.
        const [[still]] = await pool.execute("SELECT 1 AS hit FROM tokes_giveaways WHERE id = ? AND status = 'active'", [g.id]);
        if (!still) { clear(channelPk); return 'closed'; }
        return 'already';
    }
    /** Whether to answer a refused entry in chat (once per viewer per giveaway). */
    function shouldTell(giveawayId, userId, reason = '') {
        const k = `${giveawayId}:${userId}:${reason}`;
        if (told.has(k)) return false;
        if (told.size > 20_000) told.clear();
        told.set(k, true);
        return true;
    }

    function clear(channelPk) { if (channelPk != null) cache.delete(Number(channelPk)); }

    // ── the dashboard (Studio Web Giveaways and the Kick channel page) ──
    async function open(channelPk, { title, keyword, rules }, createdBy = null) {
        const [[active]] = await pool.execute("SELECT id FROM tokes_giveaways WHERE channel_id = ? AND status = 'active'", [Number(channelPk)]);
        if (active) return { ok: false, error: 'already_running' };
        const [r] = await pool.execute(
            'INSERT INTO tokes_giveaways (channel_id, title, keyword, rules, created_by) VALUES (?, ?, ?, ?, ?)',
            [Number(channelPk), title, keyword, JSON.stringify(cleanGiveawayRules(rules)), createdBy ? String(createdBy).slice(0, 64) : null]
        );
        clear(channelPk);
        return { ok: true, id: r.insertId };
    }
    async function get(channelPk, id) {
        const [[g]] = await pool.execute('SELECT id, title, keyword, status, rules, winner_username, created_at, closed_at FROM tokes_giveaways WHERE id = ? AND channel_id = ?', [Number(id), Number(channelPk)]);
        return g ? { ...g, rules: rulesOf(g.rules) } : null;
    }
    /** Stop entries (active -> closed). A closed giveaway can still be drawn. */
    async function close(channelPk, id) {
        const [r] = await pool.execute("UPDATE tokes_giveaways SET status = 'closed', closed_at = NOW() WHERE id = ? AND channel_id = ? AND status = 'active'", [Number(id), Number(channelPk)]);
        clear(channelPk);
        return { ok: r.affectedRows > 0 };
    }
    /** Draw a winner (again): entries close if they were open; the winner is marked so a redraw picks someone else. */
    async function draw(channelPk, id) {
        const g = await get(channelPk, id);
        if (!g) return { ok: false, error: 'not_found' };
        const [rows] = await pool.execute('SELECT id, platform_user_id, username, tickets, won_at FROM tokes_giveaway_entries WHERE giveaway_id = ?', [g.id]);
        const pick = pickWeighted(rows.map((e) => ({ ...e, wonAt: e.won_at })), rand);
        if (!pick) return { ok: false, error: rows.length ? 'everyone_won' : 'no_entries' };
        await pool.execute('UPDATE tokes_giveaway_entries SET won_at = NOW(3) WHERE id = ? AND won_at IS NULL', [pick.id]);
        await pool.execute("UPDATE tokes_giveaways SET status = 'drawn', winner_username = ?, closed_at = COALESCE(closed_at, NOW()) WHERE id = ?", [pick.username, g.id]);
        clear(channelPk);
        return { ok: true, winner: { name: pick.username, userId: String(pick.platform_user_id), tickets: Number(pick.tickets) || 1 }, entries: rows.length };
    }
    /** The latest giveaway with its entrants (newest first, at most 100) and winners, or null. */
    async function current(channelPk) {
        const [[g]] = await pool.execute('SELECT id FROM tokes_giveaways WHERE channel_id = ? ORDER BY id DESC LIMIT 1', [Number(channelPk)]);
        return g ? detail(channelPk, g.id) : null;
    }
    async function detail(channelPk, id) {
        const g = await get(channelPk, id);
        if (!g) return null;
        const [[cnt]] = await pool.execute('SELECT COUNT(*) AS n, COALESCE(SUM(tickets), 0) AS t, COALESCE(SUM(is_sub), 0) AS s FROM tokes_giveaway_entries WHERE giveaway_id = ?', [g.id]);
        const [list] = await pool.execute(`SELECT username, tickets, is_sub, won_at FROM tokes_giveaway_entries WHERE giveaway_id = ? ORDER BY id DESC LIMIT ${GIVEAWAY_LIMITS.entrants}`, [g.id]);
        const [won] = await pool.execute('SELECT username, won_at FROM tokes_giveaway_entries WHERE giveaway_id = ? AND won_at IS NOT NULL ORDER BY won_at, id', [g.id]);
        return {
            id: g.id, title: g.title, keyword: g.keyword, status: g.status, rules: g.rules, createdAt: iso(g.created_at), closedAt: iso(g.closed_at),
            entries: Number(cnt.n) || 0, tickets: Number(cnt.t) || 0, subscribers: Number(cnt.s) || 0,
            entrants: list.map((e) => ({ name: e.username, tickets: Number(e.tickets) || 1, sub: !!e.is_sub, won: !!e.won_at })),
            winners: won.length ? won.map((w) => ({ name: w.username, at: iso(w.won_at) })) : (g.winner_username ? [{ name: g.winner_username, at: iso(g.closed_at) }] : []),
        };
    }
    /** Past giveaways, newest first: title, keyword, status, entries and winners. */
    async function history(channelPk, limit = GIVEAWAY_LIMITS.history) {
        const n = Math.min(GIVEAWAY_LIMITS.history, Math.max(1, Number(limit) || GIVEAWAY_LIMITS.history));
        const [rows] = await pool.execute(
            `SELECT g.id, g.title, g.keyword, g.status, g.winner_username, g.created_at, g.closed_at,
                    (SELECT COUNT(*) FROM tokes_giveaway_entries e WHERE e.giveaway_id = g.id) AS entries,
                    (SELECT GROUP_CONCAT(e.username ORDER BY e.won_at, e.id SEPARATOR '\n') FROM tokes_giveaway_entries e WHERE e.giveaway_id = g.id AND e.won_at IS NOT NULL) AS winners
             FROM tokes_giveaways g WHERE g.channel_id = ? ORDER BY g.id DESC LIMIT ${n}`, [Number(channelPk)]);
        return rows.map((g) => ({
            id: g.id, title: g.title, keyword: g.keyword, status: g.status, entries: Number(g.entries) || 0, createdAt: iso(g.created_at), closedAt: iso(g.closed_at),
            winners: g.winners ? String(g.winners).split('\n') : (g.winner_username ? [g.winner_username] : []),
        }));
    }

    return { getActive, tryEnter, shouldTell, clear, open, get, close, draw, current, detail, history };
}
const iso = (d) => (d ? new Date(d).toISOString() : null);

/**
 * The live follow lookup for followers-only giveaways: Helix GET /channels/followers?broadcaster_id=&user_id= with the
 * streamer's own Stream bot grant (moderator:read:followers; core/stream-bot/control/platform.js followedAt). Never
 * user:read:follows, never Twitch's private GQL. Twitch channels only (Kick's public API has no follow lookup). Throws when it
 * cannot answer, so the entry is refused (fail closed).
 */
export function makeTwitchFollowCheck({ pool, getSb = async () => (await import('../../core/stream-bot/index.js')).getStreamBot() }) {
    return async function followCheck(channelPk, userId) {
        const [[row]] = await pool.execute('SELECT platform, channel_id FROM tokes_channels WHERE id = ?', [Number(channelPk)]);
        if (!row || row.platform !== 'twitch') throw new Error('follow checks are Twitch only');
        if (!/^\d{1,20}$/.test(String(userId))) throw new Error('not a Twitch user id');
        const sb = await getSb();
        const { grantFor } = await import('../../core/stream-bot/channel-grant.js');
        const g = await grantFor({ store: sb.store, broadcasterId: row.channel_id, scope: 'moderator:read:followers' });
        if (!g.ok) throw new Error(g.state);
        const { createTwitchControl } = await import('../../core/stream-bot/control/platform.js');
        const at = await createTwitchControl({ helix: sb.helix }).followedAt(g.profileId, String(userId));
        return { follows: !!at, followedAt: at || null };
    };
}

const live = makeGiveaways({ pool: realPool, followCheck: makeTwitchFollowCheck({ pool: realPool }) });
export const getActiveGiveaway = live.getActive;
export const tryEnterGiveaway = live.tryEnter;
export const shouldTellGiveaway = live.shouldTell;
export const clearGiveawayCache = live.clear;
export const giveaways = live;
