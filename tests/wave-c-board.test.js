import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBoard, parseRequest, YT_EFFECTS_REPLY, STATUS, PRICE_CAP } from '../core/stream-bot/effects/board.js';
import { cleanBoard, cleanEffect, cleanEffects, boardOf } from '../core/stream-bot/effects/settings.js';

/*
 * Wave C Effect board (core/stream-bot/effects/board.js): queue, pause, refunds, cooldowns, per-stream limits, rising prices,
 * point charging (held on accept, given back on failure), channel point redemptions (fulfilled on success, cancelled on failure),
 * the YouTube rule (can see, can never spend) and game-reported state. Everything is a fake: no database, no chat, no platform.
 */
const PROFILE = { id: 7, enabled: true, settings: {} };
const viewer = (id, login = `v${id}`, roles = []) => ({ id: String(id), login, name: login, roles });
const tick = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

function effect(extra = {}) {
    return cleanEffect({ name: 'Shake', key: 'shake', automationId: 1, price: 100, ...extra }).value;
}

function harness({ board = {}, effects = [effect()], balance = 1000, run = null, live = true } = {}) {
    let t = 1_000_000;
    const state = { board: cleanBoard({ on: true, gapSeconds: 0, userCooldownSeconds: 0, ...board }).value, effects };
    const balances = new Map();
    const calls = [];
    const replies = [];
    const raised = [];
    const ran = [];
    const rows = new Map();
    let nextId = 1;
    const deps = {
        settingsFor: () => state,
        points: {
            async charge(p, req) {
                const k = `${req.platform}:${req.user.id}`;
                const b = balances.has(k) ? balances.get(k) : balance;
                calls.push(['charge', k, req.price]);
                if (b < req.price) return { ok: false, error: `${req.effectName} costs ${req.price} points; you have ${b}.` };
                balances.set(k, b - req.price);
                return { ok: true, viewerId: 50 };
            },
            async refund(p, req) {
                const k = `${req.platform}:${req.user.id}`;
                balances.set(k, (balances.has(k) ? balances.get(k) : balance) + req.price);
                calls.push(['refund', k, req.price]);
                return { ok: true };
            },
        },
        channelPoints: {
            async fulfil(p, req) { calls.push(['fulfil', req.payment.redemptionId]); return { ok: true }; },
            async cancel(p, req) { calls.push(['cancel', req.payment.redemptionId]); return { ok: true }; },
        },
        runEffect: async (p, e, req) => { ran.push({ effect: e.key, option: req.option, quantity: req.quantity, user: req.user?.login }); return run ? run(e, req) : { ok: true, runId: 99 }; },
        log: {
            add: async (pid, req) => { const id = nextId++; rows.set(id, { ...req, id, profileId: pid, at: new Date(req.at).toISOString() }); return id; },
            update: async (pid, id, f) => { const r = rows.get(Number(id)); if (r) Object.assign(r, f.status ? { status: f.status } : {}, f.detail !== undefined ? { detail: f.detail } : {}); return 1; },
            get: async (pid, id) => rows.get(Number(id)) || null,
            interrupted: async () => [...rows.values()].filter((r) => ['queued', 'running'].includes(r.status)),
        },
        reply: async (p, r, text) => { replies.push({ platform: r.platform, text }); },
        raise: (pid, ev) => raised.push(ev),
        isLive: async () => live,
        now: () => t,
        sleep: async () => {},
    };
    const b = createBoard(deps);
    return { b, state, balances, calls, replies, raised, ran, rows, advance: (ms) => { t += ms; }, ask: (o) => b.request(PROFILE, { platform: 'twitch', channelId: '900', user: viewer(1), key: 'shake', payment: { kind: 'points' }, source: 'chat', ...o }) };
}

