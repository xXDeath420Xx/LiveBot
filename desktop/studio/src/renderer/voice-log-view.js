/*
 * Studio 0.2.21: paging and filtering for "What Studio heard" (the voice log, newest first, up to 200 lines in memory).
 * Pure functions, no DOM: app.js renders what view() returns, test/voice-log-view.test.js checks it.
 *
 * A view is { page, perPage, outcome, q, anchor }.
 *   page 1 is live: new lines appear on top of it.
 *   On a later page the view keeps an anchor, the time of the newest line when the viewer left page 1. Lines newer than the
 *   anchor are not counted for paging (so the rows on screen do not move) and are reported as `newer` instead, for the
 *   "N new, back to newest" link. Changing the filter, the page size or going back to page 1 drops the anchor.
 */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.VoiceLogView = api;
}(typeof self !== 'undefined' ? self : this, () => {
    const PER_PAGE = [25, 50, 100];
    const DEFAULT_VIEW = Object.freeze({ page: 1, perPage: 25, outcome: '', q: '', anchor: null });

    const stamp = (e) => Number(e && e.t) || 0;
    const words = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

    function cleanView(v) {
        const x = { ...DEFAULT_VIEW, ...(v || {}) };
        x.perPage = PER_PAGE.includes(Number(x.perPage)) ? Number(x.perPage) : 25;
        x.page = Math.max(1, Math.floor(Number(x.page)) || 1);
        x.outcome = typeof x.outcome === 'string' ? x.outcome : '';
        x.q = typeof x.q === 'string' ? x.q.slice(0, 100) : '';
        x.anchor = x.page > 1 && Number.isFinite(Number(x.anchor)) && x.anchor !== null ? Number(x.anchor) : null;
        return x;
    }

    /** Does this line pass the filter? outcome: exact match ('' = any). q: words inside "Heard" (case and spacing ignored). */
    function matches(e, outcome, q) {
        if (outcome && e.outcome !== outcome) return false;
        const want = words(q);
        return !want || words(e.heard).includes(want);
    }

    /** The rows to show for this view of `entries` (newest first), and the numbers for the pager. */
    function view(entries, v) {
        const s = cleanView(v);
        const list = (Array.isArray(entries) ? entries : []).filter((e) => e && matches(e, s.outcome, s.q));
        let anchor = s.page > 1 ? s.anchor : null;
        let seen = anchor == null ? list : list.filter((e) => stamp(e) <= anchor);
        let pages = Math.max(1, Math.ceil(seen.length / s.perPage));
        const page = Math.min(s.page, pages);
        if (page === 1 && anchor != null) { anchor = null; seen = list; pages = Math.max(1, Math.ceil(seen.length / s.perPage)); }   // page 1 is always live
        const newer = list.length - seen.length;
        const start = (page - 1) * s.perPage;
        return { rows: seen.slice(start, start + s.perPage), page, pages, perPage: s.perPage, total: seen.length, newer,
            all: Array.isArray(entries) ? entries.length : 0, filtered: !!(s.outcome || words(s.q)), anchor };
    }

    /** Go to page n. Leaving page 1 pins the view to the newest line there is now. */
    function goTo(v, n, entries) {
        const s = cleanView(v);
        const page = Math.max(1, Math.floor(Number(n)) || 1);
        if (page === 1) return { ...s, page: 1, anchor: null };
        const newest = (Array.isArray(entries) ? entries : []).reduce((m, e) => Math.max(m, stamp(e)), 0);
        return { ...s, page, anchor: s.anchor != null && s.page > 1 ? s.anchor : newest };
    }

    /** A new filter or page size: back to page 1, live. */
    function refilter(v, change) { return { ...cleanView(v), ...(change || {}), page: 1, anchor: null }; }

    /** "Page 2 of 5", "60 entries" or "12 of 200 entries" (filtered), "1 entry". */
    function countText(r) {
        const n = (k) => `${k} ${k === 1 ? 'entry' : 'entries'}`;
        return r.filtered ? `${r.total} of ${n(r.all)}` : n(r.total);
    }
    function newerText(n) { return n > 0 ? `${n} new, back to newest` : ''; }

    return { PER_PAGE, DEFAULT_VIEW, cleanView, matches, view, goTo, refilter, countText, newerText };
}));
