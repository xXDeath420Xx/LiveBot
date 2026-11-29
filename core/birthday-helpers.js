// Pure birthday validation + age helpers. No DB/Discord imports.

const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]; // Feb=29 (leap-born allowed)

/** Parse a clean non-negative integer from text, or null. */
export function parseIntStrict(text) {
    const s = String(text ?? '').trim();
    if (!/^\d+$/.test(s)) return null;
    return parseInt(s, 10);
}

/**
 * Validate a birthday. Year is optional (null/undefined = no year).
 * @returns {{ ok: boolean, error?: string }}
 */
export function validateBirthday(month, day, year) {
    if (!Number.isInteger(month) || month < 1 || month > 12) {
        return { ok: false, error: 'Month must be between 1 and 12.' };
    }
    if (!Number.isInteger(day) || day < 1 || day > DAYS_IN_MONTH[month - 1]) {
        return { ok: false, error: `Day must be between 1 and ${DAYS_IN_MONTH[month - 1]} for that month.` };
    }
    if (year !== null && year !== undefined) {
        const nowYear = new Date().getFullYear();
        if (!Number.isInteger(year) || year < 1900 || year > nowYear) {
            return { ok: false, error: `Year must be between 1900 and ${nowYear} (or leave it blank).` };
        }
        if (nowYear - year > 120) {
            return { ok: false, error: 'That birth year is out of range.' };
        }
    }
    return { ok: true };
}

/**
 * The zone for a server that has not set its own (Core settings → time zone). Until 2026-11-28 every
 * server used it, so servers that never chose a zone keep the times they had.
 */
export const BIRTHDAY_ZONE = 'America/New_York';

const LEGACY_OFFSET = /^UTC([+-])(\d{1,2})(?::(\d{2}))?$/;

/** A legacy "UTC±H[:MM]" setting as minutes east of UTC, or null when it is not one (or out of range). */
function legacyOffsetMinutes(zone) {
    const m = String(zone ?? '').match(LEGACY_OFFSET);
    if (!m) return null;
    const minutes = Number(m[2]) * 60 + Number(m[3] || 0);
    if (minutes > 14 * 60) return null;
    return (m[1] === '-' ? -1 : 1) * minutes;
}

/**
 * The zone a server's birthdays follow: its guild_settings.timezone when that is an IANA zone or a
 * legacy "UTC±H[:MM]" offset (both are what the Core settings page stores), else BIRTHDAY_ZONE.
 */
export function birthdayZone(setting) {
    const zone = String(setting ?? '').trim();
    if (!zone) return BIRTHDAY_ZONE;
    if (legacyOffsetMinutes(zone) !== null) return zone;
    try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return zone; } catch { return BIRTHDAY_ZONE; }
}

/** The birthday role is taken back this long after the announcement that gave it. */
export const BIRTHDAY_ROLE_HOURS = 24;

export function isLeapYear(year) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** The calendar date (year, month 1-12, day) at instant `now` in `zone`. */
export function dateIn(zone = BIRTHDAY_ZONE, now = new Date()) {
    const parts = {};
    for (const p of new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(now)) {
        if (p.type !== 'literal') parts[p.type] = Number(p.value);
    }
    return { year: parts.year, month: parts.month, day: parts.day };
}

