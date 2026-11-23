// core/bot-bridge/shadow.js + utils/process-role.js + the dashboard's guild hydration middleware (reliability phase 2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shadowMiddleware, shadowSessionGuard, guardPool, guardRest, isWriteSql, inShadow, shadowSecret } from '../core/bot-bridge/shadow.js';
import { processRole, isDashboardProcess, runsSingletonJobs } from '../utils/process-role.js';
import { guildHydrationMiddleware } from '../core/bot-bridge/consumer.js';

const SECRET = 'a'.repeat(64);
function run(mw, req) {
    return new Promise((resolve) => {
        const res = { headersSent: false, headers: {}, setHeader(k, v) { this.headers[k] = v; }, writeHead() { return this; } };
        mw(req, res, () => resolve({ req, res, shadow: inShadow() }));
    });
}

test('only the right X-CF-Shadow secret turns a request into a shadow request, and the header never reaches routes', async () => {
    const mw = shadowMiddleware({ secret: SECRET });
    const a = await run(mw, { headers: { 'x-cf-shadow': SECRET } });
    assert.equal(a.shadow, true); assert.equal(a.req.headers['x-cf-shadow'], undefined);
    const b = await run(mw, { headers: { 'x-cf-shadow': 'b'.repeat(64) } });
    assert.equal(b.shadow, false);
    const c = await run(mw, { headers: {} });
    assert.equal(c.shadow, false);
});

test('inside a shadow request SQL writes and Discord writes are refused; reads pass; outside nothing changes', async () => {
    const calls = [];
    const pool = { execute: async (sql) => { calls.push(sql); return [[]]; }, query: async (sql) => { calls.push(sql); return [[]]; }, getConnection: async () => ({ execute: async (sql) => { calls.push(`conn:${sql}`); return [[]]; } }) };
    guardPool(pool);
    class FakeREST { async request(o) { calls.push(`rest:${o.method}`); return {}; } }
    guardRest(FakeREST);
    const rest = new FakeREST();
    const mw = shadowMiddleware({ secret: SECRET });
    await new Promise((resolve) => {
        const res = { headersSent: false, headers: {}, setHeader(k, v) { this.headers[k] = v; }, writeHead() { return this; } };
        mw({ headers: { 'x-cf-shadow': SECRET } }, res, async () => {
            await pool.execute('SELECT 1');
            await assert.rejects(pool.execute('  UPDATE t SET a=1'), { code: 'CF_SHADOW_REFUSED' });
            await assert.rejects(pool.query({ sql: 'INSERT INTO t VALUES (1)' }), { code: 'CF_SHADOW_REFUSED' });
            const conn = await pool.getConnection();
            await assert.rejects(conn.execute('DELETE FROM t'), { code: 'CF_SHADOW_REFUSED' });
            await rest.request({ method: 'GET', fullRoute: '/guilds/1' });
            await assert.rejects(rest.request({ method: 'POST', fullRoute: '/channels/1/messages' }), { code: 'CF_SHADOW_REFUSED' });
            res.writeHead(500);
            assert.equal(res.headers['X-CF-Shadow-Refused'], '4');
            resolve();
        });
    });
    await pool.execute('UPDATE t SET a=2');           // a normal request writes as before
    await rest.request({ method: 'POST' });
    assert.deepEqual(calls, ['SELECT 1', 'rest:GET', 'UPDATE t SET a=2', 'rest:POST']);
});

test('write detection: statements, comments, objects', () => {
    for (const s of ['INSERT INTO a', 'update a set', '/* x */ DELETE FROM a', 'REPLACE INTO a', 'CREATE TABLE a', { sql: 'DROP TABLE a' }]) assert.equal(isWriteSql(s), true, String(s.sql || s));
    for (const s of ['SELECT 1', 'WITH x AS (SELECT 1) SELECT * FROM x', 'SHOW TABLES', ' select updated_at from a']) assert.equal(isWriteSql(s), false, s);
});

test('a shadow request cannot save, regenerate or destroy the visitor session', async () => {
    let saved = 0;
    const session = { save: (cb) => { saved++; cb?.(); }, destroy: (cb) => { saved++; cb?.(); } };
    const req = { cfShadow: { shadow: true }, session };
    await new Promise((r) => shadowSessionGuard(req, {}, r));
    req.session.save(() => {}); req.session.destroy(() => {});
    assert.equal(saved, 0);
    const normal = { session: { save: (cb) => { saved++; cb?.(); } } };
    await new Promise((r) => shadowSessionGuard(normal, {}, r));
    normal.session.save(() => {});
    assert.equal(saved, 1);
});

test('process roles: bot by default; only the bot process runs singleton jobs', () => {
    assert.equal(processRole({}), 'bot');
    assert.equal(processRole({ CF_PROCESS_ROLE: 'dashboard' }), 'dashboard');
    assert.equal(processRole({ CF_PROCESS_ROLE: 'nonsense' }), 'bot');
    assert.equal(isDashboardProcess({ CF_PROCESS_ROLE: 'dashboard' }), true);
    assert.equal(runsSingletonJobs({}), true);
    assert.equal(runsSingletonJobs({ CF_PROCESS_ROLE: 'dashboard' }), false);
    assert.equal(runsSingletonJobs({ CF_PROCESS_ROLE: 'worker' }), false);
    assert.equal(shadowSecret({ SESSION_SECRET: 'x' }).length, 64);
});

test('guild pages load members first: the first snowflake that is a known guild', async () => {
    const asked = [];
    const guilds = new Map([['123456789012345678', {}]]);
    const bm = { clients: new Map([['default', { guilds: { cache: guilds } }]]), ensureGuild: async (g, o) => { asked.push([g, o.members]); } };
    const mw = guildHydrationMiddleware(() => bm, { timeoutMs: 50 });
    await new Promise((r) => mw({ method: 'GET', path: '/manage/123456789012345678/leveling' }, {}, r));
    await new Promise((r) => mw({ method: 'GET', path: '/manage/999999999999999999/x' }, {}, r));
    await new Promise((r) => mw({ method: 'GET', path: '/docs' }, {}, r));
    assert.deepEqual(asked, [['123456789012345678', true]]);
});

test('sprites.js keeps its Epic sync, hotfix poll and alert DM jobs in the bot process only', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync(new URL('../dashboard/routes/sprites.js', import.meta.url), 'utf8');
    for (const fn of ['periodicBackgroundSync', 'pollHotfixConfig', 'periodicHealthCheck']) {
        assert.match(src, new RegExp(`if \\(runsSingletonJobs\\(\\)\\) \\{\\n  setTimeout\\(${fn},`), fn);
    }
});
