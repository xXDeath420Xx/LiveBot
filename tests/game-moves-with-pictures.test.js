import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Collection } from 'discord.js';

/*
 * A number or a right word with a scam picture next to it was a move in a game, and the message handler stops at a move:
 * the picture was never checked. Now a move is words only; anything else is a move after the checks, when nothing removed
 * it. The second half runs the real handler (events/messageCreate.js) with one stand-in check, no Discord and no database.
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
const { isPlainMove, playAfterChecks } = await import('../core/game-move.js');
const pool = (await import('../utils/db.js')).default;
// Every import stands before the first test: --test-force-exit ends the file as soon as the tests it knows are done.
const { default: handler } = await import('../events/messageCreate.js');
const { createSession, getSessionByChannel } = await import('../core/word-game-manager.js');
await import('../core/games/last-letter-runtime.js');
const { initState } = await import('../core/games/last-letter.js');
const { startSpawnEngine, stopSpawnEngine } = await import('../core/catbot/spawn-manager.js');
const { handleStart: startMusicQuiz } = await import('../commands/games/arcade-musicquiz-handler.js');

const files = (n) => new Collection(Array.from({ length: n }, (_, i) => [String(i), { url: 'https://cdn.example/x.png', name: 'x.png', contentType: 'image/png' }]));
const GONE = Object.assign(new Error('Unknown Message'), { code: 10008 });
const msg = (content, over = {}) => ({ content, attachments: files(0), embeds: [], ...over });

test('a move is words only', () => {
    for (const t of ['5', '1+1', '(1+2)*3', '12.5', 'apple', "don't", 'Demon.', '...', '/p', '---', 'cat', 'owo sell all', 'I say "hello". Then I leave...', '<:smile:300000000000000001>', '']) assert.equal(isPlainMove(msg(t)), true, t);
    for (const t of ['5 https://scam.example/a', 'apple scam.monster/a', 'cat discord.gg/abc', 'owo hunt <https://a.icu>', '[look](https://a.example)', 'https://203.0.113.7/x', 'HTTPS://EVIL.ICU']) assert.equal(isPlainMove(msg(t)), false, t);
    assert.equal(isPlainMove(msg('5', { attachments: files(1) })), false, 'a picture');
    assert.equal(isPlainMove(msg('5', { embeds: [{}] })), false, 'an embed');
    assert.equal(isPlainMove(msg('', { messageSnapshots: files(1) })), false, 'a forwarded message');
});

test('after the checks Discord is asked whether the message is still there, only where a game would take it', async () => {
    let asked = 0, error = null, played = [];
    const message = { id: '1', channel: { messages: { fetch: async (o) => { asked++; assert.deepEqual(o, { message: '1', force: true }); if (error) throw error; } } } };
    const game = (name, wants, takes) => ({ wants: async () => wants, play: async () => { played.push(name); return takes; } });
    assert.equal(await playAfterChecks(message, [game('a', false, true)]), false);
    assert.deepEqual([asked, played], [0, []]);
    assert.equal(await playAfterChecks(message, [game('a', true, false), game('b', true, true), game('c', true, true)]), true);
    assert.deepEqual([asked, played], [1, ['a', 'b']], 'one question, and the first game that takes it');
    error = GONE; played = [];
    assert.equal(await playAfterChecks(message, [game('a', true, true)]), false);
    assert.deepEqual(played, [], 'removed by a check: no move');
    error = Object.assign(new Error('Missing Access'), { code: 50001 });
    assert.equal(await playAfterChecks(message, [game('a', true, true)]), true, 'the bot may not read the history here: that is not "removed"');
});

// ── the real handler ────────────────────────────────────────────────────────
const GUILD = '100000000000000001', CHANNEL = '400000000000000001', CATS = '400000000000000005', RPG = '400000000000000006', PLAYER = '200000000000000001', BOT = '500000000000000001';
let count, trail, removes, gone;
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
test.after(() => Object.assign(pool, real));
pool.getConnection = async () => { throw new Error('no database in this test'); };
pool.execute = pool.query = async (sql, p = []) => {
    if (/UPDATE counting_channels\s+SET current_count = \?, highest_count/.test(sql)) { trail.push(`counted ${p[0]}`); count = p[0]; return [{ affectedRows: 1 }]; }
    if (/UPDATE counting_channels SET current_count = 0/.test(sql)) { trail.push('count reset'); count = 0; return [{ affectedRows: 1 }]; }
    if (/FROM counting_channels/.test(sql)) return [p[1] !== CHANNEL ? [] : [{ guild_id: GUILD, channel_id: CHANNEL, current_count: count, highest_count: count, last_user_id: null, is_active: 1, fail_mode: 'reset', react_on_valid: 0, announce_milestones: 0, delete_chatter: 0, allow_math: 0 }]];
    if (/^\s*SELECT channel_id, guild_id FROM catbot_channels/.test(sql)) return [[{ channel_id: CATS, guild_id: GUILD }]];
    if (/^\s*SELECT \* FROM catbot_channels/.test(sql)) return [[{ channel_id: p[0], enabled: 1, cat_message_id: '700000000000000009', cat_type: 'Fine', spawned_at: Date.now() }]];
    if (/SELECT rpg_channel_id/.test(sql)) return [[{ rpg_channel_id: RPG }]];
    if (/critter_config/.test(sql) && /^\s*SELECT/.test(sql)) return [[{ guild_id: GUILD, enabled: 1 }]];
    if (/COUNT\(|SUM\(/.test(sql)) return [[{ n: 0, total: 0 }]];
    return /^\s*(SELECT|SHOW)/i.test(sql) ? [[]] : [{ affectedRows: 1, insertId: 1 }];
};
function post(content, over = {}) {
    const client = Object.assign(new EventEmitter(), {
        isDefaultBot: false, managersReady: true, user: { id: BOT }, guilds: { cache: new Collection() }, commands: new Collection(), channels: { cache: new Collection() },
        phishingDetectionManager: { checkMessage: async () => { trail.push('checked'); if (removes) gone = true; return removes; } },
    });
    const channel = { id: CHANNEL, name: 'counting', type: 0, isTextBased: () => true, isThread: () => false, permissionsFor: () => ({ has: () => true }), send: async () => ({ delete: async () => {} }),
        messages: { cache: new Collection(), fetch: async () => { trail.push('still there?'); if (gone) throw GONE; return { delete: async () => {} }; } } };
    const member = { id: PLAYER, user: { id: PLAYER }, roles: { cache: new Collection() }, permissions: { has: () => false }, voice: {} };
    const guild = { id: GUILD, name: 'A server', ownerId: '600000000000000001', client, channels: { cache: new Collection(), fetch: async () => null }, members: { cache: new Collection(), me: member, fetch: async () => member }, roles: { cache: new Collection() } };
    return { id: '700000000000000001', content, cleanContent: content, attachments: files(0), embeds: [], stickers: new Collection(), author: { id: PLAYER, username: 'player', tag: 'player', bot: false, send: async () => {} }, member, guild, guildId: GUILD, channel, channelId: CHANNEL, client,
        mentions: { users: new Collection(), roles: new Collection(), members: new Collection(), channels: new Collection(), everyone: false }, type: 0, createdTimestamp: Date.now(), createdAt: new Date(), react: async () => {}, reply: async () => ({}), delete: async () => { gone = true; }, ...over };
}
test.beforeEach(() => { count = 4; trail = []; removes = false; gone = false; });

test('a plain number counts at once, as before', async () => {
    await handler.execute(post('5'));
    assert.deepEqual(trail, ['counted 5']);
});

test('the right number with a picture is checked first and counts afterwards', async () => {
    await handler.execute(post('5', { attachments: files(1) }));
    assert.deepEqual(trail, ['checked', 'still there?', 'counted 5']);
});

test('a scam picture with the right number is removed and is no move', async () => {
    removes = true;
    await handler.execute(post('5', { attachments: files(1) }));
    assert.deepEqual([trail, count], [['checked'], 4]);
});

test('the numbers after a picture wait until it has been checked, so the count goes on', async () => {
    const waitsFor = async (removed) => {
        count = 4; trail = [];
        let checked;
        const five = post('5', { attachments: files(1) });
        const asked = new Promise((resolve) => { five.client.phishingDetectionManager.checkMessage = () => new Promise((answer) => { checked = answer; resolve(); }); });
        const all = [handler.execute(five)];
        await asked;
        for (const next of removed ? ['lol', '5'] : ['lol', '6', '7']) all.push(handler.execute(post(next)));
        for (let i = 0; i < 50; i++) await new Promise(setImmediate);
        assert.deepEqual(trail, ['checked'], 'talk goes through its own checks at once, the numbers wait');
        checked(removed);
        const since = Date.now();
        await Promise.all(all);
        assert.ok(Date.now() - since < 10_000, 'the numbers go on as soon as the picture is through');
        return trail.filter((t) => t.startsWith('count'));
    };
    assert.deepEqual(await waitsFor(false), ['counted 5', 'counted 6', 'counted 7']);
    assert.deepEqual(await waitsFor(true), ['counted 5'], 'the picture was removed: the 5 of the next member counts');
    await handler.execute(post('8'));
    assert.equal(trail.at(-1), 'count reset', 'nobody to wait for: a wrong number is wrong');
});

test('a word game: the right word with a scam picture is no move, with a harmless one it is', async () => {
    const WORDS = '400000000000000002';
    await createSession({ guildId: GUILD, channelId: WORDS, gameType: 'last_letter', mode: 'channel', state: initState() });
    const said = async (content, over) => {
        const m = post(content, { attachments: files(1), ...over });
        m.channel.id = m.channelId = WORDS;
        await handler.execute(m);
        return getSessionByChannel(WORDS).state.count ?? 0;
    };
    removes = true;
    assert.equal(await said('apple'), 0);
    removes = gone = false;
    assert.equal(await said('apple'), 1);
    assert.equal(await said('elephant', { attachments: files(0) }), 2, 'words alone, as before');
});

test('the critters, Cat Bot and the RPG: a picture next to the words waits for the checks', async () => {
    const run = async (channelId, content, answer, pictures, removed) => {
        const at = [];
        const m = post(content, { attachments: files(pictures) });
        m.channel.id = m.channelId = channelId;
        if (content.includes(BOT)) m.mentions.users.set(BOT, m.client.user);
        m.client.phishingDetectionManager.checkMessage = async () => { at.push('checked'); return removed; };
        m.reply = m.channel.send = async (said) => { if (answer.test(JSON.stringify(said))) at.push('answered'); return { edit: async () => ({}), delete: async () => {} }; };
        await handler.execute(m);
        return [...new Set(at)];
    };
    await startSpawnEngine();
    for (const [channelId, words, answer] of [['400000000000000003', 'owo zoo', /zoo/i], [CATS, 'cat', /caught/], [RPG, `<@${BOT}> "Who goes there?"`, /not in a campaign/]]) {
        assert.deepEqual(await run(channelId, words, answer, 0, false), ['answered'], `${words}: words alone, as before`);
        assert.deepEqual(await run(channelId, words, answer, 1, false), ['checked', 'answered'], `${words}: with a harmless picture`);
        assert.deepEqual(await run(channelId, words, answer, 1, true), ['checked'], `${words}: removed, so the game never answers`);
    }
    stopSpawnEngine();
});

test('the music quiz: a title with a picture or a link is no answer', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const round = new EventEmitter();
    const channel = { id: '400000000000000004', send: async () => ({}), createMessageCollector: (options) => Object.assign(round, options) };
    const guild = { id: GUILD, channels: { cache: new Collection() }, members: { cache: new Collection(), me: null } };
    await startMusicQuiz({ guild, guildId: GUILD, channel, channelId: channel.id, user: { id: PLAYER, username: 'player' }, options: { getInteger: () => 1 }, deferReply: async () => {}, editReply: async () => {} });
    t.mock.timers.tick(5000);
    await new Promise(setImmediate);
    const heard = (content, over) => round.filter({ ...msg(content, over), author: { id: PLAYER, bot: false } });
    assert.equal(heard('hey jude'), true);
    assert.equal(heard('hey jude', { attachments: files(1) }), false);
    assert.equal(heard('hey jude https://scam.example/a'), false);
    round.emit('end');
});
