import './fixtures/test-log-dir.js';
import { inServers } from './fixtures/in-servers.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { miniSql } from './fixtures/mini-mysql.js';

/*
 * GAME-41: a trivia game ends five minutes after the last answer and shows the score, a hangman game ten minutes after the last guess, and a
 * restart of the bot takes neither away (core/open-games.js). The managers are the real ones; tables, messages and the clock are fakes.
 */
const G = '900000000000000001', ANN = '100000000000000010', BO = '100000000000000011', CHANNEL = '800000000000000001';
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
const MINUTE = 60_000;
const og = await import('../core/open-games.js');
const trivia = await import('../core/trivia-manager.js');
const hangman = await import('../core/hangman-manager.js');

let db, edits, n = 0;
beforeEach(() => {
    og._forget(); edits = [];
    db = miniSql({
        open_games: { unique: [['kind', 'game_key']], defaults: { channel_id: null, message_id: null } },
        game_stats: { auto: 'id' }, game_history: { auto: 'id' }, game_achievements: { auto: 'id' },
        word_list: { rows: [{ word: 'cat', category: 'animals', definition: 'It purrs.', difficulty: 'easy', is_active: 1, guild_id: null }] },
    });
    db.on(/daily_challenge|user_challenge|feature_config|guild_feature|economy_config|server_economy/, () => []);
    pool.execute = pool.query = db.execute; pool.getConnection = db.getConnection;
    global.botManager = { getClientForGuild: () => inServers({ channels: { fetch: async () => ({ messages: { edit: async (id, m) => { edits.push([id, m]); return m; } } }) } }) };
});
after(async () => { delete global.botManager; Object.assign(pool, real); await pool.end().catch(() => {}); });

/** A typed command or a click of `user`: `shown` holds what is on the message, `said` what only they see. */
function by(user = ANN, extra = {}) {
    const shown = [], said = [];
    const post = async (m) => { shown.push(m); return { id: String(++n) }; };
    return { shown, said, user: { id: user }, guild: { id: G }, guildId: G, channel: { id: CHANNEL }, deferred: false, replied: false, options: { getString: () => null }, deferUpdate: async () => {}, reply: async (m) => (m.ephemeral ? said.push(m.content) : post(m)), editReply: post, followUp: async (m) => (m.ephemeral ? said.push(m.embeds[0].data.title) : post(m)), ...extra };
}
const question = (i) => ({ question: `Question ${i}?`, correct_answer: 'yes', incorrect_answers: '["no"]', category: 'general', difficulty: 'easy', points_value: 10 });
async function startTrivia(count = 3) {
    const c = by();
    const game = await trivia.triviaGames.open({ key: `${G}-${ANN}-1`, guildId: G, userId: ANN, channelId: CHANNEL, state: { questions: Array.from({ length: count }, (_, i) => question(i + 1)), currentQuestion: 0, score: 0, correctAnswers: 0, startTime: Date.now(), category: 'random', difficulty: 'mixed', showBlanks: false } });
    await trivia.sendQuestion(c, game);
    return { game, shown: c.shown };
}
/** Click the button that says `answer` on that message. */
async function click(shown, answer, user = ANN) {
    const button = shown.at(-1).components[0].components.find((b) => b.data.label.endsWith(answer));
    const c = by(user, { customId: button.data.custom_id });
    await trivia.handleButton(c);
    return c;
}
const settle = () => new Promise((r) => setImmediate(() => setImmediate(() => setImmediate(r))));

test('trivia: the five minutes count from the last answer, then the score is posted and counts', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { game, shown } = await startTrivia();
    game.expiresAt = Date.now() + 10_000;            // four minutes and fifty seconds have passed
    const first = await click(shown, 'yes');
    t.mock.timers.tick(2000); await settle(); await settle();
    assert.match(first.shown.at(-1).embeds[0].data.title, /Question 2\/3/);
    assert.equal(await og.sweepOpenGames({ now: Date.now() + 4 * MINUTE }), 0, 'still running');
    assert.equal(await og.sweepOpenGames({ now: Date.now() + 6 * MINUTE }), 1);
    const [, result] = edits[0];
    assert.equal(result.embeds[0].data.title, 'Time is up');
    assert.match(result.embeds[0].data.description, /answered 1 of 3 questions/);
    assert.ok(result.embeds[0].data.fields.some((f) => f.value === '10'), 'the score');
    assert.deepEqual(result.components, []);
    assert.deepEqual(db.rows('game_history').map((h) => [h.result, h.score]), [['loss', 10]]);
    assert.match((await click(first.shown, 'yes')).said[0], /is over/);
});

