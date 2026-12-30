// The website runs apart from the bots. What only a bot process knows is asked of it, or read from the database; these three pages
// read their own empty memory instead and showed nothing (WEB-5, 29 December 2026).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
after(async () => { await pool.end().catch(() => {}); });

test('Music activity: "Playing now" asks every bot process, and one that is away does not empty the list', async () => {
    const { livePlaysEverywhere } = await import('../dashboard/routes/music-health.js');
    const asked = [];
    const bridge = {
        endpoints: () => [{ name: 'main' }, { name: 'w1' }, { name: 'w2' }],
        rpc: async (method, args, ep) => {
            asked.push(`${ep}:${method}`);
            if (ep === 'w2') throw new Error('restarting');
            return { ok: true, plays: [{ title: `song on ${ep}`, positionMs: 1 }] };
        },
    };
    const { plays, missing } = await livePlaysEverywhere(bridge);
    assert.deepEqual(asked.sort(), ['main:music.live', 'w1:music.live', 'w2:music.live']);
    assert.deepEqual(plays.map((p) => p.title).sort(), ['song on main', 'song on w1']);
    assert.deepEqual(missing, ['w2']);
    assert.deepEqual(await livePlaysEverywhere(null), { plays: [], missing: [] });
});

test('the bridge answers music.live with the players of its own process', async () => {
    const { rpcHandlers } = await import('../core/bot-bridge/server.js');
    assert.deepEqual(await rpcHandlers({})['music.live'](), { ok: true, plays: [] });
});

test('AI moderation: "Used today" is counted from the stored catches', async () => {
    const auto = await import('../core/auto-escalation.js');
    auto._setDeps({ countToday: async (g) => (g === '1' ? 4 : 0), now: () => Date.now() });
    try {
        assert.equal(await auto.usedToday('1'), 4);
        assert.equal(await auto.usedToday('2'), 0);
        auto._setDeps({ countToday: async () => { throw new Error('database away'); }, now: () => Date.now() });
        assert.equal(await auto.usedToday('1'), 0);
    } finally { auto._setDeps(null); }
});

test('Kick: the last chat message is written down once a minute per channel and read from the table', async () => {
    const { noteChatDelivery, lastChatAt } = await import('../services/certifried-bot/kick-event-subscriptions.js');
    const writes = [];
    const db = { execute: async (sql, params) => { if (/^UPDATE/.test(sql)) { writes.push(params[0]); return [{ affectedRows: 1 }]; } return [[{ at: params[0] === '77' ? 1798560000 : null }]]; } };
    await noteChatDelivery(77, { db, now: 1_000_000 });
    await noteChatDelivery('77', { db, now: 1_030_000 });
    await noteChatDelivery(78, { db, now: 1_030_000 });
    await noteChatDelivery(77, { db, now: 1_061_000 });
    await noteChatDelivery(null, { db });
    assert.deepEqual(writes, ['77', '78', '77']);
    await noteChatDelivery(79, { db: { execute: async () => { throw new Error('away'); } } });   // never throws
    assert.equal(await lastChatAt('77', { db }), 1798560000000);
    assert.equal(await lastChatAt('80', { db }), null);
});
