import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openPage } from './fixtures/page-script.js';
import { createCommunityStore, STORE_LIMITS } from '../core/stream-bot/community/store.js';
import { createShop, validateItem, DELIVERY_LABEL, REDEMPTION_LABEL } from '../core/stream-bot/community/shop.js';
import { DELIVERY } from '../core/stream-bot/economy/store.js';

/*
 * The loyalty store (SBOT-30): items can be put in order, an order that waits for the streamer says so and can be handed over there, and how
 * an item is delivered is part of the item. No database, no network.
 */
/** The store's own SQL against rows in memory: only what these tests use. */
function fakeStore(items = [], redemptions = []) {
    const db = { query: async (sql, p = []) => {
        const s = sql.replace(/\s+/g, ' ');
        if (/^SELECT COUNT\(\*\) AS n, MAX\(sort_order\)/.test(s)) return [[{ n: items.length, last: Math.max(...items.map((i) => i.sort_order), -Infinity) === -Infinity ? null : Math.max(...items.map((i) => i.sort_order)) }]];
        if (/^SELECT COUNT\(\*\) AS n FROM .*redemptions/.test(s)) return [[{ n: redemptions.filter((r) => r.item_id === p[1] && (/status <> 'refunded'/.test(s) ? r.status !== 'refunded' : r.status === 'done')).length }]];
        if (/^SELECT \* FROM .*store_items. WHERE profile_id = \? AND id/.test(s)) return [items.filter((i) => i.id === p[1])];
        if (/^SELECT \* FROM .*store_items/.test(s)) return [[...items].filter((i) => !/enabled = 1/.test(s) || i.enabled).sort((a, b) => a.sort_order - b.sort_order || a.cost - b.cost)];
        if (/^INSERT INTO .*store_items/.test(s)) { items.push({ id: items.length + 1, profile_id: p[10], name: p[0], cost: p[2], enabled: p[8], sort_order: p[9] }); return [{ insertId: items.length }]; }
        if (/SET sort_order = \?/.test(s)) { const i = items.find((x) => x.id === p[2]); if (i) i.sort_order = p[0]; return [{ affectedRows: i ? 1 : 0 }]; }
        if (/^UPDATE .*store_items. SET name/.test(s)) { assert.doesNotMatch(s, /sort_order/, 'saving an item leaves its place alone'); return [{ affectedRows: 1 }]; }
        return [[]];
    } };
    return createCommunityStore({ db });
}
const add = async (cs, name, cost) => (await cs.saveItem(7, null, validateItem({ name, cost }).value)).id;
const names = async (cs) => (await cs.listItems(7)).map((i) => i.name);

test('order: by cost until the streamer moves something, then as they put it, with a new item last', async () => {
    const items = [];
    const cs = fakeStore(items);
    const a = await add(cs, 'Hat', 300);
    const b = await add(cs, 'Hug', 10);
    const c = await add(cs, 'Hydrate', 100);
    assert.deepEqual(await names(cs), ['Hug', 'Hydrate', 'Hat']);
    assert.deepEqual(await cs.orderItems(7, [c, 999, a, c]), [c, a, b], 'unknown and double ids do no harm, the one left out goes last');
    assert.deepEqual(await names(cs), ['Hydrate', 'Hat', 'Hug']);
    await add(cs, 'Free sticker', 0);
    assert.deepEqual(await names(cs), ['Hydrate', 'Hat', 'Hug', 'Free sticker']);
    await cs.saveItem(7, a, validateItem({ name: 'Hat', cost: 5 }).value);
    const list = await createShop({ cstore: Object.assign(cs, { available: async () => true }), store: {}, viewersRef: { current: null } }).run({ id: 7 }, 'list', { ev: { platform: 'twitch' } });
    assert.match(list.reply, /1\. Hydrate .*2\. Hat .*3\. Hug .*4\. Free sticker/);
});

test('a limit per viewer also counts what is in an inventory or still waits', async () => {
    const cs = fakeStore([], ['done', 'pending', 'inventory', 'delivered', 'refunded'].map((status) => ({ item_id: 3, status })));
    assert.equal(await cs.countRedemptions(7, 3, 'twitch', '1'), 4);
});

