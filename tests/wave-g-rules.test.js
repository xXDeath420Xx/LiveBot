import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    seeded, rouletteBet, spinRoulette, rouletteColour, rouletteNet, castLine, fishExpectedReturn, FISH_TIERS, cutWire, BOMB_WIRES, stealOutcome,
    lockboxCode, lockboxHits, potatoOutcome, parimutuel, runRace, lastStanding, scrambleWord, maskWord, hangmanGuess, normAnswer, tierFor,
    passTierIndex, passTiersCrossed, resetDue,
} from '../core/stream-bot/economy/rules.js';
import { economyOf, cleanEconomy, stateOf, parseWords, parseQuestions, GAME_KEYS, GAME_SPECS } from '../core/stream-bot/economy/settings.js';

/*
 * Wave G (competitor-gap-analysis.md items 14, 41, 56): every points game's rules and odds with a seeded rng, loyalty tiers, the
 * season pass and reset timing, and the settings cleaning (everything off by default). Pure: no database, no chat.
 */
const N = 20_000;

test('seeded rng: the same seed gives the same numbers, always 0 <= x < 1', () => {
    const a = seeded(42); const b = seeded(42);
    const xs = Array.from({ length: 1000 }, () => a());
    assert.deepEqual(xs.slice(0, 5), Array.from({ length: 5 }, () => b()));
    assert.ok(xs.every((x) => x >= 0 && x < 1));
});

test('roulette: what a viewer can bet on, the wheel, the payouts, and a house edge of one pocket in 37', () => {
    assert.deepEqual(rouletteBet('Red'), { kind: 'red', number: null });
    assert.deepEqual(rouletteBet('0'), { kind: 'green', number: 0 });
    assert.deepEqual(rouletteBet('17'), { kind: 'number', number: 17 });
    assert.equal(rouletteBet('37'), null);
    assert.equal(rouletteBet('purple'), null);
    assert.equal(rouletteColour(0), 'green'); assert.equal(rouletteColour(1), 'red'); assert.equal(rouletteColour(2), 'black');
    assert.equal(rouletteNet(100, rouletteBet('red'), 1), 100);
    assert.equal(rouletteNet(100, rouletteBet('red'), 2), -100);
    assert.equal(rouletteNet(100, rouletteBet('even'), 0), -100, 'zero loses even-money bets');
    assert.equal(rouletteNet(100, rouletteBet('17'), 17), 3500);
    assert.equal(rouletteNet(100, rouletteBet('green'), 0), 3500);
    assert.equal(rouletteNet(100, rouletteBet('high'), 19), 100);
    const rng = seeded(7);
    const seen = new Set();
    let red = 0; let net = 0;
    for (let i = 0; i < N; i++) { const n = spinRoulette(rng); seen.add(n); if (rouletteColour(n) === 'red') red++; net += rouletteNet(10, { kind: 'red' }, n); }
    assert.equal(seen.size, 37, 'every pocket comes up');
    assert.ok(Math.abs(red / N - 18 / 37) < 0.015, `red about 48.6% (${red / N})`);
    assert.ok(net / (N * 10) < 0.01 && net / (N * 10) > -0.07, `about -2.7% per bet (${net / (N * 10)})`);
});

test('fishing: the four outcomes come up at their chances; about 94 of 100 bait points come back on average', () => {
    assert.ok(Math.abs(fishExpectedReturn() - 0.94) < 0.01);
    assert.equal(FISH_TIERS.reduce((s, t) => s + t.chance, 0), 100);
    const rng = seeded(3);
    const count = {}; let back = 0;
    for (let i = 0; i < N; i++) { const c = castLine(100, rng); count[c.tier] = (count[c.tier] || 0) + 1; back += c.back; assert.equal(c.net, c.back - 100); assert.ok(typeof c.name === 'string' && c.name); }
    assert.ok(Math.abs(count.nothing / N - 0.5) < 0.02);
    assert.ok(Math.abs(count.legendary / N - 0.03) < 0.006);
    assert.ok(Math.abs(back / (N * 100) - 0.94) < 0.04, `return ${back / (N * 100)}`);
});

test('bomb: one wire in three; the payout setting decides the edge', () => {
    const rng = seeded(11);
    let wins = 0; let net = 0;
    for (let i = 0; i < N; i++) { const o = cutWire(100, 'blue', 1.9, rng); if (o.won) { wins++; assert.equal(o.net, 190); } else assert.equal(o.net, -100); assert.ok(BOMB_WIRES.includes(o.safe)); net += o.net; }
    assert.ok(Math.abs(wins / N - 1 / 3) < 0.015);
    assert.ok(net < 0, 'a 1.9x payout keeps a small house edge');
    assert.equal(cutWire(100, 'pink', 1.9, seeded(1)).won, false);
});

test('steal: works at the set chance', () => {
    const rng = seeded(5);
    let ok = 0;
    for (let i = 0; i < N; i++) if (stealOutcome(35, rng)) ok++;
    assert.ok(Math.abs(ok / N - 0.35) < 0.015);
    assert.equal(stealOutcome(0, seeded(1)), false);
});

