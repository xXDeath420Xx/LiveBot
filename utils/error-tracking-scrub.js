/*
 * What an error event may carry before it leaves for GlitchTip (utils/error-tracking.js): no message content, tokens,
 * emails or IP addresses. Pure, so the rules are unit-tested (tests/error-tracking.test.js).
 *
 * The approach is "drop by default": the event keeps the exception type, a redacted and shortened message, the stack
 * frames (file, function, line; no local variables and no source lines) and a few tags we set ourselves. Request
 * bodies, headers, cookies, query strings, user objects, breadcrumbs (they hold log lines and message text) and extra
 * data are removed. Text that stays is passed through redactText().
 */

const MAX_MESSAGE = 300;
const KEEP_TAGS = new Set(['app', 'process', 'handler', 'route', 'feature', 'environment', 'release', 'level', 'kind']);
const KEEP_CONTEXTS = new Set(['runtime', 'os', 'app']);
const KEEP_EXTRA = new Set(['route', 'method', 'status', 'feature', 'job', 'code']);

const PATTERNS = [
    // Discord bot / user tokens (three dot-separated base64 parts)
    [/\b[MNO][A-Za-z\d_-]{23,27}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,40}\b/g, '[token]'],
    // JWTs
    [/\beyJ[A-Za-z\d_-]{8,}\.[A-Za-z\d_-]{8,}\.[A-Za-z\d_-]{8,}\b/g, '[jwt]'],
    // Discord webhook URLs and any URL with userinfo
    [/https?:\/\/(?:[\w.-]+\.)?discord(?:app)?\.com\/api\/webhooks\/\S+/gi, '[webhook]'],
    [/\b([a-z][a-z\d+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, '$1[userinfo]@'],
    // Authorization values and key=value / key: value secrets
    [/\b(Bearer|Bot|Basic|OAuth)\s+[A-Za-z\d._~+/=-]{8,}/g, '$1 [redacted]'],
    [/\boauth:[a-z\d]{10,}\b/gi, 'oauth:[redacted]'],
    [/\b((?:access|refresh|id|api|client|bot|session|csrf)?_?(?:token|secret|password|passwd|pwd|apikey|api_key|key|authorization|cookie|signature|dsn))(["']?\s*[:=]\s*["']?)[^\s"'&,;}]{4,}/gi, '$1$2[redacted]'],
    // Email addresses
    [/\b[A-Za-z\d._%+-]+@[A-Za-z\d.-]+\.[A-Za-z]{2,}\b/g, '[email]'],
    // IPv4 (not version-looking strings with fewer parts) and IPv6
    [/\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, '[ip]'],
    [/\b(?:[A-Fa-f\d]{1,4}:){4,7}[A-Fa-f\d]{1,4}\b/g, '[ip]'],
    [/(?<![\w:])::ffff:\[ip\]/g, '[ip]'],
    // Query strings carry codes, states and tokens: keep the path only
    [/(https?:\/\/[^\s?#]+)\?[^\s#)]*/gi, '$1?[query]'],
    // Long opaque strings (keys, hashes, base64 blobs)
    [/\b[A-Fa-f\d]{32,}\b/g, '[hex]'],
    [/\b[A-Za-z\d+/_-]{40,}={0,2}/g, '[blob]'],
];

/** Redact secrets and personal data from a piece of text, and cap its length. */
export function redactText(value, max = MAX_MESSAGE) {
    if (value == null) return value;
    let s = String(value);
    for (const [re, rep] of PATTERNS) s = s.replace(re, rep);
    if (s.length > max) s = `${s.slice(0, max - 1)}…`;
    return s;
}

/** /manage/1260412009644691558/feeds?x=1 -> /manage/:id/feeds (ids are not needed to group errors). */
export function scrubPath(p) {
    if (!p) return p;
    return String(p).split(/[?#]/)[0].replace(/\/\d{15,22}(?=\/|$)/g, '/:id').replace(/\/[A-Fa-f\d]{24,}(?=\/|$)/g, '/:hex').slice(0, 200);
}

function scrubFrame(f, appRoot) {
    const out = {};
    for (const k of ['function', 'module', 'lineno', 'colno', 'in_app']) if (f[k] !== undefined) out[k] = f[k];
    if (f.filename) {
        let file = String(f.filename);
        if (appRoot && file.startsWith(appRoot)) file = `app:///${file.slice(appRoot.length).replace(/^\/+/, '')}`;
        out.filename = file.replace(/\/home\/[^/]+\//, '/home/~/');
        if (out.in_app === undefined) out.in_app = !/node_modules|node:internal/.test(file);
    }
    return out;
}

/**
 * beforeSend: returns the event to send, or null to drop it.
 * @param {object} event  a Sentry event
 * @param {{appRoot?: string}} [opts]
 */
export function scrubEvent(event, { appRoot = null } = {}) {
    if (!event || typeof event !== 'object') return null;
    const e = { ...event };
    delete e.user;
    delete e.breadcrumbs;
    delete e.modules;
    delete e.debug_meta;
    delete e.sdkProcessingMetadata;
    delete e.server_name;
    if (e.request) {
        const r = {};
        if (e.request.method) r.method = String(e.request.method).slice(0, 10);
        if (e.request.url) r.url = scrubPath(String(e.request.url).replace(/^https?:\/\/[^/]+/i, ''));
        e.request = r;
    }
    if (e.message) e.message = typeof e.message === 'string' ? redactText(e.message) : { message: redactText(e.message?.message) };
    if (e.logentry) e.logentry = { message: redactText(e.logentry.message) };
    if (e.transaction) e.transaction = scrubPath(redactText(e.transaction, 200));
    if (e.exception?.values) {
        e.exception = {
            values: e.exception.values.slice(-5).map((v) => ({
                type: v.type ? String(v.type).slice(0, 100) : v.type,
                value: redactText(v.value),
                mechanism: v.mechanism ? { type: v.mechanism.type, handled: v.mechanism.handled } : undefined,
                stacktrace: v.stacktrace?.frames ? { frames: v.stacktrace.frames.slice(-40).map((f) => scrubFrame(f, appRoot)) } : undefined,
            })),
        };
    }
    if (e.tags) {
        const t = {};
        for (const [k, v] of Object.entries(e.tags)) if (KEEP_TAGS.has(k) && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) t[k] = typeof v === 'string' ? redactText(v, 100) : v;
        e.tags = t;
    }
    if (e.contexts) {
        const c = {};
        for (const [k, v] of Object.entries(e.contexts)) if (KEEP_CONTEXTS.has(k) && v && typeof v === 'object') c[k] = { name: v.name, version: v.version, ...(k === 'app' ? { app_start_time: v.app_start_time } : {}) };
        e.contexts = c;
    }
    if (e.extra) {
        const x = {};
        for (const [k, v] of Object.entries(e.extra)) if (KEEP_EXTRA.has(k) && (typeof v === 'string' || typeof v === 'number')) x[k] = typeof v === 'string' ? redactText(k === 'route' ? scrubPath(v) : v, 200) : v;
        e.extra = x;
    }
    return e;
}

/**
 * Client-side rate limit: at most `perMinute` events a minute, and the same error (type + message + top frame) at
 * most once per `repeatMs`. GlitchTip groups repeats anyway; this keeps a crash loop from flooding it.
 */
export function createRateLimiter({ perMinute = 20, repeatMs = 5 * 60_000, now = () => Date.now() } = {}) {
    const recent = [];
    const seen = new Map();
    return function allow(event) {
        const t = now();
        while (recent.length && t - recent[0] > 60_000) recent.shift();
        const v = event?.exception?.values?.at?.(-1);
        const frame = v?.stacktrace?.frames?.at?.(-1);
        const key = `${v?.type}|${v?.value}|${frame?.filename}:${frame?.lineno}|${typeof event?.message === 'string' ? event.message : ''}`;
        const last = seen.get(key);
        if (last !== undefined && t - last < repeatMs) return false;
        if (recent.length >= perMinute) return false;
        recent.push(t);
        seen.set(key, t);
        if (seen.size > 500) for (const [k, at] of seen) if (t - at >= repeatMs) seen.delete(k);
        return true;
    };
}

export default { redactText, scrubPath, scrubEvent, createRateLimiter };
