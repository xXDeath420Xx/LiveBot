/*
 * Alerts for new kinds of errors (2026-11-22).
 *
 * jobs/health-digest.js already counts every warning and error by a normalised signature (signatureOf) into
 * health_log_signatures. This watches the same stream live and logs, once per signature,
 *   [NewError] <signature> <message>
 * when a signature that health_log_signatures (30 days) and this process have never seen
 *   - shows up at error level (brand new error), or
 *   - shows up at all (warn or error) within 2 h after a deploy, i.e. after the newest prod-* git tag
 *     (scripts/deploy.sh promote names them prod-YYYYMMDD-HHMMSS in UTC).
 * The Loki rule NewErrorType (ops/logging/rules/fake/log-alerts.yaml) sends it to #server-alerts.
 *
 * Flood control: at most MAX_LINES [NewError] lines per WINDOW_MS; past that the rest of the window is counted and
 * reported in one "[NewError] ... more new signature(s) suppressed" line when the window closes. The Loki rule has no
 * per-signature grouping, so a burst of new errors (a bad deploy) is one alert.
 * The [NewError] lines themselves are never counted as signatures (here or in the digest).
 * Lines that already have their own Loki rule (DEDICATED_ALERT_PREFIXES) are not re-logged either: NewErrorType on top
 * of that rule only alerted twice (2026-11-29: "[GoLiveSpeed] p95 over threshold" fired GoLiveSlow and NewErrorType,
 * and its numbers make nearly every such line a new signature after a deploy).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import logger, { onWarnError } from '../utils/logger.js';
import { signatureOf } from './health-digest.js';

export const TAG = '[NewError]';
export const AFTER_DEPLOY_MS = 2 * 3600_000;
export const WINDOW_MS = 10 * 60_000;
export const MAX_LINES = 3;
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Starts of messages that a dedicated rule in ops/logging/rules/fake/log-alerts.yaml already alerts on (rule in
 * brackets). Keep in step with that file (tests/golive-catchup.test.js checks each prefix is matched by a rule there).
 * Anything else from the same modules ("[GoLiveSpeed] check failed", "[FeedHealth] Self-heal failed") still counts.
 */
export const DEDICATED_ALERT_PREFIXES = Object.freeze([
    '[GoLiveSpeed] p95 over threshold',          // GoLiveSlow
    '[FeedHealth] Source down',                  // FeedSourceDown
    '[StorageWatch] Message store over limit',   // MessageStoreLarge
    '[RestoreDrill] FAILED',                     // RestoreDrillFailed
    '[DepAudit] High or critical vulnerabilities', // DependencyAuditHigh
    '[DepAudit] Dependency check failed',        // DependencyAuditHigh
    '[GeminiBudget] cap reached',                // GeminiPaidCapReached
]);

