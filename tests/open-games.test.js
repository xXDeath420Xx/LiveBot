import './fixtures/test-log-dir.js';
import { inServers } from './fixtures/in-servers.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { miniSql } from './fixtures/mini-mysql.js';

/*
 * GAME-29 and GAME-41: a running game is kept in open_games next to memory (core/open-games.js). One click settles it, a restart takes
 * nothing away, and one that nobody touches is finished instead of taking the bet. Cat Bot's tables are played through the real button
 * handler; tables, Discord messages and the clock are fakes.
 */
const G = '100000000000000001';
const [ANN, BO] = ['100000000000000010', '100000000000000011'];
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
let db;
function tablesWith({ migrated = true, coins = 1000 } = {}) {
    db = miniSql({
        ...(migrated ? { open_games: { unique: [['kind', 'game_key']], defaults: { channel_id: null, message_id: null } } } : {}),
        catbot_wallets: { unique: [['guild_id', 'user_id']], defaults: { coins: 100, lifetime: 0 }, rows: [{ guild_id: G, user_id: ANN, coins }] },
        catbot_game_stats: { unique: [['guild_id', 'user_id', 'game']], defaults: { plays: 0, wins: 0, net: 0 } },
        catbot_game_profile: { unique: [['guild_id', 'user_id']], defaults: { best_pig: 0 } },
    });
    db.on(/catbot_(quests|season|settings|catnip)/, () => []);
    pool.execute = pool.query = db.execute; pool.getConnection = db.getConnection;
}
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const og = await import('../core/open-games.js');
const cat = await import('../core/catbot/game-runner.js');
const coins = () => db.rows('catbot_wallets').find((r) => r.user_id === ANN).coins;

let edits, n = 0;
beforeEach(() => {
    og._forget(); tablesWith(); edits = [];
    global.botManager = { getClientForGuild: () => inServers({ channels: { fetch: async () => ({ messages: { edit: async (id, m) => { edits.push([id, m]); return m; } } }) } }) };
});
after(() => { delete global.botManager; });

/** A command that answers with a message, and the buttons on it. */
function play() {
    const message = { id: String(200000000000000000n + BigInt(++n)) };
    const shown = [];
    const base = (user) => ({ guildId: G, channelId: '100000000000000900', user: { id: user }, replied: false, deferred: false });
    const said = [];
    return {
        message, shown, said,
        command: { ...base(ANN), reply: async (m) => { shown.push(m); return { resource: { message } }; }, fetchReply: async () => message, followUp: async () => {} },
        press: (customId, user = ANN) => cat.handleCatGameButton({ ...base(user), message, customId, deferUpdate: async () => {}, editReply: async (m) => { shown.push(m); }, reply: async (m) => { said.push(m.content); } }),
    };
}
const text = (m) => m.embeds[0].data.description;

test('a very fast double click on Bank pays once', async (t) => {
    t.mock.method(Math, 'random', () => 0.99);     // every roll is a 6
    const g = play();
    await cat.runPig(g.command, 100);
    assert.equal(coins(), 900);
    for (let i = 0; i < 5; i++) await g.press('cbg:pig:roll');
    await Promise.all([g.press('cbg:pig:bank'), g.press('cbg:pig:bank'), g.press('cbg:pig:bank')]);
    assert.equal(coins(), 900 + 300, 'pot 30 is three times the bet, once');
    assert.equal(db.rows('catbot_game_stats')[0].plays, 1);
    await g.press('cbg:pig:bank');
    assert.match(g.said.at(-1), /already ended/);
    assert.equal(coins(), 1200);
});

test('a double click on Stand settles the hand once; somebody else cannot play it', async () => {
    const g = play();
    for (;;) { await cat.runBlackjack(g.command, 10); if (g.shown.at(-1).components) break; }   // not a natural 21
    await g.press('cbg:bj:stand', BO);
    assert.match(g.said.at(-1), /not your hand/);
    const before = coins(), plays = db.rows('catbot_game_stats')[0]?.plays ?? 0;
    await Promise.all([g.press('cbg:bj:stand'), g.press('cbg:bj:stand')]);
    assert.ok([0, 10, 20].includes(coins() - before), `one result, not two: ${coins() - before}`);
    assert.equal(db.rows('catbot_game_stats')[0].plays, plays + 1);
});

