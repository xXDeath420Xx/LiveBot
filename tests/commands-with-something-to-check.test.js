import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection } from 'discord.js';

/*
 * A typed command ended the handling of a message, so a scam picture or a link posted next to "!help" or the line-up's
 * "!join" was never looked at. Now the moderation checks come first when there is something to check, and the command runs
 * when nothing removed the message; a command of words only runs at once. The real handler, one stand-in check, no Discord
 * and no database.
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
const pool = (await import('../utils/db.js')).default;
const { fakePost } = await import('./fixtures/fake-post.js');
const { default: handler } = await import('../events/messageCreate.js');
const { startsLikeCommand } = await import('../core/prefix-command-manager.js');

const GUILD = '100000000000000001', NO_COMMANDS = '100000000000000002', LINEUP = '300000000000000002', LINEUP_TOO = '300000000000000003', BOT = '500000000000000001';
let trail, removes, gone;
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
test.after(() => Object.assign(pool, real));
pool.getConnection = async () => { throw new Error('no database in this test'); };
pool.execute = pool.query = async (sql, p = []) => {
    if (/FROM\s+`?stream_bot_lineup_panels/.test(sql) && /channel_id = \?/.test(sql)) {
        if (![LINEUP, LINEUP_TOO].includes(p[0])) return [[]];
        trail.push('line-up');
        return [[{ profile_id: 1, guild_id: p[0] === LINEUP ? GUILD : NO_COMMANDS, channel_id: p[0], message_id: '700000000000000001', bot_user_id: '500000000000000009', status: 'active' }]];
    }
    if (/FROM prefix_command_config/.test(sql)) return [p[0] === NO_COMMANDS ? [{ enabled: 0 }] : []];
    if (/COUNT\(|SUM\(/.test(sql)) return [[{ n: 1, total: 0 }]];
    return /^\s*(SELECT|SHOW)/i.test(sql) ? [[]] : [{ affectedRows: 1, insertId: 1 }];
};

function post(content, { picture = false, channelId, permissions, guildId = GUILD } = {}) {
    const m = fakePost(guildId, { content, permissions, ...(channelId && { channelId }), client: {
        user: { id: BOT, username: 'Bot' }, managersReady: true, commands: new Collection(),
        phishingDetectionManager: { checkMessage: async () => { trail.push('checked'); if (removes) gone = true; return removes === 'and says so'; } },
    } });
    if (picture) m.attachments.set('1', { url: 'https://cdn.example/x.png', name: 'x.png', contentType: 'image/png' });
    m.channel.messages.fetch = async () => { trail.push('still there?'); if (gone) throw Object.assign(new Error('Unknown Message'), { code: 10008 }); return {}; };
    m.reply = m.channel.send = async () => { trail.push('answered'); return { id: 'r', edit: async () => ({}), delete: async () => {} }; };
    return m;
}
const say = async (...args) => { await handler.execute(post(...args)); return trail; };
test.beforeEach(() => { trail = []; removes = false; gone = false; });

test('a command of words only runs at once, as before', async () => {
    assert.deepEqual(await say('!prefixhelp'), ['answered']);
});

for (const [what, content, picture] of [['a picture', '!prefixhelp', true], ['a link', '!prefixhelp https://scam.example/a', false], ['a picture, called by mention', `<@${BOT}> prefixhelp`, true]]) {
    test(`a command with ${what} is checked first and runs when nothing removed it`, async () => {
        assert.deepEqual(await say(content, { picture }), ['checked', 'still there?', 'answered']);
    });
    test(`a command with ${what} that a check removes does not run`, async () => {
        removes = 'and says so';
        assert.deepEqual(await say(content, { picture }), ['checked']);
    });
}

test('a check that removes a message without saying so stops the command too', async () => {
    removes = 'silently';
    assert.deepEqual(await say('!prefixhelp', { picture: true }), ['checked', 'still there?']);
});

test('the line-up\'s !join in its channel: the same', async () => {
    assert.deepEqual(await say('!join MyName', { channelId: LINEUP }), ['line-up']);
    trail = [];
    assert.deepEqual((await say('!join MyName', { channelId: LINEUP, picture: true })).slice(0, 2), ['checked', 'still there?']);
    trail = []; removes = 'and says so';
    assert.deepEqual(await say('!join MyName', { channelId: LINEUP, picture: true }), ['checked']);
});

test('the line-up works, and is checked, where typed commands are switched off', async () => {
    const where = { channelId: LINEUP_TOO, guildId: NO_COMMANDS };
    assert.deepEqual(await say('!join MyName', where), ['line-up']);
    trail = []; removes = 'and says so';
    assert.deepEqual(await say('!join MyName', { ...where, picture: true }), ['checked']);
});

test('what only looked like a command is checked once, not twice', async () => {
    const seen = await say('!wow look https://a.example/b');
    assert.equal(seen.filter((t) => t === 'checked').length, 1);
    assert.ok(!seen.includes('answered'));
});

test('administrators are not checked, and their command runs', async () => {
    const m = post('!prefixhelp', { picture: true });
    m.member.permissions.has = () => true;
    await handler.execute(m);
    assert.deepEqual(trail, ['still there?', 'answered']);
});

test('which messages start like a command', async () => {
    for (const c of ['!play https://a.example/b', '!whatever', `<@${BOT}> play https://a.example/b`, '/joke dark https://a.example/b']) assert.equal(await startsLikeCommand(post(c)), true, c);
    for (const c of ['look https://a.example/b', '!!!', '$5 https://a.example/b', '<@200000000000000009> https://a.example/b', '']) assert.equal(await startsLikeCommand(post(c)), false, c);
});
