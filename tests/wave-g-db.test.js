import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { makeTables, makeProfile } from './fixtures/stream-bot-tables.js';
import { viewersDdl, VIEWER_TABLES } from '../migrations/464_stream_bot_viewers.js';
import { communityDdl, COMMUNITY_TABLES } from '../migrations/475_stream_bot_community.js';
import { economyDdl, storeItemColumnsSql, ECONOMY_TABLES } from '../migrations/510_wave_g_economy.js';
import { createViewerStore } from '../core/stream-bot/viewers/store.js';
import { createCommunityStore } from '../core/stream-bot/community/store.js';
import { createEconomyStore } from '../core/stream-bot/economy/store.js';
import { economyExport } from '../core/stream-bot/economy/privacy.js';

/*
 * Wave G tables (migration 510) on a throwaway MariaDB with prefixed copies of the real DDL: held points never go below zero
 * and are given back once, a release after the account was linked lands on the person, resets keep the set share with a history
 * row, the inventory and season XP move across once when accounts are linked (no double counting), tier grants expire, store
 * items refill, deliveries wait, and deleting a viewer's records deletes their Wave G rows. Never production or staging data.
 */
let T; let store; let profile; let vs; let cs; let es;
const now = () => Date.now();

test.before(async () => {
    T = await makeTables(pool, 'g');
    for (const sql of viewersDdl(T.prefix)) await pool.query(sql);
    for (const sql of communityDdl(T.prefix)) await pool.query(sql);
    await pool.query(storeItemColumnsSql(T.prefix));
    for (const sql of economyDdl(T.prefix)) await pool.query(sql);
    store = T.store;
    profile = await makeProfile(store);
    vs = createViewerStore({ db: pool, prefix: T.prefix, now });
    cs = createCommunityStore({ db: pool, prefix: T.prefix, now });
    es = createEconomyStore({ db: pool, prefix: T.prefix, now });
});
test.after(async () => {
    for (const n of [...ECONOMY_TABLES].reverse()) await pool.query(`DROP TABLE IF EXISTS \`${T.prefix}${n}\``);
    for (const n of [...COMMUNITY_TABLES].reverse()) await pool.query(`DROP TABLE IF EXISTS \`${T.prefix}${n}\``);
    for (const n of [...VIEWER_TABLES].reverse()) await pool.query(`DROP TABLE IF EXISTS \`${T.prefix}${n}\``);
    await T.drop();
    await pool.end().catch(() => {});
});

async function viewer(platform, id, login, points) {
    const [{ row }] = await vs.seen(profile.id, platform, [{ id, login, name: login }]);
    if (points) await vs.changePoints(profile.id, row.id, points, { mode: 'set', history: false });
    return row;
}
const pointsOf = async (id) => (await vs.person(profile.id, id)).points;

test('holds: taken at once, never below zero, two bets cannot share points; commit keeps, release gives back once', async () => {
    assert.equal(await es.available(), true);
    const ann = await viewer('twitch', '1', 'ann', 500);
    const a = await es.hold(profile.id, ann.id, 300, { kind: 'pool', ref: 'pool:1' });
    assert.equal(a.ok, true);
    assert.equal(await pointsOf(ann.id), 200);
    const b = await es.hold(profile.id, ann.id, 300, { kind: 'race' });
    assert.deepEqual([b.ok, b.error, b.balance], [false, 'not_enough', 200], 'the same points cannot back a second bet');
    const c = await es.hold(profile.id, ann.id, 200, { kind: 'race' });
    assert.equal(c.ok, true);
    assert.equal(await pointsOf(ann.id), 0);
    assert.deepEqual(await es.heldTotal(profile.id), { count: 2, points: 500 });
    assert.equal(await es.commit(profile.id, c.holdId), true);
    assert.equal(await es.commit(profile.id, c.holdId), false, 'once');
    const r = await es.release(profile.id, a.holdId);
    assert.equal(r.ok, true);
    assert.equal((await es.release(profile.id, a.holdId)).ok, false, 'never twice');
    assert.equal(await pointsOf(ann.id), 300);
    const hist = await vs.history(profile.id, [ann.id], 10);
    assert.deepEqual(hist.map((h) => [h.kind, h.delta]).slice(0, 3), [['refund', 300], ['hold', -200], ['hold', -300]]);
    // A race for the last points: only one of two parallel holds can win.
    const bo = await viewer('kick', '2', 'bo', 100);
    const both = await Promise.all([es.hold(profile.id, bo.id, 100, { kind: 'pool' }), es.hold(profile.id, bo.id, 100, { kind: 'race' })]);
    assert.equal(both.filter((x) => x.ok).length, 1);
    assert.equal(await pointsOf(bo.id), 0);
    const yt = await viewer('youtube', 'UC9', 'yt', 0);
    assert.equal((await es.hold(profile.id, yt.id, 1, { kind: 'pool' })).error, 'youtube');
});

