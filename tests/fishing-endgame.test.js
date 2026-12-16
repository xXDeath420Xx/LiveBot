// /fish endgame (2026-12): rebalance (H-856, H-857), prestige, titles, aquarium, tournament fees.
// Pure parts only — core/fishing-data.js and the pure exports of core/fishing-manager.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RARITIES, RARITY_ORDER, RODS, BAITS, LOCATIONS, PETS, AUTOFISHER, AQUARIUM, TITLES, FISH_INDEX,
  rarityWeights, fishValue, convertLegacyCoins, aquariumSlots, aquariumBonus, PRESTIGE_REQUIRES,
} from '../core/fishing-data.js';
import {
  tournamentPayouts, prestigeStatus, sellMultiplier, prestigeCoinMult, prestigeLuckMult,
} from '../core/fishing-manager.js';
import * as m541 from '../migrations/541_fishing_endgame.js';

const odds = (luck, shift, tiers) => {
  const w = rarityWeights(luck, shift, new Set(tiers));
  const t = w.reduce((s, [, x]) => s + x, 0);
  return Object.fromEntries(w.map(([k, x]) => [k, x / t]));
};
const STD = ['common', 'uncommon', 'rare', 'epic', 'legendary', 'mythical'];
const player = (over = {}) => ({
  userId: 'u1', coins: 0, prestige: 0, pet: null, aquariumLevel: 0,
  ownedRods: ['wooden'], ownedLocations: ['pond'], ...over,
});

test('rarity: a new player at the pond has the same odds as before (luck 1, shift 1)', () => {
  const o = odds(1, 1, STD);
  assert.ok(Math.abs(o.common - 0.6198) < 0.001, `common ${o.common}`);
  assert.ok(Math.abs(o.mythical - 0.0009) < 0.0002, `mythical ${o.mythical}`);
  assert.ok(Math.abs(o.junk - 0.0434) < 0.001, `junk ${o.junk}`);
});

test('rarity: the best old gear in the Cosmic Sea no longer lands mostly Mythicals (H-856)', () => {
  // celestial 3.4 × magic 3.2 × dragon 1.45 × storm 1.3 × level cap 1.5, cosmos shift 1.6 — was 80% Mythical
  const o = odds(3.4 * 3.2 * 1.45 * 1.3 * 1.5, 1.6, STD);
  assert.ok(o.mythical < 0.05, `mythical ${o.mythical}`);
  assert.ok(o.legendary < 0.12, `legendary ${o.legendary}`);
  assert.ok(o.mythical > odds(1, 1, STD).mythical * 10, 'gear still matters a lot');
});

test('rarity: more luck never lowers a rarer tier; Primordial only rolls where a spot has one', () => {
  let prev = null;
  for (const L of [1, 2, 5, 10, 30, 100]) {
    const o = odds(L, 1.9, [...STD, 'primordial']);
    if (prev) for (const k of ['legendary', 'mythical', 'primordial']) assert.ok(o[k] >= prev[k], `${k} at ${L}`);
    prev = o;
  }
  assert.equal(odds(50, 1.6, STD).primordial, undefined);
  const withPrim = LOCATIONS.filter(l => l.fish.some(f => f.rarity === 'primordial')).map(l => l.id);
  assert.deepEqual(withPrim, ['atlantis', 'rift']);
});

test('value: a fish sells for its own weight, shinies ×18, junk at 0.2 (H-857)', () => {
  const gd = FISH_INDEX['cosmos:galaxydragon'];
  const small = fishValue(gd, 6000), mid = fishValue(gd, 27500), big = fishValue(gd, 49939);
  assert.ok(small < mid && mid < big, 'heavier is worth more');
  assert.equal(mid, Math.round(gd.base * RARITIES.mythical.valueMult)); // size factor 1 at the middle weight
  assert.equal(fishValue(gd, 27500, true), mid * 18);
  assert.equal(fishValue(FISH_INDEX['junk:boot'], 0), 1);
  assert.equal(fishValue(gd, NaN), mid, 'unknown weight prices at the middle');
});

test('value: a top fish is no longer worth more than the whole shop', () => {
  const shop = [...RODS, ...LOCATIONS, ...PETS].reduce((s, x) => s + x.price, 0);
  const maxFish = Math.max(...Object.values(FISH_INDEX).map(f => fishValue(f, f.maxW)));
  assert.ok(maxFish * 10 < shop, `best fish ${maxFish} vs shop ${shop}`);
});

