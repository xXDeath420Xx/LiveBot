/*
 * One correlation id per request, across processes (2026-11-22).
 *
 * Every slash/button/modal interaction, typed command and dashboard request runs inside an AsyncLocalStorage
 * context holding a short id. utils/logger.js adds it to every line logged inside that context as the field `cid`
 * (in the "Context: {...}" JSON of the line; the message text is unchanged), and the bot-bridge consumer sends it
 * to the owner process in the X-CF-Cid header, which runs the call inside the same id. So one Grafana query,
 *   {job="pm2", owner="certifried"} |= `"cid":"<id>"`
 * (dashboard "Logs: trace by id") shows the whole path: cf-dashboard -> bot-bridge -> CertiFriedUtility / cf-bots.
 *
 * Cost: one AsyncLocalStorage.run() per request and one store lookup per log line; ids are 13 characters
 * (process tag + time + counter, no crypto). Outside a context nothing is added.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export const CID_HEADER = 'x-cf-cid';
const als = new AsyncLocalStorage();
const VALID = /^[A-Za-z0-9._:-]{4,64}$/;

// 2 base-36 characters of the pid, so ids from different processes never collide within the same millisecond
const tag = (process.pid % 1296).toString(36).padStart(2, '0');
let counter = 0;

/** A new id, e.g. "k3m9qz4x1a2f0": pid tag (2) + ms time (8, base 36) + counter (3, 46,656 per ms). */
export function newCorrelationId(now = Date.now()) {
    counter = (counter + 1) % 46656;
    return `${tag}${now.toString(36).slice(-8)}${counter.toString(36).padStart(3, '0')}`;
}

/** An id received from another process (header), or null when it is missing or malformed. */
export function acceptCorrelationId(value) {
    const v = Array.isArray(value) ? value[0] : value;
    return typeof v === 'string' && VALID.test(v) ? v : null;
}

/** The id of the request this code runs for, or undefined outside one. */
export function getCorrelationId() {
    return als.getStore()?.cid;
}

/**
 * Run fn inside a correlation context: the given id when it is valid, otherwise a new one (never an id inherited from
 * whatever context created the event source: a bot logged in during a dashboard request must not tag its later
 * interactions with that request's id).
 */
export function runWithCorrelation(id, fn) {
    return als.run({ cid: acceptCorrelationId(id) || newCorrelationId() }, fn);
}

/** Run fn outside any correlation context (gateway events that are not requests of their own). */
export function runWithoutCorrelation(fn) {
    return als.getStore() ? als.exit(fn) : fn();
}

/** Express middleware: takes X-CF-Cid / X-Correlation-Id from the request (cf-edge, another process) or makes one. */
export function correlationMiddleware() {
    return function correlation(req, res, next) {
        const cid = acceptCorrelationId(req.headers[CID_HEADER]) || acceptCorrelationId(req.headers['x-correlation-id']) || newCorrelationId();
        req.cid = cid;
        try { if (!res.headersSent) res.setHeader('X-CF-Cid', cid); } catch { /* headers already sent */ }
        als.run({ cid }, next);
    };
}

/** Headers to send with an outgoing internal call (empty outside a context). */
export function correlationHeaders() {
    const cid = getCorrelationId();
    return cid ? { [CID_HEADER]: cid } : {};
}
