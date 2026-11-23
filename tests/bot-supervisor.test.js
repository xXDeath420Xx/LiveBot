// core/bot-supervisor.js: per-bot re-login with backoff, only for failures that may pass, never the main bot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createSupervisor, backoffMs, isTransient, STUCK_MS } from '../core/bot-supervisor.js';

const quiet = { info() {}, warn() {}, error() {} };

function harness({ relogin } = {}) {
    let t = 1_000_000;
    const timers = [];
    const clients = new Map();
    const calls = [];
    const sup = createSupervisor({
        relogin: relogin || (async (id) => { calls.push(id); }),
        clients: () => clients,
        log: quiet,
        now: () => t,
        setTimer: (fn, ms) => { const h = { fn, at: t + ms }; timers.push(h); return h; },
        clearTimer: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); },
        enabled: () => true,
        random: () => 0.5,
    });
    const advance = async (ms) => {
        t += ms;
        for (const h of timers.filter((x) => x.at <= t)) { timers.splice(timers.indexOf(h), 1); await h.fn(); }
    };
    return { sup, clients, calls, timers, advance, now: () => t };
}

test('backoff doubles from 30 s and is capped at 30 min', () => {
    const r = () => 0.5;   // no jitter
    assert.equal(backoffMs(1, { random: r }), 30_000);
    assert.equal(backoffMs(2, { random: r }), 60_000);
    assert.equal(backoffMs(4, { random: r }), 240_000);
    assert.equal(backoffMs(20, { random: r }), 30 * 60_000);
    const lo = backoffMs(1, { random: () => 0 }); const hi = backoffMs(1, { random: () => 0.999 });
    assert.ok(lo >= 24_000 && hi <= 36_000);
});

test('only failures that may pass are retried', () => {
    assert.equal(isTransient(Object.assign(new Error('x'), { code: 4004 })), false);
    assert.equal(isTransient(Object.assign(new Error('Used disallowed intents'), { code: 4014 })), false);
    assert.equal(isTransient(new Error('An invalid token was provided.')), false);
    assert.equal(isTransient(new Error('Gateway session held by h:1:a; not logging in a second copy')), false);
    assert.equal(isTransient(new Error('getaddrinfo ENOTFOUND gateway.discord.gg')), true);
    assert.equal(isTransient(new Error('Opening handshake has timed out')), true);
});

test('a transient start failure is retried with backoff until it works', async () => {
    let fails = 2;
    const calls = [];
    const h = harness({ relogin: async (id) => { calls.push(id); if (fails-- > 0) throw new Error('ETIMEDOUT'); } });
    assert.equal(h.sup.onStartFailure('bot1', new Error('ENOTFOUND gateway.discord.gg')), true);
    await h.advance(29_000); assert.equal(calls.length, 0);
    await h.advance(1_000);  assert.equal(calls.length, 1);          // 30 s
    await h.advance(60_000); assert.equal(calls.length, 2);          // +60 s
    await h.advance(120_000); assert.equal(calls.length, 3);         // +120 s, succeeds
    assert.equal(h.sup.summary().restarts, 1);
    assert.equal(h.sup.summary().retrying, 0);
    await h.advance(10 * 60_000); assert.equal(calls.length, 3);
});

test('a permanent failure is not retried; the main bot is never touched', async () => {
    const h = harness();
    assert.equal(h.sup.onStartFailure('bot1', Object.assign(new Error('Invalid token'), { code: 4004 })), false);
    assert.equal(h.sup.onStartFailure('default', new Error('ETIMEDOUT')), false);
    await h.advance(60 * 60_000);
    assert.deepEqual(h.calls, []);
    assert.equal(h.sup.summary().givenUp, 1);
});

test('an invalidated session and a bot stuck offline are logged in again, one bot at a time', async () => {
    const h = harness();
    const a = Object.assign(new EventEmitter(), { botId: 'a', isReady: () => true });
    const b = Object.assign(new EventEmitter(), { botId: 'b', isReady: () => false });
    const main = Object.assign(new EventEmitter(), { botId: 'default', isReady: () => false });
    h.clients.set('default', main).set('a', a).set('b', b);
    h.sup.watch(a); h.sup.watch(b); h.sup.watch(main);
    a.emit('invalidated');
    await h.advance(30_000);
    assert.deepEqual(h.calls, ['a']);
    h.sup.probe();                                   // b first seen not ready
    await h.advance(STUCK_MS);
    h.sup.probe();                                   // 5 min later: schedule
    await h.advance(30_000);
    assert.deepEqual(h.calls, ['a', 'b']);           // never 'default'
});

test('a second failure while a retry is pending does not stack retries', async () => {
    const h = harness();
    h.sup.onStartFailure('bot1', new Error('ETIMEDOUT'));
    h.sup.onStartFailure('bot1', new Error('ETIMEDOUT'));
    assert.equal(h.timers.length, 1);
});
