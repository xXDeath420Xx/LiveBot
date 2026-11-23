// core/bot-session-lease.js: one gateway session per bot across processes; dead holders are taken over at once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLeaseManager, holderIsDead, LEASE_SCRIPTS } from '../core/bot-session-lease.js';

/** In-memory stand-in for the ioredis calls the lease uses (set NX PX, get, and the three registered scripts). */
function fakeRedis() {
    const kv = new Map();
    const live = (k) => { const e = kv.get(k); if (e && e.exp <= Date.now()) { kv.delete(k); return null; } return e || null; };
    return {
        kv,
        async set(k, v, px, ms, nx) { assert.equal(px, 'PX'); assert.equal(nx, 'NX'); if (live(k)) return null; kv.set(k, { v, exp: Date.now() + ms }); return 'OK'; },
        async get(k) { return live(k)?.v ?? null; },
        async cfLeaseCas(k, expected, next, ms) { if (live(k)?.v === expected) { kv.set(k, { v: next, exp: Date.now() + Number(ms) }); return 1; } return 0; },
        async cfLeaseRenew(k, owner, ms) { const e = live(k); if (e?.v === owner) { e.exp = Date.now() + Number(ms); return 1; } return 0; },
        async cfLeaseRelease(k, owner) { if (live(k)?.v === owner) { kv.delete(k); return 1; } return 0; },
    };
}
const quiet = { info() {}, warn() {}, error() {} };

test('the Lua scripts exist for all three atomic steps', () => {
    assert.deepEqual(Object.keys(LEASE_SCRIPTS).sort(), ['cfLeaseCas', 'cfLeaseRelease', 'cfLeaseRenew']);
});

test('a second process cannot log the same bot in while the first holds it', async () => {
    const redis = fakeRedis();
    const a = createLeaseManager({ getRedis: async () => redis, log: quiet, owner: 'h1:100:aa', hostname: 'h1', isAlive: () => true });
    const b = createLeaseManager({ getRedis: async () => redis, log: quiet, owner: 'h1:200:bb', hostname: 'h1', isAlive: () => true });
    assert.equal((await a.acquire('bot1')).ok, true);
    const second = await b.acquire('bot1');
    assert.equal(second.ok, false);
    assert.equal(second.holder, 'h1:100:aa');
    assert.equal((await a.acquire('bot1')).already, true);         // the holder itself may re-acquire
    await a.release('bot1');
    assert.equal((await b.acquire('bot1')).ok, true);              // free again
    await b.releaseAll();
    assert.equal(redis.kv.size, 0);
});

test('a lease left by a process that is gone is taken over at once', async () => {
    const redis = fakeRedis();
    const old = createLeaseManager({ getRedis: async () => redis, log: quiet, owner: 'h1:100:aa' });
    await old.acquire('bot1');
    old.held().forEach(() => {});                                    // old process "dies" without releasing
    const fresh = createLeaseManager({ getRedis: async () => redis, log: quiet, owner: 'h1:300:cc', hostname: 'h1', isAlive: (pid) => pid !== 100 });
    const r = await fresh.acquire('bot1');
    assert.equal(r.ok, true);
    assert.equal(r.tookOver, 'h1:100:aa');
    assert.equal(await redis.get('cf:bot-session:bot1'), 'h1:300:cc');
    await old.releaseAll();                                          // the old owner's release must not drop the new lease
    assert.equal(await redis.get('cf:bot-session:bot1'), 'h1:300:cc');
    await fresh.releaseAll();
});

test('a holder on another host is never taken over (it expires instead)', () => {
    assert.equal(holderIsDead('otherhost:100:aa', { hostname: 'h1', isAlive: () => false }), false);
    assert.equal(holderIsDead('h1:100:aa', { hostname: 'h1', isAlive: () => false }), true);
    assert.equal(holderIsDead('h1:100:aa', { hostname: 'h1', isAlive: () => true }), false);
    assert.equal(holderIsDead('garbage', { hostname: 'h1', isAlive: () => false }), false);
});

test('Redis unavailable: fail open by default, closed in strict mode, off with CF_BOT_LEASE=0', async () => {
    const down = createLeaseManager({ getRedis: async () => { throw new Error('ECONNREFUSED'); }, log: quiet });
    assert.deepEqual(await down.acquire('bot1'), { ok: true, skipped: 'no-redis' });
    process.env.CF_BOT_LEASE_STRICT = '1';
    try { assert.equal((await down.acquire('bot1')).ok, false); } finally { delete process.env.CF_BOT_LEASE_STRICT; }
    process.env.CF_BOT_LEASE = '0';
    try { assert.deepEqual(await down.acquire('bot1'), { ok: true, skipped: 'disabled' }); } finally { delete process.env.CF_BOT_LEASE; }
    const none = createLeaseManager({ getRedis: async () => null, log: quiet });
    assert.equal((await none.acquire('bot1')).ok, true);
});