test('linking: a release after the account was linked lands on the person; inventory and season XP move across once', async () => {
    const tw = await viewer('twitch', '10', 'wren', 400);
    const kk = await viewer('kick', '11', 'wren', 300);
    const h = await es.hold(profile.id, kk.id, 100, { kind: 'pool' });
    await es.addItem(profile.id, kk.id, { name: 'Hat', qty: 2 });
    await es.addItem(profile.id, tw.id, { name: 'hat', qty: 1 });
    await es.addXp(profile.id, 'S1', new Map([[kk.id, 40], [tw.id, 10]]));
    const l = await vs.link(profile.id, tw.id, kk.id);
    assert.equal(l.ok, true);
    assert.equal(l.moved, 200);
    await es.mergeInventory(profile.id, kk.id, tw.id);
    await es.mergePass(profile.id, kk.id, tw.id);
    assert.equal(await pointsOf(tw.id), 600, '400 + 200, counted once');
    await es.release(profile.id, h.holdId);
    assert.equal(await pointsOf(kk.id), 700, 'the given-back 100 went to the person');
    assert.equal((await vs.get(profile.id, kk.id)).points, 0, 'not onto the linked record');
    assert.deepEqual((await es.inventory(profile.id, tw.id)).map((i) => [i.name, i.qty]), [['hat', 3]], 'same item name merged once');
    assert.deepEqual(await es.inventory(profile.id, kk.id), []);
    assert.equal((await es.passOf(profile.id, tw.id, 'S1')).xp, 50);
    assert.equal((await es.passOf(profile.id, kk.id, 'S1')).xp, 0);
    await es.mergeInventory(profile.id, kk.id, tw.id);
    assert.deepEqual((await es.inventory(profile.id, tw.id)).map((i) => i.qty), [3], 'merging again adds nothing');
});

test('inventory: take only what is there; tier grants expire; season XP and tiers', async () => {
    const v = await viewer('twitch', '20', 'cy', 0);
    await es.addItem(profile.id, v.id, { itemId: null, name: 'Potion', qty: 1 });
    assert.equal((await es.takeItem(profile.id, v.id, 'potion', 2)), null);
    assert.equal((await es.takeItem(profile.id, v.id, 'POTION', 1)).name, 'Potion');
    assert.deepEqual(await es.inventory(profile.id, v.id), []);
    await es.grantTier(profile.id, v.id, 'gold', { days: 1, by: 'test' });
    await es.grantTier(profile.id, v.id, 'old', { days: 1, by: 'test' });
    await pool.query(`UPDATE \`${T.prefix}tier_grants\` SET expires_at = NOW() - INTERVAL 1 DAY WHERE tier_key = 'old'`);
    assert.deepEqual((await es.activeGrants(profile.id, [v.id])).get(v.id), ['gold']);
    const list = await es.listGrants(profile.id);
    assert.ok(list.find((g) => g.tier === 'old').expired);
    const [c] = await es.addXp(profile.id, 'S2', new Map([[v.id, 25]]));
    assert.deepEqual([c.before, c.after], [0, 25]);
    await es.setPassTier(profile.id, v.id, 'S2', 1, 'Early bird');
    assert.deepEqual(await es.passOf(profile.id, v.id, 'S2'), { xp: 25, tier: 1, badge: 'Early bird' });
    assert.equal((await es.passTop(profile.id, 'S2', 5))[0].xp, 25);
});

