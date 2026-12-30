import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';
import { miniSql, coinTables } from './fixtures/mini-mysql.js';

/*
 * GAME-24 and GAME-25: a role item gives its role or the coins come back, selling it takes the role back, a long shop has pages, and
 * deleting an item leaves it with the members who bought it. The commands and page routes run for real on tables in memory.
 */
const G = '100000000000000001', ANN = '100000000000000010', BO = '100000000000000011', ROLE = '100000000000000101';
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
let db, member, allow;
const ROLE_ITEM = { id: 1, item_name: 'VIP', item_type: 'role', role_id: ROLE, price: 100, stock: 3, sell_value: 40 };

function start(items = [ROLE_ITEM]) {
    db = miniSql(coinTables({
        wallets: [{ guild_id: G, user_id: ANN, wallet: 1000 }],
        more: {
            shop_items: { auto: 'id', defaults: { guild_id: G, item_description: null, item_emoji: null, stock: -1, max_per_user: -1, role_id: null, usable: 0, tradeable: 1, sellable: 1, sell_value: 0, required_level: 0, required_item_id: null, is_active: 1 }, rows: items },
            shop_inventory: { auto: 'id', unique: [['guild_id', 'user_id', 'item_id']], defaults: { quantity: 1, use_count: 0, last_used: null } },
        },
    }));
    db.on(/daily_challenges/, () => []);
    db.on(/FROM shop_items s WHERE s.id = \?/, ([, id]) => db.rows('shop_items').filter((i) => i.id === id).map((i) => ({ ...i, total_owned: 0 })));
    db.on(/FROM shop_items s WHERE \(s.guild_id/, (p, sql) => db.rows('shop_items').filter((i) => i.is_active && (!/s.item_type = \?/.test(sql) || i.item_type === p[2])));
    pool.execute = pool.query = db.execute; pool.getConnection = db.getConnection;
    const held = new Map();
    allow = true;
    const discord = (change) => async (r) => { if (!allow) throw new Error('Missing Permissions'); change(r); };
    member = { id: ANN, roles: { cache: held, add: discord((r) => held.set(r.id, r)), remove: discord((r) => held.delete(r.id)) } };
}
beforeEach(() => start());
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const shop = await import('../commands/economy/economy-shop-handler.js');
const role = { id: ROLE, name: 'VIP', position: 5, editable: true, managed: false, permissions: new PermissionsBitField([]) };
const person = (id) => ({ id, username: `user${id.slice(-2)}`, displayAvatarURL: () => 'https://example.com/a.png' });
const guild = { id: G, ownerId: ANN, roles: { cache: new Map([[ROLE, role]]) }, members: { fetch: async () => member, me: { roles: { highest: { position: 50 } }, permissions: new PermissionsBitField([P.ManageRoles]) } } };
async function run(handler, options = {}, userId = ANN) {
    let last = null;
    const save = async (m) => { last = m; };
    await handler({
        guild, guildId: G, user: person(userId), client: { users: { fetch: async (id) => person(id) } }, customId: options.customId, deferReply: async () => {}, reply: save, editReply: save, update: save,
        options: { getInteger: (n) => options[n] ?? null, getString: (n) => options[n] ?? null, getUser: () => null },
    });
    return last;
}
const wallet = () => db.rows('user_economy').find((r) => r.user_id === ANN).wallet;
const owns = (id = 1) => db.rows('shop_inventory').find((r) => r.user_id === ANN && r.item_id === id)?.quantity ?? 0;
const stock = () => db.rows('shop_items')[0].stock;
const fields = (m) => Object.fromEntries((m.embeds[0].data.fields || []).map((f) => [f.name.replace(/[^\w ]/g, '').trim(), f.value]));

test('buying a role item: the role and the coins move together', async () => {
    const m = await run(shop.handleBuy, { item_id: 1, quantity: 5 });
    assert.equal(fields(m)['Role Granted'], `You now have <@&${ROLE}>.`);
    assert.deepEqual([wallet(), owns(), stock(), member.roles.cache.has(ROLE)], [900, 1, 2, true], 'one is enough, however many were asked for');
    const again = await run(shop.handleBuy, { item_id: 1 });
    assert.match(again.content, /already have the "VIP" role\. Nothing was charged/);
    assert.equal(wallet(), 900);
});

test('Discord refuses the role: everything goes back, and nothing says it worked', async () => {
    allow = false;
    await assert.rejects(run(shop.handleBuy, { item_id: 1 }), /VIP could not be given to you, so you have your \$ 100 coins back/);
    assert.deepEqual([wallet(), owns(), stock(), member.roles.cache.size], [1000, 0, 3, 0]);
    assert.equal(db.rows('user_economy')[0].total_spent, 0);
    assert.deepEqual(db.rows('economy_transactions'), []);
});

test('selling it back takes the role back, and pays only when that worked', async () => {
    await run(shop.handleBuy, { item_id: 1 });
    allow = false;
    await assert.rejects(run(shop.handleSell, { item_id: 1 }), /could not take the "VIP" role back, so nothing was sold/);
    assert.deepEqual([wallet(), owns(), member.roles.cache.has(ROLE)], [900, 1, true]);
    allow = true;
    const m = await run(shop.handleSell, { item_id: 1 });
    assert.match(fields(m).Role, /went back with it/);
    assert.deepEqual([wallet(), owns(), stock(), member.roles.cache.has(ROLE)], [940, 0, 3, false]);
});

test('the role stays while a copy of the item is left, and comes back when the sale fails', async () => {
    db.insert('shop_inventory', { guild_id: G, user_id: ANN, item_id: 1, quantity: 2 });
    member.roles.cache.set(ROLE, role);
    await run(shop.handleSell, { item_id: 1, quantity: 1 });
    assert.deepEqual([owns(), member.roles.cache.has(ROLE)], [1, true]);
    const both = await Promise.allSettled([run(shop.handleSell, { item_id: 1 }), run(shop.handleSell, { item_id: 1 })]);
    assert.equal(both.filter((x) => x.status === 'fulfilled').length, 1);
    assert.equal(wallet(), 1000 + 80);
});

const MANY = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, item_name: `Thing ${i + 1} ${'n'.repeat(80)}`.slice(0, 100), item_description: 'd'.repeat(500), item_emoji: '<:something_long:100000000000000555>', item_type: i < 30 ? 'collectible' : 'decoration', price: i }));
/** What Discord accepts: a description of 4096, 1024 per field, 6000 for the whole embed. */
function fits(m) {
    const d = m.embeds[0].data;
    assert.ok(d.description.length <= 4096, `description ${d.description.length}`);
    for (const f of d.fields || []) assert.ok(f.value.length <= 1024);
    assert.ok((d.title || '').length + d.description.length + (d.footer?.text || '').length <= 6000);
}

