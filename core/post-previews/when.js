/*
 * Times in the sentences of the previews: in the server's own time zone, as a person would say them.
 */
import { formatTimeInZone, getGuildTimezone, getLocalDateParts } from '../../utils/guild-timezone.js';

const DAY_MS = 86_400_000;

/** "today 09:00, your server's time", "tomorrow ...", "Monday ...", and from a week on with the date: "Monday 9 February, 09:00, ...". */
export async function serverTime(guildId, date, now = Date.now()) {
    const zone = await getGuildTimezone(guildId);
    const day = (at) => { const p = getLocalDateParts(new Date(at), zone); return Date.UTC(p.year, p.month, p.day) / DAY_MS; };
    const part = (options) => formatTimeInZone(date, zone, options);
    const away = day(date) - day(now);
    const weekday = part({ weekday: 'long' });
    const when = away === 0 ? 'today' : away === 1 ? 'tomorrow' : away < 7 ? weekday : `${weekday} ${part({ day: 'numeric' })} ${part({ month: 'long' })},`;
    return `${when} ${part({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}, your server's time`;
}

/** The day of something that is over, for "made from": "12 December", or "12 December 2025" when that is not this year. */
export function dayOf(date, now = new Date()) {
    const d = new Date(date);
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', ...(d.getUTCFullYear() === now.getUTCFullYear() ? {} : { year: 'numeric' }), timeZone: 'UTC' });
}

/** "15 minutes", "an hour", "2 hours". */
export function span(minutes) {
    if (minutes < 60) return minutes === 1 ? 'a minute' : `${minutes} minutes`;
    const hours = Math.round(minutes / 60);
    return hours === 1 ? 'an hour' : `${hours} hours`;
}
