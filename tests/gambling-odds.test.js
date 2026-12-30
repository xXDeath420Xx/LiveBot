import './fixtures/test-log-dir.js';
import { inServers } from './fixtures/in-servers.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { miniSql, coinTables } from './fixtures/mini-mysql.js';
import { seeded } from '../core/stream-bot/economy/rules.js';

/*
 * GAME-22 and GAME-23: no game of /economy gamble gives back more than it takes, blackjack is played with Hit and Stand and settled once,
 * and the history means the same for every game. Odds are worked out over every result and played with seeded dice; the wallet, the
 * history and the message are fakes.
 */
const G = '100000000000000001', ANN = '100000000000000010', BO = '100000000000000011';
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
let db;
function start(wallet = 10_000) {
    db = miniSql(coinTables({
        wallets: [{ guild_id: G, user_id: ANN, wallet }],
        more: { gambling_config: { unique: [['guild_id']] }, gambling_history: { auto: 'id' }, open_games: { unique: [['kind', 'game_key']] } },
    }));
    db.on(/daily_challenges/, () => []);
    pool.execute = pool.query = db.execute; pool.getConnection = db.getConnection;
}
beforeEach(() => start());
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { GAMES, gameIsOn, RULES, playCoinflip, playDice, playSlots, playRoulette, playHighLow, getGamblingStats } = await import('../core/gambling-manager.js');
const { startBlackjack, blackjackHit, blackjackStand, handValue } = await import('../core/catbot/minigames.js');
const { handleBlackjack, handleBlackjackClick, handleStats } = await import('../commands/economy/economy-gamble-handler.js');
const og = await import('../core/open-games.js');

const wallet = () => db.rows('user_economy').find((r) => r.user_id === ANN).wallet;
const history = () => db.rows('gambling_history').map((r) => [r.game_type, r.bet_amount, r.win_amount]);

/** The average of a rule over every value its dice can show, each die split into `steps` equal parts. */
function exact(game, choice, dice, steps) {
    let sum = 0;
    const n = steps ** dice;
    for (let i = 0; i < n; i++) {
        const faces = Array.from({ length: dice }, (_, d) => (Math.floor(i / steps ** d) % steps + 0.5) / steps);
        sum += RULES[game](choice, () => faces.shift()).multiplier;
    }
    return sum / n;
}
const played = (game, choice, n, seed) => { const rng = seeded(seed); let s = 0; for (let i = 0; i < n; i++) s += RULES[game](choice, rng).multiplier; return s / n; };

test('slots give back a little less than they take', () => {
    const back = exact('slots', null, 3, 100);
    assert.ok(back > 0.94 && back < 0.98, `exact return ${back}`);
    const sim = played('slots', null, 500_000, 21);
    assert.ok(Math.abs(sim - back) < 0.02, `500,000 spins: ${sim}, exact ${back}`);
});

test('the other games: at most what was bet, most a little less', () => {
    assert.equal(exact('coinflip', 'heads', 1, 2), 1);
    for (let total = 2; total <= 12; total++) assert.ok(exact('dice', total, 2, 6) <= 1.0000001, `dice ${total}`);
    for (const bet of ['red', 'black', 'green', 'odd', 'even']) { const b = exact('roulette', bet, 1, 37); assert.ok(b > 0.9 && b < 1, `${bet}: ${b}`); }
    for (const guess of ['high', 'low']) assert.ok(Math.abs(exact('highlow', guess, 1, 100) - 0.95) < 1e-9);
});

test('blackjack: even the best way to play stays a little under 100%', () => {
    const rank = (c) => c.slice(0, -1), points = (c) => (rank(c) === 'A' ? 11 : ['J', 'Q', 'K', '10'].includes(rank(c)) ? 10 : Number(rank(c)));
    const soft = (cards) => cards.some((c) => rank(c) === 'A') && cards.reduce((s, c) => s + (rank(c) === 'A' ? 1 : points(c)), 0) + 10 <= 21;
    const hit = ({ player, dealer }) => {
        const v = handValue(player), d = points(dealer[0]);
        if (soft(player)) return v < 18 || (v === 18 && d >= 9);
        return v <= 11 || (v === 12 ? !(d >= 4 && d <= 6) : v < 17 && d >= 7);
    };
    const rng = seeded(4), n = 200_000;
    let back = 0;
    for (let i = 0; i < n; i++) {
        let s = startBlackjack(100, rng);
        if (handValue(s.player) !== 21) while (!s.done && hit(s)) s = blackjackHit(s);
        back += (s.done ? s : blackjackStand(s)).payout;
    }
    const got = back / (n * 100);
    assert.ok(got > 0.95 && got < 0.995, `${got}`);
});

