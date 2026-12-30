import crypto from 'crypto';
import { isValidTimeZone, localToUtc, zoneOffsetMs } from './recurrence-rule.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** A usable time zone: the server's, or UTC when none is set. */
export const zoneOf = (tz) => (isValidTimeZone(tz) ? tz : 'UTC');
/** The clock in `tz` at an instant, to be read with the getUTC… methods. */
const wall = (ms, tz) => new Date(ms + zoneOffsetMs(ms, tz));

/** Sunday 00:00 (in `tz`) of the week containing `date`. */
export function weekStartFor(date, tz = 'UTC') {
    const w = wall(new Date(date).getTime(), tz);
    return new Date(localToUtc(w.getUTCFullYear(), w.getUTCMonth() + 1, w.getUTCDate() - w.getUTCDay(), 0, 0, tz));
}

/** The eight midnights (in `tz`) that begin and end the seven days of a week, as instants. */
export function dayStarts(weekStart, tz = 'UTC') {
    const w = wall(weekStart.getTime(), tz);
    return Array.from({ length: 8 }, (_, i) => localToUtc(w.getUTCFullYear(), w.getUTCMonth() + 1, w.getUTCDate() + i, 0, 0, tz));
}

/**
 * Expand events into concrete segments of the week that starts at `weekStart` (a day begins at midnight in `tz`).
 * - recurrence 'none': included iff start_time is in the week.
 * - recurrence 'weekly': on recur_dow at recur_start_min..recur_end_min, on the clock of recur_tz (UTC for events from
 *   before that column), so 19:00 stays 19:00 when the clocks change.
 * - all_day (time not known yet): fills the column of its date or weekday, whatever the time zone.
 * Returns flat segments: { start:number(ms), end:number(ms), title, emoji, categoryId, userId, source, allDay }.
 */
export function materializeWeek(events, weekStart, tz = 'UTC') {
    const days = dayStarts(weekStart, tz);
    const [ws, we] = [days[0], days[7]];
    const out = [];
    for (const e of events) {
        const add = (start, end) => out.push({ start, end, title: e.title, emoji: e.emoji ?? null, categoryId: e.category_id ?? null, userId: e.user_id, source: e.source ?? 'manual', allDay: Boolean(e.all_day) });
        if (e.recurrence === 'weekly' && e.recur_dow != null && e.recur_start_min != null) {
            if (e.all_day) { add(days[e.recur_dow], days[e.recur_dow + 1]); continue; }
            const zone = zoneOf(e.recur_tz);
            const first = wall(ws, zone);   // this week begins on another date, or at another hour, in the event's own zone
            for (let d = 0; d <= 7; d++) {
                const date = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), first.getUTCDate() + d));
                if (date.getUTCDay() !== Number(e.recur_dow)) continue;
                const start = localToUtc(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), 0, Number(e.recur_start_min), zone);
                if (start >= ws && start < we) add(start, start + (e.recur_end_min != null ? (e.recur_end_min - e.recur_start_min) * 60_000 : HOUR_MS));
            }
        } else if (e.start_time) {
            const start = new Date(e.start_time).getTime();
            if (e.all_day) {   // stored as midnight UTC of its date
                const col = days.findIndex((ms, i) => i < 7 && wall(ms, tz).toISOString().slice(0, 10) === new Date(start).toISOString().slice(0, 10));
                if (col >= 0) add(days[col], days[col + 1]);
            } else if (start >= ws && start < we) add(start, e.end_time ? new Date(e.end_time).getTime() : start + HOUR_MS);
        }
    }
    out.sort((a, b) => a.start - b.start);
    return out;
}

/** The date of `now` in `tz`: { year, month (1-12), day }. */
function today(now, tz) {
    const w = wall(now.getTime(), tz);
    return { year: w.getUTCFullYear(), month: w.getUTCMonth() + 1, day: w.getUTCDate() };
}

/**
 * The columns of an event somebody typed in, on the server's clock.
 * @param {object} e  { weekly, dow, date: { year?, month, day }, time: { hh, mm } | null (not known yet), minutes }
 */
export function eventColumns({ weekly, dow = null, date = null, time = null, minutes = 60 }, tz, now = new Date()) {
    const allDay = time ? 0 : 1;
    if (weekly) {
        const start = allDay ? 0 : time.hh * 60 + time.mm;
        return { recurrence: 'weekly', start_time: null, end_time: null, recur_dow: Number(dow), recur_start_min: start, recur_end_min: allDay ? 1440 : start + minutes, recur_tz: tz, all_day: allDay };
    }
    // Without a year it is the next such date: on 29 December "01-03" is next year's.
    const t = today(now, tz);
    const year = date.year || (date.month * 100 + date.day < t.month * 100 + t.day ? t.year + 1 : t.year);
    const start = allDay ? Date.UTC(year, date.month - 1, date.day) : localToUtc(year, date.month, date.day, time.hh, time.mm, tz);
    const sql = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
    return { recurrence: 'none', start_time: sql(start), end_time: sql(allDay ? start + DAY_MS : start + minutes * 60_000), recur_dow: null, recur_start_min: null, recur_end_min: null, recur_tz: null, all_day: allDay };
}

