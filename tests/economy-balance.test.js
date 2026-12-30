import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pool from '../utils/db.js';
import { miniSql, coinTables } from './fixtures/mini-mysql.js';

/*
 * GAME-30, GAME-27, GAME-53: every change of a balance goes through one locked transaction (core/economy-manager.js changeBalance), so
 * two commands sent at the same moment cannot spend, claim or win the same coins twice; whoever pays a member first gives them the
 * server's starting balance; the work streak ends after a day off. The tables are in memory (fixtures/mini-mysql.js).
 */
const G = '100000000000000001';
const [ANN, BO] = ['100000000000000010', '100000000000000011'];
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
let db;
function start(opts) {
    db = miniSql(coinTables(opts));
    db.on(/daily_challenges/, () => []);
    pool.execute = pool.query = db.execute; pool.getConnection = db.getConnection;
}
beforeEach(() => start());
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const eco = await import('../core/economy-manager.js');
const wallet = (id) => db.rows('user_economy').find((r) => r.user_id === id);
const ledger = (id) => db.rows('economy_transactions').filter((r) => r.user_id === id).map((r) => [r.transaction_type, r.amount, r.balance_before, r.balance_after]);
const HOUR = 3600_000;
/** Both started before either has finished: how many worked, and what the others said. */
async function together(...calls) {
    const done = await Promise.allSettled(calls.map((f) => f()));
    return { ok: done.filter((d) => d.status === 'fulfilled').length, errors: done.filter((d) => d.status === 'rejected').map((d) => d.reason.message) };
}

test('two transfers at once: the second finds the coins gone, and none appear or vanish', async () => {
    start({ wallets: [{ guild_id: G, user_id: ANN, wallet: 100 }, { guild_id: G, user_id: BO, wallet: 0 }] });
    const r = await together(() => eco.transferCurrency(G, ANN, BO, 100), () => eco.transferCurrency(G, ANN, BO, 100), () => eco.transferCurrency(G, ANN, BO, 100));
    assert.deepEqual([r.ok, r.errors], [1, ['Insufficient funds', 'Insufficient funds']]);
    assert.deepEqual([wallet(ANN).wallet, wallet(BO).wallet], [0, 100]);
    assert.deepEqual(ledger(ANN), [['transfer', -100, 100, 0]]);
    await assert.rejects(eco.transferCurrency(G, BO, ANN, -50), /at least 1/);
});

test('sending coins to each other at the same moment does not block anybody', async () => {
    start({ wallets: [{ guild_id: G, user_id: ANN, wallet: 50 }, { guild_id: G, user_id: BO, wallet: 50 }] });
    const r = await together(() => eco.transferCurrency(G, ANN, BO, 30), () => eco.transferCurrency(G, BO, ANN, 20));
    assert.equal(r.ok, 2);
    assert.deepEqual([wallet(ANN).wallet, wallet(BO).wallet], [40, 60]);
});

test('bank: two withdrawals or deposits at once never take more than there is', async () => {
    start({ wallets: [{ guild_id: G, user_id: ANN, wallet: 100, bank: 100, bank_capacity: 150 }] });
    let r = await together(() => eco.withdraw(G, ANN, 100), () => eco.withdraw(G, ANN, 100));
    assert.deepEqual([r.ok, r.errors], [1, ['Insufficient funds in bank']]);
    assert.deepEqual([wallet(ANN).wallet, wallet(ANN).bank], [200, 0]);
    r = await together(() => eco.deposit(G, ANN, 150), () => eco.deposit(G, ANN, 150));
    assert.equal(r.ok, 1);
    assert.deepEqual([wallet(ANN).wallet, wallet(ANN).bank], [50, 150]);
    await assert.rejects(eco.deposit(G, ANN, 10), /only has space for 0 more/);
});

