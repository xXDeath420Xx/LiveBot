import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createPageTimes, loadPageTimes } from '../core/page-times.js';

/* core/page-times.js: which of our own pages are slow, counted per address pattern, without saying who asked for what. */
const G = '100000000000000771';
const memory = () => { const saved = []; return { saved, query: async (sql, p) => { saved.push([sql, p]); return [[]]; } }; };
const rows = (db) => db.saved.flatMap(([, p]) => { const out = []; for (let i = 0; i < p.length; i += 6) out.push(p.slice(i, i + 6)); return out; });

test('requests are timed until their answer begins and filed under the pattern of their route', async (t) => {
    let at = 0;
    const times = createPageTimes({ clock: () => at });
    const app = express();
    app.use(times.middleware);
    const inner = express.Router({ mergeParams: true });
    inner.get('/teams', async (_req, res) => { at += 40; await null; res.json({}); });
    inner.get('/', (_req, res) => { at += 5; res.json({}); });
    app.use('/api/guilds/:guildId/streaming', inner);
    app.get('/u/:name', (_req, res) => { at += 1500; res.send('x'); });
    app.get(['/old', '/older'], (_req, res) => { at += 1; res.redirect('/'); });
    app.get('/events', (_req, res) => { at += 20; res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write('a'); at += 900_000; res.end('b'); });
    app.get('/broken', (_req, _res, next) => { at += 7; next(new Error('x')); });
    app.use((err, _req, res, _next) => res.status(500).send('sorry'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    t.after(() => server.close());
    await new Promise((r) => server.once('listening', r));
    const get = (path, method = 'GET') => fetch(`http://127.0.0.1:${server.address().port}${path}`, { redirect: 'manual', method }).then((r) => r.text());
    for (const path of [`/api/guilds/${G}/streaming/teams?secret=1`, `/api/guilds/${G}/streaming/teams`, `/api/guilds/${G}/streaming`, '/u/maplefan', '/u/juniper', '/older', '/events', '/broken', '/nowhere']) await get(path);
    await get('/u/maplefan', 'HEAD');
    const db = memory();
    assert.equal(await times.flush(db), 6);
    assert.deepEqual(rows(db).sort(), [
        ['GET /api/guilds/:id/streaming', 1, 5, 5, 0, 0],
        ['GET /api/guilds/:id/streaming/teams', 2, 80, 40, 0, 0],
        ['GET /broken', 1, 7, 7, 0, 0],
        ['GET /events', 1, 20, 20, 0, 0],
        ['GET /old', 1, 1, 1, 0, 0],
        ['GET /u/:name', 3, 4500, 1500, 3, 0],
    ]);
    assert.doesNotMatch(JSON.stringify(db.saved), /maplefan|juniper|secret|100000000000000771/);
    assert.equal(await times.flush(db), 0, 'counted once');
});

test('what could not be saved is counted again; a very late answer is in the log once an hour', async () => {
    let clock = 0;
    const log = [];
    const times = createPageTimes({ now: () => clock, log: { warn: (m) => log.push(m) } });
    times.note('GET /a', 40_437);
    times.note('GET /a', 12_000);
    clock += 3_600_001;
    times.note('GET /a', 11_000);
    times.note('GET /b', 9_999);
    assert.deepEqual(log, ['[PageTimes] GET /a took 40 s to answer', '[PageTimes] GET /a took 11 s to answer']);
    const fails = (code) => ({ query: async () => { throw Object.assign(new Error('no'), { code }); } });
    assert.equal(await times.flush(fails('ER_NO_SUCH_TABLE')), 0);
    assert.equal(log.length, 2, 'before the migration it only waits');
    assert.equal(await times.flush(fails('ECONNRESET')), 0);
    assert.equal(log.length, 3);
    times.note('GET /b', 1);
    const db = memory();
    await times.flush(db);
    assert.deepEqual(rows(db).sort(), [['GET /a', 3, 63_437, 40_437, 3, 3], ['GET /b', 2, 10_000, 9_999, 1, 1]]);
});

test('the list has the slowest first, and only what took over a second', async () => {
    const row = (route, requests, total, max, slow, very) => ({ route, requests: String(requests), total: String(total), max, over_one: String(slow), over_three: String(very) });
    const db = { query: async (_sql, params) => { assert.deepEqual(params, [30]); return [[row('GET /fast', 1000, 9000, 90, 0, 0), row('GET /one', 10, 5000, 1500, 2, 0), row('GET /log', 4, 80_000, 40_000, 3, 3)]]; } };
    assert.deepEqual(await loadPageTimes(db, { days: 30 }), {
        days: 30, requests: 1014, slow: 5, very: 3,
        worst: [{ route: 'GET /log', requests: 4, mean: 20_000, max: 40_000, slow: 3, very: 3 }, { route: 'GET /one', requests: 10, mean: 500, max: 1500, slow: 2, very: 0 }],
    });
});
