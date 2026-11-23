/**
 * The dashboard voice log in pages (2026-11-22). core/stream-bot/studio.js keeps the newest 200 lines per profile in
 * memory; GET /stream/bot/api/voice/log answers one page of them instead of all 200.
 *
 *   limit    25, 50 or 100 (anything else is 25)
 *   offset   where the page starts, counted in the matching lines; past the end it shows the last page
 *   outcome  one of VOICE_OUTCOMES ('' or anything else = any)
 *   q        words that must be in "Heard" (case and spacing ignored, up to 100 characters)
 *   until    a line time (ms). Set by a viewer on a later page: lines newer than it are left out of the paging, so the
 *            rows do not move while Studio adds lines, and are counted in `newer` for the "N new, back to newest" link.
 *            Ignored on the first page, which is always live.
 *
 * The answer: { entries, total (matching lines being paged), all (every line kept), offset, limit, newer, newestT }.
 * newestT is the time of the newest line kept, which the viewer sends back as `until` when it leaves the first page.
 */
import { VOICE_OUTCOMES } from './studio.js';

export const VOICE_LOG_PAGE_SIZES = Object.freeze([25, 50, 100]);

const words = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

/** The page query from req.query (strings), cleaned. */
export function voiceLogQuery(raw = {}) {
    const limit = Number(raw.limit);
    const offset = Math.floor(Number(raw.offset));
    const until = Number(raw.until);
    const outcome = typeof raw.outcome === 'string' && VOICE_OUTCOMES.includes(raw.outcome) ? raw.outcome : '';
    return {
        limit: VOICE_LOG_PAGE_SIZES.includes(limit) ? limit : 25,
        offset: Number.isFinite(offset) && offset > 0 ? offset : 0,
        outcome,
        q: typeof raw.q === 'string' ? words(raw.q).slice(0, 100) : '',
        until: raw.until != null && raw.until !== '' && Number.isFinite(until) && until > 0 ? until : null,
    };
}

/** One page of `entries` (newest first) for a cleaned query. */
export function pageVoiceLog(entries, query) {
    const q = voiceLogQuery(query);
    const list = (Array.isArray(entries) ? entries : []).filter((e) => e && (!q.outcome || e.outcome === q.outcome) && (!q.q || words(e.heard).includes(q.q)));
    const newestT = (Array.isArray(entries) ? entries : []).reduce((m, e) => Math.max(m, Number(e?.t) || 0), 0) || null;
    const lastStart = (n) => (n ? Math.floor((n - 1) / q.limit) * q.limit : 0);
    let until = q.offset > 0 ? q.until : null;
    let seen = until == null ? list : list.filter((e) => (Number(e.t) || 0) <= until);
    let offset = Math.min(q.offset, lastStart(seen.length));
    if (offset === 0 && until != null) { until = null; seen = list; }   // the first page is always live
    return { entries: seen.slice(offset, offset + q.limit), total: seen.length, all: Array.isArray(entries) ? entries.length : 0,
        offset, limit: q.limit, newer: list.length - seen.length, newestT, until };
}
