/*
 * Error tracking to GlitchTip (errors.certifriedmultitool.com, Sentry-compatible), for the bot and the dashboard.
 *
 *   SENTRY_DSN             the certifried-bot project      (process-level crashes, unhandled rejections)
 *   SENTRY_DASHBOARD_DSN   the certifried-dashboard project (errors that reach the dashboard's Express error handler)
 *   SENTRY_ENVIRONMENT     defaults to NODE_ENV or 'production'
 *   SENTRY_SAMPLE_RATE     0..1, default 1 (errors only; no tracing, no profiling)
 *
 * Unset DSN, or CF_OFFLINE_MODE=1 (staging), means nothing is loaded and nothing is sent.
 *
 * The bot and the dashboard run in one process, so each gets its own NodeClient bound to its own Scope instead of the
 * global Sentry.init(): two projects, and none of @sentry/node's automatic instrumentation (no OpenTelemetry hooks, no
 * global handlers that would exit the process; index.js keeps its own handlers and calls captureError from them).
 * Every event goes through scrubEvent (utils/error-tracking-scrub.js) and a client-side rate limit.
 */
import { scrubEvent, createRateLimiter } from './error-tracking-scrub.js';

const APP_ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const DSN_ENV = { bot: 'SENTRY_DSN', dashboard: 'SENTRY_DASHBOARD_DSN' };
const trackers = new Map();
let release = null;

async function readRelease() {
    if (release !== null) return release;
    try {
        const { execFileSync } = await import('node:child_process');
        release = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: APP_ROOT, timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || '';
    } catch { release = ''; }
    return release;
}

function sampleRate(env) {
    const n = Number(env.SENTRY_SAMPLE_RATE);
    return Number.isFinite(n) && n >= 0 && n <= 1 ? n : 1;
}

async function build(name, env) {
    const dsn = env[DSN_ENV[name]];
    if (!dsn || env.CF_OFFLINE_MODE === '1') return null;
    const Sentry = await import('@sentry/node');
    const allow = createRateLimiter();
    const client = new Sentry.NodeClient({
        dsn,
        environment: env.SENTRY_ENVIRONMENT || env.NODE_ENV || 'production',
        release: (await readRelease()) || undefined,
        sampleRate: sampleRate(env),
        sendDefaultPii: false,
        maxBreadcrumbs: 0,
        attachStacktrace: false,
        transport: Sentry.makeNodeTransport,
        stackParser: Sentry.defaultStackParser,
        integrations: [Sentry.dedupeIntegration(), Sentry.linkedErrorsIntegration({ limit: 3 })],
        beforeBreadcrumb: () => null,
        beforeSend: (event) => {
            const clean = scrubEvent(event, { appRoot: APP_ROOT });
            return clean && allow(clean) ? clean : null;
        },
    });
    const scope = new Sentry.Scope();
    scope.setClient(client);
    scope.setTag('app', `certifried-${name}`);
    client.init();
    return { client, scope, Sentry };
}

async function tracker(name, env = process.env) {
    if (!trackers.has(name)) trackers.set(name, build(name, env).catch(() => null));
    return trackers.get(name);
}

/**
 * Report an error. Never throws and never waits on the network.
 * @param {'bot'|'dashboard'} name
 * @param {unknown} error
 * @param {{tags?: object, extra?: object, level?: string}} [ctx]  only allow-listed tags/extra survive the scrubber
 */
export function captureError(name, error, ctx = {}) {
    tracker(name).then((t) => {
        if (!t) return;
        const scope = t.scope.clone();
        if (ctx.tags) scope.setTags(ctx.tags);
        if (ctx.extra) scope.setExtras(ctx.extra);
        if (ctx.level) scope.setLevel(ctx.level);
        scope.captureException(error instanceof Error ? error : new Error(String(error)));
    }).catch(() => { /* error tracking must never break the app */ });
}

/** Whether a DSN is set for that project (for the boot log). */
export function errorTrackingConfigured(name, env = process.env) {
    return !!env[DSN_ENV[name]] && env.CF_OFFLINE_MODE !== '1';
}

/** Send what is queued, for shutdown. */
export async function flushErrorTracking(timeoutMs = 2000) {
    await Promise.all([...trackers.values()].map(async (p) => { const t = await p; if (t) await t.client.flush(timeoutMs).catch(() => false); }));
}

/** Express error middleware for the dashboard: reports 5xx errors, then passes the error on unchanged. */
export function dashboardErrorReporter() {
    return (err, req, _res, next) => {
        const status = Number(err?.status || err?.statusCode || 500);
        if (status >= 500) {
            captureError('dashboard', err, { tags: { handler: 'express' }, extra: { route: req.route?.path || req.path || '', method: req.method, status } });
        }
        next(err);
    };
}

export default { captureError, errorTrackingConfigured, flushErrorTracking, dashboardErrorReporter };
