/*
 * When a Question of the Day channel posts. Pure: rows of qotd_channels in, times out (tests/qotd-schedule.test.js).
 *
 * A channel posts once per day of its own time zone, at its time (every day, or on chosen weekdays), or every so many minutes. A question
 * that was missed because the bot was away is posted later the same day. A channel that was just added, moved to another time or switched on
 * again has missed nothing: its times count from schedule_set_at on (core/qotd-channels.js writes it).
 */
import logger from '../utils/logger.js';
import { zonedTimeToUtc } from './scheduled-announcements-manager.js';

export const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DAY_ALIASES = {
    sun: 'sunday', mon: 'monday', tue: 'tuesday', tues: 'tuesday', wed: 'wednesday', weds: 'wednesday',
    thu: 'thursday', thur: 'thursday', thurs: 'thursday', fri: 'friday', sat: 'saturday',
};
const DAY_MS = 86_400_000;

/**
 * The wall-clock date, weekday and minute-of-day for `when` in an IANA timezone.
 * The server runs on UTC, so without this a channel set to "12:00 America/New_York"
 * posted at 12:00 UTC (and the timezone column did nothing). Bad names fall back to UTC.
 */
export function localParts(when, timeZone) {
    let fmt;
    try {
        fmt = new Intl.DateTimeFormat('en-US', {
            timeZone: timeZone || 'UTC', hourCycle: 'h23',
            year: 'numeric', month: '2-digit', day: '2-digit',
            weekday: 'long', hour: '2-digit', minute: '2-digit',
        });
    } catch {
        logger.warn('[QOTD] Unknown timezone, using UTC', { timeZone });
        return localParts(when, 'UTC');
    }
    const p = Object.fromEntries(fmt.formatToParts(when).map((x) => [x.type, x.value]));
    return {
        date: `${p.year}-${p.month}-${p.day}`,
        weekday: p.weekday.toLowerCase(),
        minute: Number(p.hour) * 60 + Number(p.minute),
    };
}

/**
 * schedule_days holds names ("monday"), short names ("mon", "thurs") or numbers (0 = Sunday),
 * as a JSON array, an array, or comma/space-separated text. Returns full names in week order.
 */
export function parseDays(raw) {
    if (raw === null || raw === undefined || raw === '') return [];
    let list = raw;
    if (!Array.isArray(list)) {
        try { list = JSON.parse(raw); } catch { list = String(raw).split(/[\s,]+/); }
        if (!Array.isArray(list)) list = [list];
    }
    const found = new Set();
    for (const d of list) {
        const s = String(d).trim().toLowerCase();
        if (!s) continue;
        const bare = s.replace(/s$/, ''); // "mondays", "thurs"
        const day = /^[0-6]$/.test(s) ? DAY_NAMES[Number(s)]
            : DAY_NAMES.includes(s) ? s
            : DAY_NAMES.includes(bare) ? bare
            : DAY_ALIASES[s] || DAY_ALIASES[bare] || null;
        if (day) found.add(day);
    }
    return DAY_NAMES.filter((d) => found.has(d));
}