test('lock box: codes of the set length; hits count right digits in place', () => {
    const c = lockboxCode(3, seeded(9));
    assert.match(c, /^\d{3}$/);
    assert.equal(lockboxHits('123', '123'), 3);
    assert.equal(lockboxHits('123', '321'), 1);
    assert.equal(lockboxHits('123', '12'), null, 'wrong length');
    assert.equal(lockboxHits('123', 'abc'), null);
});

test('hot potato: one player is burned and the rest share their stake; nothing is created or lost', () => {
    const players = [{ key: 'a', stake: 100 }, { key: 'b', stake: 100 }, { key: 'c', stake: 100 }];
    const rng = seeded(2);
    const burned = {};
    for (let i = 0; i < 3000; i++) {
        const o = potatoOutcome(players, rng);
        burned[o.burned] = (burned[o.burned] || 0) + 1;
        assert.equal([...o.payouts.values()].reduce((s, v) => s + v, 0), 300, 'the pot is paid out exactly');
        assert.equal(o.payouts.get(o.burned), 0);
    }
    for (const k of ['a', 'b', 'c']) assert.ok(Math.abs(burned[k] / 3000 - 1 / 3) < 0.04);
    assert.equal(potatoOutcome([{ key: 'a', stake: 1 }], rng), null, 'needs two players');
});

test('pool betting (pari-mutuel): winners share everything in proportion; nobody on the winner means refunds', () => {
    const bets = [{ key: 'a', option: 0, amount: 100 }, { key: 'b', option: 0, amount: 300 }, { key: 'c', option: 1, amount: 600 }];
    const p = parimutuel(bets, 0);
    assert.equal(p.get('a'), 250);
    assert.equal(p.get('b'), 750);
    assert.equal(p.get('c'), 0);
    assert.equal([...p.values()].reduce((s, v) => s + v, 0), 1000);
    const odd = parimutuel([{ key: 'a', option: 0, amount: 1 }, { key: 'b', option: 0, amount: 1 }, { key: 'c', option: 1, amount: 1 }], 0);
    assert.equal([...odd.values()].reduce((s, v) => s + v, 0), 3, 'rounding leftovers are paid too');
    assert.equal(parimutuel(bets, 2), null);
});

test('race: every runner has the same chance; last standing picks one winner fairly', () => {
    const rng = seeded(13);
    const wins = [0, 0, 0, 0];
    for (let i = 0; i < 8000; i++) { const r = runRace(4, rng); wins[r.winner]++; assert.equal(r.order[0], r.winner); assert.equal(new Set(r.order).size, 4); }
    for (const w of wins) assert.ok(Math.abs(w / 8000 - 0.25) < 0.03, `runner share ${w / 8000}`);
    const won = {};
    for (let i = 0; i < 4000; i++) { const o = lastStanding(['a', 'b', 'c', 'd', 'e'], rng); won[o.winner] = (won[o.winner] || 0) + 1; assert.equal(o.rounds.flat().length, 4); }
    for (const k of ['a', 'b', 'c', 'd', 'e']) assert.ok(Math.abs(won[k] / 4000 - 0.2) < 0.03);
    assert.equal(lastStanding(['a'], rng), null);
});

test('word games: scramble never returns the word, masks, hangman letters and whole words, answers normalised', () => {
    const rng = seeded(4);
    for (const w of ['lantern', 'compass', 'ab']) { const s = scrambleWord(w, rng); assert.notEqual(s, w); assert.deepEqual([...s].sort(), [...w].sort()); }
    assert.equal(scrambleWord('aaa', rng), 'aaa');
    assert.equal(maskWord('kettle', new Set(['e', 't'])), '_ e t t _ e');
    let st = { word: 'kettle', guessed: new Set(), wrong: [], lives: 2 };
    let g = hangmanGuess(st, 'e'); assert.equal(g.kind, 'hit'); st = g.state;
    assert.equal(hangmanGuess(st, 'e').kind, 'repeat');
    g = hangmanGuess(st, 'z'); assert.equal(g.kind, 'miss'); st = g.state;
    assert.equal(hangmanGuess(st, 'q').kind, 'lost');
    assert.equal(hangmanGuess({ word: 'kettle', guessed: new Set(), wrong: [], lives: 5 }, 'kettle').kind, 'solved');
    assert.equal(hangmanGuess({ word: 'kettle', guessed: new Set(), wrong: [], lives: 5 }, '!!').kind, 'bad');
    assert.equal(normAnswer('  The Pacific!! '), 'the pacific');
});

test('loyalty tiers: by watch hours, points or a grant; the highest multiplier wins', () => {
    const tiers = [
        { key: 'regular', name: 'Regular', basis: 'watch', min: 10, multiplier: 1.2 },
        { key: 'rich', name: 'Rich', basis: 'points', min: 50_000, multiplier: 1.5 },
        { key: 'gold', name: 'Gold', basis: 'grant', min: 0, multiplier: 2 },
    ];
    assert.equal(tierFor(tiers, { watchMinutes: 9 * 60 }), null);
    assert.equal(tierFor(tiers, { watchMinutes: 10 * 60 }).key, 'regular');
    assert.equal(tierFor(tiers, { watchMinutes: 10 * 60, points: 60_000 }).key, 'rich');
    assert.equal(tierFor(tiers, { watchMinutes: 0, points: 0, grants: ['gold'] }).key, 'gold');
    assert.equal(tierFor([], { watchMinutes: 1e9 }), null);
});

