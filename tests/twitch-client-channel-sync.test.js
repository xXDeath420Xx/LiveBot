// TwitchBot.syncChannels: the bot follows tokes_channels every 60 s, because the dashboard process that
// links/unlinks a Twitch channel has no chat bot to ask. DB-free: a fake query and a fake tmi client.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { TwitchBot, CHANNEL_SYNC_RETRY_BACKOFF_MS } from '../services/certifried-bot/twitch-client.js';

function makeBot(rows, { joined = [], query, now } = {}) {
    const calls = { join: [], part: [], queries: 0 };
    const state = { rows };
    const bot = new TwitchBot({
        joinDelayMs: 0,
        ...(now ? { now } : {}),
        syncIntervalMs: 20,
        query: query || (async () => { calls.queries++; return [state.rows, []]; })
    });
    const client = new EventEmitter();
    client.join = async (c) => { calls.join.push(c); };
    client.part = async (c) => { calls.part.push(c); };
    client.disconnect = async () => {};
    bot.client = client;
    bot.isConnected = true;
    joined.forEach((c) => bot.channels.add(c));
    return { bot, calls, state };
}

test('a newly enabled row is joined (names normalised)', async () => {
    const { bot, calls } = makeBot([{ channel_name: '#Crispy18Live', is_enabled: 1 }]);
    const r = await bot.syncChannels();
    assert.deepEqual(calls.join, ['crispy18live']);
    assert.deepEqual(r.joined, ['crispy18live']);
    assert.ok(bot.channels.has('crispy18live'));
});

test('an already joined enabled channel is not joined again', async () => {
    const { bot, calls } = makeBot([{ channel_name: 'abc', is_enabled: 1 }], { joined: ['abc'] });
    await bot.syncChannels();
    assert.deepEqual(calls.join, []);
});

test('a disabled row for a joined channel is left', async () => {
    const { bot, calls } = makeBot([{ channel_name: 'Abc', is_enabled: 0 }], { joined: ['abc'] });
    const r = await bot.syncChannels();
    assert.deepEqual(calls.part, ['abc']);
    assert.deepEqual(r.left, ['abc']);
    assert.ok(!bot.channels.has('abc'));
});

test('a disabled row for a channel that is not joined does nothing', async () => {
    const { bot, calls } = makeBot([{ channel_name: 'abc', is_enabled: 0 }]);
    await bot.syncChannels();
    assert.deepEqual(calls, { join: [], part: [], queries: 1 });
});

test('a joined channel with no row (stream bot on-demand join) is untouched', async () => {
    const { bot, calls } = makeBot([{ channel_name: 'other', is_enabled: 1 }], { joined: ['ondemand'] });
    await bot.syncChannels();
    assert.deepEqual(calls.part, []);
    assert.ok(bot.channels.has('ondemand'));
    assert.deepEqual(calls.join, ['other']);
});

test('a query error joins and leaves nothing', async () => {
    const { bot, calls } = makeBot([], {
        joined: ['abc'],
        query: async () => { throw new Error('db down'); }
    });
    const r = await bot.syncChannels();
    assert.deepEqual(calls.join, []);
    assert.deepEqual(calls.part, []);
    assert.deepEqual(r, { joined: [], left: [] });
    assert.ok(bot.channels.has('abc'));
});

test('an overlapping call does not double-join', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const { bot, calls } = makeBot([], {
        query: async () => { await gate; return [[{ channel_name: 'abc', is_enabled: 1 }], []]; }
    });
    const first = bot.syncChannels();
    const second = await bot.syncChannels();
    assert.equal(second.skipped, true);
    release();
    await first;
    assert.deepEqual(calls.join, ['abc']);
    // and the guard is released afterwards
    const third = await bot.syncChannels();
    assert.equal(third.skipped, undefined);
});

test('nothing happens while not connected', async () => {
    const { bot, calls } = makeBot([{ channel_name: 'abc', is_enabled: 1 }]);
    bot.isConnected = false;
    const r = await bot.syncChannels();
    assert.equal(r.skipped, true);
    assert.deepEqual(calls.join, []);
    assert.equal(calls.queries, 0);
});