/** The other way round: an event as a form shows it, on the server's clock. `time` is '' while it is not known. */
export function eventForm(e, tz, now = new Date()) {
    const weekly = e.recurrence === 'weekly';
    if (e.all_day) return { weekly, date: weekly || !e.start_time ? null : new Date(e.start_time).toISOString().slice(0, 10), dow: weekly ? Number(e.recur_dow) : null, time: '', minutes: 60 };
    const seg = weekly ? materializeWeek([e], weekStartFor(now, tz), tz)[0]
        : e.start_time ? { start: new Date(e.start_time).getTime(), end: e.end_time ? new Date(e.end_time).getTime() : new Date(e.start_time).getTime() + HOUR_MS } : null;
    if (!seg) return { weekly, date: null, dow: weekly ? Number(e.recur_dow) : null, time: '', minutes: 60 };
    const w = wall(seg.start, tz);
    return { weekly, date: weekly ? null : w.toISOString().slice(0, 10), dow: weekly ? w.getUTCDay() : null, time: w.toISOString().slice(11, 16), minutes: Math.round((seg.end - seg.start) / 60_000) };
}

/** Write an event: a new one of a member, or (with `id`) a change to one of this server. Returns the rows it touched. */
export async function saveEvent(db, { id = null, guildId, userId = null, ...cols }) {
    const write = async (c) => {
        const keys = Object.keys(c);
        const [r] = id
            ? await db.execute(`UPDATE event_schedule_events SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ? AND guild_id = ?`, [...Object.values(c), id, guildId])
            : await db.execute(`INSERT INTO event_schedule_events (guild_id, user_id, source, ${keys.join(', ')}) VALUES (?, ?, 'manual', ${keys.map(() => '?').join(', ')})`, [guildId, userId, ...Object.values(c)]);
        return r.affectedRows;
    };
    try { return await write(cols); } catch (e) {
        if (e?.code !== 'ER_BAD_FIELD_ERROR') throw e;
    }
    // Before migration 637 there is no time zone to store: a weekly time goes in as UTC, as it always did.
    const { recur_tz: tz, ...old } = cols;
    if (old.recurrence === 'weekly' && !old.all_day) {
        const [seg] = materializeWeek([cols], weekStartFor(new Date(), tz), tz);
        const at = new Date(seg.start);
        old.recur_dow = at.getUTCDay();
        old.recur_end_min -= old.recur_start_min;
        old.recur_start_min = at.getUTCHours() * 60 + at.getUTCMinutes();
        old.recur_end_min += old.recur_start_min;
    }
    return write(old);
}

/** Group segments into ordered category sections; unknown category_id -> "Uncategorized". */
export function groupByCategory(segments, categories) {
    const byId = new Map(categories.map(c => [c.id, c]));
    const buckets = new Map(); // categoryId -> { name, sort, items }
    for (const s of segments) {
        const cat = byId.get(s.categoryId);
        const key = cat ? cat.id : '__uncat__';
        if (!buckets.has(key)) {
            buckets.set(key, { id: cat?.id ?? null, name: cat?.name ?? 'Uncategorized', emoji: cat?.emoji ?? null, color: cat?.color ?? '#7F8C8D', sort: cat?.sort_order ?? 9999, items: [] });
        }
        buckets.get(key).items.push(s);
    }
    return [...buckets.values()].sort((a, b) => a.sort - b.sort);
}

/** Stable hash of what a board shows: its events and, in `look`, everything else that is drawn or decides where it goes. */
export function scheduleHash(segments, look = '') {
    const norm = segments.map(s => `${s.start}|${s.end}|${s.categoryId}|${s.title}|${s.emoji ?? ''}|${s.userId ?? ''}`).sort();
    return crypto.createHash('sha256').update([look, ...norm].join('\n')).digest('hex');
}

/**
 * Compact 24-hour time + duration label for a segment, e.g. "19:00–21:00 · 2h".
 * Same day → "HH:MM–HH:MM · <dur>"; spans days → "HH:MM · <dur>" (start + length,
 * since an end-of-day clock time would mislead on a multi-day bar). Duration rolls up
 * minutes → hours → days ("45m", "2h 30m", "1d 4h"). Times are on the clock of `tz` (named in the header).
 */
export function formatTimeLabel(startMs, endMs, tz = 'UTC') {
    const pad = n => String(n).padStart(2, '0');
    const s = wall(startMs, tz);
    const e = wall(endMs, tz);
    const hhmm = d => `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;

    const mins = Math.max(0, Math.round((endMs - startMs) / 60000));
    const days = Math.floor(mins / 1440);
    const hrs = Math.floor((mins % 1440) / 60);
    const m = mins % 60;
    let dur;
    if (days > 0) dur = hrs ? `${days}d ${hrs}h` : `${days}d`;
    else if (hrs > 0) dur = m ? `${hrs}h ${m}m` : `${hrs}h`;
    else dur = `${m}m`;

    const sameDay = s.getUTCFullYear() === e.getUTCFullYear()
        && s.getUTCMonth() === e.getUTCMonth()
        && s.getUTCDate() === e.getUTCDate();
    const timePart = sameDay ? `${hhmm(s)}–${hhmm(e)}` : hhmm(s);
    return `${timePart} · ${dur}`;
}

/**
 * Parse a Discord custom-emoji mention `<:name:id>` / `<a:name:id>`.
 * Custom emoji are images (no unicode), so the renderer fetches their CDN image.
 * Returns { id, name, animated } or null for unicode/plain strings.
 */
export function parseCustomEmoji(str) {
    const m = /^<(a)?:([A-Za-z0-9_]+):(\d{15,25})>$/.exec(String(str ?? '').trim());
    if (!m) return null;
    return { animated: Boolean(m[1]), name: m[2], id: m[3] };
}
