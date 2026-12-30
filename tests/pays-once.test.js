// What pays or gives something once: two at the same moment, or a database that refuses in the middle.
import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { Collection, EmbedBuilder, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';
import { miniSql, coinTables } from './fixtures/mini-mysql.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const G = '100000000000000001', ANN = '300000000000000011', BEN = '300000000000000012', ROLE = '100000000000000101';
const both = (work) => Promise.all([work(), work()]);

/** Tables in memory; `refuse` makes the next statement that matches fail once, as a database does that is restarting. */
let refuse = null;
function tables(spec, answers = []) {
    const db = miniSql(spec);
    for (const [re, rows] of answers) db.on(re, typeof rows === 'function' ? rows : () => rows);
    const known = new RegExp(`\\b(${Object.keys(spec).join('|')})\\b`);
    const plain = (sql) => sql.replace(/DATE_ADD\(NOW\(\), INTERVAL \? HOUR\)/g, 'NOW() + INTERVAL ? HOUR');
    const wrap = (run) => async (sql, params) => {
        if (refuse?.test(sql.replace(/\s+/g, ' '))) { refuse = null; throw Object.assign(new Error('Lost connection to server during query'), { code: 'ER_SERVER_LOST' }); }
        if (!answers.some(([re]) => re.test(sql.replace(/\s+/g, ' '))) && !known.test(sql)) return [/^\s*select/i.test(sql) ? [] : { affectedRows: 1, insertId: 1 }];
        return run(plain(sql), params);
    };
    pool.execute = pool.query = wrap(db.execute);
    pool.getConnection = async () => { const c = await db.getConnection(); return { ...c, execute: wrap(c.execute), query: wrap(c.query) }; };
    refuse = null;
    return db;
}

// ── a giveaway ──────────────────────────────────────────────────────────────
const { default: GiveawayManager } = await import('../core/giveaway-manager.js');
function giveaway() {
    const db = tables({ giveaways: { rows: [{ id: 5, guild_id: G, channel_id: '2', message_id: '5', prize: 'Mug', winner_count: 1, is_active: 1, winners: null, earlier_winners: null, rerolled_count: 0 }] } });
    const ids = Array.from({ length: 40 }, (_, i) => String(300000000000000100n + BigInt(i)));
    const reaction = { countDetails: { burst: 0 }, users: { fetch: async ({ after: from }) => new Collection(ids.filter((id) => BigInt(id) > BigInt(from)).map((id) => [id, { id, bot: false }])) } };
    const sent = [];
    const post = { url: 'https://example.com', embeds: [new EmbedBuilder().setTitle('Giveaway').toJSON()], reactions: { cache: new Map([['🎉', reaction]]) }, edit: async () => {} };
    const channel = { id: '2', messages: { fetch: async () => post }, send: async (m) => { sent.push(m.content ?? m); } };
    const guild = { id: G, channels: { fetch: async () => channel }, members: { fetch: async (id) => ({ id, user: { id, tag: 'x', toString: () => `<@${id}>` } }) } };
    const manager = new GiveawayManager({ guilds: { cache: new Map([[G, guild]]) }, user: { id: '9' } });
    return { db, manager, row: () => ({ ...db.rows('giveaways')[0] }), wins: () => sent.filter((m) => /Congratulations/.test(m)) };
}

test('A1 giveaway: "End now" while the minute check ends it: one draw', async () => {
    const g = giveaway();
    await both(() => g.manager.endGiveaway(g.row(), false));
    assert.equal(g.wins().length, 1, g.wins().join(' / '));
});

test('A2 giveaway: the database refuses the result: the next try does not give the prize to somebody else', async () => {
    const g = giveaway();
    refuse = /^\s*UPDATE giveaways/;
    await g.manager.endGiveaway(g.row(), false);
    if (g.row().is_active) await g.manager.endGiveaway(g.row(), false);
    assert.equal(g.row().is_active, 0);
    assert.equal(g.wins().length, 1, g.wins().join(' / '));
});

test('A3 giveaway: two rerolls at once: whoever was drawn is remembered', async () => {
    const g = giveaway();
    await g.manager.endGiveaway(g.row(), false);
    await both(() => g.manager.endGiveaway(g.row(), true, { id: ANN }));
    const told = g.wins().map((m) => m.match(/<@(\d+)>/)[1]);
    const { winners, earlier_winners } = g.row();
    const known = new Set([...JSON.parse(winners), ...JSON.parse(earlier_winners)]);
    assert.deepEqual(told.filter((id) => !known.has(id)), [], 'told they won, and written down nowhere');
});

test('A4 giveaway: when the winner cannot be told, nothing is drawn yet, and the next try tells one', async () => {
    const g = giveaway();
    const { channels } = g.manager.client.guilds.cache.get(G);
    const channel = await channels.fetch(), send = channel.send;
    channel.send = async () => { throw new Error('Service Unavailable'); };
    assert.equal((await g.manager.endGiveaway(g.row(), false)).problem, 'unavailable');
    assert.deepEqual([g.row().is_active, g.row().winners], [1, null]);
    channel.send = send;
    await g.manager.endGiveaway(g.row(), false);
    channel.send = async () => { throw new Error('Service Unavailable'); };
    const before = g.row();
    await g.manager.endGiveaway(before, true, { id: ANN });
    assert.deepEqual(g.row(), { ...before, last_rerolled_at: g.row().last_rerolled_at, last_rerolled_by: ANN }, 'a reroll nobody heard of leaves the winner as they were');
    assert.equal(g.wins().length, 1);
});

// ── a trade ─────────────────────────────────────────────────────────────────
const { default: trades } = await import('../core/trade-manager.js');
const { handleTradeButton } = await import('../interactions/buttons/trade_buttons.js');

test('B trade: Accept pressed on the terms of a moment ago does not accept the new ones', async () => {
    const db = tables(coinTables({
        wallets: [{ guild_id: G, user_id: ANN, wallet: 5000 }, { guild_id: G, user_id: BEN, wallet: 5000 }],
        more: {
            trades: { auto: 'id', defaults: { message_id: '70', awaiting_id: null, created_at: null, updated_at: null, completed_at: null, expires_at: null, counter_count: 0 }, rows: [] },
            card_collection: { rows: [{ id: 7, guild_id: G, user_id: BEN, card_name: 'Dragon', rarity: 'legendary', power: 99 }] },
        },
    }));
    const { id } = await trades.createTrade({ guildId: G, channelId: '2', initiatorId: ANN, recipientId: BEN, give: { coins: 5000, items: [], cards: [] }, want: { coins: 0, items: [], cards: [7] } });
    await trades.setTradeMessage(id, '2', '70');
    const before = await trades.getTrade(id);
    const message = { id: '70', embeds: [(await trades.tradeEmbed(before)).toJSON()], components: trades.tradeComponents(before).map((r) => r.toJSON()) };   // what Ben sees
    const accept = message.components[0].components[0].custom_id;
    await trades.counterTrade({ tradeId: id, userId: ANN, give: { coins: 1, items: [], cards: [] }, want: { coins: 0, items: [], cards: [7] } });   // Ann edits her own offer
    const said = [];
    const say = async (m) => said.push(m.content ?? JSON.stringify(m.embeds?.[0]));
    await handleTradeButton({ customId: accept, message, guild: { id: G, roles: { cache: new Map() } }, guildId: G, user: { id: BEN }, client: {}, reply: say, update: say, followUp: say });
    const coins = db.rows('user_economy').find((r) => r.user_id === BEN).wallet;
    assert.deepEqual([db.rows('card_collection')[0].user_id === BEN, coins], [true, 5000], `the card was meant for 5,000 coins; Ben has ${coins} now. He read: ${said[0]}`);
});

// ── the server shop and loyalty rewards ─────────────────────────────────────
const shop = await import('../commands/economy/economy-shop-handler.js');
const { default: shopManager } = await import('../core/shop-manager.js');
const role = { id: ROLE, name: 'VIP', position: 5, editable: true, managed: false, permissions: new PermissionsBitField([]), toString: () => '@VIP' };
function store(item = {}) {
    const db = tables(coinTables({
        wallets: [{ guild_id: G, user_id: ANN, wallet: 1000 }],
        more: {
            shop_items: { auto: 'id', rows: [{ id: 1, guild_id: G, item_name: 'VIP', item_type: 'role', role_id: ROLE, price: 100, stock: -1, max_per_user: -1, required_level: 0, required_item_id: null, sell_value: 0, is_active: 1, ...item }] },
            shop_inventory: { auto: 'id', unique: [['guild_id', 'user_id', 'item_id']], defaults: { quantity: 1 } },
        },
    }), [[/FROM shop_items s WHERE s.id = \?/, () => db.rows('shop_items').map((i) => ({ ...i, total_owned: 0 }))], [/daily_challenges/, []]]);
    return db;
}
const held = new Map();
const member = { id: ANN, roles: { cache: held, add: async (r) => { await new Promise((done) => setTimeout(done, 5)); held.set(r.id, r); }, remove: async (r) => held.delete(r.id) } };
const guild = { id: G, ownerId: '1', roles: { cache: new Map([[ROLE, role]]) }, channels: { cache: new Map() }, members: { fetch: async () => member, me: { roles: { highest: { position: 50 } }, permissions: new PermissionsBitField([P.ManageRoles]) } } };
const buys = (id) => shop.handleBuy({ guild, guildId: G, user: { id: ANN, username: 'ann' }, client: {}, deferReply: async () => {}, reply: async () => {}, editReply: async () => {}, options: { getInteger: (n) => (n === 'item_id' ? id : null), getString: () => null } });

test('C1 shop: a role bought twice in the same moment is paid once', async () => {
    const db = store();
    held.clear();
    await Promise.allSettled([buys(1), buys(1)]);
    assert.deepEqual([held.has(ROLE), db.rows('user_economy')[0].wallet], [true, 900]);
});

test('C2 shop: "one per member" holds when two are bought in the same moment', async () => {
    const db = store({ item_type: 'collectible', role_id: null, max_per_user: 1 });
    await Promise.allSettled([shopManager.purchaseItem(G, ANN, 1, 1), shopManager.purchaseItem(G, ANN, 1, 1)]);
    assert.deepEqual([db.rows('shop_inventory')[0].quantity, db.rows('user_economy')[0].wallet], [1, 900]);
});

const loyalty = await import('../core/loyalty-manager.js');
test('C3 loyalty: a role redeemed twice in the same moment costs once', async () => {
    const db = tables({
        loyalty_points: { unique: [['guild_id', 'user_id']], rows: [{ guild_id: G, user_id: ANN, points: 1000, lifetime_points: 1000, current_streak: 0, best_streak: 0, last_active_date: null }] },
        loyalty_redemptions: { auto: 'id', rows: [] },
    }, [[/FROM loyalty_rewards WHERE guild_id = \? AND id/, [{ id: 3, name: 'VIP', description: null, cost: 400, reward_type: 'role', role_id: ROLE, amount: 0, stock: null, enabled: 1 }]],
        [/DATE_FORMAT/, () => db.rows('loyalty_points')], [/COUNT\(\*\) \+ 1/, [{ pos: 1 }]]]);
    held.clear();
    await both(() => loyalty.redeem(guild, member, 3));
    assert.deepEqual([held.has(ROLE), db.rows('loyalty_points')[0].points], [true, 600]);
});

// ── the role-playing game ───────────────────────────────────────────────────
const { default: Characters } = await import('../core/rpg-character-manager.js');
const { default: Shop } = await import('../core/rpg-shop-manager.js');
const { default: Dungeons } = await import('../core/rpg-dungeon-manager.js');
const { default: Boards } = await import('../core/rpg-leaderboard-manager.js');
Object.assign(Boards, { trackStat() {}, trackAchievements() {}, trackKill() {} });
const characters = new Characters(null), smith = new Shop(null, characters);
const world = (more = {}) => tables({
    dnd_characters: { rows: [{ character_id: 1, level: 1, experience: 0, gold: 100, current_zone: 'town' }] },
    dnd_items: { rows: [{ item_id: 7, item_name: 'Potion', item_type: 'potion', value: 20 }] },
    dnd_shops: { rows: [{ shop_id: 1, item_id: 7, zone: 'town', price: 10, stock: 5 }] },
    dnd_inventory: { auto: 'inventory_id', rows: [] },
    ...more,
});

test('E1 RPG shop: the database refuses the item: the gold is back and nobody reads "bought"', async () => {
    const db = world();
    refuse = /INTO dnd_inventory/;
    const answer = await smith.buyItem(1, 7).then((r) => `bought ${r.quantity}x ${r.itemName}`, (e) => e.message);
    assert.deepEqual([db.rows('dnd_inventory').length, db.rows('dnd_characters')[0].gold, db.rows('dnd_shops')[0].stock, /^bought/.test(answer)], [0, 100, 5, false], answer);
});

test('E2 RPG shop: the database refuses the gold: the item is back and nobody reads "sold"', async () => {
    const db = world({ dnd_inventory: { auto: 'inventory_id', rows: [{ inventory_id: 1, character_id: 1, item_id: 7, quantity: 1, equipped: 0 }] } });
    refuse = /SET gold = gold \+/;
    const answer = await smith.sellItem(1, 7).then((r) => `sold for ${r.totalGold}`, (e) => e.message);
    assert.deepEqual([db.rows('dnd_inventory').length, db.rows('dnd_characters')[0].gold, /^sold/.test(answer)], [1, 100, false], answer);
});

test('F RPG dungeon: the database refuses while the last room is closed: the next try ends the run', async () => {
    const db = world({
        dnd_dungeon_runs: { rows: [{ run_id: 1, dungeon_id: 1, current_room: 3, status: 'active', total_exp: 50, total_gold: 60, rooms_cleared: 2, character_id: 1, party_id: null, difficulty: 'normal', started_at: null, ended_at: null }] },
        dnd_dungeons: { rows: [{ dungeon_id: 1, dungeon_name: 'Cave', total_rooms: 3, reward_exp_base: 100, reward_gold_base: 20 }] },
        dnd_dungeon_rooms: { rows: [1, 2, 3].map((room_number) => ({ dungeon_id: 1, room_number, room_type: 'treasure', enemies: '[]', loot_table: '[]' })) },
    });
    refuse = /COUNT\(\*\) as count FROM dnd_dungeon_rooms/;
    await assert.rejects(Dungeons.completeRoom(1, { xp: 5, gold: 9 }), /Lost connection/);
    const next = await Dungeons.completeRoom(1, { xp: 5, gold: 9 }).then((r) => (r.completed ? 'completed' : `room ${r.room.room_number}`), (e) => e.message);
    assert.equal(next, 'completed', `the run is ${db.rows('dnd_dungeon_runs')[0].status} in room ${db.rows('dnd_dungeon_runs')[0].current_room} of 3`);
});

// ── experience ──────────────────────────────────────────────────────────────
const { default: LevelingManager } = await import('../core/leveling-manager.js');
const { addSeasonXp } = await import('../core/catbot/battlepass.js');

test('G1 RPG: experience of a fight and of an achievement in the same moment both count', async () => {
    const db = world();
    await Promise.all([characters.addExperience(1, 30), characters.addExperience(1, 40)]);
    assert.equal(db.rows('dnd_characters')[0].experience, 70);
});

test('G4 RPG story: the experience of a reply and of the achievement it set off both count', async () => {
    // core/rpg-ai-dm.js: a kill is counted (which can earn an achievement, paid on its own) while the experience of the reply is written.
    const { default: State } = await import('../core/rpg-state-manager.js');
    const db = world();
    await Promise.all([State.addCharacterXP(1, 30), characters.addExperience(1, 40)]);
    assert.equal(db.rows('dnd_characters')[0].experience, 70);
});

test('G2 levels: two bonuses in the same moment both count', async () => {
    const db = tables({ user_levels: { unique: [['guild_id', 'user_id']], rows: [{ guild_id: G, user_id: ANN, xp: 0, level: 0 }] } });
    const levels = Object.create(LevelingManager.prototype);
    Object.assign(levels, { curveFor: async () => 'default', announceBonusLevelUp: async () => {} });
    await Promise.all([levels.addXP(G, ANN, 10), levels.addXP(G, ANN, 20)]);
    assert.equal(db.rows('user_levels')[0].xp, 30);
});

test('G3 cat quests: the season points of two quests claimed in the same moment both count', async () => {
    const db = tables({ catbot_season: { unique: [['guild_id', 'user_id']], defaults: { claimed: 0 }, rows: [{ guild_id: G, user_id: ANN, level: 1, xp: 0, claimed: 0 }] } });
    await Promise.all([addSeasonXp(G, ANN, 25), addSeasonXp(G, ANN, 40)]);
    assert.equal(db.rows('catbot_season')[0].xp, 65);
});
