/**
 * XP per member and day, for "This week" and "This month" on a server's level board (/lb/:guildId) and in /level leaderboard
 * (level_xp_daily, migration 701; 29 December 2026). user_levels has totals only, so a week cannot be read from it.
 *
 * Counted is what LevelingManager gives: XP for messages, reactions, streams, achievements, challenges, games and time in voice, and what
 * staff add. Putting somebody on a higher level or total is not earning, so it does not count, and neither does an import. XP that staff
 * take away comes off the latest days, so nobody has more this week than in all. A reset forgets the days of whoever it resets: they start
 * from zero on every board.
 *
 * Days are the server's own (General settings, time zone) and weeks start on Monday. Voice XP comes when the member leaves the channel, so
 * it is spread over the days they were in it. It is kept apart, as in user_levels, because it does not raise the level.
 *
 * XP per day exists since the migration ran. A week or month that began before that is ranked by messages, which were counted all along.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import configCache from '../utils/configCache.js';
import { getGuildTimezone, getLocalDateParts } from '../utils/guild-timezone.js';
import { mayBeNamedClause } from './privacy-settings.js';

/** period -> what it is called */
export const PERIODS = Object.freeze({ week: 'This week', month: 'This month' });

const DAY_MS = 86_400_000;
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
/** Before migration 701 there is no table: levels work, the boards go by messages. */
const noTable = (err) => err?.code === 'ER_NO_SUCH_TABLE';

const zoneOf = (guildId) => configCache.get('guild_timezone', String(guildId), () => getGuildTimezone(guildId));

/** The date on the server's clock, '2026-12-29'. */
export function localDay(at, tz) {
    const p = getLocalDateParts(at, tz);
    return iso(Date.UTC(p.year, p.month, p.day));
}

/** The first day of this week (Monday) or this month on the server's clock. */
export function periodStart(period, now, tz) {
    const p = getLocalDateParts(now, tz), today = Date.UTC(p.year, p.month, p.day);
    return iso(period === 'month' ? Date.UTC(p.year, p.month, 1) : today - ((p.weekday + 6) % 7) * DAY_MS);
}

/** How the time from start to end falls on the server's days: Map(day -> ms). */
export function daysBetween(startMs, endMs, tz) {
    const days = new Map();
    for (let at = startMs; at < endMs;) {
        const p = getLocalDateParts(at, tz);
        const untilMidnight = DAY_MS - ((p.hour * 60 + p.minute) * 60 + p.second) * 1000 - (at % 1000);
        const next = Math.min(endMs, at + Math.max(1000, untilMidnight));
        const day = iso(Date.UTC(p.year, p.month, p.day));
        days.set(day, (days.get(day) ?? 0) + next - at);
        at = next;
    }
    return days;
}

/** Add to a member's day. Never throws: the XP itself is saved by then. */
async function add(guildId, userId, day, xp, voiceXp) {
    try {
        await pool.execute(
            `INSERT INTO level_xp_daily (guild_id, user_id, day, xp, voice_xp) VALUES (?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE xp = xp + VALUES(xp), voice_xp = voice_xp + VALUES(voice_xp)`,
            [String(guildId), String(userId), day, xp, voiceXp]);
    } catch (err) {
        if (!noTable(err)) logger.warn(`[LevelPeriods] XP of the day not saved: ${err.message}`, { guildId });
    }
}

/** XP a member got just now. */
export async function countXp(guildId, userId, xp, at = Date.now()) {
    if (xp > 0) await add(guildId, userId, localDay(at, await zoneOf(guildId)), xp, 0);
}

/** Staff took XP away: it comes off the latest days, and off no day more than it has. */
export async function takeXp(guildId, userId, xp) {
    const [days] = await pool.execute(
        "SELECT DATE_FORMAT(day, '%Y-%m-%d') AS day, xp FROM level_xp_daily WHERE guild_id = ? AND user_id = ? AND xp > 0 ORDER BY day DESC",
        [String(guildId), String(userId)]).catch((err) => { if (!noTable(err)) logger.warn(`[LevelPeriods] XP of the day not read: ${err.message}`, { guildId }); return [[]]; });
    for (let left = xp, i = 0; left > 0 && i < days.length; i++) {
        const n = Math.min(left, Number(days[i].xp));
        left -= n;
        await add(guildId, userId, days[i].day, -n, 0);
    }
}

