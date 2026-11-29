/**
 * Auto-fix, step 1 (pure): which days to look at and which error signatures are worth investigating.
 *
 * No database, no clock: callers pass the data and `now`/`today`. The CLI (scripts/autofix/candidates.mjs) does the I/O.
 */

export const MAX_CATCHUP_DAYS = 3;
export const MAX_CANDIDATES = 5;

const DAY_MS = 86_400_000;

/** Statuses that block a signature at any age: a proposal for it is still open. */
const OPEN = new Set(['proposed', 'approved', 'shipping']);
/** Days a signature stays quiet after a closed outcome. Anything not listed (or open) does not block. */
const QUIET_DAYS = Object.freeze({ skipped: 14, no_fix: 14, needs_owner: 14, expired: 14, failed: 14, shipped: 30 });

const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * A run still `running` this many hours after it started was abandoned (the runner was killed, propose crashed): the
 * desktop task is stopped after 2.5 hours, so no live run is this old.
 */
export const STALE_RUN_HOURS = 3;

/** -> [sql, params]: mark abandoned runs failed (note 'abandoned') before a new run is recorded. */
export function abandonStaleRunsQuery(hours = STALE_RUN_HOURS) {
    if (!Number.isInteger(hours) || hours < 1) throw new Error(`bad stale-run age: ${hours}`);
    return [
        "UPDATE autofix_runs SET status = 'failed', finished_at = NOW(), note = 'abandoned' WHERE status = 'running' AND started_at < NOW() - INTERVAL ? HOUR",
        [hours],
    ];
}

/**
 * ISO days to investigate: the day after the last day a run covered up to yesterday (UTC), at most the last 3.
 * `[yesterday]` when no run has finished yet; `[]` when yesterday is already covered.
 */
export function daysToCheck(lastDoneDay, today) {
    const yesterday = Date.parse(`${today}T00:00:00Z`) - DAY_MS;
    let first = yesterday;
    if (lastDoneDay) first = Date.parse(`${lastDoneDay}T00:00:00Z`) + DAY_MS;
    first = Math.max(first, yesterday - (MAX_CATCHUP_DAYS - 1) * DAY_MS);
    const days = [];
    for (let t = first; t <= yesterday; t += DAY_MS) days.push(isoDay(t));
    return days;
}

/** True when a past item for the signature still keeps it out of the list. */
function blocks(item, nowMs) {
    if (OPEN.has(item.status)) return true;
    const quiet = QUIET_DAYS[item.status];
    if (!quiet) return false;
    return nowMs - new Date(item.created_at).getTime() < quiet * DAY_MS;
}

/**
 * Pick what to investigate. `flagged` rows come from digestFor() tagged with `day`; `history` rows are
 * `{ signature, status, created_at }` from autofix_items. Errors first, then biggest count; cut to `max`.
 */
export function pickCandidates({ flagged, history, now, max = MAX_CANDIDATES }) {
    const nowMs = new Date(now).getTime();
    const blocked = new Set();
    for (const h of history) if (blocks(h, nowMs)) blocked.add(h.signature);

    const latest = new Map();
    for (const r of flagged) {
        const seen = latest.get(r.signature);
        if (!seen || r.day > seen.day) latest.set(r.signature, r);
    }

    return [...latest.values()]
        .filter((r) => !blocked.has(r.signature))
        .map((r) => ({ day: r.day, level: r.level, signature: r.signature, count: Number(r.count), prev: Number(r.prev), sample: r.sample }))
        .sort((a, b) => (a.level === b.level ? 0 : a.level === 'error' ? -1 : 1) || b.count - a.count || (a.signature < b.signature ? -1 : 1))
        .slice(0, max);
}
