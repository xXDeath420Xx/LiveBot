import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { seeded } from '../core/stream-bot/economy/rules.js';
import { miniSql } from './fixtures/mini-mysql.js';
import {
    playSlots, playCoinflip, spinRoulette, playScratch, playRps, rollChaos, SCRATCH, SLOT_REELS, SLOT_PAIR, SLOT_TRIPLE, CHAOS_OUTCOMES,
    startBlackjack, blackjackHit, blackjackStand, handValue, pigRoll, pigPayout,
} from '../core/catbot/minigames.js';

/*
 * GAME-7: over many plays no Cat Bot game gives back more than it takes. Scratch card and slots are worked out over every possible
 * result and then played hundreds of thousands of times through the real functions; the others are played too. The dice are seeded, so
 * the result is the same on every run.
 */
const real = { execute: pool.execute };
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });
const BET = 100;
/** What `plays` rounds give back per coin bet, and how often a round wins. */
function simulate(plays, seed, play) {
    const rng = seeded(seed);
    let back = 0, won = 0;
    for (let i = 0; i < plays; i++) { const r = play(rng); back += r.payout; if (r.payout > BET) won++; }
    return { back: back / (plays * BET), won: won / plays };
}
const near = (got, want, by, what) => assert.ok(Math.abs(got - want) <= by, `${what}: ${got.toFixed(4)}, expected about ${want.toFixed(4)}`);

/** Exact return of a scratch card: every way nine squares can be split over the symbols. */
function scratchReturn() {
    const fact = [1]; for (let i = 1; i <= 9; i++) fact[i] = fact[i - 1] * i;
    let back = 0, won = 0, all = 0;
    (function deal(i, left, counts) {
        if (i === SCRATCH.length - 1) {
            const n = [...counts, left];
            const p = n.reduce((a, k, j) => a * (SCRATCH[j].weight / 100) ** k / fact[k], fact[9]);
            const m = Math.max(0, ...n.map((k, j) => (k >= 3 ? SCRATCH[j].prize * (k - 2) : 0)));
            all += p; back += p * m; if (m > 1) won += p;
            return;
        }
        for (let k = 0; k <= left; k++) deal(i + 1, left - k, [...counts, k]);
    })(0, 9, []);
    assert.ok(Math.abs(all - 1) < 1e-9);
    return { back, won };
}

test('scratch card: gives back a little less than it costs, and wins about once in three', () => {
    assert.equal(SCRATCH.reduce((s, x) => s + x.weight, 0), 100);
    const exact = scratchReturn();
    assert.ok(exact.back > 0.93 && exact.back < 0.97, `exact return ${exact.back}`);
    assert.ok(exact.won > 0.3 && exact.won < 0.4, `wins ${exact.won}`);
    const sim = simulate(400_000, 7, (rng) => playScratch(BET, rng));
    near(sim.back, exact.back, 0.02, 'played 400,000 cards');
    near(sim.won, exact.won, 0.005, 'winning cards');
    const best = playScratch(BET, () => 0.47);   // nine diamonds
    assert.equal(best.payout, BET * 30 * 7);
});

test('slots: gives back a little less than it takes; a pair still wins', () => {
    const n = SLOT_REELS.length;
    const exact = 3 * (1 / n) * ((n - 1) / n) * SLOT_PAIR + SLOT_REELS.reduce((s, x) => s + SLOT_TRIPLE[x], 0) / n ** 3;
    assert.ok(exact > 0.94 && exact < 0.99, `exact return ${exact}`);
    const sim = simulate(400_000, 11, (rng) => playSlots(BET, rng));
    near(sim.back, exact, 0.01, 'played 400,000 spins');
    assert.ok(sim.won > 0.4, 'four spins in ten still win');
    assert.equal(playSlots(10, () => 0).payout, 30);
});

test('chaos: a little under 100% as well, even before the cat that takes the wallet', () => {
    const total = CHAOS_OUTCOMES.reduce((s, o) => s + o.weight, 0);
    const exact = CHAOS_OUTCOMES.reduce((s, o) => s + o.weight * o.multiplier, 0) / total;
    assert.ok(exact > 0.9 && exact < 0.99, `exact return ${exact}`);
    near(simulate(300_000, 3, (rng) => rollChaos(BET, rng)).back, exact, 0.01, 'played 300,000 times');
});

test('the other games never give back more than they take', () => {
    assert.ok(simulate(200_000, 5, (rng) => playCoinflip(BET, 'heads', rng)).back < 1.01);
    assert.ok(simulate(200_000, 5, (rng) => playRps(BET, 'rock', rng)).back < 1.01);
    for (const wager of ['red', 'even', 'green', '17']) assert.ok(simulate(200_000, 5, (rng) => spinRoulette(BET, wager, rng)).back < 1.03, wager);
    // Blackjack, hitting below 17 as the dealer does, and pig, rolling until 20: careful play, still not a money machine.
    const hand = (rng) => { let s = startBlackjack(BET, rng); while (!s.done && handValue(s.player) < 17) s = blackjackHit(s); return s.done ? s : blackjackStand(s); };
    assert.ok(simulate(100_000, 9, hand).back < 1);
    const pig = (rng) => { let pot = 0; for (;;) { const r = pigRoll(pot, rng); if (r.busted) return { payout: 0 }; pot = r.pot; if (pot >= 20) return { payout: pigPayout(BET, pot) }; } };
    assert.ok(simulate(100_000, 9, pig).back < 1);
});

test('fishing pays what it says, once', async () => {
    const G = '100000000000000001', ANN = '100000000000000010';
    const db = miniSql({
        catbot_wallets: { unique: [['guild_id', 'user_id']], defaults: { coins: 100, lifetime: 0 } },
        catbot_game_stats: { unique: [['guild_id', 'user_id', 'game']], defaults: { plays: 0, wins: 0, net: 0 } },
        catbot_game_profile: { unique: [['guild_id', 'user_id']], defaults: { best_fish: null, last_fish_at: 0, fish_caught: 0 } },
    });
    db.on(/catbot_(quests|season)/, () => []);
    pool.execute = db.execute;
    const { runFish } = await import('../core/catbot/game-runner.js');
    let said = null;
    await runFish({ guildId: G, user: { id: ANN }, reply: async (m) => { said = m.embeds[0].data; } });
    const worth = Number(said.description.match(/worth \*\*([\d,]+)\*\*/)[1].replace(/,/g, ''));
    assert.equal(db.rows('catbot_wallets')[0].coins, 100 + worth);
    assert.match(said.footer.text, new RegExp(`Balance: ${(100 + worth).toLocaleString()} `));
});
