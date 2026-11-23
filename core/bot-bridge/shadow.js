/*
 * Shadow requests (2026-11-21, reliability phase 2): proving the out-of-process dashboard on real traffic.
 *
 * cf-edge serves every request from the bot pool as before, and afterwards replays a sample of the same GET requests
 * (same cookies, so the same signed-in user) to the cf-dashboard app with X-CF-Shadow: <secret>. It compares the two
 * answers (status, type, size) and logs differences. The visitor only ever sees the bot pool's answer.
 *
 * A shadow request must not change anything. In the dashboard process, inside a shadow request:
 *   - the session is read-only (save/touch/regenerate/destroy do nothing), so the visitor's session is untouched;
 *   - SQL that writes (INSERT, UPDATE, DELETE, REPLACE, DDL, CALL) is refused with an error;
 *   - Discord REST calls other than GET are refused.
 * A refusal makes the shadow answer differ, which the edge counts separately (X-CF-Shadow-Refused), so routes that
 * write on GET show up instead of acting twice. AsyncLocalStorage carries the flag through the request's async work.
 *
 * Tested in tests/bot-bridge-shadow.test.js.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';

export const als = new AsyncLocalStorage();
const WRITE_SQL = /^\s*(\/\*[\s\S]*?\*\/\s*)*(INSERT|UPDATE|DELETE|REPLACE|ALTER|CREATE|DROP|TRUNCATE|RENAME|CALL|GRANT|REVOKE|LOAD|HANDLER)\b/i;

export function shadowSecret(env = process.env) {
    if (env.CF_SHADOW_SECRET) return env.CF_SHADOW_SECRET;
    const base = env.SESSION_SECRET || env.BOT_ENCRYPTION_KEY;
    return base ? crypto.createHmac('sha256', base).update('cf-shadow-v1').digest('hex') : null;
}

export const inShadow = () => !!als.getStore()?.shadow;
export function isWriteSql(sql) { return WRITE_SQL.test(typeof sql === 'string' ? sql : sql?.sql || ''); }

function refuse(kind, what) {
    const store = als.getStore();
    if (store) store.refused.push(`${kind}:${String(what).slice(0, 60)}`);
    const err = new Error(`shadow request: ${kind} refused`);
    err.code = 'CF_SHADOW_REFUSED';
    return err;
}

/** Wrap a mysql2 pool (promise API) so writes are refused inside shadow requests. Idempotent. */
export function guardPool(pool) {
    if (!pool || pool.__cfShadowGuard) return pool;
    const wrapConn = (conn) => {
        if (!conn || conn.__cfShadowGuard) return conn;
        for (const m of ['execute', 'query']) {
            const orig = conn[m]?.bind(conn);
            if (!orig) continue;
            conn[m] = (sql, ...rest) => (inShadow() && isWriteSql(sql) ? Promise.reject(refuse('sql', sql?.sql || sql)) : orig(sql, ...rest));
        }
        conn.__cfShadowGuard = true;
        return conn;
    };
    wrapConn(pool);
    const getConnection = pool.getConnection?.bind(pool);
    if (getConnection) pool.getConnection = async (...a) => wrapConn(await getConnection(...a));
    pool.__cfShadowGuard = true;
    return pool;
}

/** Refuse Discord REST writes inside shadow requests (patches @discordjs/rest's REST.prototype.request). */
export function guardRest(REST) {
    const proto = REST?.prototype;
    if (!proto || proto.__cfShadowGuard) return;
    const orig = proto.request;
    proto.request = function request(options) {
        const method = String(options?.method || 'GET').toUpperCase();
        if (inShadow() && method !== 'GET') return Promise.reject(refuse('discord', `${method} ${options?.fullRoute || ''}`));
        return orig.call(this, options);
    };
    proto.__cfShadowGuard = true;
}

/** First middleware: a request with the right X-CF-Shadow header runs in shadow mode. */
export function shadowMiddleware({ secret = shadowSecret() } = {}) {
    const want = secret ? Buffer.from(secret) : null;
    return function cfShadow(req, res, next) {
        const given = req.headers['x-cf-shadow'];
        delete req.headers['x-cf-shadow'];
        let shadow = false;
        if (want && typeof given === 'string') {
            const g = Buffer.from(given);
            shadow = g.length === want.length && crypto.timingSafeEqual(g, want);
        }
        if (!shadow) return next();
        const store = { shadow: true, refused: [] };
        req.cfShadow = store;
        const writeHead = res.writeHead;
        res.writeHead = function (...args) {
            if (store.refused.length && !res.headersSent) res.setHeader('X-CF-Shadow-Refused', String(store.refused.length));
            return writeHead.apply(this, args);
        };
        als.run(store, next);
    };
}

/** After the session middleware: a shadow request never saves or changes the visitor's session. */
export function shadowSessionGuard(req, _res, next) {
    if (req.cfShadow && req.session) {
        const noop = (cb) => { if (typeof cb === 'function') cb(); return req.session; };
        req.session.save = noop;
        req.session.touch = () => req.session;
        req.session.regenerate = noop;
        req.session.destroy = noop;
        req.session.reload = noop;
    }
    next();
}
