/**
 * The whole dashboard, started the way the cf-dashboard process starts it (dashboard/server.js start()), on a free port of 127.0.0.1 and
 * with fakes behind it: an empty database, one bot in two servers (two-servers.js), no Discord, no network. For questions that are about
 * every route there is.
 *
 *   const site = await wholeDashboard();
 *   site.routes()                                 [{ method: 'POST', path: '/manage/:guildId/update-welcome', names: [its functions] }, ...], late ones included
 *   await site.ask('POST', url, { user, body })   { status, to, text }; user: who is signed in, nobody when left out
 *   site.failed                                   groups of routes that did not load, as the dashboard logs them
 *   site.statements                               the SQL that ran since it was last emptied
 *   await site.close()
 *
 * Import it before anything that loads express, passport or the database pool.
 */
import './test-log-dir.js';
import './test-key.js';
import http from 'node:http';
import net from 'node:net';
import { createRequire } from 'node:module';
import { twoServers } from './two-servers.js';

const [express, passport] = ['express', 'passport'].map(createRequire(new URL('../../dashboard/server.js', import.meta.url)));   // the copies the dashboard uses

Object.assign(process.env, {
    CF_PROCESS_ROLE: 'dashboard', CF_DASHBOARD_BACKEND_PORT: '0', CF_DASHBOARD_HOST: '127.0.0.1', SESSION_SECRET: 'only-for-this-test',
    DASHBOARD_CLIENT_ID: '100000000000000009', DASHBOARD_CLIENT_SECRET: 'x', DASHBOARD_CALLBACK_URL: 'https://dashboard.example/auth/discord/callback',
    DASHBOARD_URL: 'https://dashboard.example', LOG_LEVEL: 'error',   // a warning for every refusal would be thousands of lines
});

// Express keeps where a router is mounted only as a regular expression; this keeps the address too.
const use = express.Router.use;
express.Router.use = function (...args) {
    const from = this.stack.length;
    const first = [args[0]].flat(Infinity);
    use.apply(this, args);
    for (const layer of this.stack.slice(from)) layer.mountedAt = typeof first[0] === 'function' ? ['/'] : first;
    return this;
};
const apps = [];
const init = express.application.init;
express.application.init = function () { apps.push(this); return init.call(this); };

const join = (a, b) => `${a}/${b}`.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
function walk(stack, base, out) {
    for (const layer of stack) {
        if (layer.route) {
            for (const p of [layer.route.path].flat(Infinity)) {
                for (const method of Object.keys(layer.route.methods)) out.push({ method: method === '_all' ? 'GET' : method.toUpperCase(), path: p instanceof RegExp ? p : join(base, p), names: layer.route.stack.map((l) => l.handle.name) });
            }
        } else if (Array.isArray(layer.handle?.stack)) {
            for (const p of layer.mountedAt || ['/']) if (typeof p === 'string') walk(layer.handle.stack, join(base, p), out);
        }
    }
    return out;
}

export async function wholeDashboard() {
    const real = { createServer: http.createServer, fetch: globalThis.fetch, session: passport.session, connect: net.Socket.prototype.connect };
    const w = twoServers().install();
    Object.assign(globalThis.botManager, { isStarting: () => false, getLocalClientForGuild: () => w.client });
    let server = null;
    http.createServer = (...args) => (server = real.createServer.apply(http, args));
    const offline = async (url) => { throw new Error(`no network in tests: ${String(url?.url || url).slice(0, 80)}`); };
    globalThis.fetch = (url, opts) => (/^http:\/\/127\.0\.0\.1[:/]/.test(String(url?.url || url)) ? real.fetch(url, opts) : offline(url));
    // Everything else that would leave this machine, whichever library it comes from (http, https, axios, a database, a websocket).
    net.Socket.prototype.connect = function (...args) {
        const to = [args[0]].flat()[0];
        const host = typeof to === 'object' ? (to.path ? '127.0.0.1' : to.host) : args[1];
        if (!host || /^(127\.0\.0\.1|localhost|::1)$/.test(host)) return real.connect.apply(this, args);
        setImmediate(() => this.destroy(new Error(`no network in tests: ${host}`)));
        return this;
    };
    const people = new Map();
    passport.session = () => (req, _res, next) => { const user = people.get(req.headers['x-user']); if (user) req.user = structuredClone(user); next(); };

    const { default: pool } = await import('../../utils/db.js');
    const db = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
    const site = { w, statements: [], failed: [] };
    const { default: logger } = await import('../../utils/logger.js');
    const error = logger.error;
    logger.error = function (message, ...rest) { if (/^Failed to load/i.test(String(message))) site.failed.push(`${message} ${rest[0]?.message ?? ''}`); return error.call(this, message, ...rest); };
    const run = async (sql) => { site.statements.push(String(sql?.sql || sql).replace(/\s+/g, ' ').trim()); return [/^\s*(?:SELECT|SHOW|WITH)/i.test(String(sql?.sql || sql)) ? [] : { affectedRows: 0, insertId: 0 }, []]; };
    Object.assign(pool, { execute: run, query: run, getConnection: async () => ({ execute: run, query: run, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} }) });

    const { default: dashboard } = await import('../../dashboard/server.js');
    dashboard.start(w.client);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const app = apps.find((a) => a.locals.client === w.client);
    let visitor = 0;
    site.ask = async (method, url, { user = null, body = undefined, headers = {} } = {}) => {
        visitor++;   // the rate limits count per address, and each request comes from one of its own
        if (user) people.set(user.id, user);
        const has = body !== undefined && method !== 'GET' && method !== 'HEAD';
        const r = await real.fetch(`http://127.0.0.1:${server.address().port}${url}`, {
            method, redirect: 'manual', body: has ? JSON.stringify(body) : undefined,
            headers: { 'cf-connecting-ip': `10.${(visitor >> 16) & 255}.${(visitor >> 8) & 255}.${visitor & 255}`, accept: 'text/html,application/json;q=0.9', ...(has ? { 'content-type': 'application/json' } : {}), ...(user ? { 'x-user': user.id } : {}), ...headers },
        });
        return { status: r.status, to: r.headers.get('location'), text: await r.text() };
    };
    await site.ask('GET', '/api/guilds/x/none', { user: { id: '300000000000000090', username: 'x', guilds: [] } });   // loads the routers under /api
    site.routes = () => walk(app._router.stack, '', []).concat(...[['_apiRouter', '/api'], ['_featureApiRouter', '/api'], ['_superAdminRouter', '/']].map(([name, base]) => (app[name] ? walk(app[name].stack, base, []) : [])));
    // The routers that are imported while the server already listens: wait until no more arrive.
    for (let n = -1, same = 0, i = 0; same < 10 && i < 600; i++) { const now = app._router.stack.length; same = now === n ? same + 1 : 0; n = now; await new Promise((r) => setTimeout(r, 100)); }
    site.close = async () => {
        server.closeAllConnections?.(); server.close();
        Object.assign(http, { createServer: real.createServer }); globalThis.fetch = real.fetch; passport.session = real.session; net.Socket.prototype.connect = real.connect;
        Object.assign(pool, db); delete globalThis.botManager; await pool.end().catch(() => {});
    };
    return site;
}
