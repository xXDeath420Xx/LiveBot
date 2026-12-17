// H-871: a network wobble must not crash the bot or put the default bot in a restart loop.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isOrphanedHandshakeTimeout } from '../utils/uncaught-filter.js';
import { waitForDiscord, reachDelayMs, REACH_GIVE_UP_MS } from '../core/discord-reachability.js';

const wsStack = (msg) => Object.assign(new Error(msg), {
    stack: `Error: ${msg}\n    at ClientRequest.<anonymous> (/home/death/CertiFriedUtility/node_modules/ws/lib/websocket.js:920:7)\n    at ClientRequest.emit (node:events:519:28)`,
});

test('an orphaned gateway handshake timeout from the ws library is recognised', () => {
    assert.equal(isOrphanedHandshakeTimeout(wsStack('Opening handshake has timed out')), true);
});

test('other errors, and the same message from elsewhere, still count as crashes', () => {
    assert.equal(isOrphanedHandshakeTimeout(wsStack('Unexpected server response: 500')), false);
    assert.equal(isOrphanedHandshakeTimeout(new Error('Opening handshake has timed out')), false);
    assert.equal(isOrphanedHandshakeTimeout(new TypeError('x is not a function')), false);
    assert.equal(isOrphanedHandshakeTimeout('Opening handshake has timed out'), false);
    assert.equal(isOrphanedHandshakeTimeout(null), false);
});

test('index.js skips the shutdown for an orphaned handshake timeout, before logging a crash', () => {
    const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    const handler = src.slice(src.indexOf("process.on('uncaughtException'"));
    const skip = handler.indexOf('isOrphanedHandshakeTimeout(error)');
    assert.ok(skip > 0, 'the uncaughtException handler checks isOrphanedHandshakeTimeout');
    assert.ok(skip < handler.indexOf('shutdown()'), 'the check comes before the shutdown');
});

function fakeClock() {
    let t = 0;
    return { now: () => t, sleep: async (ms) => { t += ms; } };
}
const quiet = { info() {}, warn() {} };

test('waitForDiscord returns at once when Discord answers', async () => {
    let calls = 0;
    const r = await waitForDiscord({ fetchImpl: async () => { calls++; return { ok: true, status: 200 }; }, log: quiet, ...fakeClock() });
    assert.deepEqual(r, { ok: true, attempts: 1 });
    assert.equal(calls, 1);
});

test('waitForDiscord retries connect timeouts and HTTP 5xx, with growing waits', async () => {
    const clock = fakeClock();
    const slept = [];
    const answers = [
        () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }); },
        () => ({ ok: false, status: 502 }),
        () => ({ ok: true, status: 200 }),
    ];
    const r = await waitForDiscord({
        fetchImpl: async () => answers.shift()(),
        log: quiet,
        now: clock.now,
        sleep: async (ms) => { slept.push(ms); await clock.sleep(ms); },
    });
    assert.deepEqual(r, { ok: true, attempts: 3 });
    assert.deepEqual(slept, [5000, 10000]);
});

test('waitForDiscord gives up after the limit so login is delayed, never blocked', async () => {
    const r = await waitForDiscord({ fetchImpl: async () => { throw new Error('down'); }, log: quiet, ...fakeClock() });
    assert.equal(r.ok, false);
    assert.ok(r.attempts > 5);
    assert.ok(REACH_GIVE_UP_MS <= 10 * 60_000);
});

test('the retry wait is capped at a minute', () => {
    assert.deepEqual([1, 2, 3, 4, 5, 9].map(reachDelayMs), [5000, 10000, 20000, 40000, 60000, 60000]);
});

test('the default bot waits for Discord before its login', () => {
    const src = readFileSync(new URL('../core/bot-manager.js', import.meta.url), 'utf8');
    const body = src.slice(src.indexOf('async initializeDefaultBot('));
    const wait = body.indexOf('await waitForDiscord(');
    assert.ok(wait > 0, 'initializeDefaultBot calls waitForDiscord');
    assert.ok(wait < body.indexOf('await client.login(token)'), 'before client.login');
    assert.ok(body.indexOf("CF_OFFLINE_MODE === '1'") < wait, 'after the offline-mode early return');
});
