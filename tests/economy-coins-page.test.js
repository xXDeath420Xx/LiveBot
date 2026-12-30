import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { miniSql, coinTables } from './fixtures/mini-mysql.js';

/*
 * GAME-26: staff give and take coins on the Economy page, by name, username or id, and the ledger says who did it.
 */
const G = '900000000000000001', ADMIN = '100000000000000009';
const ANN = '100000000000000010', BO = '100000000000000011', ANNA = '100000000000000012', BOT = '100000000000000013', GONE = '100000000000000014';
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
const { registerEconomyPageRoutes } = await import('../dashboard/routes/economy-pages.js');
let db;
beforeEach(() => {
    db = miniSql(coinTables({ wallets: [{ guild_id: G, user_id: ANN, wallet: 300, bank: 1200 }, { guild_id: G, user_id: GONE, wallet: 50 }], config: { guild_id: G, enabled: 1, currency_name: 'gems', starting_balance: 1000 }, more: { shop_items: {} } }));
    pool.execute = pool.query = db.execute; pool.getConnection = db.getConnection;
});
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const person = (id, displayName, username, bot = false) => ({ id, displayName, user: { username, globalName: null, bot } });
const people = [person(ANN, 'Ann', 'ann_s'), person(BO, 'Bo', 'bo99'), person(ANNA, 'Anna', 'anna'), person(BOT, 'Helper', 'helper', true)];
const guild = { id: G, members: {
    fetch: async (id) => { const m = people.find((p) => p.id === id); if (!m) throw new Error('Unknown Member'); return m; },
    search: async ({ query }) => new Map(people.filter((p) => [p.displayName, p.user.username].some((n) => n.toLowerCase().startsWith(query.toLowerCase()))).map((p) => [p.id, p])),
} };
const routes = new Map();
registerEconomyPageRoutes({ post: (path, a, b, run) => routes.set(path, run) }, { checkAuth: null, checkGuildAdmin: null });
async function change(body) {
    let out;
    await routes.get('/manage/:guildId/economy/coins/edit')({ params: { guildId: G }, body: { action: 'give', ...body }, xhr: true, user: { id: ADMIN }, guildObject: guild }, { status: (code) => ({ json: (j) => { out = { code, ...j }; } }) });
    return out;
}
const wallet = (id) => db.rows('user_economy').find((r) => r.user_id === id)?.wallet;

test('coins are given to a member found by name, @mention or id, also to somebody without a wallet yet', async () => {
    assert.equal((await change({ member: 'ann', amount: '200' })).message, 'Gave 200 gems to Ann. In the wallet now: 500.', 'the exact name wins over Anna');
    await change({ member: `<@${ANN}>`, amount: '1' });
    await change({ member: ANN, amount: '1', note: ' for the quiz ' });
    assert.equal(wallet(ANN), 502);
    assert.match((await change({ member: '@bo99', amount: '5' })).message, /In the wallet now: 1,005/);
    const rows = db.rows('economy_transactions').filter((t) => t.user_id === ANN);
    assert.deepEqual(rows.map((t) => [t.transaction_type, t.amount, t.related_user_id]), [['admin_give', 200, ADMIN], ['admin_give', 1, ADMIN], ['admin_give', 1, ADMIN]]);
    assert.equal(rows[2].description, 'Given by staff: for the quiz');
});

test('taking stops at an empty wallet and leaves the bank alone', async () => {
    assert.equal((await change({ member: 'Ann', action: 'take', amount: '100' })).message, 'Took 100 gems from Ann. In it now: 200.');
    assert.equal((await change({ member: 'Ann', action: 'take', amount: '5000' })).message, 'Took 200 gems from Ann, all that was in the wallet. In it now: 0.');
    const none = await change({ member: 'Ann', action: 'take', amount: '5' });
    assert.equal(none.code, 400);
    assert.match(none.error, /nothing in the wallet, and 1,200 gems in the bank/);
    assert.equal(db.rows('user_economy').find((r) => r.user_id === ANN).bank, 1200);
    assert.deepEqual(db.rows('economy_transactions').map((t) => [t.transaction_type, t.amount]), [['admin_take', -100], ['admin_take', -200]]);
});

test('an unclear name, a bot, a stranger or a senseless amount changes nothing', async () => {
    assert.match((await change({ member: 'an', amount: '5' })).error, /Several members match "an": Ann \(ann_s\), Anna \(anna\)\. Type the username/);
    assert.match((await change({ member: 'nobody', amount: '5' })).error, /No member found/);
    assert.match((await change({ member: 'helper', amount: '5' })).error, /Bots have no wallet/);
    assert.match((await change({ member: '100000000000000099', amount: '5' })).error, /Nobody with that ID/);
    for (const amount of ['', '0', '-5', 'many', '1e12']) assert.match((await change({ member: 'Ann', amount })).error, /amount from 1/);
    assert.deepEqual(db.log.filter((s) => !/INSERT IGNORE/.test(s)), []);
    assert.match((await change({ member: GONE, action: 'take', amount: '50' })).message, /Took 50 gems from Former member/, 'who left can still be corrected by id');
});
