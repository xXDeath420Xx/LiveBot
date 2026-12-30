// /fish shop purchases charge in the same write that hands the item over, and that write re-checks the balance,
// so two purchases at the same moment can never take a balance below zero. The DB pool is stubbed: no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { buyRod, buyBait, buyLocation, buyPet, buyAutofisher } from '../core/fishing-manager.js';

const row = {
  user_id: 'u1', coins: 20434806, lifetime_earned: 20599738, current_rod: 'celestial',
  owned_rods: '["wooden","celestial"]', current_bait: null, bait_uses: 0, current_location: 'pond',
  owned_locations: '["pond"]', owned_pets: '[]', autofisher_level: 4, autofisher_claimed_at: 0, prestige: 0,
};
let writes = [];
let writeHits = 1;
const fake = async (sql, params) => {
  if (/^\s*SELECT \* FROM fishing_players/i.test(sql)) return [[{ ...row }]];
  if (/^\s*UPDATE fishing_players/i.test(sql)) { writes.push({ sql, params }); return [{ affectedRows: writeHits }]; }
  return [[]];
};
pool.execute = fake;
pool.query = fake;
pool.getConnection = async () => ({ execute: fake, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} });

const buys = [
  ['rod', () => buyRod('u1', 'void'), 7000000],
  ['bait', () => buyBait('u1', 'stardust'), 300000],
  ['location', () => buyLocation('u1', 'cosmos'), 5000000],
  ['pet', () => buyPet('u1', 'dragon'), 1200000],
  ['autofisher', () => buyAutofisher('u1'), 1800000],
];

test('each purchase takes its price, and the write only lands while the balance still covers it', async () => {
  for (const [what, buy, price] of buys) {
    writes = []; writeHits = 1;
    const r = await buy();
    assert.equal(r.ok, true, what);
    assert.equal(writes.length, 1, what);
    assert.match(writes[0].sql, /coins = coins - \?/, what);
    assert.match(writes[0].sql, /coins( \+ \?)? >= \?/, what);
    assert.equal(writes[0].params[0], price, what);
    assert.equal(writes[0].params.at(-1), price, what);
    assert.equal(r.balance, row.coins - price, what);
  }
});

test('when another purchase spent the coins first, the item is not handed over', async () => {
  for (const [what, buy] of buys) {
    writes = []; writeHits = 0;   // the guarded UPDATE matched no row
    const r = await buy();
    assert.equal(r.ok, false, what);
    assert.match(r.reason, /Not enough fishcoins/, what);
  }
});