test('a full shop has pages, and only the one who asked turns them', async () => {
    start(MANY);
    const seen = new Set();
    let m = await run(shop.handleBrowse);
    for (let page = 1; ; page++) {
        fits(m);
        assert.match(m.embeds[0].data.footer.text, new RegExp(`^Page ${page} of 5`));
        for (const [, id] of m.embeds[0].data.description.matchAll(/\*\*ID: (\d+)\*\*/g)) seen.add(id);
        const next = m.components[0].components[1].data;
        if (next.disabled) break;
        assert.match((await run(shop.handleShopPage, { customId: next.custom_id }, BO)).content, /Open your own/);
        m = await run(shop.handleShopPage, { customId: next.custom_id });
    }
    assert.equal(seen.size, 40, 'every item is on a page');
    m = await run(shop.handleBrowse, { category: 'decoration' });
    assert.match(m.embeds[0].data.footer.text, /^Page 1 of 2/);
});

test('a full inventory has pages too; a short list has no buttons', async () => {
    start(MANY);
    for (const i of MANY) db.insert('shop_inventory', { guild_id: G, user_id: ANN, item_id: i.id, quantity: 3 });
    let m = await run(shop.handleInventory);
    fits(m);
    assert.match(m.embeds[0].data.footer.text, /^Page 1 of 4 .* 40 items/);
    m = await run(shop.handleShopPage, { customId: m.components[0].components[1].data.custom_id });
    assert.match(m.embeds[0].data.footer.text, /^Page 2 of 4/);
    start();
    assert.deepEqual((await run(shop.handleBrowse)).components, []);
    assert.match((await run(shop.handleInventory)).content, /inventory is empty/);
    start([]);
    assert.match((await run(shop.handleBrowse)).content, /currently empty/);
});

test('the Economy page: a consumable can be used, and deleting an item leaves it with those who bought it', async () => {
    const { registerEconomyPageRoutes, shopItemFromForm } = await import('../dashboard/routes/economy-pages.js');
    assert.equal(shopItemFromForm({ item_name: 'Pizza', item_type: 'consumable' }).usable, 1);
    assert.equal(shopItemFromForm({ item_name: 'Medal', item_type: 'collectible' }).usable, 0);
    const routes = new Map();
    registerEconomyPageRoutes({ post: (path, ...fns) => routes.set(path.split(':guildId/')[1], fns.at(-1)) }, { checkAuth: () => {}, checkGuildAdmin: () => {} });
    const del = async (item_id) => { let said; const res = { status: () => res, json: (j) => { said = j; } }; await routes.get('economy/shop/delete')({ xhr: true, params: { guildId: G }, body: { item_id }, user: { id: ANN }, guildObject: guild }, res); return said; };
    start([ROLE_ITEM, { id: 2, item_name: 'Cookie', item_type: 'consumable', price: 1 }]);
    db.insert('shop_inventory', { guild_id: G, user_id: BO, item_id: 2, quantity: 4 });
    assert.match((await del(2)).message, /Members own it and keep it/);
    assert.match((await del(1)).message, /deleted/);
    assert.deepEqual(db.rows('shop_items').map((i) => [i.id, i.is_active]), [[2, 0]]);
    assert.equal(db.rows('shop_inventory').length, 1);
});
