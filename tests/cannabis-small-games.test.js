import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

/*
 * The chat bot's daily streak always started again at 1 (a Date was compared with a text), its trivia ended for everybody
 * with the first wrong answer, and /cannabis trivia named the right letter after a wrong one while the question stayed
 * open. No database or chat: a few rows in memory stand in.
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
const pool = (await import('../utils/db.js')).default;
const { sparkCommand } = await import('../services/certifried-bot/commands/spark.js');
const { triviaCommand, answerCommand } = await import('../services/certifried-bot/commands/trivia.js');
const { default: cannabis } = await import('../commands/community/cannabis.js');
const real = pool.execute;
test.after(() => { pool.execute = real; });

let open, xp;
pool.execute = async (sql, p = []) => {
    if (/SELECT \* FROM tokes_spark_claims/.test(sql)) return [[]];
    if (/SELECT \* FROM tokes_trivia_questions/.test(sql)) return [[{ id: 1, question: 'Which?', correct_answer: 'Right', wrong_answer_1: 'x', wrong_answer_2: 'y', wrong_answer_3: 'z' }]];
    if (/INSERT INTO tokes_trivia_active/.test(sql)) { open = { channel_id: p[0], question: p[1], answer_key: p[2], option_a: p[3], option_b: p[4], option_c: p[5], option_d: p[6], expires_at: p[7] }; return [{}]; }
    if (/DELETE FROM tokes_trivia_active/.test(sql)) { const hit = open && (p.length < 2 || open.expires_at <= p[1]); if (hit) open = null; return [{ affectedRows: hit ? 1 : 0 }]; }
    if (/FROM tokes_trivia_active/.test(sql)) return [open ? [open] : []];
    if (/SET xp = xp \+/.test(sql)) { xp += p[0]; return [{}]; }
    if (/SELECT answer FROM active_trivia/.test(sql)) return [[{ answer: 'C' }]];
    return [[]];
};
test.beforeEach(() => { open = null; xp = 0; });

test('sparking on the day after the last one adds to the streak', async () => {
    const day = (n) => new Date(new Date(Date.now() - n * 86400_000).toISOString().slice(0, 10) + 'T00:00:00Z');
    const spark = async (last_spark, current_streak) => {
        let said;
        await sparkCommand({ profile: { id: 1, platform_user_id: '1', last_spark, current_streak, best_streak: current_streak }, username: 'viewer', platform: 'twitch', reply: (t) => { said = t; } });
        return said;
    };
    assert.match(await spark(day(1), 6), /Streak: 7 days/);
    assert.match(await spark(day(2), 6), /Streak: 1 day(?!s)/, 'a missed day starts again');
    assert.match(await spark(null, 0), /Streak: 1 day(?!s)/);
});

test('a wrong answer costs one viewer their guess, and the question stays open', async () => {
    const channel = { id: 42 }, said = [];
    const reply = (t) => said.push(t);
    await triviaCommand({ channel, username: 'streamer', reply });
    assert.match(said.shift(), /one guess each/);
    const right = open.answer_key, wrong = right === 'A' ? 'B' : 'A';
    const answer = (userId, letter) => answerCommand({ channel, username: `viewer${userId}`, userId, reply, commandName: letter.toLowerCase(), profile: { id: userId }, channelStats: { id: userId } });
    await answer('1', wrong);
    assert.ok(open, 'still open');
    assert.equal(said.shift(), `viewer1, it is not ${wrong}.`, 'the right letter is not named');
    await answer('1', right);
    assert.deepEqual([said.length, xp], [0, 0], 'no second guess');
    await answer('2', right);
    assert.match(said.shift(), /viewer2 got it/);
    assert.deepEqual([open, xp], [null, 50]);
});

test('a question left over from before a restart does not block the next one', async () => {
    open = { channel_id: 43, answer_key: 'A', expires_at: new Date(Date.now() - 60_000) };
    const said = [];
    await triviaCommand({ channel: { id: 43 }, username: 'streamer', reply: (t) => said.push(t) });
    assert.match(said[0], /^TRIVIA/);
    await answerCommand({ channel: { id: 43 }, username: 'v', userId: '9', reply: (t) => said.push(t), commandName: open.answer_key.toLowerCase(), profile: { id: 1 }, channelStats: { id: 1 } });
});

test('/cannabis trivia answer: a wrong answer does not give the right one away', async () => {
    let said;
    await cannabis.execute({ guild: { id: '1' }, guildId: '1', user: { id: '2' }, client: {}, replied: false, deferred: false,
        options: { getSubcommandGroup: () => 'trivia', getSubcommand: () => 'answer', getString: () => 'a' }, reply: async (t) => { said = t.content; assert.deepEqual(t.allowedMentions, { parse: [] }); } });
    assert.equal(said, '\u274c It is not **A**. The question is still open.');
});
