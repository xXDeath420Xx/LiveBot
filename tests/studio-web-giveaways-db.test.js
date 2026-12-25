import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pool from '../utils/db.js';
import { up as up129 } from '../migrations/129_kick_giveaways.js';
import { up as up501 } from '../migrations/501_giveaway_rules.js';
import { makeGiveaways } from '../services/certifried-bot/giveaway.js';
import { makeTables, makeProfile } from './fixtures/stream-bot-tables.js';
import { createOverlayStore } from '../core/stream-bot/overlays/store.js';
import { fakeEncryption } from './fixtures/stream-bot-tables.js';
import { cleanTipLinks } from '../core/stream-bot/tip-links.js';

/*
 * Studio Web part 2 (2026-11-22) against MariaDB (the CI DB job's database, after every migration):
 *   - migration 501 is idempotent and adds rules, tickets, is_sub, won_at
 *   - giveaways (services/certifried-bot/giveaway.js): entry with rules and tickets, no entry once closed (even from a cached
 *     lookup), a weighted draw that marks the winner, a redraw that picks someone new, skip-recent-winners, current and history
 *   - the overlay store's topActor (top donor / gifter all time) and the store's getProfileByTipKey (public tip page)
 * Rows use channel ids no real channel has, and are deleted afterwards.
 */
const CH = 990_000_000 + crypto.randomInt(1_000_000);
let T;

test.before(async () => {
    await up129(pool);
    await up501(pool);
    await up501(pool);   // idempotent
    T = await makeTables(pool, 'g');
});
test.after(async () => {
    await pool.execute('DELETE e FROM tokes_giveaway_entries e JOIN tokes_giveaways g ON g.id = e.giveaway_id WHERE g.channel_id IN (?, ?)', [CH, CH + 1]);
    await pool.execute('DELETE FROM tokes_giveaways WHERE channel_id IN (?, ?)', [CH, CH + 1]);
    await T.drop();
    await pool.end();
});

test('migration 501: the new columns', async () => {
    const [cols] = await pool.execute(`SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME IN ('tokes_giveaways', 'tokes_giveaway_entries') AND COLUMN_NAME IN ('rules', 'tickets', 'is_sub', 'won_at')`);
    assert.deepEqual(cols.map((r) => `${r.t}.${r.c}`).sort(), ['tokes_giveaway_entries.is_sub', 'tokes_giveaway_entries.tickets', 'tokes_giveaway_entries.won_at', 'tokes_giveaways.rules']);
});