test('the history stores the same thing for every game: what was paid back, the bet included', async (t) => {
    const dice = [];
    t.mock.method(Math, 'random', () => (dice.length ? dice.shift() : 0));
    const say = (...d) => dice.push(...d);
    say(0.1); await playCoinflip(G, ANN, 100, 'heads');
    say(0.9); await playCoinflip(G, ANN, 100, 'heads');
    say(0.5, 0.5); await playDice(G, ANN, 100, 8);
    say(0, 0, 0.5); await playSlots(G, ANN, 100);
    say(0.99); await playRoulette(G, ANN, 100, 'red');
    say(0.99); await playHighLow(G, ANN, 100, 'high');
    assert.deepEqual(history(), [['coinflip', 100, 200], ['coinflip', 100, 0], ['dice', 100, 600], ['slots', 100, 150], ['roulette', 100, 200], ['highlow', 100, 190]]);
    const net = 100 - 100 + 500 + 50 + 100 + 90;
    assert.equal(wallet(), 10_000 + net);
    assert.equal(db.rows('economy_transactions').reduce((s, r) => s + r.amount, 0), net, 'the transaction list adds up to the same');

    // The Gambling page: a won coin flip is a win.
    db.on(/FROM gambling_history WHERE guild_id = \? GROUP BY user_id/, () => []);
    db.on(/COALESCE\(SUM\(bet_amount\), 0\) AS total_wagered/, () => [{ total_games: 6, total_wagered: '600', total_won: '1340' }]);
    const { loadManageSection } = await import('../dashboard/services/manage-sections.js');
    const page = await loadManageSection('gambling', G, null, {});
    assert.deepEqual(page.gamblingHistory.map((g) => [g.game_type, g.result]).reverse().slice(0, 2), [['coinflip', 'win'], ['coinflip', 'loss']]);
});

test('/economy gamble stats adds numbers, not text', async () => {
    db.on(/FROM gambling_history WHERE guild_id = \? AND user_id = \? GROUP BY game_type/, () => [
        { game_type: 'coinflip', total_games: 3, total_bet: '10', total_won: '20', wins: 1, draws: 1 },
        { game_type: 'slots', total_games: 2, total_bet: '20', total_won: '5', wins: 0, draws: 0 },
    ]);
    assert.deepEqual((await getGamblingStats(G, ANN))[0], { game_type: 'coinflip', total_games: 3, total_bet: 10, total_won: 20, wins: 1, draws: 1, losses: 1, net_profit: 10 });
    let said = null;
    await handleStats({ guild: { id: G }, user: { id: ANN, username: 'ann', displayAvatarURL: () => null }, reply: async (m) => { said = m.embeds[0].data.fields; } });
    const all = said.at(-1).value;
    assert.match(all, /Total Bet: \$ 30 coins/);
    assert.match(all, /Total Won: \$ 25 coins/);
    assert.match(all, /Net Profit\/Loss: \$ -5 coins/);
    assert.match(said[0].value, /Wins: 1 \| Losses: 1 \| Draws: 1/);
});

/** A blackjack command with a fake message; press() clicks a button on it. */
function table(bet) {
    const message = { id: '200000000000000001' }, shown = [], said = [], tracked = [];
    const client = { achievementManager: { trackAchievement: async (...a) => { tracked.push(a[2]); } } };
    const base = (user) => ({ guild: { id: G }, guildId: G, channelId: '100000000000000900', user: { id: user }, client });
    return {
        message, shown, said, tracked,
        deal: () => handleBlackjack({ ...base(ANN), options: { getInteger: () => bet }, reply: async (m) => { shown.push(m); return { resource: { message } }; }, followUp: async () => {} }),
        press: (what, user = ANN) => handleBlackjackClick({ ...base(user), message, customId: `gbj:${what}`, deferUpdate: async () => {}, editReply: async (m) => { shown.push(m); }, reply: async (m) => { said.push(m.content); } }),
    };
}

