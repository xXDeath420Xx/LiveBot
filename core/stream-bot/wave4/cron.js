/*
 * Stream bot wave 4: five-field cron expressions for the "On a schedule" trigger (Streamer.bot 1.1 Cron trigger,
 * Firebot scheduled effect lists). Pure.
 *
 *   parseCron(text)                 → { ok, value: { minute, hour, dom, month, dow, text }, error }
 *     minute hour day-of-month month day-of-week, each `*`, a number, a list `1,15`, a range `9-17`, a step `*\/15` or
 *     `8-20/2`; months and days may be names (jan … dec, sun … sat); day of week 0 and 7 are Sunday. Shortcuts:
 *     @hourly @daily @weekly @monthly. As in cron, when both day fields are restricted a day matching either runs.
 *   cronMatches(cron, date, timeZone)  whether the minute `date` falls in (in that IANA time zone) is a run minute
 *   describeCron(cron)              a short sentence for the editor's hint
 *   wallClock(date, timeZone)       { minute, hour, dom, month, dow } in the zone (Intl, no dependency)
 *
 * Tested in tests/stream-bot-wave4.test.js.
 */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const FIELDS = [
    { key: 'minute', min: 0, max: 59 },
    { key: 'hour', min: 0, max: 23 },
    { key: 'dom', min: 1, max: 31 },
    { key: 'month', min: 1, max: 12, names: MONTHS, base: 1 },
    { key: 'dow', min: 0, max: 7, names: DAYS, base: 0 },
];
const SHORTCUTS = { '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *' };
const PART = /^(\*|[a-z0-9]+(?:-[a-z0-9]+)?)(?:\/(\d{1,2}))?$/i;

function num(tok, f) {
    const t = String(tok).toLowerCase();
    if (/^\d{1,2}$/.test(t)) return Number(t);
    if (f.names) { const i = f.names.indexOf(t); if (i >= 0) return i + f.base; }
    return NaN;
}

function parseField(src, f) {
    const set = new Set();
    for (const part of String(src).split(',')) {
        const m = part.trim().match(PART);
        if (!m) return null;
        const step = m[2] ? Number(m[2]) : 1;
        if (!Number.isInteger(step) || step < 1) return null;
        let lo; let hi;
        if (m[1] === '*') { lo = f.min; hi = f.key === 'dow' ? 6 : f.max; }
        else if (m[1].includes('-')) { const [a, b] = m[1].split('-'); lo = num(a, f); hi = num(b, f); }
        else { lo = num(m[1], f); hi = m[2] ? (f.key === 'dow' ? 6 : f.max) : lo; }
        if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < f.min || hi > f.max || lo > hi) return null;
        for (let v = lo; v <= hi; v += step) set.add(f.key === 'dow' && v === 7 ? 0 : v);
    }
    return set.size ? set : null;
}

export function parseCron(text) {
    let src = String(text ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (!src) return { ok: false, error: 'enter a schedule, such as 0 20 * * 1-5 (20:00 on weekdays).' };
    if (src.length > 100) return { ok: false, error: 'the schedule is too long.' };
    if (SHORTCUTS[src]) src = SHORTCUTS[src];
    const parts = src.split(' ');
    if (parts.length !== 5) return { ok: false, error: 'a schedule has five parts: minute, hour, day of the month, month and day of the week, such as 0 20 * * 1-5.' };
    const value = { text: parts.join(' ') };
    for (let i = 0; i < 5; i++) {
        const set = parseField(parts[i], FIELDS[i]);
        if (!set) return { ok: false, error: `the ${['minute', 'hour', 'day of the month', 'month', 'day of the week'][i]} part "${parts[i].slice(0, 20)}" is not valid.` };
        value[FIELDS[i].key] = set;
        value[`${FIELDS[i].key}Any`] = parts[i] === '*' || parts[i].startsWith('*/');
    }
    return { ok: true, value };
}

const fmtCache = new Map();
function formatter(tz) {
    const k = tz || '';
    if (!fmtCache.has(k)) {
        fmtCache.set(k, new Intl.DateTimeFormat('en-US', { timeZone: tz || undefined, hourCycle: 'h23', minute: 'numeric', hour: 'numeric', day: 'numeric', month: 'numeric', weekday: 'short' }));
        if (fmtCache.size > 200) fmtCache.delete(fmtCache.keys().next().value);
    }
    return fmtCache.get(k);
}

export function validTimeZone(tz) {
    if (!tz) return true;
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

export function wallClock(date, timeZone = '') {
    const parts = Object.fromEntries(formatter(validTimeZone(timeZone) ? timeZone : '').formatToParts(date).map((p) => [p.type, p.value]));
    return { minute: Number(parts.minute), hour: Number(parts.hour) % 24, dom: Number(parts.day), month: Number(parts.month), dow: DAYS.indexOf(String(parts.weekday).slice(0, 3).toLowerCase()) };
}

export function cronMatches(cron, date, timeZone = '') {
    const c = cron?.minute ? cron : parseCron(cron?.text ?? cron).value;
    if (!c) return false;
    const w = wallClock(date, timeZone);
    if (!c.minute.has(w.minute) || !c.hour.has(w.hour) || !c.month.has(w.month)) return false;
    const domOk = c.dom.has(w.dom);
    const dowOk = c.dow.has(w.dow);
    if (c.domAny && c.dowAny) return true;
    if (c.domAny) return dowOk;
    if (c.dowAny) return domOk;
    return domOk || dowOk;
}

const pad = (n) => String(n).padStart(2, '0');
export function describeCron(text) {
    const r = parseCron(text);
    if (!r.ok) return null;
    const [mi, ho, dm, mo, dw] = r.value.text.split(' ');
    const at = /^\d+$/.test(mi) && /^\d+$/.test(ho) ? `at ${pad(ho)}:${pad(mi)}` : /^\d+$/.test(mi) && ho === '*' ? `at ${pad(mi)} minutes past every hour` : `on minutes ${mi} of hours ${ho}`;
    const days = dw === '*' ? '' : dw === '1-5' ? ' on weekdays' : dw === '0,6' || dw === '6,0' ? ' at weekends' : ` on days of the week ${dw}`;
    const dates = dm === '*' ? '' : ` on day ${dm} of the month`;
    const months = mo === '*' ? '' : ` in month ${mo}`;
    return `${at}${days}${dates}${months}`.replace(/^./, (x) => x.toUpperCase());
}

export default { parseCron, cronMatches, describeCron, wallClock, validTimeZone };
