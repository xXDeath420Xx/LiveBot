/*
 * A moment on a page, as a template writes it: <%- cfTime(ticket.created_at) %>. Every view has cfTime (services/view-engine.js).
 *
 * It is a <time> with the exact moment, readable without a script ("29 Dec, 17:54 UTC"). /js/cf-time.js turns it into the reader's
 * own time in the same form; the engine puts that script into every page that needs it. tests/times-on-pages.test.js looks for
 * templates that write a moment without this: the server's clock says nothing to a reader who is not told it is UTC.
 *
 *   cfTime(v)                                 29 Dec, 17:54 UTC     with the year when it is not this one
 *   cfTime(v, { seconds: true })              29 Dec, 17:54:12 UTC
 *   cfTime(v, { weekday: true })              Tue 29 Dec, 17:54 UTC something that is still to come
 *   cfTime(v, { day: true })                  29 Dec 2026           a moment of which only the day matters ("joined on")
 *   cfTime(v, { zone: 'America/New_York' })   29 Dec, 12:54 EST     a zone somebody chose: it stays, and it is named
 *   cfTime(v, { none: 'Never' })              what to say when there is none (else a dash)
 *   cfTime.text(v)                            the words alone, for a title or an option
 *   cfTime.date(v)                            29 Dec 2026           the date of a day (a birthday, a release), the same for everybody
 */
const escape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A Date, or null: nothing, or something that is no date. */
function dateOf(value) {
    if (value === null || value === undefined || value === '') return null;
    const d = value instanceof Date ? value : new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
}

/** Making a formatter costs more than using it, and a page can have hundreds of times. */
const formats = new Map();
function format(locale, options) {
    const key = locale + JSON.stringify(options);
    if (!formats.has(key)) formats.set(key, new Intl.DateTimeFormat(locale, options));
    return formats.get(key);
}

const isZone = (zone) => { try { return !!format('en-GB', { timeZone: zone }); } catch { return false; } };

function words(d, { day = false, seconds = false, weekday = false, zone = 'UTC' } = {}) {
    const year = (x) => format('en-GB', { timeZone: zone, year: 'numeric' }).format(x);
    const parts = { timeZone: zone, day: 'numeric', month: 'short', ...((day || year(d) !== year(new Date())) && { year: 'numeric' }) };
    if (day) return format('en-GB', parts).format(d);
    const which = weekday ? `${format('en-GB', { timeZone: zone, weekday: 'short' }).format(d)} ` : '';
    const name = format('en-US', { timeZone: zone, timeZoneName: 'short' }).formatToParts(d).find((p) => p.type === 'timeZoneName')?.value || zone;
    return `${which}${format('en-GB', { ...parts, hour: '2-digit', minute: '2-digit', ...(seconds && { second: '2-digit' }) }).format(d)} ${name}`;
}

/** @returns {string} HTML */
export function cfTime(value, { none = '–', zone = null, ...form } = {}) {
    const d = dateOf(value);
    if (!d) return escape(none);
    if (zone) return `<time datetime="${d.toISOString()}">${escape(words(d, { ...form, zone: isZone(zone) ? zone : 'UTC' }))}</time>`;
    const how = ['day', 'seconds', 'weekday'].find((f) => form[f]);
    return `<time datetime="${d.toISOString()}" data-cf-time${how ? `="${how}"` : ''}>${words(d, form)}</time>`;
}
cfTime.text = (value, { none = '', ...form } = {}) => { const d = dateOf(value); return d ? words(d, form) : none; };
cfTime.date = (value, none = '') => cfTime.text(value, { day: true, none });

export default { cfTime };
