/*
 * Stream bot, YouTube: the daily quota guard (design §13.3).
 *
 * Google gives a project 10,000 units a day (YOUTUBE_STREAM_BOT_DAILY_UNITS when the project has more), reset at midnight
 * Pacific time. Every call is priced (config.js QUOTA_COST) and counted here before it is made, per day and per profile, and
 * written to stream_bot_youtube_quota every 30 seconds so a restart does not forget what was spent.
 *
 *   level   share of the day used   what changes
 *   normal  under 60 %               chat is read continuously (a stream connection right after the last)
 *   slow    60 % to 85 %             a 20 s pause between chat connections (about a third of the cost; chat arrives in bursts)
 *   critical 85 % to 97 %            a 60 s pause; nothing is sent, deleted or banned, except by chat protection
 *   exhausted 97 % or Google said quotaExceeded   nothing is called until the reset; the dashboard says when that is
 *
 * Reading (chat, live checks) comes first. What people do on YouTube (ACTIONS: a line, a deleted message, a time-out …) gets what
 * reading leaves: at most 40 % of the day, and never the last 15 %. One channel may use a quarter of that (its share), so that
 * nobody uses the day up for the others. Chat protection (a lockdown, the AI guard, an automation acting on the chat line that
 * started it) counts too, but it goes on as long as anything is left.
 *
 *   createQuotaGuard({ dailyUnits, now, persist? })
 *     .allow(method, profileId, { protection? }) → { ok, level, reason?, says? }   without spending. reason: exhausted | rest | share
 *                               | unknown_method; says: the refusal in a sentence, with when it starts again
 *     .spend(method, profileId, { protection? }) → the same; counts it when allowed
 *     .markExhausted()          Google answered quotaExceeded
 *     .level() / .gapMs() / .pollFloorMs() / .load() / .flush()
 *     .status(profileId)        → the day, and mine: { used, limit, note } the channel's share; note is what its pages show: a refusal,
 *                               the numbers once more than half is used, else ''
 *   mostPerChannel(dailyUnits) → the largest share a channel can have in a day
 *   pacificDay(ms) → 'YYYY-MM-DD';  nextPacificMidnight(ms) → ms
 */
import { QUOTA_COST } from './config.js';

export const LEVELS = Object.freeze({ slow: 0.60, critical: 0.85, exhausted: 0.97 });
const GAP_MS = Object.freeze({ normal: 0, slow: 20_000, critical: 60_000, exhausted: 5 * 60_000 });
const POLL_FLOOR_MS = Object.freeze({ normal: 10_000, slow: 30_000, critical: 60_000, exhausted: 5 * 60_000 });
const FLUSH_MS = 30_000;
/** Of the day: what all actions together may use at most, the end of the day that stays with reading, and one channel's part of the actions. */
const ACTIONS_MOST = 0.40;
const READING_LAST = 1 - LEVELS.critical;
const ONE_CHANNEL = 0.25;
/** Calls that somebody asked for, as opposed to our own reading. */
const ACTIONS = Object.freeze({
    'liveChatMessages.insert': 'A line',
    'liveChatMessages.delete': 'Deleting a message',
    'liveChatBans.insert': 'A time-out or ban',
    'liveBroadcasts.update': 'Changing the title',
    'liveChatMessages.poll': 'A poll',
    'liveChatMessages.transition': 'Ending a poll',
});
const LINE = QUOTA_COST['liveChatMessages.insert'];
const BAN = QUOTA_COST['liveChatBans.insert'];
const AGAIN = ' It starts again at midnight Pacific time.';
export const USED_UP = `Today's YouTube allowance is used up for all of CertiFried.${AGAIN}`;
const units = (n) => Math.floor(n).toLocaleString('en-US');
export const mostPerChannel = (dailyUnits) => Math.floor(dailyUnits * ACTIONS_MOST * ONE_CHANNEL);

const pacific = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' });
/** The Pacific calendar day a moment falls on (Google's quota day). */
export function pacificDay(ms = Date.now()) { return pacific.format(new Date(ms)); }

