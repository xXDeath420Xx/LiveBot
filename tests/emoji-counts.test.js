import './fixtures/test-log-dir.js';
/*
 * Each emoji is counted for itself (core/emoji-in-text.js, core/emoji-stats-manager.js, migrations/700): whole flags and families, a skin
 * tone is no emoji of its own, one row per emoji and day, and past days are counted again only where the message log has them all.
 * No database: the pool is a stand-in.
 */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { emojiIn } = await import('../core/emoji-in-text.js');
const { default: EmojiStatsManager } = await import('../core/emoji-stats-manager.js');
const { default: statistics } = await import('../dashboard/routes/features/statistics.js');
const { up, addText, daysToReplace } = await import('../migrations/700_emoji_counted_one_by_one.js');
const { default: pool } = await import('../utils/db.js');

const G = '100000000000000001', U = '200000000000000001', C = '300000000000000001';
const real = { execute: pool.execute, query: pool.query };
afterEach(() => { Object.assign(pool, real); delete global.botManager; });
const counts = (text) => Object.fromEntries(emojiIn(text).map((e) => [e.name, e.count]));

test('emoji are found whole, once each, with how often', () => {
    assert.deepEqual(counts('😂😂 nice 🔥'), { '😂': 2, '🔥': 1 });
    assert.deepEqual(counts('🇳🇱 👨‍👩‍👧 1️⃣ ❤️'), { '🇳🇱': 1, '👨‍👩‍👧': 1, '1️⃣': 1, '❤️': 1 }, 'a flag, a family, a keycap and a heart are one each');
    assert.deepEqual(counts('👍🏽 👍 ☝🏿 ☝️'), { '👍': 2, '☝️': 2 }, 'whatever the skin tone');
    assert.deepEqual(counts('room 12, no emoji: # * ©'), {});
    assert.deepEqual(counts(null), {});
    assert.deepEqual(emojiIn('<:wave:400000000000000001> <a:wave:400000000000000002> <:wave:400000000000000001>'), [
        { id: '400000000000000001', name: 'wave', custom: true, animated: false, count: 2 },
        { id: '400000000000000002', name: 'wave', custom: true, animated: true, count: 1 },
    ], 'two of a server\'s own emoji with one name stay two');
});

test('a message adds each of its emoji to the day, bots and other places do not count', async () => {
    const written = [];
    pool.execute = async (sql, params) => { assert.match(sql, /INSERT INTO emoji_usage/); written.push(params); return [{}]; };
    const manager = new EmojiStatsManager({});
    const message = { guild: { id: G }, channel: { id: C }, author: { id: U, bot: false }, content: '😂 😂 🔥 <:wave:400000000000000001>' };
    await manager.trackMessage(message);
    assert.deepEqual(written, [
        [G, '400000000000000001', 'wave', 1, 0, U, C, 1],
        [G, '😂', '😂', 0, 0, U, C, 2],
        [G, '🔥', '🔥', 0, 0, U, C, 1],
    ]);
    await manager.trackMessage({ ...message, author: { id: U, bot: true } });
    await manager.trackMessage({ ...message, guild: null });
    assert.equal(written.length, 3);
});

const text = (day, content, user = U) => ({ guild_id: G, user_id: user, channel_id: C, day, content });

test('a past day is counted again only when the log has all of it', () => {
    const days = new Map();
    for (const t of [text('2026-10-01', '😂 🔥 🔥'), text('2026-10-01', '👍🏽'), text('2026-10-02', '😂'), text('2026-10-03', 'hello')]) addText(days, t);
    const again = daysToReplace(days, [
        { guild_id: G, user_id: U, day: '2026-10-01', n: '5' },   // the skin tone was counted as one more then
        { guild_id: G, user_id: U, day: '2026-10-02', n: 4 },     // three more than the log has
    ]);
    assert.deepEqual(again.map((d) => [d.day, [...d.emoji].map(([e, { n }]) => [e, n])]), [['2026-10-01', [['😂', 1], ['🔥', 2], ['👍', 1]]]]);
    assert.equal(daysToReplace(days, []).length, 2, 'days nobody had counted come from the log');
});

/** A database with one table to mend; every write is noted. */
function database({ collation = 'utf8mb4_unicode_ci', comment = '', exists = true, texts = [], counted = [], fail = false } = {}) {
    const did = [], state = { collation, comment };
    const query = async (sql, params = []) => {
        if (/information_schema/.test(sql)) return [exists ? [{ ...state }] : []];
        if (/ALTER TABLE emoji_usage MODIFY/.test(sql)) { did.push('compare'); state.collation = 'utf8mb4_bin'; return [{}]; }
        if (/ALTER TABLE emoji_usage COMMENT = '(.*)'/.test(sql)) { did.push('note'); state.comment = RegExp.$1; return [{}]; }
        if (/FROM message_logs/.test(sql)) return [texts.map((t, i) => ({ id: i + 1, ...t })).filter((t) => t.id > params[0])];
        if (/^SELECT guild_id, user_id, DATE_FORMAT/.test(sql)) return [counted];
        if (/^DELETE/.test(sql)) { did.push(['delete', ...params]); return [{}]; }
        if (/^INSERT/.test(sql)) { if (fail) throw new Error('lost connection'); did.push(['insert', ...params[0].map((r) => [r[1], r[7], r[8]])]); return [{}]; }
        throw new Error(`unexpected: ${sql}`);
    };
    const conn = { query, beginTransaction: async () => did.push('begin'), commit: async () => did.push('commit'), rollback: async () => did.push('rollback'), release: () => did.push('release') };
    return { did, state, query, getConnection: async () => conn };
}

test('the migration tells emoji apart first, then writes the days again, once', async () => {
    const db = database({ texts: [text('2026-10-01', '😂 🔥')], counted: [{ guild_id: G, user_id: U, day: '2026-10-01', n: 2 }] });
    await up(db);
    assert.deepEqual(db.did, ['compare', 'begin', ['delete', G, U, '2026-10-01'], ['insert', ['😂', 1, '2026-10-01'], ['🔥', 1, '2026-10-01']], 'commit', 'release', 'note']);
    db.did.length = 0;
    await up(db);
    assert.deepEqual(db.did, [], 'a second run changes nothing');
    const none = database({ exists: false });
    await up(none);
    assert.deepEqual(none.did, []);
});

test('the migration can be repeated after it was cut off', async () => {
    const db = database({ texts: [text('2026-10-01', '😂')], fail: true });
    await assert.rejects(up(db), /lost connection/);
    assert.deepEqual([db.did.at(-2), db.did.at(-1), db.state.comment], ['rollback', 'release', '']);
});

test('the Emoji stats page does not name a member who hid from leaderboards', async () => {
    let users = '';
    pool.execute = async (sql) => {
        if (/total_emoji_uses/.test(sql)) users = sql;
        return /total_uses, COUNT/.test(sql) ? [[{ total_uses: 0, unique_emojis: 0, active_users: 0 }]] : [[]];
    };
    const app = express().use(statistics);
    const server = app.listen(0, '127.0.0.1');
    try {
        await new Promise((r) => server.once('listening', r));
        const res = await fetch(`http://127.0.0.1:${server.address().port}/manage/${G}/emojistats?period=30d`);
        assert.equal(res.status, 200);
    } finally { server.close(); }
    assert.match(users, /user_id NOT IN \(SELECT user_id FROM user_privacy_settings WHERE opt_out_message_logging = 1 OR opt_out_leaderboards = 1\)/);
});