test('legacy coins: first 2,000 kept, the rest ÷100, order kept', () => {
  assert.equal(convertLegacyCoins(0), 0);
  assert.equal(convertLegacyCoins(100), 100);
  assert.equal(convertLegacyCoins(2000), 2000);
  assert.equal(convertLegacyCoins(27278), 2252);
  assert.equal(convertLegacyCoins(1952099787), 19522977);
  assert.equal(convertLegacyCoins(-5), 0);
  const xs = [0, 1, 999, 2000, 2001, 2100, 50000, 1e9];
  for (let i = 1; i < xs.length; i++) assert.ok(convertLegacyCoins(xs[i]) >= convertLegacyCoins(xs[i - 1]));
});

test('migration 541 exports up/down and uses the same conversion rule', async () => {
  assert.equal(typeof m541.up, 'function');
  assert.equal(typeof m541.down, 'function');
  const src = await import('node:fs').then(fs => fs.readFileSync(new URL('../migrations/541_fishing_endgame.js', import.meta.url), 'utf8'));
  assert.match(src, /<= 2000, \$\{col\}, 2000 \+ FLOOR\(\(\$\{col\} - 2000\) \/ 100\)/);
});

test('shop ladders: prices rise, nothing is sold twice, slash choices fit (25)', () => {
  for (const [name, list] of [['rods', RODS], ['baits', BAITS], ['locations', LOCATIONS], ['pets', PETS], ['autofisher', AUTOFISHER], ['aquarium', AQUARIUM]]) {
    for (let i = 1; i < list.length; i++) assert.ok(list[i].price > list[i - 1].price, `${name}[${i}]`);
    assert.ok(list.length <= 25, name);
    const ids = list.map(x => x.id ?? x.level);
    assert.equal(new Set(ids).size, ids.length, `${name} ids unique`);
  }
  for (let i = 1; i < RODS.length; i++) assert.ok(RODS[i].luck > RODS[i - 1].luck && RODS[i].maxCatch >= RODS[i - 1].maxCatch);
  for (const loc of LOCATIONS) for (const tier of STD) assert.ok(loc.fish.some(f => f.rarity === tier), `${loc.id} has a ${tier}`);
  assert.ok(TITLES.length + 1 <= 25);
  assert.equal(new Set(TITLES.map(t => t.id)).size, TITLES.length);
  for (const t of TITLES) assert.ok(Boolean(t.price) !== Boolean(t.earn), `${t.id} is bought or earned, not both`);
  assert.deepEqual(RARITY_ORDER.slice(-2), ['mythical', 'primordial']);
});

test('aquarium: 12 slots +2 per level, +3% sell per level', () => {
  assert.equal(aquariumSlots(0), 12);
  assert.equal(aquariumSlots(10), 32);
  assert.equal(aquariumBonus(0), 0);
  assert.equal(aquariumBonus(4), 0.12);
  assert.equal(aquariumBonus(99), 0.30);
});

test('prestige: needs the top rod and the top spot; bonuses add up', () => {
  const st0 = prestigeStatus(player());
  assert.equal(st0.ready, false);
  const st = prestigeStatus(player({ ownedRods: ['wooden', PRESTIGE_REQUIRES.rod], ownedLocations: ['pond', PRESTIGE_REQUIRES.location], prestige: 2 }));
  assert.equal(st.ready, true);
  assert.equal(st.nextRank, 3);
  assert.equal(prestigeCoinMult(0), 1);
  assert.ok(Math.abs(prestigeCoinMult(3) - 1.45) < 1e-9);
  assert.ok(Math.abs(prestigeLuckMult(2) - 1.10) < 1e-9);
  // pet +25%, aquarium Lv2 +6%, prestige 2 +30% → ×1.61 (added, not compounded)
  assert.ok(Math.abs(sellMultiplier(player({ pet: 'dragon', aquariumLevel: 2, prestige: 2 })) - 1.61) < 1e-9);
  assert.equal(sellMultiplier(player()), 1);
});

test('tournament payouts: 60/25/15 of prize + 90% of fees, only scorers, remainder to first', () => {
  const s = (id, score) => ({ userId: id, score });
  assert.deepEqual(tournamentPayouts(1000, 0, [s('a', 5), s('b', 4), s('c', 3), s('d', 2)]),
    [{ userId: 'a', amount: 600 }, { userId: 'b', amount: 250 }, { userId: 'c', amount: 150 }]);
  // fees 1000 → 900 in the pot
  const two = tournamentPayouts(0, 1000, [s('a', 9), s('b', 1), s('c', 0)]);
  assert.equal(two.length, 2);
  assert.equal(two.reduce((t, p) => t + p.amount, 0), 900);
  assert.ok(two[0].amount > two[1].amount);
  assert.deepEqual(tournamentPayouts(0, 0, [s('a', 3)]), []);
  assert.deepEqual(tournamentPayouts(5000, 0, [s('a', 0)]), []);
  const odd = tournamentPayouts(7, 0, [s('a', 3), s('b', 2), s('c', 1)]);
  assert.equal(odd.reduce((t, p) => t + p.amount, 0), 7);
});