test('season pass: tiers reached and crossed', () => {
    const tiers = [{ name: 'Bronze', xp: 100 }, { name: 'Silver', xp: 300 }, { name: 'Gold', xp: 600 }];
    assert.equal(passTierIndex(tiers, 99), -1);
    assert.equal(passTierIndex(tiers, 300), 1);
    assert.deepEqual(passTiersCrossed(tiers, 50, 650).map((t) => t.name), ['Bronze', 'Silver', 'Gold']);
    assert.deepEqual(passTiersCrossed(tiers, 300, 301), []);
});

test('scheduled resets: monthly once per calendar month (never on the first check), at a season end once', () => {
    const nov = Date.UTC(2026, 10, 23); const dec = Date.UTC(2026, 11, 1, 0, 5);
    assert.equal(resetDue({ mode: 'off' }, { lastResetAt: nov }, dec), false);
    assert.equal(resetDue({ mode: 'monthly' }, { lastResetAt: null }, dec), false, 'the first check only starts the clock');
    assert.equal(resetDue({ mode: 'monthly' }, { lastResetAt: nov }, dec), true);
    assert.equal(resetDue({ mode: 'monthly' }, { lastResetAt: dec }, dec + 3600_000), false);
    assert.equal(resetDue({ mode: 'season' }, { lastResetAt: null }, dec, dec - 1000), true);
    assert.equal(resetDue({ mode: 'season' }, { lastResetAt: dec }, dec + 10, dec - 1000), false, 'already reset after it ended');
    assert.equal(resetDue({ mode: 'season' }, { lastResetAt: null }, dec, dec + 1000), false, 'not ended yet');
});

test('settings: everything off by default, values clamped, bad saves explained, state kept apart', () => {
    const d = economyOf(null);
    for (const k of GAME_KEYS) assert.equal(d.games[k].enabled, false, `${k} off`);
    assert.equal(d.drops.enabled, false);
    assert.equal(d.pass.enabled, false);
    assert.equal(d.link.enabled, false);
    assert.equal(d.trade.enabled, false);
    assert.equal(d.reset.mode, 'off');
    assert.deepEqual(d.tiers, []);
    assert.ok(d.games.hangman.words.length && d.games.quiz.questions.length, 'word games come with words and questions');
    const c = economyOf({ games: { roulette: { enabled: true, min: 50, max: 10 }, bomb: { payout: 9 } }, drops: { minMinutes: 60, maxMinutes: 10 } });
    assert.equal(c.games.roulette.max, 50, 'max never below min');
    assert.equal(c.games.bomb.payout, 2, 'payout capped at 2x');
    assert.equal(c.drops.maxMinutes, 60);
    const bad = cleanEconomy({ games: { fish: { cost: 0 }, quiz: { questions: 'no separator here' } }, pass: { tiers: [{ name: '', xp: 0 }] } });
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e) => /Bait cost/.test(e)));
    assert.ok(bad.errors.some((e) => /Question \| answer/.test(e)));
    assert.ok(bad.errors.some((e) => /Pass tier 1/.test(e)));
    const ok = cleanEconomy({ tiers: [{ name: 'Gold', basis: 'grant', multiplier: 9 }], pass: { enabled: true, tiers: [{ name: 'One', xp: 10, reward: { kind: 'points', amount: 50 } }] } }, {});
    assert.equal(ok.ok, true);
    assert.equal(ok.value.tiers[0].multiplier, 5, 'multiplier capped at 5x');
    assert.deepEqual(ok.value.pass.tiers[0].reward, { kind: 'points', amount: 50 });
    assert.deepEqual(parseWords('Kettle\nab\nkettle, Marble'), ['kettle', 'marble']);
    assert.deepEqual(parseQuestions('Two plus two? | 4 | four\nno answer'), [{ q: 'Two plus two?', a: ['4', 'four'] }]);
    assert.deepEqual(stateOf(null).lockbox, { code: null, jackpot: 0, guesses: 0 });
    for (const k of GAME_KEYS) assert.ok(GAME_SPECS[k].word.startsWith('!') && GAME_SPECS[k].help);
});

test('no money anywhere: the economy code never mentions Bits as a price, payments or cash-out', async () => {
    const fs = await import('node:fs');
    for (const f of ['rules', 'settings', 'games', 'drops', 'inventory', 'loyalty', 'escrow', 'store', 'register', 'index']) {
        const src = fs.readFileSync(new URL(`../core/stream-bot/economy/${f}.js`, import.meta.url), 'utf8');
        assert.ok(!/stripe|paypal|checkout|purchase points|buy points|cash out|bits_used|\bcheer\b/i.test(src), `${f}.js has no purchase or Bits path`);
    }
});