/** The next midnight in Los Angeles after `ms` (the quota reset), found by stepping (DST-safe). */
export function nextPacificMidnight(ms = Date.now()) {
    const today = pacificDay(ms);
    let lo = ms;
    let hi = ms + 26 * 3600_000;
    while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (pacificDay(mid) === today) lo = mid; else hi = mid;
    }
    return hi;   // the first millisecond of the next Pacific day
}

export const EXPLAIN = Object.freeze({
    normal: 'Chat is read continuously.',
    slow: 'More than 60% of today\'s YouTube allowance is used, so chat is read in bursts with a 20-second pause between them. Replies may be a little slower.',
    critical: 'More than 85% of today\'s YouTube allowance is used: chat is read once a minute, and until the reset only chat protection still acts on YouTube.',
    exhausted: 'Today\'s YouTube allowance is used up. CertiFried stops calling YouTube until it resets at midnight Pacific time; Twitch and Kick are not affected.',
});

export function createQuotaGuard({ dailyUnits = 10_000, now = () => Date.now(), persist = null, logger = null } = {}) {
    let day = pacificDay(now());
    let used = 0;
    let exhaustedDay = null;
    let acted = 0;                   // the part of `used` that was actions
    const byProfile = new Map();     // profileId -> { units, calls, actions }
    let pending = new Map();         // the same, not yet written
    let timer = null;

    function roll() {
        const d = pacificDay(now());
        if (d !== day) {
            day = d;
            used = 0;
            acted = 0;
            byProfile.clear();
            pending = new Map();
        }
    }
    function count(map, pid, r) {
        const row = map.get(pid) || { units: 0, calls: 0, actions: 0 };
        map.set(pid, { units: row.units + r.units, calls: row.calls + r.calls, actions: row.actions + r.actions });
    }
    /** What reading leaves for actions today, all channels together. */
    const forActions = () => Math.max(0, Math.min(ACTIONS_MOST, 1 - READING_LAST - (used - acted) / dailyUnits) * dailyUnits);
    const shareOf = (pid) => ({ used: byProfile.get(pid)?.actions || 0, limit: Math.floor(forActions() * ONE_CHANNEL + 1e-6) });
    function level() {
        roll();
        if (exhaustedDay === day) return 'exhausted';
        const share = used / dailyUnits;
        if (share >= LEVELS.exhausted) return 'exhausted';
        if (share >= LEVELS.critical) return 'critical';
        if (share >= LEVELS.slow) return 'slow';
        return 'normal';
    }
    function allow(method, profileId = 0, { protection = false } = {}) {
        const cost = QUOTA_COST[method];
        const lv = level();
        const no = (reason, says) => ({ ok: false, level: lv, reason, says });
        if (cost == null) return no('unknown_method', 'CertiFried does not know this YouTube call.');
        const what = ACTIONS[method];
        const last = !!what && protection && exhaustedDay !== day;   // protection may use what the 97 % leave, but not after Google said no
        if ((lv === 'exhausted' && !last) || used + cost > dailyUnits) return no('exhausted', USED_UP);
        if (!what || protection) return { ok: true, level: lv };
        if (acted + cost > forActions()) return no('rest', `${what} has to wait: what is left of today's YouTube allowance is kept for reading chat.${AGAIN}`);
        const mine = shareOf(Number(profileId) || 0);
        const left = mine.limit - mine.used;
        if (cost <= left) return { ok: true, level: lv };
        return no('share', (left < LINE ? 'Your share of today\'s YouTube allowance is used up.'
            : `${what} takes ${cost} units, and your share of today's YouTube allowance has ${units(left)} left.`) + AGAIN);
    }
    function spend(method, profileId = 0, opts = {}) {
        const a = allow(method, profileId, opts);
        if (!a.ok) return a;
        const cost = QUOTA_COST[method];
        const actions = ACTIONS[method] ? cost : 0;
        used += cost;
        acted += actions;
        for (const map of [byProfile, pending]) count(map, Number(profileId) || 0, { units: cost, calls: 1, actions });
        return { ok: true, level: level() };
    }
    function mine(profileId) {
        const s = shareOf(Number(profileId) || 0);
        const refused = [allow('liveChatMessages.insert', profileId), allow('liveChatBans.insert', profileId)].find((a) => !a.ok);
        const numbers = s.used > s.limit / 2 ? `You have used ${units(s.used)} of the ${units(s.limit)} units your channel has for YouTube today.` : '';
        return { ...s, note: [numbers, refused ? refused.says : numbers && `A line or a deleted message takes ${LINE}, a time-out or ban ${BAN}.`].filter(Boolean).join(' ') };
    }
    async function flush() {
        if (!persist || !pending.size) return;
        const batch = pending;
        const d = day;
        pending = new Map();
        try {
            await persist.add(d, [...batch.entries()].map(([profileId, r]) => ({ profileId, ...r })));
        } catch (err) {
            // Put it back: counted in memory either way; the table only survives restarts.
            if (d === day) for (const [pid, r] of batch) count(pending, pid, r);
            try { logger?.warn?.('[StreamBotYouTube] quota log write failed', { error: err?.message }); } catch { /* ignore */ }
        }
    }
    async function load() {
        if (!persist) return;
        roll();
        try {
            const rows = await persist.load(day);
            byProfile.clear();
            for (const r of rows || []) count(byProfile, Number(r.profileId) || 0, { units: Number(r.units) || 0, calls: Number(r.calls) || 0, actions: Number(r.actions) || 0 });
            // What this process spent before load() finished is still in `pending`.
            for (const [pid, r] of pending) count(byProfile, pid, r);
            used = 0;
            acted = 0;
            for (const r of byProfile.values()) { used += r.units; acted += r.actions; }
        } catch { /* table missing: memory only */ }
    }

    return {
        allow, spend, level, load, flush,
        markExhausted() { roll(); exhaustedDay = day; },
        gapMs: () => GAP_MS[level()],
        pollFloorMs: () => POLL_FLOOR_MS[level()],
        status(profileId = null) {
            const lv = level();
            const all = profileId == null ? null : (byProfile.get(Number(profileId)) || { units: 0, calls: 0 });
            return {
                day, used, limit: dailyUnits, share: Math.min(1, used / dailyUnits), level: lv, explanation: EXPLAIN[lv],
                resetAt: new Date(nextPacificMidnight(now())).toISOString(), profileUnits: all ? all.units : null, profileCalls: all ? all.calls : null,
                mine: all ? mine(profileId) : null,
            };
        },
        start() { if (!timer && persist) { timer = setInterval(() => { flush().catch(() => {}); }, FLUSH_MS); timer.unref?.(); } },
        stop() { if (timer) clearInterval(timer); timer = null; },
    };
}