/** Voice XP for the time from startMs to endMs, spread over the days in between. */
export async function countVoiceXp(guildId, userId, xp, startMs, endMs) {
    if (!(xp > 0)) return;
    const days = [...daysBetween(startMs, endMs, await zoneOf(guildId))];
    let left = xp;
    for (const [i, [day, ms]] of days.entries()) {
        const share = i === days.length - 1 ? left : Math.min(left, Math.round((xp * ms) / (endMs - startMs)));
        left -= share;
        if (share) await add(guildId, userId, day, 0, share);
    }
}

/** After a reset: forget the days of one member, or of everybody except `keep`. */
export async function forgetDays(guildId, { userId = null, keep = [] } = {}) {
    const [who, params] = userId ? ['AND user_id = ?', [userId]] : keep.length ? [`AND user_id NOT IN (${keep.map(() => '?').join(', ')})`, keep] : ['', []];
    await pool.execute(`DELETE FROM level_xp_daily WHERE guild_id = ? ${who}`, [String(guildId), ...params]).catch((err) => { if (!noTable(err)) throw err; });
}

/**
 * Everybody on the board of this week or month, best first (who left the server is still in it: dashboard/services/leaderboard-page.js).
 * Who hid from leaderboards or turned message logging off is not, as on the public board of all time.
 * @returns {Promise<{ period: 'week'|'month', from: string, zone: string, measure: 'xp'|'messages', countedSince: string|null,
 *          rows: { user_id: string, level: number, points: number, voice: number }[] }>}
 *          points: XP with voice XP in it, or messages; voice: how much of it is voice XP
 */
export async function loadPeriodBoard(guildId, period, { now = Date.now() } = {}) {
    const g = String(guildId), zone = await zoneOf(g), from = periodStart(period, now, zone);
    const [[first]] = await pool.execute("SELECT DATE_FORMAT(MIN(day), '%Y-%m-%d') AS day FROM level_xp_daily").catch((err) => { if (noTable(err)) return [[{}]]; throw err; });
    const countedSince = first?.day ?? null;
    const measure = countedSince && countedSince < from ? 'xp' : 'messages';
    const [rows] = await pool.execute(measure === 'xp'
        ? `SELECT d.user_id, MAX(l.level) AS level, SUM(d.xp) + SUM(d.voice_xp) AS points, SUM(d.voice_xp) AS voice
             FROM level_xp_daily d LEFT JOIN user_levels l ON l.guild_id = d.guild_id AND l.user_id = d.user_id
            WHERE d.guild_id = ? AND d.day >= ? AND ${mayBeNamedClause('d.user_id')}
            GROUP BY d.user_id HAVING points > 0 ORDER BY points DESC, d.user_id`
        : `SELECT s.user_id, MAX(l.level) AS level, SUM(s.message_count) AS points, 0 AS voice
             FROM message_stats s JOIN user_levels l ON l.guild_id = s.guild_id AND l.user_id = s.user_id
            WHERE s.guild_id = ? AND s.stat_date >= ? AND ${mayBeNamedClause('s.user_id')}
            GROUP BY s.user_id ORDER BY points DESC, s.user_id`, [g, from]);
    return {
        period, from, zone, measure, countedSince,
        rows: rows.map((r) => ({ user_id: String(r.user_id), level: Number(r.level) || 0, points: Number(r.points) || 0, voice: Number(r.voice) || 0 })),
    };
}

const dateText = (day, options) => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', ...options });

/** 'Since Monday 28 December (Europe/Amsterdam)', and why it goes by messages while it does. */
export function boardNote({ from, zone, measure, countedSince }) {
    const since = `Since ${dateText(from, { weekday: 'long', day: 'numeric', month: 'long' })} (${zone.replace(/_/g, ' ')}).`;
    if (measure === 'xp') return since;
    return `${since} Ranked by messages, because ${countedSince ? `XP per day is only counted since ${dateText(countedSince, { day: 'numeric', month: 'long' })}` : 'XP per day is not counted yet'}.`;
}
