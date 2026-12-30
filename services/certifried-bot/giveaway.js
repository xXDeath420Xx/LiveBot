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
 *
 * Wave G giveaway modes (2026-11-23, gap #52; same tables, same page, one engine):
 *   mode            'keyword' (as above) | 'chatters' (no entries: the draw picks from who chatted in the last activeMinutes)
 *                   | 'number' (CertiFried picks a secret number 1..numberMax at open; the first eligible viewer to type it in
 *                   chat wins; one guess every 3 s per viewer)
 *   activeMinutes   1-120: the chatters mode's window, and the window of dropInactive
 *   dropInactive    keyword mode: at the draw, entrants who have not chatted in activeMinutes are skipped
 *   claimSeconds    0 (off) or 15-600: the winner must say something in chat in time, or the prize is drawn again (up to 5
 *                   times; the one who missed it is marked forfeit, never shown as a winner). claim_status (migration 510).
 *   vipLuck         1-10 tickets for a VIP; regularLuck 1-10 tickets for a regular: at least regularHours (1-1000) watched here
 *                   (the stream bot's viewer records). A viewer gets the largest luck that applies (subscriber, VIP, regular).
 *   The channel bot calls noteChat() for every line (who chatted, kept 2 h in memory) and onMessage() for claims and number
 *   guesses. Who chatted is never stored. recentChatters() also feeds the !winner fun default. Bots are never drawn (viewers/bots.js).
 * Tested in tests/studio-web-gaps.test.js (pure), tests/wave-g-giveaways.test.js and tests/studio-web-giveaways-db.test.js (MariaDB).
 */
import realPool from '../../utils/db.js';
import { botSet } from '../../core/stream-bot/viewers/bots.js';

const CACHE_TTL_MS = 10_000;
export const GIVEAWAY_LIMITS = Object.freeze({ title: 200, keyword: 30, subLuck: [1, 10], skipWinnersDays: [0, 90], minFollowDays: [0, 365], history: 25, entrants: 100,
    activeMinutes: [1, 120], numberMax: [2, 100_000], claimSeconds: [15, 600], luck: [1, 10], regularHours: [1, 1000], rerolls: 5, chatterPool: 500 });
export const ELIGIBLE = Object.freeze(['everyone', 'subscribers']);
export const MODES = Object.freeze(['keyword', 'chatters', 'number']);
export const DEFAULT_RULES = Object.freeze({ eligible: 'everyone', subLuck: 1, skipWinnersDays: 0, followersOnly: false, minFollowDays: 0,
    mode: 'keyword', activeMinutes: 10, dropInactive: false, numberMax: 100, claimSeconds: 0, vipLuck: 1, regularLuck: 1, regularHours: 10 });
const CHATTER_KEEP_MS = 2 * 3600_000;
const GUESS_GAP_MS = 3000;

const clampInt = (v, [lo, hi], d) => { const n = Math.round(Number(v)); return v === '' || v == null || !Number.isFinite(n) ? d : Math.min(hi, Math.max(lo, n)); };

/** A dashboard's new giveaway: { ok, errors[], value: { title, keyword, rules } }. The keyword is the command without its prefix. */
export function cleanGiveaway(input = {}) {
    const r = input && typeof input === 'object' ? input : {};
    const errors = [];
    const title = String(r.title ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, GIVEAWAY_LIMITS.title);
    const rules = cleanGiveawayRules(r.rules || r);
    // Only the keyword mode uses the keyword; the others keep a placeholder so the column is never empty.
    const keyword = rules.mode === 'keyword' ? String(r.keyword ?? 'join').trim().replace(/^[!?.#$%&*~+-]+/, '').toLowerCase() : `wg${rules.mode}`;
    if (!title) errors.push('Give the giveaway a title, such as the prize.');
    if (!/^[a-z0-9_]{1,30}$/.test(keyword)) errors.push('The keyword may use 1 to 30 letters, numbers or _ (viewers type it after your command prefix, for example !join).');
    return { ok: !errors.length, errors, value: { title, keyword, rules } };
}
const flag = (v) => v === true || v === 'true' || v === 'on' || v === 1;
export function cleanGiveawayRules(input = {}) {
    const r = input && typeof input === 'object' ? input : {};
    const out = {
        eligible: ELIGIBLE.includes(r.eligible) ? r.eligible : DEFAULT_RULES.eligible,
        subLuck: clampInt(r.subLuck, GIVEAWAY_LIMITS.subLuck, DEFAULT_RULES.subLuck),
        skipWinnersDays: clampInt(r.skipWinnersDays, GIVEAWAY_LIMITS.skipWinnersDays, DEFAULT_RULES.skipWinnersDays),
        followersOnly: flag(r.followersOnly),
        minFollowDays: clampInt(r.minFollowDays, GIVEAWAY_LIMITS.minFollowDays, DEFAULT_RULES.minFollowDays),
        mode: MODES.includes(r.mode) ? r.mode : DEFAULT_RULES.mode,
        activeMinutes: clampInt(r.activeMinutes, GIVEAWAY_LIMITS.activeMinutes, DEFAULT_RULES.activeMinutes),
        dropInactive: flag(r.dropInactive),
        numberMax: clampInt(r.numberMax, GIVEAWAY_LIMITS.numberMax, DEFAULT_RULES.numberMax),
        claimSeconds: Number(r.claimSeconds) > 0 ? clampInt(r.claimSeconds, GIVEAWAY_LIMITS.claimSeconds, 60) : 0,
        vipLuck: clampInt(r.vipLuck, GIVEAWAY_LIMITS.luck, DEFAULT_RULES.vipLuck),
        regularLuck: clampInt(r.regularLuck, GIVEAWAY_LIMITS.luck, DEFAULT_RULES.regularLuck),
        regularHours: clampInt(r.regularHours, GIVEAWAY_LIMITS.regularHours, DEFAULT_RULES.regularHours),
    };
    // The number mode's secret, chosen at open (never sent to chat; the streamer's own page shows it).
    if (out.mode === 'number' && Number.isInteger(Number(r.secret)) && Number(r.secret) >= 1 && Number(r.secret) <= out.numberMax) out.secret = Number(r.secret);
    return out;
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
/** Tickets: the largest luck that applies (subscriber, VIP, regular by watch time), else 1. */
export function ticketsFor(rules, roles = {}, { watchMinutes = 0 } = {}) {
    const r = rulesOf(rules);
    return Math.max(1, roles.sub ? r.subLuck : 1, roles.vip ? r.vipLuck : 1, Number(watchMinutes) >= r.regularHours * 60 ? r.regularLuck : 1);
}
/** A chat line that is the number mode's guess: digits only, 1 to 6 of them. */
export const numberGuess = (text) => (/^\s*\d{1,6}\s*$/.test(String(text ?? '')) ? Number(String(text).trim()) : null);

/** One entry, weighted by tickets; entries that already won (wonAt) are skipped. null when nobody is left. */
export function pickWeighted(entries = [], rand = Math.random) {
    const pool = (Array.isArray(entries) ? entries : []).filter((e) => e && !e.wonAt).map((e) => ({ e, w: Math.max(1, Math.round(Number(e.tickets) || 1)) }));
    const total = pool.reduce((n, x) => n + x.w, 0);
    if (!total) return null;
    let at = Math.min(total - 1e-9, Math.max(0, Number(rand()) || 0) * total);
    for (const x of pool) { if (at < x.w) return x.e; at -= x.w; }
    return pool[pool.length - 1].e;
}

export function makeGiveaways({ pool, ttlMs = CACHE_TTL_MS, rand = Math.random, followCheck = null, now = () => Date.now(),
    watchMinutesOf = null, botsOf = null, say = null, timers = true }) {
    const cache = new Map(); // channelPk -> { giveaway|null, expiresAt }
    const told = new Map();  // `${giveawayId}:${userId}` -> true: a "not this time" reply goes out once per giveaway
    const follows = new Map(); // `${giveawayId}:${userId}` -> followedAt|null: one follow lookup per viewer per giveaway
    const chatters = new Map(); // channelPk -> Map(userId -> { id, name, at, roles }) (memory only, 2 h)
    const claims = new Map();   // giveawayId -> { channelPk, entryId, userId, name, until, timer, rerolls, status }
    const guesses = new Map();  // `${giveawayId}:${userId}` -> last guess time
    const watch = new Map();    // `${channelPk}:${userId}` -> { at, minutes } (regular luck; 10 min)

    async function watchedMinutes(channelPk, userId) {
        if (typeof watchMinutesOf !== 'function') return 0;
        const k = `${channelPk}:${userId}`;
        const hit = watch.get(k);
        if (hit && now() - hit.at < 600_000) return hit.minutes;
        let minutes = 0;
        try { minutes = Number(await watchMinutesOf(channelPk, String(userId))) || 0; } catch { minutes = 0; }
        if (watch.size > 50_000) watch.clear();
        watch.set(k, { at: now(), minutes });
        return minutes;
    }

    /** Every chat line of a channel the bot serves (handleMessage): who chatted, for the chatters mode, dropInactive and !winner. */
    function noteChat(channelPk, userId, username, roles = {}) {
        if (channelPk == null || !userId) return;
        let m = chatters.get(Number(channelPk));
        if (!m) { m = new Map(); chatters.set(Number(channelPk), m); }
        m.delete(String(userId));
        m.set(String(userId), { id: String(userId), name: String(username || userId).slice(0, 100), at: now(), roles: { ...roles } });
        if (m.size > 5000) { for (const [k, v] of m) { if (now() - v.at > CHATTER_KEEP_MS || m.size > 5000) m.delete(k); else break; } }
    }
    /** Who chatted in the last `minutes` (newest first). */
    function recentChatters(channelPk, minutes = 15) {
        const m = chatters.get(Number(channelPk));
        if (!m) return [];
        const since = now() - Math.max(1, Number(minutes) || 15) * 60_000;
        const bots = botSet();
        return [...m.values()].filter((v) => v.at >= since && !bots.has(v.name)).reverse().map((v) => ({ id: v.id, name: v.name, roles: v.roles }));
    }
    let claimColumn = null;   // migration 510 added tokes_giveaway_entries.claim_status
    async function hasClaimColumn() {
        if (claimColumn !== null) return claimColumn;
        try { await pool.execute('SELECT claim_status FROM tokes_giveaway_entries LIMIT 0'); claimColumn = true; } catch { claimColumn = false; }
        return claimColumn;
    }
    const chattedSince = (channelPk, userId, minutes) => { const v = chatters.get(Number(channelPk))?.get(String(userId)); return !!v && v.at >= now() - minutes * 60_000; };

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
        if (!g || g.rules.mode !== 'keyword' || String(g.keyword).toLowerCase() !== String(commandName).toLowerCase()) return null;
        const decision = entryDecision(g.rules, roles, { wonRecently: await wonSince(channelPk, userId, g.rules.skipWinnersDays) });
        if (decision !== 'ok') return decision;
        const follow = await followGate(g, channelPk, userId, roles);
        if (follow !== 'ok') return follow;
        const tickets = ticketsFor(g.rules, roles, { watchMinutes: g.rules.regularLuck > 1 ? await watchedMinutes(channelPk, userId) : 0 });
        const [r] = await pool.execute(
            `INSERT IGNORE INTO tokes_giveaway_entries (giveaway_id, platform_user_id, username, tickets, is_sub)
             SELECT id, ?, ?, ?, ? FROM tokes_giveaways WHERE id = ? AND status = 'active'`,
            [String(userId), String(username || '').slice(0, 100), tickets, roles.sub ? 1 : 0, g.id]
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
        const clean = cleanGiveawayRules(rules);
        if (clean.mode === 'number') clean.secret = 1 + Math.min(clean.numberMax - 1, Math.floor(rand() * clean.numberMax));
        const [r] = await pool.execute(
            'INSERT INTO tokes_giveaways (channel_id, title, keyword, rules, created_by) VALUES (?, ?, ?, ?, ?)',
            [Number(channelPk), title, keyword, JSON.stringify(clean), createdBy ? String(createdBy).slice(0, 64) : null]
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
    /** Chatters mode: everyone eligible who chatted in the window becomes an entry at the draw (written so the page shows them). */
    async function fillFromChatters(channelPk, g) {
        const list = recentChatters(channelPk, g.rules.activeMinutes).slice(0, GIVEAWAY_LIMITS.chatterPool);
        const bots = await Promise.resolve(botsOf?.(channelPk)).catch(() => null);
        for (const c of list) {
            const roles = c.roles || {};
            if (roles.broadcaster || bots?.has(c.name)) continue;
            if (entryDecision(g.rules, roles, { wonRecently: await wonSince(channelPk, c.id, g.rules.skipWinnersDays) }) !== 'ok') continue;
            const tickets = ticketsFor(g.rules, roles, { watchMinutes: g.rules.regularLuck > 1 ? await watchedMinutes(channelPk, c.id) : 0 });
            await pool.execute('INSERT IGNORE INTO tokes_giveaway_entries (giveaway_id, platform_user_id, username, tickets, is_sub) VALUES (?, ?, ?, ?, ?)',
                [g.id, String(c.id), String(c.name || '').slice(0, 100), tickets, roles.sub ? 1 : 0]);
        }
    }
    /** Draw a winner (again): entries close if they were open; the winner is marked so a redraw picks someone else. */
    async function draw(channelPk, id) {
        const g = await get(channelPk, id);
        if (!g) return { ok: false, error: 'not_found' };
        if (g.rules.mode === 'chatters') await fillFromChatters(channelPk, g);
        const [rows] = await pool.execute('SELECT id, platform_user_id, username, tickets, won_at FROM tokes_giveaway_entries WHERE giveaway_id = ?', [g.id]);
        let pool_ = rows.map((e) => ({ ...e, wonAt: e.won_at }));
        let skipped = 0;
        if (g.rules.mode === 'keyword' && g.rules.dropInactive) {
            const before = pool_.filter((e) => !e.wonAt).length;
            pool_ = pool_.filter((e) => e.wonAt || chattedSince(channelPk, e.platform_user_id, g.rules.activeMinutes));
            skipped = before - pool_.filter((e) => !e.wonAt).length;
        }
        // A follower gate is checked for the chatters mode at the draw: someone who fails it is skipped (up to 10 tries).
        let pick = null;
        for (let i = 0; i < 10; i++) {
            pick = pickWeighted(pool_, rand);
            if (!pick || g.rules.mode !== 'chatters' || !g.rules.followersOnly) break;
            if (await followGate(g, channelPk, pick.platform_user_id, {}) === 'ok') break;
            pool_ = pool_.filter((e) => e !== pick);
            pick = null;
        }
        if (!pick) return { ok: false, error: rows.length ? (skipped ? 'nobody_active' : 'everyone_won') : (g.rules.mode === 'chatters' ? 'nobody_chatting' : 'no_entries') };
        // won_at orders the winners (ORDER BY won_at, id). Two draws in the same millisecond would tie and fall back to
        // entry order, so a redraw is stamped at least 1 ms after this giveaway's last win. The derived table lets
        // MariaDB read the table it is updating.
        await pool.execute(`UPDATE tokes_giveaway_entries SET won_at = GREATEST(NOW(3), COALESCE((SELECT m FROM (SELECT MAX(won_at) + INTERVAL 1000 MICROSECOND AS m
                            FROM tokes_giveaway_entries WHERE giveaway_id = ?) last_win), NOW(3))) WHERE id = ? AND won_at IS NULL`, [g.id, pick.id]);
        await pool.execute("UPDATE tokes_giveaways SET status = 'drawn', winner_username = ?, closed_at = COALESCE(closed_at, NOW()) WHERE id = ?", [pick.username, g.id]);
        clear(channelPk);
        const winner = { name: pick.username, userId: String(pick.platform_user_id), tickets: Number(pick.tickets) || 1 };
        if (g.rules.claimSeconds) startClaim(channelPk, g, pick, claims.get(g.id)?.rerolls || 0);
        return { ok: true, winner, entries: rows.length, skipped, claimSeconds: g.rules.claimSeconds || 0 };
    }

    // ── claim or draw again ──
    function startClaim(channelPk, g, pick, rerolls) {
        const old = claims.get(g.id);
        if (old?.timer) clearTimeout(old.timer);
        const c = { channelPk: Number(channelPk), giveawayId: g.id, entryId: pick.id, userId: String(pick.platform_user_id), name: pick.username, until: now() + g.rules.claimSeconds * 1000, rerolls, status: 'waiting', timer: null, title: g.title };
        claims.set(g.id, c);
        if (timers) { c.timer = setTimeout(() => { expireClaim(g.id).catch(() => {}); }, g.rules.claimSeconds * 1000); c.timer.unref?.(); }
        return c;
    }
    /** The winner did not answer in time: forfeit, and draw again (up to 5 times). Announced in chat when a sender is set. */
    async function expireClaim(giveawayId) {
        const c = claims.get(giveawayId);
        if (!c || c.status !== 'waiting') return null;
        c.status = 'forfeit';
        await pool.execute("UPDATE tokes_giveaway_entries SET claim_status = 'forfeit' WHERE id = ?", [c.entryId]).catch(() => {});
        const tell = async (text) => { if (typeof say === 'function') { try { await say(c.channelPk, text); } catch { /* best effort */ } } };
        if (c.rerolls >= GIVEAWAY_LIMITS.rerolls) { await tell(`@${c.name} did not claim ${c.title} in time, and that was the last redraw.`); return { rerolled: false }; }
        const r = await draw(c.channelPk, giveawayId);
        if (!r.ok) { await tell(`@${c.name} did not claim ${c.title} in time, and nobody else is left to draw.`); return { rerolled: false, error: r.error }; }
        const next = claims.get(giveawayId);
        if (next && next !== c) next.rerolls = c.rerolls + 1;
        await tell(`@${c.name} did not claim it in time. New winner: @${r.winner.name}! Say something in chat within ${next ? Math.round((next.until - now()) / 1000) : ''} seconds to claim ${c.title}.`);
        return { rerolled: true, winner: r.winner };
    }

    /**
     * Every chat line (after noteChat): the waiting winner claims by saying anything; in the number mode, an eligible viewer's
     * number guess. → the chat line to answer with, or null.
     */
    async function onMessage(channelPk, userId, username, message, roles = {}) {
        for (const c of claims.values()) {
            if (c.channelPk !== Number(channelPk) || c.status !== 'waiting' || c.userId !== String(userId)) continue;
            if (c.until < now()) continue;
            c.status = 'claimed';
            if (c.timer) clearTimeout(c.timer);
            await pool.execute("UPDATE tokes_giveaway_entries SET claim_status = 'claimed' WHERE id = ?", [c.entryId]).catch(() => {});
            return `@${username} claimed ${c.title}. Congratulations!`;
        }
        const n = numberGuess(message);
        if (n == null) return null;
        const g = await getActive(channelPk);
        if (!g || g.rules.mode !== 'number' || !g.rules.secret || roles.broadcaster) return null;
        const k = `${g.id}:${userId}`;
        if (now() - (guesses.get(k) || 0) < GUESS_GAP_MS) return null;
        if (guesses.size > 50_000) guesses.clear();
        guesses.set(k, now());
        if (entryDecision(g.rules, roles, { wonRecently: await wonSince(channelPk, userId, g.rules.skipWinnersDays) }) !== 'ok') return null;
        if (await followGate(g, channelPk, userId, roles) !== 'ok') return null;
        await pool.execute(`INSERT IGNORE INTO tokes_giveaway_entries (giveaway_id, platform_user_id, username, tickets, is_sub)
                            SELECT id, ?, ?, 1, ? FROM tokes_giveaways WHERE id = ? AND status = 'active'`, [String(userId), String(username || '').slice(0, 100), roles.sub ? 1 : 0, g.id]);
        if (n !== g.rules.secret) return null;
        // First right guess wins: only one line can flip the giveaway from active to drawn.
        const [u] = await pool.execute("UPDATE tokes_giveaways SET status = 'drawn', winner_username = ?, closed_at = NOW() WHERE id = ? AND status = 'active'", [String(username || '').slice(0, 100), g.id]);
        if (!u.affectedRows) return null;
        await pool.execute('UPDATE tokes_giveaway_entries SET won_at = NOW(3) WHERE giveaway_id = ? AND platform_user_id = ? AND won_at IS NULL', [g.id, String(userId)]);
        clear(channelPk);
        const [[e]] = await pool.execute('SELECT id, platform_user_id, username, tickets FROM tokes_giveaway_entries WHERE giveaway_id = ? AND platform_user_id = ?', [g.id, String(userId)]);
        if (g.rules.claimSeconds && e) startClaim(channelPk, g, e, 0);
        return `@${username} guessed it: ${n}! They win ${g.title}.${g.rules.claimSeconds ? ` Say something in chat within ${g.rules.claimSeconds} seconds to claim it.` : ''}`;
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
        const [list] = await pool.execute(`SELECT * FROM tokes_giveaway_entries WHERE giveaway_id = ? ORDER BY id DESC LIMIT ${GIVEAWAY_LIMITS.entrants}`, [g.id]);
        const [won] = await pool.execute('SELECT * FROM tokes_giveaway_entries WHERE giveaway_id = ? AND won_at IS NOT NULL ORDER BY won_at, id', [g.id]);
        const real = won.filter((w) => w.claim_status !== 'forfeit');
        const c = claims.get(g.id);
        return {
            id: g.id, title: g.title, keyword: g.keyword, status: g.status, rules: g.rules, createdAt: iso(g.created_at), closedAt: iso(g.closed_at),
            entries: Number(cnt.n) || 0, tickets: Number(cnt.t) || 0, subscribers: Number(cnt.s) || 0,
            entrants: list.map((e) => ({ name: e.username, tickets: Number(e.tickets) || 1, sub: !!e.is_sub, won: !!e.won_at && e.claim_status !== 'forfeit', forfeit: e.claim_status === 'forfeit' })),
            winners: won.length ? real.map((w) => ({ name: w.username, at: iso(w.won_at), claimed: w.claim_status === 'claimed' })) : (g.winner_username ? [{ name: g.winner_username, at: iso(g.closed_at) }] : []),
            forfeits: won.filter((w) => w.claim_status === 'forfeit').map((w) => w.username),
            claim: c ? { name: c.name, status: c.status, until: new Date(c.until).toISOString(), rerolls: c.rerolls } : null,
        };
    }
    /** Past giveaways, newest first: title, keyword, status, entries and winners. */
    async function history(channelPk, limit = GIVEAWAY_LIMITS.history) {
        const n = Math.min(GIVEAWAY_LIMITS.history, Math.max(1, Number(limit) || GIVEAWAY_LIMITS.history));
        const claimCol = await hasClaimColumn();
        const [rows] = await pool.execute(
            `SELECT g.id, g.title, g.keyword, g.status, g.winner_username, g.created_at, g.closed_at,
                    (SELECT COUNT(*) FROM tokes_giveaway_entries e WHERE e.giveaway_id = g.id) AS entries,
                    (SELECT GROUP_CONCAT(e.username ORDER BY e.won_at, e.id SEPARATOR '\n') FROM tokes_giveaway_entries e WHERE e.giveaway_id = g.id AND e.won_at IS NOT NULL${claimCol ? " AND (e.claim_status IS NULL OR e.claim_status <> 'forfeit')" : ''}) AS winners
             FROM tokes_giveaways g WHERE g.channel_id = ? ORDER BY g.id DESC LIMIT ${n}`, [Number(channelPk)]);
        return rows.map((g) => ({
            id: g.id, title: g.title, keyword: g.keyword, status: g.status, entries: Number(g.entries) || 0, createdAt: iso(g.created_at), closedAt: iso(g.closed_at),
            winners: g.winners ? String(g.winners).split('\n') : (g.winner_username ? [g.winner_username] : []),
        }));
    }

    return { getActive, tryEnter, shouldTell, clear, open, get, close, draw, current, detail, history, noteChat, recentChatters, onMessage, expireClaim,
        stopTimers() { for (const c of claims.values()) if (c.timer) clearTimeout(c.timer); }, _state: { chatters, claims } };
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

/** The channel's tokes_channels row and the stream bot profile that linked it (or nulls). */
async function channelProfile(pool, channelPk, getSb) {
    const [[row]] = await pool.execute('SELECT platform, channel_id, channel_name FROM tokes_channels WHERE id = ?', [Number(channelPk)]);
    if (!row) return { row: null, sb: null, profileId: null };
    const sb = await getSb();
    const [p] = await sb.store.profilesForChannel(row.platform, String(row.channel_id));
    return { row, sb, profileId: p?.profileId || null };
}
/** Regular luck: minutes this viewer has watched the channel, from the stream bot's viewer records (0 when unknown). */
export function makeWatchLookup({ pool, getSb = async () => (await import('../../core/stream-bot/index.js')).getStreamBot() }) {
    return async function watchMinutesOf(channelPk, userId) {
        const { row, sb, profileId } = await channelProfile(pool, channelPk, getSb);
        const vs = sb?.viewers?.vstore;
        if (!row || !profileId || !vs || !(await vs.available())) return 0;
        const v = await vs.byAccount(profileId, row.platform, String(userId));
        return v ? (await vs.person(profileId, v.id))?.totals?.watchMinutes || 0 : 0;
    };
}
/** The channel's bots, for the chatters mode. */
export function makeBotLookup({ pool, getSb = async () => (await import('../../core/stream-bot/index.js')).getStreamBot() }) {
    return async function botsOf(channelPk) {
        const { sb, profileId } = await channelProfile(pool, channelPk, getSb);
        return profileId ? sb?.viewers?.service?.botsFor(profileId) ?? null : null;
    };
}
/** A line in the channel's chat through the stream bot (the streamer's own bot account when linked, else CertiFried's). */
export function makeChannelSay({ pool, getSb = async () => (await import('../../core/stream-bot/index.js')).getStreamBot() }) {
    return async function say(channelPk, text) {
        const { row, sb, profileId } = await channelProfile(pool, channelPk, getSb);
        if (!row || !profileId) return { ok: false };
        return sb.io.sendChat({ profileId, platform: row.platform, channelId: String(row.channel_id), login: row.channel_name, text: String(text).slice(0, 480) });
    };
}

const live = makeGiveaways({ pool: realPool, followCheck: makeTwitchFollowCheck({ pool: realPool }), watchMinutesOf: makeWatchLookup({ pool: realPool }), botsOf: makeBotLookup({ pool: realPool }), say: makeChannelSay({ pool: realPool }) });
export const getActiveGiveaway = live.getActive;
export const tryEnterGiveaway = live.tryEnter;
export const shouldTellGiveaway = live.shouldTell;
export const clearGiveawayCache = live.clear;
export const giveaways = live;
