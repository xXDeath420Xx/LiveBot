// Fishing when two presses arrive in the same moment (or in two servers, a player is the same everywhere): one catch per cooldown, fish and
// coins are sold, claimed and given away once, and nothing bought is lost.
import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { miniSql } from './fixtures/mini-mysql.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });
const fishing = await import('../core/fishing-manager.js');

const [ANN, BEN] = ['300000000000000011', '300000000000000012'];
const TODAY = new Date().toISOString().slice(0, 10);
const player = (user_id, over = {}) => ({
    user_id, coins: 0, lifetime_earned: 0, total_catches: 0, current_rod: 'wooden', owned_rods: '["wooden"]', current_bait: null, bait_uses: 0, current_location: 'pond', owned_locations: '["pond"]',
    biggest_key: null, biggest_weight: 0, daily_streak: 0, last_daily: null, quest_json: JSON.stringify({ type: 'none', target: 1, progress: 0, reward: 0, claimed: true }), quest_date: TODAY, last_cast_at: 0, xp: 0,
    level: 1, locked_keys: null, current_pet: null, owned_pets: '[]', autofisher_level: 0, autofisher_claimed_at: 0, shiny_caught: 0, prestige: 0, owned_titles: null, current_title: null, aquarium_level: 0, ...over,
});
const fish = (user_id, fish_key, quantity, value_total) => ({ user_id, fish_key, quantity, biggest_weight: 1, value_total });
function lake(players, bucket = []) {
    const db = miniSql({
        fishing_players: { unique: [['user_id']], rows: players }, fishing_inventory: { unique: [['user_id', 'fish_key']], rows: bucket },
        fishing_records: { unique: [['user_id', 'fish_key']], defaults: { times_caught: 0, best_weight: 0 }, rows: [] },
    });
    pool.execute = pool.query = db.execute;
    pool.getConnection = db.getConnection;
    return {
        of: (id) => db.rows('fishing_players').find((p) => p.user_id === id),
        bucket: (id) => db.rows('fishing_inventory').filter((f) => f.user_id === id).reduce((n, f) => n + f.quantity, 0),
    };
}
const both = (work) => Promise.all([work(), work()]);

test('one cast per cooldown', async () => {
    const l = lake([player(ANN)]);
    const casts = await both(() => fishing.cast(ANN));
    assert.deepEqual(casts.map((c) => !!c.cooldown).sort(), [false, true]);
    const [caught] = casts.filter((c) => !c.cooldown);
    assert.equal(l.bucket(ANN), caught.caught.filter((c) => c.rarity !== 'junk').length);
});

test('fish are sold once, and the quest they fill is paid once', async () => {
    const quest = JSON.stringify({ type: 'sell', target: 1, progress: 0, reward: 500, claimed: false });
    const l = lake([player(ANN, { quest_json: quest })], [fish(ANN, 'pond:minnow', 3, 90), fish(ANN, 'pond:carp', 1, 10)]);
    await both(() => fishing.sell(ANN, 'all'));
    assert.deepEqual([l.of(ANN).coins, l.bucket(ANN)], [600, 0]);

    const two = lake([player(ANN, { quest_json: quest })], [fish(ANN, 'pond:minnow', 1, 90), fish(ANN, 'pond:carp', 1, 10)]);
    await Promise.all([fishing.sell(ANN, 'pond:minnow'), fishing.sell(ANN, 'pond:carp')]);
    assert.equal(two.of(ANN).coins, 600);
});

test('the daily and the auto-fisher are claimed once', async () => {
    const l = lake([player(ANN, { autofisher_level: 1, autofisher_claimed_at: Date.now() - 2 * 3600000 })]);
    const [daily] = (await both(() => fishing.claimDaily(ANN))).filter((r) => r.ok);
    assert.equal(l.of(ANN).coins, daily.reward);
    const collected = (await both(() => fishing.collectAutofisher(ANN))).filter((r) => r.ok);
    assert.equal(collected.length, 1);
    assert.equal(l.of(ANN).coins, daily.reward + collected[0].coins);
});

test('coins and fish are given away once, and two people can give each other something at the same time', async () => {
    let l = lake([player(ANN, { coins: 100 }), player(BEN)], [fish(ANN, 'pond:minnow', 5, 50)]);
    const gifts = await both(() => fishing.giftCoins(ANN, BEN, 100));
    assert.deepEqual([gifts.filter((g) => g.ok).length, l.of(ANN).coins, l.of(BEN).coins], [1, 0, 100]);
    const name = (await fishing.getInventory(ANN))[0].name;
    const fishes = await both(() => fishing.giftFish(ANN, BEN, name, 5));
    assert.deepEqual([fishes.filter((g) => g.ok).length, l.bucket(ANN), l.bucket(BEN)], [1, 0, 5]);

    l = lake([player(ANN, { coins: 100 }), player(BEN, { coins: 100 })]);
    const crossed = await Promise.all([fishing.giftCoins(ANN, BEN, 30), fishing.giftCoins(BEN, ANN, 50)]);
    assert.deepEqual([crossed.map((g) => g.ok), l.of(ANN).coins, l.of(BEN).coins], [[true, true], 120, 80]);
});

test('two different things bought in the same moment are both kept and both paid; the same thing is paid once', async () => {
    const [first, second] = fishing.RODS.filter((r) => r.price > 0);
    const l = lake([player(ANN, { coins: 10 * (first.price + second.price) })]);
    const before = l.of(ANN).coins;
    await Promise.all([fishing.buyRod(ANN, first.id), fishing.buyRod(ANN, second.id)]);
    assert.deepEqual(JSON.parse(l.of(ANN).owned_rods).sort(), ['wooden', first.id, second.id].sort());
    assert.equal(l.of(ANN).coins, before - first.price - second.price);
    const bait = fishing.BAITS[0];
    await both(() => fishing.buyBait(ANN, bait.id));
    assert.deepEqual([l.of(ANN).bait_uses, l.of(ANN).coins], [2 * bait.uses, before - first.price - second.price - 2 * bait.price]);
});

test('a bait lasts as many casts as it says', async () => {
    const bait = fishing.BAITS[0];
    const l = lake([player(ANN, { current_bait: bait.id, bait_uses: 2 })]);
    const used = [];
    for (let i = 0; i < 3; i++) {
        await pool.execute('UPDATE fishing_players SET last_cast_at = 0 WHERE user_id = ?', [ANN]);
        used.push((await fishing.cast(ANN)).bait?.id ?? null);
    }
    assert.deepEqual(used, [bait.id, bait.id, null]);
    assert.deepEqual([l.of(ANN).bait_uses, l.of(ANN).current_bait], [0, null]);
});