test('daily, weekly, work and crime pay once, however fast somebody types', async () => {
    for (const claim of [eco.claimDaily, eco.claimWeekly, eco.work, eco.commitCrime]) {
        start({ wallets: [{ guild_id: G, user_id: ANN, wallet: 1000 }], config: { crime_success_rate: '1.00' } });
        const r = await together(() => claim(G, ANN), () => claim(G, ANN), () => claim(G, ANN));
        assert.equal(r.ok, 1, claim.name);
        assert.equal(ledger(ANN).length, 1, claim.name);
        assert.equal(wallet(ANN).wallet, 1000 + ledger(ANN)[0][1], claim.name);
    }
});

test('robbing: one try an hour, and only what the target has', async (t) => {
    t.mock.method(Math, 'random', () => 0);
    start({ wallets: [{ guild_id: G, user_id: ANN, wallet: 0 }, { guild_id: G, user_id: BO, wallet: 700 }] });
    const r = await together(() => eco.robUser(G, ANN, BO), () => eco.robUser(G, ANN, BO));
    assert.equal(r.ok, 1);
    assert.match(r.errors[0], /before robbing again/);
    assert.deepEqual([wallet(ANN).wallet, wallet(BO).wallet], [500, 200]);
});

test('taking coins stops at zero, also twice at once; giving counts once each', async () => {
    start({ wallets: [{ guild_id: G, user_id: ANN, wallet: 80 }] });
    await together(() => eco.removeCurrency(G, ANN, 60), () => eco.removeCurrency(G, ANN, 60));
    assert.equal(wallet(ANN).wallet, 0);
    assert.deepEqual(ledger(ANN).map((l) => l[1]).sort(), [-20, -60].sort());
    await together(() => eco.addCurrency(G, ANN, 5), () => eco.addCurrency(G, ANN, 5));
    assert.equal(wallet(ANN).wallet, 10);
    assert.deepEqual(ledger(ANN).slice(-2).map(([, , a, b]) => [a, b]), [[0, 5], [5, 10]], 'the ledger has the real numbers');
});

test('a refusal changes nothing, and a change can be part of a bigger transaction', async () => {
    start({ wallets: [{ guild_id: G, user_id: ANN, wallet: 80 }] });
    await assert.rejects(eco.changeBalance(G, ANN, { wallet: -81 }), /Insufficient funds/);
    await assert.rejects(eco.changeBalance(G, ANN, { wallet: 5, set: { user_id: 'x' } }), /Not a column/);
    const conn = await pool.getConnection();
    await conn.beginTransaction();
    assert.deepEqual((({ before, wallet: w }) => [before, w])(await eco.changeBalance(G, ANN, { wallet: -30 }, conn)), [80, 50]);
    await conn.rollback(); conn.release();
    assert.equal(wallet(ANN).wallet, 80);
});

test('two bets at once cannot stake the same coins', async (t) => {
    t.mock.method(Math, 'random', () => 0.99);   // both lose
    const { playCoinflip } = await import('../core/gambling-manager.js');
    start({ wallets: [{ guild_id: G, user_id: ANN, wallet: 100 }], more: { gambling_config: {}, gambling_history: { auto: 'id' } } });
    const r = await together(() => playCoinflip(G, ANN, 100, 'heads'), () => playCoinflip(G, ANN, 100, 'heads'));
    assert.equal(r.ok, 1);
    assert.equal(wallet(ANN).wallet, 0);
});

test('whoever is paid first by a game starts with the server\'s starting balance', async () => {
    for (const starting_balance of [1000, 0]) {
        start({ config: { starting_balance } });
        const { payCoins } = await import('../core/bgames-rewards.js');
        await together(() => payCoins(G, ANN, 25, 'Counting milestone 25'), () => payCoins(G, ANN, 25, 'Trivia'));
        assert.equal(wallet(ANN).wallet, starting_balance + 50);
        assert.equal(db.rows('user_economy').length, 1);
    }
});