test('the interval runs the sync and disconnect() clears it', async () => {
    const { bot, calls } = makeBot([{ channel_name: 'abc', is_enabled: 1 }]);
    bot.startChannelSync();
    bot.startChannelSync(); // idempotent
    assert.ok(bot._syncTimer);
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(calls.join, ['abc']);
    await bot.disconnect();
    assert.equal(bot._syncTimer, null);
    const q = calls.queries;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(calls.queries, q);
});

test('two rows for one channel, one enabled and one disabled: joined, and never left', async () => {
    const rows = [{ channel_name: 'abc', is_enabled: 0 }, { channel_name: 'ABC', is_enabled: 1 }];
    const a = makeBot(rows);
    await a.bot.syncChannels();
    assert.deepEqual(a.calls.join, ['abc']);
    assert.deepEqual(a.calls.part, []);
    const b = makeBot(rows, { joined: ['abc'] });
    await b.bot.syncChannels();
    assert.deepEqual(b.calls.part, []);
    assert.deepEqual(b.calls.join, []);
    assert.ok(b.bot.channels.has('abc'));
});

test('rename: the old joined channel has no row and is left alone; the new enabled name is joined', async () => {
    const { bot, calls } = makeBot([{ channel_name: 'newname', is_enabled: 1 }], { joined: ['oldname'] });
    await bot.syncChannels();
    assert.deepEqual(calls.join, ['newname']);
    assert.deepEqual(calls.part, []);
    assert.ok(bot.channels.has('oldname'));
});

test('reconnect() and a repeated startChannelSync() leave exactly one timer', async () => {
    const active = new Set();
    const realSet = globalThis.setInterval;
    const realClear = globalThis.clearInterval;
    globalThis.setInterval = (...a) => { const t = realSet(...a); active.add(t); return t; };
    globalThis.clearInterval = (t) => { active.delete(t); return realClear(t); };
    try {
        const { bot } = makeBot([]);
        bot.connect = async () => { bot.isConnected = true; bot.startChannelSync(); };
        bot.startChannelSync();
        bot.startChannelSync();
        assert.equal(active.size, 1);
        await bot.reconnect();
        assert.equal(active.size, 1);
        await bot.reconnect();
        assert.equal(active.size, 1);
        await bot.disconnect();
        assert.equal(active.size, 0);
    } finally {
        globalThis.setInterval = realSet;
        globalThis.clearInterval = realClear;
    }
});

test('a failed join is not retried for 10 minutes, then is retried', async () => {
    let t = 1_000_000;
    const { bot, calls } = makeBot([{ channel_name: 'banned', is_enabled: 1 }], { now: () => t });
    bot.client.join = async (c) => { calls.join.push(c); throw new Error('msg_channel_suspended'); };
    await bot.syncChannels();
    assert.deepEqual(calls.join, ['banned']);
    t += CHANNEL_SYNC_RETRY_BACKOFF_MS - 1000;
    await bot.syncChannels();
    await bot.syncChannels();
    assert.deepEqual(calls.join, ['banned']);
    t += 1001;
    await bot.syncChannels();
    assert.deepEqual(calls.join, ['banned', 'banned']);
});

test('backoff is cleared on success and when the row disappears or is disabled', async () => {
    let t = 1_000_000;
    const { bot, calls, state } = makeBot([{ channel_name: 'abc', is_enabled: 1 }], { now: () => t });
    let fail = true;
    bot.client.join = async (c) => { calls.join.push(c); if (fail) throw new Error('nope'); };
    await bot.syncChannels();
    assert.ok(bot._joinRetryAfter.has('abc'));
    state.rows = [{ channel_name: 'abc', is_enabled: 0 }];
    await bot.syncChannels();
    assert.equal(bot._joinRetryAfter.size, 0);
    state.rows = [{ channel_name: 'abc', is_enabled: 1 }];
    fail = false;
    await bot.syncChannels(); // re-enabled: retried immediately, succeeds
    assert.deepEqual(calls.join, ['abc', 'abc']);
    assert.equal(bot._joinRetryAfter.size, 0);
});