test('parseRequest reads the effect word, the choice and the number', () => {
    assert.deepEqual(parseRequest('!fx spawn creeper 3', 'fx'), { key: 'spawn', option: 'creeper', quantity: 3 });
    assert.deepEqual(parseRequest('!FX shake', 'fx'), { key: 'shake', option: '', quantity: 1 });
    assert.deepEqual(parseRequest('!fx spawn zombie pigman x2', 'fx'), { key: 'spawn', option: 'zombie pigman', quantity: 2 });
    assert.equal(parseRequest('!points', 'fx'), null);
    assert.equal(parseRequest('hello !fx shake', 'fx'), null);
    assert.deepEqual(parseRequest('!fx', 'fx'), { key: '', option: '', quantity: 1 });
});

test('settings: an effect needs a name, a chat word and an automation; duplicate words and reserved words are refused', () => {
    assert.equal(cleanEffect({ name: 'X', key: 'x', automationId: 3 }).ok, true);
    assert.match(cleanEffect({ name: '', key: 'x', automationId: 3 }).errors[0], /name/);
    assert.match(cleanEffect({ name: 'X', key: 'bad word!', automationId: 3 }).errors[0], /chat word/);
    assert.match(cleanEffect({ name: 'X', key: 'random', automationId: 3 }).errors[0], /surprise/);
    assert.match(cleanEffect({ name: 'X', key: 'x' }).errors[0], /automation/);
    assert.match(cleanEffect({ name: 'X', key: 'x', automationId: 3, pointsOn: false }).errors[0], /channel point reward/);
    const two = cleanEffects([{ name: 'A', key: 'same', automationId: 1 }, { name: 'B', key: 'same', automationId: 2 }]);
    assert.equal(two.ok, false);
    assert.ok(two.errors.some((e) => /Two effects/.test(e)));
    assert.equal(cleanBoard({ command: '!FX' }).value.command, 'fx');
    assert.equal(cleanBoard({ command: 'no spaces' }).ok, false);
    assert.equal(boardOf({ settings: {} }).board.on, false, 'off until the streamer opens it');
});

test('loyalty points are held when a request is accepted and kept when the effect runs', async () => {
    const h = harness();
    const r = await h.ask();
    assert.equal(r.ok, true);
    assert.equal(r.price, 100);
    await tick();
    assert.deepEqual(h.calls, [['charge', 'twitch:1', 100]]);
    assert.equal(h.balances.get('twitch:1'), 900);
    assert.equal(h.ran.length, 1);
    assert.equal(h.rows.get(1).status, 'done');
    assert.ok(h.raised.some((e) => e.type === 'effect.done' && e.metadata.status === 'done'));
    assert.ok(h.replies.some((x) => /Shake is queued for 100 points/.test(x.text)));
});

test('not enough points: refused with the balance, nothing queued, nothing run', async () => {
    const h = harness({ balance: 40 });
    const r = await h.ask();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'points');
    assert.match(r.message, /costs 100 points; you have 40/);
    await tick();
    assert.equal(h.ran.length, 0);
    assert.equal(h.rows.size, 0);
});

test('a failed effect gives the points back (auto-refund) and says so in its event', async () => {
    const h = harness({ run: () => ({ ok: false, detail: 'the game said no' }) });
    await h.ask();
    await tick();
    assert.deepEqual(h.calls, [['charge', 'twitch:1', 100], ['refund', 'twitch:1', 100]]);
    assert.equal(h.balances.get('twitch:1'), 1000);
    assert.equal(h.rows.get(1).status, 'refunded');
    assert.match(h.rows.get(1).detail, /the game said no/);
    assert.ok(h.raised.some((e) => e.type === 'effect.done' && e.metadata.status === 'refunded'));
});

test('YouTube viewers can never spend points: refused with the reason, no charge, no run', async () => {
    const h = harness();
    const r = await h.ask({ platform: 'youtube', user: viewer('UCabc') });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'youtube_no_points');
    assert.equal(r.message, YT_EFFECTS_REPLY);
    assert.equal(h.calls.length, 0);
    assert.deepEqual(h.replies, [{ platform: 'youtube', text: YT_EFFECTS_REPLY }]);
    // Not even a free effect: YouTube gets nothing from the board.
    h.state.effects = [effect({ price: 0 })];
    assert.equal((await h.ask({ platform: 'youtube', user: viewer('UCabc') })).code, 'youtube_no_points');
});