/** Pure: true when the message already has its own alert rule. */
export function hasDedicatedAlert(message) {
    const text = String(message ?? '').replace(/\x1b\[[0-9;]*m/g, '').trimStart();
    return DEDICATED_ALERT_PREFIXES.some((p) => text.startsWith(p));
}
const PROD_TAG = /^prod-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/;

/** Pure: the newest deploy { at (ms), tag } from a list of tag names, or null. */
export function latestDeploy(tagNames) {
    let best = null;
    for (const name of tagNames || []) {
        const m = String(name).match(PROD_TAG);
        if (!m) continue;
        const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
        if (Number.isFinite(t) && (!best || t > best.at)) best = { at: t, tag: String(name) };
    }
    return best;
}

/** prod-* tag names of the repo (loose refs and packed-refs), without running git. */
export function readProdTags(repo = REPO) {
    const names = [];
    try { for (const f of fs.readdirSync(path.join(repo, '.git', 'refs', 'tags'))) if (f.startsWith('prod-')) names.push(f); } catch { /* none */ }
    try {
        for (const line of fs.readFileSync(path.join(repo, '.git', 'packed-refs'), 'utf8').split('\n')) {
            const m = line.trim().match(/refs\/tags\/(prod-\S+)$/);
            if (m) names.push(m[1]);
        }
    } catch { /* none */ }
    return names;
}

/**
 * The detector, pure apart from the clock: feed it (level, message); it returns the items to log ([] or null: none).
 * @param {{ known?: Set<string>, deploy?: () => ({at:number, tag:string}|null), now?: () => number,
 *           maxLines?: number, windowMs?: number, afterDeployMs?: number }} o
 */
export function createDetector({ known = new Set(), deploy = () => null, now = () => Date.now(), maxLines = MAX_LINES,
    windowMs = WINDOW_MS, afterDeployMs = AFTER_DEPLOY_MS } = {}) {
    let windowStart = 0, lines = 0, suppressed = 0, suppressedSample = null;

    /** Close the current window when it has run out; returns the summary of what it suppressed, or null. */
    function rollWindow(t) {
        if (t - windowStart < windowMs) return null;
        const out = suppressed ? { kind: 'suppressed', count: suppressed, sample: suppressedSample } : null;
        windowStart = t; lines = 0; suppressed = 0; suppressedSample = null;
        return out;
    }

    function check(level, message) {
        if (level !== 'warn' && level !== 'error') return null;
        const text = String(message ?? '');
        if (text.startsWith(TAG)) return null;
        if (hasDedicatedAlert(text)) return null;
        const sig = signatureOf(text);
        if (!sig) return null;
        const key = `${level}\t${sig}`;
        if (known.has(key)) return null;
        known.add(key);
        const t = now();
        const d = deploy();
        const afterDeploy = !!d && t >= d.at && t - d.at <= afterDeployMs;
        if (level !== 'error' && !afterDeploy) return null;
        const summary = rollWindow(t);
        const hit = { kind: 'new', level, signature: sig, message: text.slice(0, 300),
            reason: afterDeploy ? `first seen ${Math.round((t - d.at) / 60_000)} min after deploy ${d.tag}` : 'brand new error',
            deployTag: afterDeploy ? d.tag : null };
        if (lines >= maxLines) { suppressed++; suppressedSample ||= sig; return summary ? [summary] : []; }
        lines++;
        return summary ? [summary, hit] : [hit];
    }

    /** For the timer: the summary of a window that ended with suppressed items, or null. */
    function flush() { return rollWindow(now()); }

    return { check, flush, known, get state() { return { lines, suppressed, windowStart }; } };
}

export function emit(item, log = logger) {
    if (!item) return;
    if (item.kind === 'suppressed') {
        log.warn(`${TAG} ${item.count} more new signature(s) suppressed in the last ${WINDOW_MS / 60_000} min (first: ${item.sample})`,
            { category: 'health', new_error_suppressed: item.count });
        return;
    }
    log.warn(`${TAG} ${item.signature} ${item.message}`,
        { category: 'health', new_error_level: item.level, reason: item.reason, ...(item.deployTag ? { deploy: item.deployTag } : {}) });
}

let started = false;

/** Start in the bot process (index.js, next to startHealthDigest). Never throws. */
export async function startNewErrorAlerts({ db = null, repo = REPO } = {}) {
    if (started) return null;
    started = true;
    let deploy = latestDeploy(readProdTags(repo));
    const refresh = setInterval(() => { deploy = latestDeploy(readProdTags(repo)); }, 5 * 60_000);
    refresh.unref?.();

    const known = new Set();
    const detector = createDetector({ known, deploy: () => deploy });
    let ready = false;
    const early = [];   // logged before the known signatures were loaded

    onWarnError((level, message) => {
        if (!ready) { if (early.length < 500) early.push([level, message]); return; }
        const out = detector.check(level, message);
        if (out?.length) setImmediate(() => out.forEach((i) => emit(i)));   // never log from inside a log call
    });
    const quiet = setInterval(() => emit(detector.flush()), WINDOW_MS);
    quiet.unref?.();

    try {
        const pool = db || (await import('../utils/db.js')).default;
        const [rows] = await pool.query('SELECT DISTINCT level, signature FROM health_log_signatures');
        for (const r of rows) known.add(`${r.level}\t${r.signature}`);
    } catch (err) {
        // without the history every signature would look new: stay quiet rather than alert on everything
        logger.warn(`[NewErrorAlerts] could not load the known signatures; new-error alerts are off: ${err.message}`);
        return null;
    }
    ready = true;
    for (const [level, message] of early.splice(0)) {
        const out = detector.check(level, message);
        if (out?.length) out.forEach((i) => emit(i));
    }
    logger.info(`[NewErrorAlerts] watching for new error signatures (${known.size} known; last deploy ${deploy ? deploy.tag : 'unknown'})`);
    return detector;
}

export const _test = { reset: () => { started = false; } };