export function isValidTimeZone(tz) {
    if (!tz || typeof tz !== 'string' || tz.length > 50) return false;
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

/** "9:30", "09:30", "09:30:00" → "09:30:00"; anything else → null. */
export function normaliseTime(raw) {
    const m = /^([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/.exec(String(raw ?? '').trim());
    return m ? `${m[1].padStart(2, '0')}:${m[2]}:00` : null;
}

const capital = (word) => word[0].toUpperCase() + word.slice(1);

/** Days as people read them: "Monday", "Monday and Thursday", "Every day". */
export function describeDays(days) {
    const list = parseDays(days);
    if (list.length === 7) return 'Every day';
    const names = list.map(capital);
    return names.length <= 1 ? (names[0] || 'No days set') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** "Every day at 09:00", "Monday and Thursday at 09:00", "Every 6 hours", "Every 90 minutes" */
export function scheduleText(row) {
    if (row.schedule_type === 'custom') {
        const m = Number(row.custom_interval_minutes) || 0;
        return m === 60 ? 'Every hour' : m && m % 60 === 0 ? `Every ${m / 60} hours` : `Every ${m} minutes`;
    }
    return `${row.schedule_type === 'weekly' ? describeDays(row.schedule_days) : 'Every day'} at ${String(row.schedule_time || '09:00').slice(0, 5)}`;
}

/** "Europe/Berlin", "America/New York" */
export const zoneName = (timeZone) => String(timeZone || 'UTC').replace(/_/g, ' ');

/** "today, 09:00", "tomorrow, 09:00", "Monday, 09:00" or "Monday 4 January, 09:00", on the clock of that time zone. */
export function whenText(at, timeZone, now = new Date()) {
    if (at <= now) return 'in a few minutes';
    const today = localParts(now, timeZone), then = localParts(at, timeZone);
    const day = new Date(`${then.date}T00:00:00Z`);
    const days = Math.round((day - Date.parse(`${today.date}T00:00:00Z`)) / DAY_MS);
    const name = days === 0 ? 'today' : days === 1 ? 'tomorrow'
        : `${capital(then.weekday)}${days < 7 ? '' : ` ${day.getUTCDate()} ${day.toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' })}`}`;
    return `${name}, ${String(Math.floor(then.minute / 60)).padStart(2, '0')}:${String(then.minute % 60).padStart(2, '0')}`;
}

const dateOf = (v) => { const d = v ? new Date(v) : null; return d && !Number.isNaN(d.getTime()) ? d : null; };
/** When the schedule was set as it is now; rows from before migration 705 know only when the channel was added. */
const setAt = (row) => dateOf(row.schedule_set_at ?? row.created_at);
const minuteOf = (row) => { const [h, m] = String(row.schedule_time || '09:00').split(':').map(Number); return h * 60 + (m || 0); };
const everyMs = (row) => (Number(row.custom_interval_minutes) || 0) * 60_000;
const lastCounted = (row) => { const times = [dateOf(row.last_posted_at), setAt(row)].filter(Boolean).map(Number); return times.length ? Math.max(...times) : null; };

/**
 * Should this channel post now?
 *
 * Daily and weekly compare calendar days in the channel's timezone. The old "24 hours since the last post" test let each post land one
 * scheduler tick (5 min) later than the one before, so channels crept later every day.
 * @param {object} row  a row of qotd_channels
 * @param {Date} [now]
 */
export function shouldPost(row, now = new Date()) {
    if (!row.enabled) return false;
    if (row.schedule_type === 'custom') {
        const from = lastCounted(row);
        return everyMs(row) > 0 && (from === null || now - from >= everyMs(row));
    }
    if (row.schedule_type !== 'daily' && row.schedule_type !== 'weekly') return false;

    const tz = row.timezone || 'UTC';
    const today = localParts(now, tz), minute = minuteOf(row);
    if (today.minute < minute) return false;
    if (row.schedule_type === 'weekly') {
        const days = parseDays(row.schedule_days);
        if (!days.length) {
            logger.warn('[QOTD] Weekly channel has no days set', { channelId: row.channel_id });
            return false;
        }
        if (!days.includes(today.weekday)) return false;
    }
    const posted = dateOf(row.last_posted_at), set = setAt(row);
    if (posted && localParts(posted, tz).date === today.date) return false;   // once per local calendar day
    const since = set && localParts(set, tz);
    return !(since && since.date === today.date && since.minute >= minute);   // today's time was over when it was set: tomorrow's counts
}

/** When this channel posts next, or null when it never does. What is due now comes with the next check, within 5 minutes. */
export function nextPostAt(row, now = new Date()) {
    if (!row.enabled) return null;
    if (shouldPost(row, now)) return now;
    if (row.schedule_type === 'custom') return everyMs(row) > 0 ? new Date(lastCounted(row) + everyMs(row)) : null;
    const days = row.schedule_type === 'daily' ? DAY_NAMES : row.schedule_type === 'weekly' ? parseDays(row.schedule_days) : [];
    const tz = isValidTimeZone(row.timezone) ? row.timezone : 'UTC';
    const today = localParts(now, tz), minute = minuteOf(row), posted = dateOf(row.last_posted_at);
    const over = today.minute >= minute || (posted && localParts(posted, tz).date === today.date);
    const [y, m, d] = today.date.split('-').map(Number);
    for (let i = over ? 1 : 0; i <= 7; i++) {
        const day = new Date(Date.UTC(y, m - 1, d + i));
        if (days.includes(DAY_NAMES[day.getUTCDay()])) return zonedTimeToUtc(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), Math.floor(minute / 60), minute % 60, tz);
    }
    return null;
}