test('the queue runs one at a time in order; pause holds it, resume starts it again', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const h = harness({ run: async (e, req) => { if (req.user.login === 'v1') await gate; return { ok: true }; } });
    await h.ask({ user: viewer(1) });
    await h.ask({ user: viewer(2) });
    await h.ask({ user: viewer(3) });
    await tick();
    assert.deepEqual(h.ran.map((x) => x.user), ['v1'], 'the second waits for the first');
    let v = h.b.view(PROFILE);
    assert.equal(v.running.who, 'v1');
    assert.equal(v.queue.length, 2);
    h.state.board = { ...h.state.board, paused: true };
    release();
    await tick();
    assert.deepEqual(h.ran.map((x) => x.user), ['v1'], 'paused: the queue does not move');
    const refused = await h.ask({ user: viewer(4) });
    assert.equal(refused.code, 'paused');
    h.state.board = { ...h.state.board, paused: false };
    h.b.pump(PROFILE);
    await tick();
    assert.deepEqual(h.ran.map((x) => x.user), ['v1', 'v2', 'v3']);
    v = h.b.view(PROFILE);
    assert.equal(v.queue.length, 0);
});

test('refund: a waiting request leaves the queue and its points come back; one that ran can be refunded within 72 hours', async () => {
    const h = harness();
    h.state.board = { ...h.state.board, paused: true };
    await h.b.request(PROFILE, { platform: 'twitch', user: viewer(1), key: 'shake', payment: { kind: 'points' }, source: 'studio' });   // studio tests skip the open check
    assert.equal(h.b.view(PROFILE).queue.length, 1);
    const id = h.b.view(PROFILE).queue[0].id;
    let r = await h.b.refund(PROFILE, id, 'test');
    assert.equal(r.ok, true);
    assert.equal(h.b.view(PROFILE).queue.length, 0);
    assert.equal(h.balances.get('twitch:1'), 1000);
    h.state.board = { ...h.state.board, paused: false };
    await h.ask({ user: viewer(2) });
    await tick();
    const done = [...h.rows.values()].find((x) => x.user.id === '2');
    assert.equal(done.status, 'done');
    assert.equal(h.balances.get('twitch:2'), 900);
    r = await h.b.refund(PROFILE, done.id, 'test');
    assert.equal(r.ok, true);
    assert.equal(h.balances.get('twitch:2'), 1000);
    assert.equal((await h.b.refund(PROFILE, done.id, 'test')).ok, false, 'not twice');
    // 72 hours later it is too late.
    await h.ask({ user: viewer(3) });
    await tick();
    const late = [...h.rows.values()].find((x) => x.user.id === '3');
    h.advance(73 * 3600_000);
    r = await h.b.refund(PROFILE, late.id, 'test');
    assert.equal(r.ok, false);
    assert.match(r.error, /72 hours/);
});

test('clear refunds everything waiting', async () => {
    const h = harness({ board: { paused: false } });
    h.state.board = { ...h.state.board, paused: true };
    for (const i of [1, 2, 3]) await h.b.request(PROFILE, { platform: 'kick', user: viewer(i), key: 'shake', payment: { kind: 'points' }, source: 'studio' });
    const r = await h.b.clear(PROFILE, 'test');
    assert.equal(r.refunded, 3);
    assert.equal(h.calls.filter((c) => c[0] === 'refund').length, 3);
});

test('cooldowns: for everyone, per viewer, and the board\'s wait between any two requests of one viewer', async () => {
    const h = harness({ effects: [effect({ cooldownSeconds: 30 }), effect({ name: 'Spin', key: 'spin', userCooldownSeconds: 60 })], board: { userCooldownSeconds: 10 } });
    assert.equal((await h.ask({ user: viewer(1) })).ok, true);
    let r = await h.ask({ user: viewer(2) });
    assert.equal(r.code, 'cooldown');
    assert.match(r.message, /cooling down for 30 s/);
    r = await h.ask({ user: viewer(1), key: 'spin' });
    assert.equal(r.code, 'user_cooldown', 'the board wait applies to viewer 1');
    h.advance(11_000);
    assert.equal((await h.ask({ user: viewer(1), key: 'spin' })).ok, true);
    h.advance(11_000);
    r = await h.ask({ user: viewer(1), key: 'spin' });
    assert.equal(r.code, 'user_cooldown');
    assert.match(r.message, /Spin again in \d+ s/);
    assert.equal((await h.ask({ user: viewer(3), key: 'spin' })).ok, true, 'another viewer is not held by viewer 1\'s wait');
    h.advance(30_000);
    assert.equal((await h.ask({ user: viewer(4) })).ok, true, 'the shared cooldown has passed');
    // Refused requests never charged anyone.
    assert.equal(h.calls.filter((c) => c[0] === 'charge').length, 4);
});