test('hangman and trivia pay through the same door', async () => {
    const more = { game_stats: { auto: 'id' }, game_history: { auto: 'id' }, game_achievements: { auto: 'id' } };
    start({ more });
    const { updateHangmanStats } = await import('../core/hangman-manager.js');
    await updateHangmanStats({ guildId: G, userId: ANN, word: 'TEST', difficulty: 'easy', wrongGuesses: 0, maxWrongGuesses: 6, startTime: Date.now() }, true);
    assert.equal(wallet(ANN).wallet, 1000 + 2 * (100 + 120 + 600));

    const { endGame, triviaGames } = await import('../core/trivia-manager.js');
    const game = await triviaGames.open({ key: 'g', guildId: G, userId: BO, state: { questions: [{}, {}], currentQuestion: 2, correctAnswers: 2, score: 20, startTime: Date.now() } });
    let shown = null;
    await endGame({ guildId: G, editReply: async (m) => { shown = m; } }, game);
    assert.equal(wallet(BO).wallet, 1000 + 100);
    assert.match(JSON.stringify(shown.embeds[0].data.fields), /Coins Earned.*\+100/, 'the result is posted, with the coins');
});

test('an achievement that pays coins pays them once and is announced with the server\'s own currency', async () => {
    start({ config: { currency_name: 'gems' }, more: { achievement_config: { rows: [{ guild_id: G, enabled: 1, announcement_channel_id: '800000000000000001' }] } } });
    const { default: AchievementManager } = await import('../core/achievement-manager.js');
    const sent = [];
    const member = { displayName: 'Ann', user: { username: 'ann', displayAvatarURL: () => 'https://example.com/a.png' } };
    const guild = { id: G, members: { fetch: async () => member }, channels: { cache: new Map([['800000000000000001', { send: async (m) => { sent.push(m); } }]]) } };
    const manager = new AchievementManager({ guilds: { cache: new Map([[G, guild]]) } });
    const paid = await manager.awardRewards(ANN, G, [{ reward_type: 'currency', reward_amount: 250 }], 'Achievement: First steps');
    assert.equal(wallet(ANN).wallet, 1000 + 250);
    await manager.sendAchievementNotification(ANN, G, { id: 1, name: 'First steps', description: 'You did it.', tier: 'bronze', points: 5 }, paid);
    assert.equal(sent.length, 1);
    assert.match(sent[0].embeds[0].data.fields.find((f) => f.name === 'Rewards').value, /250 gems/);
});

test('streaks: work starts again after a day off; the first daily claim counts as day one', async () => {
    const ago = (h) => new Date(Date.now() - h * HOUR);
    start({ wallets: [{ guild_id: G, user_id: ANN, work_streak: 7, last_work: ago(20) }, { guild_id: G, user_id: BO, work_streak: 7, last_work: ago(49) }] });
    assert.deepEqual((({ streak, streakBonus }) => [streak, streakBonus])(await eco.work(G, ANN)), [8, 70]);
    assert.deepEqual((({ streak, streakBonus }) => [streak, streakBonus])(await eco.work(G, BO)), [1, 0]);
    start();
    assert.equal((await eco.claimDaily(G, ANN)).streak, 1);
    assert.equal(wallet(ANN).daily_streak, 1);
});

test('caught: the sentence is one', async () => {
    const { handleCrime } = await import('../commands/economy/economy-earn-handler.js');
    start({ wallets: [{ guild_id: G, user_id: ANN, wallet: 1000 }], config: { crime_success_rate: '0.00' } });
    let said = null;
    await handleCrime({ guild: { id: G }, guildId: G, user: { id: ANN }, reply: async (m) => { said = m.embeds[0].data.description; } });
    assert.match(said, /^You got caught (robbing a bank|stealing a car|pickpocketing someone|selling contraband|hacking a system) and were fined \$ 100 coins!$/);
});

test('nothing else writes a balance', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const found = [];
    const walk = (dir) => {
        for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
            const p = `${dir}/${e.name}`;
            if (e.name === 'node_modules' || e.name === 'public') continue;
            if (e.isDirectory()) walk(p);
            else if (/\.(js|cjs|mjs)$/.test(e.name) && /(UPDATE|INTO)\s+user_economy\b/i.test(fs.readFileSync(path.join(root, p), 'utf8'))) found.push(p);
        }
    };
    for (const d of ['core', 'commands', 'dashboard', 'events', 'handlers', 'interactions', 'jobs', 'services', 'utils']) walk(d);
    assert.deepEqual(found, ['core/economy-manager.js']);
});