/** stream_bot_youtube_quota as the guard's persistence (prefix for tests). Without migration 713 the actions are not written down. */
export function quotaTable(db, prefix = 'stream_bot_') {
    const T = `\`${prefix}youtube_quota\``;
    const either = async (now, before) => { try { return await now(); } catch (err) { if (err?.code !== 'ER_BAD_FIELD_ERROR') throw err; return before(); } };
    return {
        async load(d) {
            const [rows] = await either(() => db.query(`SELECT profile_id AS profileId, units, calls, action_units AS actions FROM ${T} WHERE day = ?`, [d]),
                () => db.query(`SELECT profile_id AS profileId, units, calls FROM ${T} WHERE day = ?`, [d]));
            return rows;
        },
        async add(d, rows) {
            for (const r of rows) {
                await either(() => db.query(`INSERT INTO ${T} (day, profile_id, units, calls, action_units) VALUES (?, ?, ?, ?, ?)
                                ON DUPLICATE KEY UPDATE units = units + VALUES(units), calls = calls + VALUES(calls), action_units = action_units + VALUES(action_units)`, [d, r.profileId, r.units, r.calls, r.actions || 0]),
                () => db.query(`INSERT INTO ${T} (day, profile_id, units, calls) VALUES (?, ?, ?, ?)
                                ON DUPLICATE KEY UPDATE units = units + VALUES(units), calls = calls + VALUES(calls)`, [d, r.profileId, r.units, r.calls]));
            }
        },
    };
}

export default { createQuotaGuard, quotaTable, pacificDay, nextPacificMidnight, mostPerChannel, LEVELS, EXPLAIN, USED_UP };