test('most per stream, and a new stream starts the count again', async () => {
    const h = harness({ effects: [effect({ sessionMax: 2 })] });
    assert.equal((await h.ask({ user: viewer(1) })).ok, true);
    assert.equal((await h.ask({ user: viewer(2) })).ok, true);
    const r = await h.ask({ user: viewer(3) });
    assert.equal(r.code, 'session_max');
    h.b.newSession(PROFILE.id);
    assert.equal((await h.ask({ user: viewer(3) })).ok, true);
});

test('the price rises with each use, drifts back over time, never passes ten times the base, and resets with a new stream', async () => {
    const e = effect({ price: 100, risePct: 50, decayMinutes: 10 });
    const h = harness({ effects: [e], balance: 1e9 });
    assert.equal(h.b.priceNow(7, e), 100);
    await h.ask({ user: viewer(1) });
    assert.equal(h.b.priceNow(7, e), 150);
    await h.ask({ user: viewer(2) });
    assert.equal(h.b.priceNow(7, e), 225);
    h.advance(10 * 60_000);
    assert.equal(h.b.priceNow(7, e), 150, 'one step back after the decay time');
    for (let i = 3; i < 20; i++) await h.ask({ user: viewer(i) });
    assert.equal(h.b.priceNow(7, e), 100 * PRICE_CAP);
    h.b.newSession(7);
    assert.equal(h.b.priceNow(7, e), 100);
    assert.equal(h.calls.find((c) => c[1] === 'twitch:2')[2], 150, 'viewer 2 paid the risen price');
});

test('choices and quantities: the choice must be one of the list; the price is multiplied; the most at once is enforced', async () => {
    const h = harness({ effects: [effect({ key: 'spawn', name: 'Spawn', options: ['creeper', 'zombie'], maxQuantity: 3, price: 50 })] });
    let r = await h.ask({ key: 'spawn', option: 'dragon' });
    assert.equal(r.code, 'option');
    assert.match(r.message, /creeper, zombie/);
    r = await h.ask({ key: 'spawn', option: 'Zombie', quantity: 5 });
    assert.equal(r.code, 'quantity');
    r = await h.ask({ key: 'spawn', option: 'Zombie', quantity: 3 });
    assert.equal(r.ok, true);
    assert.equal(r.price, 150);
    await tick();
    assert.deepEqual(h.ran[0], { effect: 'spawn', option: 'zombie', quantity: 3, user: 'v1' });
});

test('channel points: the redemption is fulfilled after the effect ran, cancelled (points returned) when it failed or was refused', async () => {
    const e = effect({ twitchRewardId: 'rw-1', pointsOn: false });
    const ok = harness({ effects: [e] });
    await ok.ask({ payment: { kind: 'channel_points', rewardId: 'rw-1', redemptionId: 'rd-1' }, source: 'reward' });
    await tick();
    assert.deepEqual(ok.calls, [['fulfil', 'rd-1']], 'no loyalty points touched');
    const bad = harness({ effects: [e], run: () => ({ ok: false, detail: 'Studio said no' }) });
    await bad.ask({ payment: { kind: 'channel_points', rewardId: 'rw-1', redemptionId: 'rd-2' }, source: 'reward' });
    await tick();
    assert.deepEqual(bad.calls, [['cancel', 'rd-2']]);
    const closed = harness({ effects: [e], board: { on: false } });
    const r = await closed.ask({ payment: { kind: 'channel_points', rewardId: 'rw-1', redemptionId: 'rd-3' }, source: 'reward' });
    assert.equal(r.code, 'closed');
    assert.deepEqual(closed.calls, [['cancel', 'rd-3']], 'a refused redemption is cancelled at once');
    const chat = await ok.ask({ key: 'shake' });
    assert.equal(chat.code, 'reward_only', 'loyalty points cannot buy a reward-only effect');
});