test('giveaways: rules, tickets, closing, a weighted draw, redraws and history', async () => {
    let r = 0.99;
    const G = makeGiveaways({ pool, ttlMs: 60_000, rand: () => r });
    assert.equal(await G.tryEnter(CH, 'join', '1', 'Wren'), null, 'nothing open');
    const o = await G.open(CH, { title: 'A copy of Lantern Hollow', keyword: 'join', rules: { eligible: 'subscribers', subLuck: 3 } }, 'tester');
    assert.equal(o.ok, true);
    assert.deepEqual(await G.open(CH, { title: 'again', keyword: 'x', rules: {} }), { ok: false, error: 'already_running' });
    assert.equal(await G.tryEnter(CH, 'nope', '1', 'Wren', { sub: true }), null, 'another keyword');
    assert.equal(await G.tryEnter(CH, 'JOIN', '1', 'Wren', {}), 'not_eligible');
    assert.equal(await G.tryEnter(CH, 'join', '1', 'Wren', { sub: true }), 'entered');
    assert.equal(await G.tryEnter(CH, 'join', '1', 'Wren', { sub: true }), 'already');
    assert.equal(await G.tryEnter(CH, 'join', '2', 'Hazel', { vip: true }), 'entered');
    let cur = await G.current(CH);
    assert.equal(cur.entries, 2);
    assert.equal(cur.tickets, 4, 'the subscriber has 3');
    assert.equal(cur.subscribers, 1);
    assert.deepEqual(cur.rules, { eligible: 'subscribers', subLuck: 3, skipWinnersDays: 0, followersOnly: false, minFollowDays: 0,
        mode: 'keyword', activeMinutes: 10, dropInactive: false, numberMax: 100, claimSeconds: 0, vipLuck: 1, regularLuck: 1, regularHours: 10 }, 'Wave G modes at their defaults');
    // close: no more entries, even though the lookup is still cached for a minute
    assert.equal((await G.close(CH, o.id)).ok, true);
    const cached = makeGiveaways({ pool, ttlMs: 60_000 });
    assert.equal(cached.clear(CH), undefined);
    assert.equal(await G.tryEnter(CH, 'join', '3', 'Juniper', { sub: true }), null, 'the cache was cleared by close');
    // a second instance that cached the giveaway while it was open (another process) cannot add an entry after close
    const other = makeGiveaways({ pool, ttlMs: 60_000 });
    await pool.execute("UPDATE tokes_giveaways SET status = 'active' WHERE id = ?", [o.id]);
    await other.getActive(CH);
    await G.close(CH, o.id);
    assert.equal(await other.tryEnter(CH, 'join', '3', 'Juniper', { sub: true }), 'closed');
    // the draw: r = 0.99 lands on the last ticket, Hazel's single one (entries in id order: Wren x3, Hazel x1)
    const d1 = await G.draw(CH, o.id);
    assert.equal(d1.ok, true);
    assert.equal(d1.winner.name, 'Hazel');
    // the redraw is stamped after the last win even if the clock says otherwise (two draws in one millisecond used to tie)
    await pool.execute("UPDATE tokes_giveaway_entries SET won_at = NOW(3) + INTERVAL 2 SECOND WHERE giveaway_id = ? AND username = 'Hazel'", [o.id]);
    r = 0.99;
    const d2 = await G.draw(CH, o.id);
    assert.equal(d2.winner.name, 'Wren', 'a redraw skips the winner');
    assert.deepEqual(await G.draw(CH, o.id), { ok: false, error: 'everyone_won' });
    cur = await G.current(CH);
    assert.equal(cur.status, 'drawn');
    assert.deepEqual(cur.winners.map((w) => w.name), ['Hazel', 'Wren']);
    assert.ok(cur.entrants.every((e) => e.won));
    // skip recent winners: Hazel won minutes ago
    const o2 = await G.open(CH, { title: 'Second', keyword: 'enter', rules: { skipWinnersDays: 7 } });
    assert.equal(await G.tryEnter(CH, 'enter', '2', 'Hazel', {}), 'recent_winner');
    assert.equal(await G.tryEnter(CH, 'enter', '4', 'Fennel', {}), 'entered');
    assert.deepEqual(await G.draw(CH + 1, o2.id), { ok: false, error: 'not_found' }, 'another channel cannot draw it');
    const h = await G.history(CH);
    assert.deepEqual(h.map((g) => g.title), ['Second', 'A copy of Lantern Hollow']);
    assert.deepEqual(h[1].winners, ['Hazel', 'Wren']);
    assert.equal(h[1].entries, 2);
    // an old-style giveaway (no rules) still lets everyone in with one ticket
    await G.close(CH, o2.id);
    const [ins] = await pool.execute("INSERT INTO tokes_giveaways (channel_id, title, keyword) VALUES (?, 'Old', 'old')", [CH + 1]);
    assert.equal(await G.tryEnter(CH + 1, 'old', '9', 'Pip', {}), 'entered');
    assert.equal((await G.detail(CH + 1, ins.insertId)).tickets, 1);
});

test('store: top donor all time, and the public tip page key', async () => {
    const profile = await makeProfile(T.store);
    const ostore = createOverlayStore({ db: pool, prefix: T.prefix, encryption: fakeEncryption });
    const at = new Date('2026-11-21T12:00:00Z');
    const add = (o) => T.store.insertEvent(profile.id, { platform: 'streamelements', type: 'tip', channelId: null, user: { id: null, login: null, name: o.name, roles: [] },
        amount: o.amount, currency: o.currency || 'USD', message: null, metadata: {}, raw: null, dedupeKey: null, occurredAt: at, test: o.test || false });
    await add({ name: 'Hazel', amount: 5 });
    await add({ name: 'Hazel', amount: 7 });
    await add({ name: 'Wren', amount: 10 });
    await add({ name: 'Wren', amount: 500, test: true });
    assert.deepEqual(await ostore.topActor(profile.id, ['tip']), { name: 'Hazel', amount: 12, currency: 'USD' });
    assert.equal(await ostore.topActor(profile.id, ['tip'], new Date('2026-11-22T00:00:00Z')), null);
    assert.equal(await ostore.topActor(profile.id, []), null);
    const v = cleanTipLinks({ links: [{ service: 'kofi', url: 'ko-fi.com/maple' }], public: true }).value;
    await T.store.setSettingsKey(profile.id, 'tipLinks', v);
    assert.equal((await T.store.getProfileByTipKey(v.key))?.id, profile.id);
    assert.equal(await T.store.getProfileByTipKey('x'.repeat(16)), null);
    assert.equal(await T.store.getProfileByTipKey("' OR 1=1 -- xxxxx"), null);
    await T.store.setSettingsKey(profile.id, 'tipLinks', { ...v, public: false });
    assert.equal(await T.store.getProfileByTipKey(v.key), null, 'switched off');
});
