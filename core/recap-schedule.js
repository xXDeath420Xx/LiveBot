/**
 * When a server's weekly recap is due (core/weekly-recap-manager.js). Day and hour are the server's own, in its timezone
 * (General settings). Pure, so the calendar rules are tested without a database: tests/recap-schedule.test.js.
 *
 * config.day_of_week: 0 = Sunday ... 6 = Saturday; config.hour: 0-23. Both used to go through `Number(x) || default`, so
 * Sunday was posted on Monday and midnight at 9:00.
 */
import { zoneParts } from './insights/insights-logic.js';

const HOUR = 3_600_000;
export const WEEK_MS = 7 * 24 * HOUR;
export const RECAP_DAYS = Object.freeze(['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']);

const whole = (v, min, max, fallback) => { const n = v === null || v === undefined || v === '' ? NaN : Number(v); return Number.isInteger(n) && n >= min && n <= max ? n : fallback; };
export const recapDay = (config) => whole(config?.day_of_week, 0, 6, 1);
export const recapHour = (config) => whole(config?.hour, 0, 23, 9);

/** Is `ms` the start of the first hour of the recap day at or after the recap hour? (That hour may not exist on the day the clocks change.) */
function isDue(ms, day, hour, zone) {
    const at = zoneParts(ms, zone);
    if (at.weekday !== day || at.hour < hour) return false;
    const before = zoneParts(ms - HOUR, zone);
    return before.weekday !== day || before.hour < hour;
}

/** The start of the local hour holding `now`. */
const hourStart = (now, zone) => Math.floor(now / 60_000) * 60_000 - zoneParts(now, zone).minute * 60_000;

/** The latest scheduled time at or before `now`, and the next one after it (ms). */
export function recapTimes(config, zone, now = Date.now()) {
    const day = (recapDay(config) + 6) % 7;      // zoneParts counts from Monday
    const hour = recapHour(config);
    const start = hourStart(now, zone);
    let last = null; let next = null;
    for (let i = 0; i <= 8 * 24 && last === null; i++) if (isDue(start - i * HOUR, day, hour, zone)) last = start - i * HOUR;
    for (let i = 1; i <= 8 * 24 && next === null; i++) if (isDue(start + i * HOUR, day, hour, zone)) next = start + i * HOUR;
    return { last, next };
}

/**
 * What to do for a server now.
 *   'start'  just switched on or rescheduled (nothing recorded yet): remember the slot that has passed and wait for the
 *            next one, instead of posting at once
 *   'post'   the slot at `due` has not been posted
 *   'wait'   this week's is done
 */
export function recapAction(config, zone, now = Date.now()) {
    const { last, next } = recapTimes(config, zone, now);
    const posted = config?.last_posted_at ? new Date(config.last_posted_at).getTime() : null;
    if (posted === null || Number.isNaN(posted)) return { action: 'start', due: last, next };
    return posted < last ? { action: 'post', due: last, next } : { action: 'wait', due: last, next };
}

export default { recapTimes, recapAction, recapDay, recapHour, RECAP_DAYS, WEEK_MS };
