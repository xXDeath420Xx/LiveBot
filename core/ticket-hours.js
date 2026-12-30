/**
 * Opening hours of a ticket panel (migration 663), in the server's time zone. They only decide about new tickets: in one that is open
 * the member can always write.
 *
 *   ticket_panels.open_hours     JSON, one entry for each day from Sunday: ["09:00", "17:00"], or null for closed. NULL: always open.
 *                                An end before the start is on the next day; the same time twice is open all day.
 *   ticket_panels.closed_text    what the member reads when they press the panel's button outside these hours
 *   ticket_panels.closed_action  'open': the ticket opens all the same, with that text in its first message. Else no new ticket.
 */
import { clockInZone, formatTimeInZone, getGuildTimezone, isIanaTimezone, parseLegacyOffset } from '../utils/guild-timezone.js';
import { localToUtc } from './recurrence-rule.js';

export const CLOSED_TEXT = 'The support team is not here right now.';
export const CLOSED_TEXT_MAX = 1000;
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DAY = 24 * 60;

const minutesOf = (time) => { const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(time ?? '').trim()); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };

/** The saved hours as [start, length] in minutes for each day from Sunday (null: closed), or null for a panel that is always open. */
export function parseOpenHours(raw) {
    let list = raw;
    if (typeof raw === 'string') { try { list = JSON.parse(raw); } catch { return null; } }
    if (!Array.isArray(list) || list.length !== 7) return null;
    const hours = list.map((day) => {
        const [from, to] = Array.isArray(day) ? day.map(minutesOf) : [null, null];
        return from == null || to == null ? null : [from, (to - from + DAY) % DAY || DAY];
    });
    return hours.some(Boolean) ? hours : null;
}

/** Check the hours the page sends. Returns { value } for the column, or { error }. */
export function cleanOpenHours(raw) {
    if (raw == null || raw === '') return { value: null };
    if (!Array.isArray(raw) || raw.length !== 7) return { error: 'The opening hours need one entry for each day of the week.' };
    const days = [];
    for (const [i, day] of raw.entries()) {
        const [from = '', to = ''] = (Array.isArray(day) ? day : []).map((time) => String(time ?? '').trim());
        if (!from && !to) { days.push(null); continue; }
        if (minutesOf(from) === null || minutesOf(to) === null) return { error: `${DAYS[i]} needs an opening and a closing time. Leave both empty if it is closed.` };
        days.push([from, to]);
    }
    return days.some(Boolean) ? { value: JSON.stringify(days) } : { error: 'Give at least one day opening hours, or switch them off.' };
}

/** Is it open at this time on the wall ({ weekday, minutes }, utils/guild-timezone.js clockInZone)? */
export function isOpen(hours, { weekday, minutes }) {
    const covers = (day, at) => !!day && at >= day[0] && at < day[0] + day[1];
    return covers(hours[weekday], minutes) || covers(hours[(weekday + 6) % 7], minutes + DAY);   // or yesterday's, past midnight
}

/** The next time it opens, in milliseconds. */
export function nextOpening(hours, tz, now = Date.now()) {
    const { weekday, minutes } = clockInZone(now, tz);
    const [month, day, year] = formatTimeInZone(now, tz, { year: 'numeric', month: 'numeric', day: 'numeric' }).split('/').map(Number);
    for (let ahead = 0; ahead <= 7; ahead++) {
        const start = hours[(weekday + ahead) % 7]?.[0];
        if (start === undefined || (ahead === 0 && start <= minutes)) continue;
        return isIanaTimezone(tz) ? localToUtc(year, month, day + ahead, 0, start, tz) : Date.UTC(year, month - 1, day + ahead, 0, start) - parseLegacyOffset(tz);
    }
    return null;
}

/** What this panel says to somebody who presses its button now: null while it is open, else { text, refuse } (refuse: no new ticket). */
export async function closedNotice(panel, { now = Date.now(), timezone = getGuildTimezone } = {}) {
    const hours = parseOpenHours(panel?.open_hours);
    if (!hours) return null;
    const tz = await timezone(panel.guild_id);
    if (isOpen(hours, clockInZone(now, tz))) return null;
    const refuse = panel.closed_action !== 'open';
    const at = Math.floor(nextOpening(hours, tz, now) / 1000);
    return { refuse, text: `${panel.closed_text || CLOSED_TEXT}\n${refuse ? 'You can open a ticket again' : 'The team is back'} <t:${at}:F> (<t:${at}:R>).` };
}