test('after a restart the buttons still work and pay', async (t) => {
    t.mock.method(Math, 'random', () => 0.99);
    const g = play();
    await cat.runPig(g.command, 100);
    await g.press('cbg:pig:roll'); await g.press('cbg:pig:roll');
    og._forget();
    await Promise.all([g.press('cbg:pig:bank'), g.press('cbg:pig:bank')]);
    assert.equal(coins(), 900 + 120);
    assert.deepEqual(db.rows('open_games'), []);
});

test('nobody presses anything: the pot is banked, an untouched game gives the stake back, and the message says so', async (t) => {
    t.mock.method(Math, 'random', () => 0.99);
    const five = Date.now() + 5 * 60_000 + 1000;
    const a = play(), b = play();
    await cat.runPig(a.command, 100); await a.press('cbg:pig:roll');
    await cat.runTicTacToe(b.command, 50);
    assert.equal(coins(), 850);
    assert.equal(await og.sweepOpenGames({ now: Date.now() + 60_000 }), 0, 'not before the time is up');
    assert.equal(await og.sweepOpenGames({ now: five }), 2);
    assert.equal(coins(), 850 + 60 + 50);
    assert.match(text(edits.find(([id]) => id === a.message.id)[1]), /No move for 5 minutes, so your pot was banked/);
    assert.match(text(edits.find(([id]) => id === b.message.id)[1]), /Your stake of \*\*50\*\* .* is back/);
    assert.equal(await og.sweepOpenGames({ now: five }), 0);
    assert.equal(coins(), 960);
});

test('time ran out while the bot was away: the first sweep after the restart finishes it, only in the process that owns the server', async () => {
    const g = play();
    await cat.runTicTacToe(g.command, 50);
    og._forget();
    db.on(/^SELECT .* FROM open_games WHERE expires_at/, () => db.rows('open_games').map((r) => ({ ...r, expires_unix: 1 })));
    assert.equal(await og.sweepOpenGames({ owns: () => false }), 0);
    assert.equal(coins(), 950);
    assert.equal(await og.sweepOpenGames({ owns: () => true }), 1);
    assert.equal(coins(), 1000);
});

test('before the migration has run, games work from memory as they did', async (t) => {
    tablesWith({ migrated: false });
    t.mock.method(Math, 'random', () => 0.99);
    const g = play();
    await cat.runPig(g.command, 100);
    await g.press('cbg:pig:roll');
    await Promise.all([g.press('cbg:pig:bank'), g.press('cbg:pig:bank')]);
    assert.equal(coins(), 900 + 60);
});

test('no message, no game: the stake goes back', async () => {
    const g = play();
    await cat.runPig({ ...g.command, reply: async () => { throw new Error('Missing Permissions'); } }, 100);
    assert.equal(coins(), 1000);
});

test('the member who is in a game is found, also after a restart', async () => {
    const quiz = og.openGames('test-quiz', { minutes: 1, timeout: async () => {} });
    await quiz.open({ key: 'k1', guildId: G, userId: ANN, state: { score: 1 } });
    og._forget();
    const found = await quiz.of(G, ANN);
    assert.deepEqual([found.key, found.state], ['k1', { score: 1 }]);
    found.state = { score: 2 };
    assert.equal(await quiz.save(found), true);
    assert.equal(await quiz.of(G, BO), null);
    og._forget();
    assert.equal((await quiz.get('k1')).state.score, 2);
    const again = await quiz.get('k1');
    assert.deepEqual([await quiz.close(again), await quiz.close(again), await quiz.save(again), await quiz.get('k1')], [true, false, false, null]);
});
