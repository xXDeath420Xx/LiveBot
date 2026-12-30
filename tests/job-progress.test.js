import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { jobBoard, STOPPED } from '../core/job-progress.js';

/*
 * Progress of long jobs across processes (core/job-progress.js). Two boards on one stand-in Redis are the two dashboard processes:
 * each sees the other's job, a second start is refused, and a job whose process died shows as stopped instead of running forever.
 */
const G = '100000000000000001';
function fakeRedis() {
    const data = new Map();
    let now = 0;
    const live = (k) => { const e = data.get(k); if (e && e.until <= now) data.delete(k); return data.get(k); };
    return {
        pass: (seconds) => { now += seconds; },
        set: async (k, v, _ex, s, nx) => { if (nx === 'NX' && live(k)) return null; data.set(k, { v, until: now + s }); return 'OK'; },
        get: async (k) => live(k)?.v ?? null, exists: async (k) => (live(k) ? 1 : 0), del: async (k) => (data.delete(k) ? 1 : 0),
        expire: async (k, s) => { const e = live(k); if (e) e.until = now + s; return e ? 1 : 0; },
    };
}
const two = (r) => [jobBoard('scan', { getRedis: async () => r, everyMs: 10 }), jobBoard('scan', { getRedis: async () => r, everyMs: 10 })];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('the other process sees the progress and the result', async () => {
    const [a, b] = two(fakeRedis());
    assert.equal(await b.status(G), null);
    const job = await a.start(G, { by: 'x', checked: 0, total: 40 });
    job.checked = 12;
    await wait(40);
    const seen = await b.status(G);
    assert.deepEqual([seen.running, seen.checked, seen.total], [true, 12, 40]);
    job.result = { matched: 3 };
    await a.finish(G, job);
    assert.deepEqual([(await b.status(G)).running, (await b.status(G)).result.matched], [false, 3]);
    assert.ok((await a.status(G)).finishedAt);
});

test('one job a server: a second start is refused in the same process and in the other one', async () => {
    const [a, b] = two(fakeRedis());
    const [first, second] = await Promise.all([a.start(G), a.start(G)]);
    assert.ok(first);
    assert.equal(second, null);
    assert.equal(await b.start(G), null);
    assert.ok(await b.start('100000000000000002'), 'another server is not held up');
    await a.finish(G, first);
    const again = await b.start(G, { checked: 1 });
    assert.ok(again, 'free after it finished');
    assert.equal((await a.status(G)).checked, 1, 'the newest job is the one shown');
    await b.finish(G, again);
});

test('a process that was restarted: the job shows as stopped, and a new one can start', async () => {
    const redis = fakeRedis();
    const [a, b] = two(redis);
    await a.start(G, { checked: 5 });
    a._reset();                      // the process is gone: nothing renews the lock
    assert.equal((await b.status(G)).running, true);
    redis.pass(21);
    const s = await b.status(G);
    assert.deepEqual([s.running, s.error, s.checked], [false, STOPPED, 5]);
    assert.ok(await b.start(G));
    b._reset();
});

test('without Redis, and with one that fails, it works inside the process', async () => {
    for (const getRedis of [async () => null, async () => { throw new Error('refused'); }]) {
        const board = jobBoard('scan', { getRedis, everyMs: 10 });
        const job = await board.start(G, { checked: 1 });
        assert.equal(await board.start(G), null);
        job.checked = 2;
        assert.equal((await board.status(G)).checked, 2);
        await board.finish(G, job);
        assert.equal((await board.status(G)).running, false);
        assert.ok(await board.start(G));
        board._reset();
    }
});

test('the pages that report progress use the shared board, none keeps its own list', () => {
    for (const [file, kind] of [['core/verification.js', 'verify-wizard'], ['core/name-filters.js', 'name-cleanse'], ['core/avatar-protection.js', 'avatar-cleanse'],
        ['core/nsfw-protection.js', 'nsfw-scan'], ['core/alt-detection.js', 'alt-backfill'], ['dashboard/routes/api/features/tune-up.js', 'tune-up']]) {
        assert.ok(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').includes(`jobBoard('${kind}')`), file);
    }
});