test('the board is closed, offline-only or full: requests are turned away without a charge', async () => {
    assert.equal((await harness({ board: { on: false } }).ask()).code, 'closed');
    assert.equal((await harness({ live: false }).ask()).code, 'offline');
    assert.equal((await harness({ live: false, board: { when: 'always' } }).ask()).ok, true);
    const full = harness({ board: { maxQueue: 1, paused: false } });
    full.state.board = { ...full.state.board, paused: true };
    await full.b.request(PROFILE, { platform: 'twitch', user: viewer(1), key: 'shake', payment: { kind: 'points' }, source: 'studio' });
    full.state.board = { ...full.state.board, paused: false };
    const r = await full.ask({ user: viewer(2) });
    assert.equal(r.code, 'queue_full');
});

test('a game mod can hide an effect or make it unusable; the surprise effect picks among the usable ones', async () => {
    const e = effect({ connectorCode: 'shake_cam' });
    const s = effect({ name: 'Spin', key: 'spin' });
    const h = harness({ effects: [e, s], board: { surprise: { on: true, price: 70 } }, run: null });
    assert.equal(h.b.setGameState(7, 'shake_cam', STATUS.unselectable), true);
    assert.equal((await h.ask()).code, 'game_unavailable');
    assert.equal(h.b.view(PROFILE).effects[0].selectable, false);
    const r = await h.ask({ key: 'random', user: viewer(2) });
    assert.equal(r.ok, true);
    assert.equal(r.price, 70);
    assert.equal(r.effect, 'Spin', 'only the usable one');
    h.b.setGameState(7, 'shake_cam', STATUS.selectable);
    h.b.setGameState(7, 'shake_cam', STATUS.hidden);
    assert.equal(h.b.view(PROFILE).effects[0].visible, false);
    assert.equal(h.b.setGameState(7, 'shake_cam', 3), false, 'not a menu status');
});

test('the streamer\'s test from Studio Web is free and skips cooldowns; replay runs a logged request again for free', async () => {
    const h = harness({ effects: [effect({ cooldownSeconds: 600 })] });
    await h.ask();
    await tick();
    const r = await h.b.request(PROFILE, { platform: 'bot', user: { id: null, login: 'studio', name: 'You (test)' }, key: 'shake', payment: { kind: 'free' }, source: 'studio' });
    assert.equal(r.ok, true);
    await tick();
    assert.equal(h.calls.filter((c) => c[0] === 'charge').length, 1);
    const rp = await h.b.replay(PROFILE, 1, 'test');
    assert.equal(rp.ok, true);
    await tick();
    assert.equal(h.ran.length, 3);
    assert.equal(h.calls.filter((c) => c[0] === 'charge').length, 1, 'replays are free');
});

test('after a restart, requests that were waiting or running are refunded', async () => {
    const h = harness();
    h.state.board = { ...h.state.board, paused: true };
    for (const i of [1, 2]) await h.b.request(PROFILE, { platform: 'twitch', user: viewer(i), key: 'shake', payment: { kind: 'points' }, source: 'studio' });
    const fresh = createBoard({ settingsFor: () => h.state, points: { refund: async (p, req) => { h.calls.push(['refund', req.user.id, req.price]); return { ok: true }; } },
        channelPoints: null, runEffect: async () => ({ ok: true }), log: { interrupted: async () => [...h.rows.values()].filter((r) => r.status === 'queued'), update: async () => 1 } });
    const n = await fresh.recover(async () => PROFILE);
    assert.equal(n, 2);
    assert.deepEqual(h.calls.filter((c) => c[0] === 'refund').map((c) => c[1]), ['1', '2']);
});