/** dateIn for any zone birthdayZone accepts, legacy "UTC±H[:MM]" offsets included. */
export function dateInZone(zone, now = new Date()) {
    const offset = legacyOffsetMinutes(zone);
    if (offset === null) return dateIn(birthdayZone(zone), now);
    const shifted = new Date(now.getTime() + offset * 60_000);
    return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

/** Whole days from `today` ({ year, month, day }) to the next celebration of month/day; 0 = today. */
export function daysUntilBirthday(month, day, today) {
    const on = (year) => Date.UTC(year, month - 1, month === 2 && day === 29 && !isLeapYear(year) ? 28 : day);
    const start = Date.UTC(today.year, today.month - 1, today.day);
    const next = on(today.year) >= start ? on(today.year) : on(today.year + 1);
    return Math.round((next - start) / 86_400_000);
}

/**
 * Every month/day that is some server's "today + d" for d in [fromDays, toDays], across all zones
 * on earth (UTC-12 to UTC+14), 29 February included where the 28th stands for it. Used to narrow the
 * SQL; birthdaysDue / upcomingCardsDue then decide per server.
 */
export function candidateDates(now = new Date(), fromDays = 0, toDays = 0) {
    const seen = new Map();
    for (const edge of [-12 * 60, 14 * 60]) {
        const local = new Date(now.getTime() + edge * 60_000);
        for (let d = fromDays; d <= toDays; d++) {
            const at = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + d));
            for (const b of birthdaysOn({ year: at.getUTCFullYear(), month: at.getUTCMonth() + 1, day: at.getUTCDate() })) {
                seen.set(`${b.month}/${b.day}`, b);
            }
        }
    }
    return [...seen.values()];
}

/**
 * The rows whose birthday is today in their own server's zone and not yet announced for that date.
 * `zoneOf(guildId)` gives the server's zone; `last_announced` is 'YYYY-MM-DD' or null. Each due row
 * comes back with `today` (the server's local date) and `dayIso`.
 */
export function birthdaysDue(rows, zoneOf, now = new Date()) {
    const due = [];
    for (const row of rows) {
        const today = dateInZone(zoneOf(row.guild_id), now);
        if (!birthdaysOn(today).some(b => b.month === Number(row.month) && b.day === Number(row.day))) continue;
        const dayIso = isoDate(today);
        const last = row.last_announced ? String(row.last_announced).slice(0, 10) : null;
        if (last && last >= dayIso) continue;
        due.push({ ...row, today, dayIso });
    }
    return due;
}

/** How far ahead a birthday card opens (and the card channel is hidden from its person). */
export const CARD_LEAD_DAYS = 14;

/** The rows whose birthday is 1 to CARD_LEAD_DAYS days away on their server's local date, with daysUntil. */
export function upcomingCardsDue(rows, zoneOf, now = new Date(), lead = CARD_LEAD_DAYS) {
    const due = [];
    for (const row of rows) {
        const daysUntil = daysUntilBirthday(Number(row.month), Number(row.day), dateInZone(zoneOf(row.guild_id), now));
        if (daysUntil >= 1 && daysUntil <= lead) due.push({ ...row, daysUntil });
    }
    return due;
}

/** The first line of the "sign the card" post. */
export function signingLine(name, daysUntil) {
    return `**${name}**'s birthday is ${daysUntil === 1 ? 'tomorrow' : `in ${daysUntil} days`}!`;
}

/** 'YYYY-MM-DD' for a { year, month, day }. */
export function isoDate({ year, month, day }) {
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * The saved birthdays celebrated on a calendar date. Someone born on 29 February is celebrated on
 * the 28th in years without a 29th; otherwise a date only matches itself.
 */
export function birthdaysOn({ year, month, day }) {
    const out = [{ month, day }];
    if (month === 2 && day === 28 && !isLeapYear(year)) out.push({ month: 2, day: 29 });
    return out;
}

/**
 * The next date (local midnight) a birthday is celebrated, on or after `today` (a local-midnight
 * Date). 29 February falls on the 28th in years without one.
 */
export function nextBirthdayDate(month, day, today) {
    const on = (year) => new Date(year, month - 1, month === 2 && day === 29 && !isLeapYear(year) ? 28 : day);
    const thisYear = on(today.getFullYear());
    return thisYear < today ? on(today.getFullYear() + 1) : thisYear;
}

/**
 * Age the person reaches in `today`'s year. Announcements fire on the birthday,
 * so age = today's year - birth year. Returns null when no year is known.
 */
export function computeAge(year, today) {
    if (year === null || year === undefined) return null;
    return today.getFullYear() - year;
}