test('an item says what happens when it is redeemed; a refill needs both numbers', () => {
    assert.equal(validateItem({ name: 'Hat', cost: 1 }).options, null, 'not asked, not changed');
    assert.deepEqual(validateItem({ name: 'Hat', cost: 1, delivery: 'manual', restockTo: '5', restockHours: '24' }).options, { delivery: 'manual', restockTo: 5, restockHours: 24 });
    assert.deepEqual(validateItem({ name: 'Hat', cost: 1, delivery: 'pigeon', restockTo: '', restockHours: '' }).options, { delivery: 'now', restockTo: null, restockHours: null });
    assert.match(validateItem({ name: 'Hat', cost: 1, delivery: 'now', restockTo: 5, restockHours: '' }).errors[0], /both/);
    assert.deepEqual(Object.keys(DELIVERY_LABEL), [...DELIVERY]);
    assert.ok(STORE_LIMITS.items >= 200);
});

const ITEMS = ['Hydrate', 'Hug', 'Game key'].map((name, i) => ({ id: i + 1, name, description: '', cost: 100, stock: null, perUserLimit: null, limitWindow: 'day', cooldownSec: 0, automationId: null, enabled: true, delivery: i === 2 ? 'manual' : 'now', restockTo: i === 2 ? 5 : null, restockHours: i === 2 ? 24 : null }));
const REDEEMED = ['done', 'pending', 'inventory', 'delivered', 'refunded'].map((status, i) => ({ id: 10 + i, itemName: 'Game key', platform: 'twitch', viewerName: 'Wren', cost: 100, status, createdAt: '2026-11-20T19:30:00Z' }));
const open = (routes = {}) => openPage({ view: 'stream-bot/community-store', scripts: ['stream-bot-community.js'], routes, locals: { active: 'community', section: 'store', pageTitle: 'Store', profile: { id: 7 }, ready: true, currency: 'leaves',
    items: ITEMS, redemptions: REDEEMED, automations: [], windows: [{ value: 'day', label: 'in 24 hours' }], commands: [], delivery: DELIVERY_LABEL, states: REDEMPTION_LABEL } });

test('the page: Up and Down move an item and save the order; the ends cannot go further', async () => {
    const p = await open({ 'PUT /stream/bot/api/community/store/order': { ok: true } });
    const rows = () => p.$$('#sbc-item-rows strong').map((n) => n.textContent);
    const move = (id, by) => p.$(`[data-item-move="${by}"][data-id="${id}"]`);
    assert.deepEqual([move(1, -1).disabled, move(3, 1).disabled, move(2, -1).disabled], [true, true, false]);
    await p.click(move(3, -1));
    await p.click(move(3, -1));
    assert.deepEqual(rows(), ['Game key', 'Hydrate', 'Hug']);
    assert.deepEqual(p.fetched.map((f) => f.body.ids), [[1, 3, 2], [3, 1, 2]]);
    assert.equal(p.text('#sbc-order-status'), 'Order saved.');
    assert.deepEqual([move(3, -1).disabled, move(1, -1).disabled, move(2, 1).disabled], [true, false, true]);
});

test('the page: every state has its own words, what waits can be handed over there, and the item form holds the delivery', async () => {
    const p = await open({ 'POST /stream/bot/api/economy/deliveries/11/delivered': { ok: true }, 'PUT /stream/bot/api/community/store/items/3': { ok: true } });
    assert.deepEqual(p.$$('td[data-label="State"]').slice(-5).map((n) => n.textContent.trim()), ['Done', 'Waiting for you', 'In their inventory', 'Handed over', 'Refunded']);
    assert.deepEqual([p.$$('[data-delivered]').length, p.$$('[data-refund]').length], [1, 2]);
    await p.click(p.$('[data-delivered="11"]'));
    assert.equal(p.fetched.at(-1).url, '/stream/bot/api/economy/deliveries/11/delivered');
    await p.click(p.$('[data-item-edit="3"]'));
    assert.deepEqual(['delivery', 'refill', 'hours'].map((k) => String(p.$(`#sbc-item-${k}`).value)), ['manual', '5', '24']);
    p.$('#sbc-item-delivery').value = 'inventory';
    await p.submit(p.$('#sbc-item-form'));
    const { delivery, restockTo, restockHours } = p.fetched.at(-1).body;
    assert.deepEqual([p.fetched.at(-1).method, delivery, restockTo, restockHours], ['PUT', 'inventory', '5', '24']);
});