test('store items: delivery and refill options; refills run once per period; deliveries wait and can be refunded', async () => {
    const [ins] = await pool.query(`INSERT INTO \`${T.prefix}store_items\` (profile_id, name, cost, stock) VALUES (?, 'Game key', 5000, 0)`, [profile.id]);
    const id = Number(ins.insertId);
    assert.equal(await es.setItemOptions(profile.id, id, { delivery: 'manual', restockTo: 3, restockHours: 24 }), true);
    const [opt] = (await es.itemOptions(profile.id)).filter((i) => i.id === id);
    assert.deepEqual([opt.delivery, opt.restockTo, opt.restockHours], ['manual', 3, 24]);
    assert.equal((await cs.getItem(profile.id, id)).delivery, 'manual', 'the loyalty store sees it');
    assert.equal(await es.restockDue(), 1);
    assert.equal((await cs.getItem(profile.id, id)).stock, 3);
    assert.equal(await es.restockDue(), 0, 'not again until the period passed');
    const rid = await cs.addRedemption(profile.id, { itemId: id, itemName: 'Game key', platform: 'twitch', platformUserId: '1', viewerId: null, viewerName: 'ann', cost: 5000, status: 'pending' });
    assert.deepEqual((await es.pendingDeliveries(profile.id)).map((d) => d.id), [rid]);
    assert.equal(await cs.markRefunded(profile.id, rid, 'test'), true, 'a waiting delivery can be refunded');
    const rid2 = await cs.addRedemption(profile.id, { itemId: id, itemName: 'Game key', platform: 'twitch', platformUserId: '1', viewerId: null, viewerName: 'ann', cost: 5000, status: 'pending' });
    assert.equal(await es.markDelivered(profile.id, rid2, 'you'), true);
    assert.equal(await es.markDelivered(profile.id, rid2, 'you'), false);
    assert.deepEqual(await es.pendingDeliveries(profile.id), []);
});

test('reset: everyone keeps the set share, linked records untouched, a history row each; the privacy export and the cascade', async () => {
    const d = await viewer('twitch', '30', 'dee', 1000);
    const n = await es.resetPoints(profile.id, 10, { actor: 'test' });
    assert.ok(n >= 1);
    assert.equal(await pointsOf(d.id), 100);
    const h = await vs.history(profile.id, [d.id], 1);
    assert.deepEqual([h[0].kind, h[0].delta, h[0].balance], ['reset', -900, 100]);
    await es.addItem(profile.id, d.id, { name: 'Hat', qty: 1 });
    await es.hold(profile.id, d.id, 50, { kind: 'pool' });
    const ex = await economyExport(pool, { accounts: [{ platform: 'twitch', id: '30' }], prefix: T.prefix });
    assert.equal(ex.tables[`${T.prefix}inventory_yours`].length, 1);
    assert.equal(ex.tables[`${T.prefix}point_holds_yours`].length, 1);
    await vs.deleteAccounts([{ platform: 'twitch', id: '30' }]);
    const [[c]] = await pool.query(`SELECT (SELECT COUNT(*) FROM \`${T.prefix}inventory\` WHERE viewer_id = ?) AS i, (SELECT COUNT(*) FROM \`${T.prefix}point_holds\` WHERE viewer_id = ?) AS h`, [d.id, d.id]);
    assert.deepEqual([Number(c.i), Number(c.h)], [0, 0], 'deleting the viewer deletes their Wave G rows');
});