test('blackjack: the bet is taken when the cards are dealt, and a double click on Stand pays once', async () => {
    for (let round = 0; round < 12; round++) {
        start(); og._forget();
        const t = table(100);
        await t.deal();
        if (!t.shown[0].components.length) { assert.ok([10_000, 10_150].includes(wallet())); continue; }   // 21 at once
        assert.equal(wallet(), 9_900, 'the bet is out of the wallet');
        assert.deepEqual(history(), [], 'nothing is written before the hand is over');
        await t.press('stand', BO);
        assert.match(t.said.at(-1), /not your hand/);
        await Promise.all([t.press('stand'), t.press('stand')]);
        const [[game, bet, paid]] = history();
        assert.equal(history().length, 1);
        assert.deepEqual([game, bet], ['blackjack', 100]);
        assert.ok([0, 100, 200].includes(paid));
        assert.equal(wallet(), 9_900 + paid);
        const [row] = db.rows('economy_transactions');
        assert.deepEqual([row.amount, row.balance_after], [paid - 100, wallet()]);
        assert.deepEqual(t.tracked, ['first_gamble']);
        await t.press('hit');
        assert.match(t.said.at(-1), /already been settled/);
    }
});

test('blackjack: hit until it is over, across a restart; and nobody plays on for five minutes', async () => {
    const edits = [];
    global.botManager = { getClientForGuild: () => inServers({ channels: { fetch: async () => ({ messages: { edit: async (id, m) => { edits.push(m); } } }) } }) };
    try {
        let t = table(100);
        await t.deal();
        for (let i = 0; i < 12 && db.rows('open_games').length; i++) { og._forget(); await t.press('hit'); }
        if (t.shown[0].components.length) assert.deepEqual(history().map((h) => h[2]), [0], 'hitting on and on ends in a bust');

        do { start(); og._forget(); t = table(100); await t.deal(); } while (!t.shown[0].components.length);
        assert.equal(await og.sweepOpenGames({ now: Date.now() + 5 * 60_000 + 1000 }), 1);
        assert.equal(history().length, 1);
        assert.equal(wallet(), 9_900 + history()[0][2]);
        assert.match(edits[0].content, /No move for 5 minutes, so your hand was played as Stand/);
    } finally { delete global.botManager; }
});

test('a bet the wallet cannot cover, or gambling switched off, deals no cards', async () => {
    start(50);
    await assert.rejects(table(100).deal(), /You only have/);
    db.insert('gambling_config', { guild_id: G, enabled: 0, min_bet: 1, max_bet: 1000 });
    await assert.rejects(table(10).deal(), /disabled in this server/);
    assert.equal(wallet(), 50);
});

const plays = {
    coinflip: () => playCoinflip(G, ANN, 10, 'heads'), dice: () => playDice(G, ANN, 10, 7), slots: () => playSlots(G, ANN, 10),
    roulette: () => playRoulette(G, ANN, 10, 'red'), highlow: () => playHighLow(G, ANN, 10, 'high'), blackjack: () => table(10).deal(),
};
const says = { coinflip: 'Coinflip', dice: 'Dice', slots: 'Slots', roulette: 'Roulette', highlow: 'High/Low', blackjack: 'Blackjack' };

test('each game has a switch of its own: off, it says so and takes no bet, and the others go on', async () => {
    assert.deepEqual(Object.keys(plays), Object.keys(GAMES), 'every game is here');
    for (const off of Object.keys(GAMES)) {
        start(); og._forget();
        db.insert('gambling_config', { guild_id: G, enabled: 1, min_bet: 1, max_bet: 1000, cooldown_seconds: 0, [`${off}_enabled`]: 0 });
        await assert.rejects(plays[off](), (e) => e.message === `${says[off]} is switched off in this server`);
        assert.equal(wallet(), 10_000, `${off}: no bet is taken`);
        assert.deepEqual(history(), []);
        assert.equal(db.rows('open_games').length, 0);
        for (const other of Object.keys(GAMES).filter((g) => g !== off)) await plays[other]();
    }
});

test('a server that never saved, or whose database has no column for a game yet, plays all of them', async () => {
    for (const play of Object.values(plays)) await play();
    assert.equal(gameIsOn({ slots_enabled: 1 }, 'highlow'), true);
    assert.equal(gameIsOn(undefined, 'slots'), true);
    assert.equal(gameIsOn({ slots_enabled: '0' }, 'slots'), false);
});