test('trivia: a game nobody answered does not count', async () => {
    await startTrivia();
    await og.sweepOpenGames({ now: Date.now() + 6 * MINUTE });
    assert.match(edits[0][1].embeds[0].data.description, /does not count/);
    assert.equal(db.rows('game_stats').length, 0);
});

test('trivia: a restart in the middle takes nothing away', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { shown } = await startTrivia(2);
    await click(shown, 'yes');
    og._forget();                                    // the bot restarts before it showed question 2
    const again = await click(shown, 'no');          // any button of the old question brings the next one
    assert.match(again.shown.at(-1).embeds[0].data.title, /Question 2\/2/);
    assert.match((await click(again.shown, 'yes', BO)).said[0], /not your trivia game/);
    const last = await click(again.shown, 'yes');
    t.mock.timers.tick(2000); await settle(); await settle(); await settle();
    assert.match(last.shown.at(-1).embeds[0].data.description, /PERFECT SCORE/);
    assert.equal(db.rows('game_stats')[0].total_score, 20);
    assert.equal(db.rows('open_games').length, 0);
});

test('trivia: a click Discord no longer took does not freeze the game', async () => {
    const { shown } = await startTrivia(2);
    const button = shown.at(-1).components[0].components.find((b) => b.data.label.endsWith('yes'));
    const lost = by(ANN, { customId: button.data.custom_id, deferUpdate: async () => { throw new Error('Unknown interaction'); } });
    await assert.rejects(trivia.handleButton(lost), /Unknown interaction/);
    const next = await click(shown, 'yes');
    assert.match(next.shown.at(-1).embeds[0].data.title, /Question 2\/2/);
    assert.match(next.shown.at(-1).embeds[0].data.footer.text, /Correct: 1\/1/, 'the answer that was given counts');
});

const guess = (word, user) => { const c = by(user, { options: { getString: (k) => (k === 'guess' ? word : k === 'difficulty' ? 'easy' : null) } }); return hangman.handleGuess(c).then(() => c); };
const board = (c) => c.shown.at(-1).embeds[0].data;

test('hangman: guesses go on after a restart, and the last one counts once', async () => {
    const start = by(ANN, { options: { getString: (k) => (k === 'difficulty' ? 'easy' : null) } });
    await hangman.handleStart(start);
    assert.match(board(start).description, /_ _ _/);
    await guess('c');
    await guess('x');
    og._forget();
    const c = await guess('a');
    assert.match(board(c).description, /C A _/);
    assert.equal(board(c).fields.find((f) => f.name.includes('Lives')).value, '5/6');
    const both = await Promise.all([guess('t'), guess('cat')]);
    assert.equal(both.filter((b) => b.shown.length && board(b).title.includes('You Won')).length, 1);
    assert.deepEqual(db.rows('game_stats').map((s) => [s.games_played, s.games_won]), [[1, 1]]);
    assert.match((await guess('a')).said[0], /don't have an active hangman game/);
});

test('hangman: ten minutes after the last guess the board tells the word', async () => {
    await hangman.handleStart(by(ANN, { options: { getString: (k) => (k === 'difficulty' ? 'easy' : null) } }));
    const c = await guess('c');
    assert.equal(await og.sweepOpenGames({ now: Date.now() + 9 * MINUTE }), 0);
    assert.equal(await og.sweepOpenGames({ now: Date.now() + 11 * MINUTE }), 1);
    assert.equal(edits[0][0], String(n), 'the newest board');
    assert.match(edits[0][1].embeds[0].data.description, /The word was \*\*CAT\*\*/);
    assert.equal(db.rows('game_stats').length, 0);
    assert.ok(c.shown.length);
});
