import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { miniSql } from './fixtures/mini-mysql.js';

/*
 * GAME-14: a Pokémon cannot be lost or doubled on the market or in a trade (core/pokemon-trades.js). The tables are in memory with real
 * row locks (fixtures/mini-mysql.js); the commands and buttons run through the real /pokemon handlers.
 */
const G = '100000000000000001';
const [ANN, BO, CY] = ['100000000000000010', '100000000000000011', '100000000000000012'];
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
let db;
beforeEach(() => {
    const mon = (id, user_id, species, over = {}) => ({ id, user_id, guild_id: G, pokemon_id: species, level: 5, ...over });
    db = miniSql({
        user_pokemon: { auto: 'id', defaults: { nickname: null, is_selected: 0, is_favorite: 0, is_shiny: 0 }, rows: [mon(1, ANN, 25, { is_favorite: 1 }), mon(2, ANN, 1, { is_selected: 1 }), mon(3, BO, 4), mon(4, BO, 7), mon(5, CY, 150)] },
        pokemon_data: { rows: [[25, 'Pikachu'], [1, 'Bulbasaur'], [4, 'Charmander'], [7, 'Squirtle'], [150, 'Mewtwo']].map(([id, name]) => ({ id, name, type1: 'x', type2: null })) },
        pokemon_market: { auto: 'id', defaults: { listed_at: new Date() } },
        pokemon_trades: { auto: 'id', defaults: { user1_pokemon_id: null, user2_pokemon_id: null, user1_accepted: 0, user2_accepted: 0, status: 'pending', created_at: new Date(), completed_at: null } },
        user_inventory: { unique: [['user_id', 'guild_id']], defaults: { pokecoins: 0 }, rows: [{ user_id: BO, guild_id: G, pokecoins: 100 }, { user_id: CY, guild_id: G, pokecoins: 500 }] },
    });
    pool.execute = pool.query = db.execute; pool.getConnection = db.getConnection;
});
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const trades = await import('../core/pokemon-trades.js');
const { default: command, handleTradeAnswer } = await import('../commands/games/pokemon.js');
const at = (userId, o = {}) => ({ guildId: G, userId, ...o });
const owner = (id) => db.rows('user_pokemon').find((p) => p.id === id)?.user_id;
const coins = (userId) => db.rows('user_inventory').find((r) => r.user_id === userId)?.pokecoins ?? 0;
const listed = () => db.rows('pokemon_market').map((l) => l.user_pokemon_id);

test('a Pokémon is listed once, and its seller takes it off again', async () => {
    const [a, b] = await Promise.all([trades.sell(at(ANN, { id: 1, price: 50 })), trades.sell(at(ANN, { id: 1, price: 60 }))]);
    assert.deepEqual([a.ok, b.ok].sort(), [false, true]);
    assert.match((a.ok ? b : a).why, /already for sale, as listing #1/);
    assert.deepEqual(listed(), [1]);
    assert.match((await trades.sell(at(ANN, { id: 2, price: 5 }))).why, /selected Pokemon/);
    assert.match((await trades.sell(at(ANN, { id: 3, price: 5 }))).why, /don't own/);
    assert.match((await trades.takeOff(at(BO, { listingId: 1 }))).why, /not your listing/);
    assert.equal((await trades.takeOff(at(ANN, { listingId: 1 }))).ok, true);
    assert.deepEqual([listed(), owner(1)], [[], ANN]);
    assert.equal((await trades.sell(at(ANN, { id: 1, price: 70 }))).ok, true, 'and can list it again');
    assert.equal((await trades.takeOff(at(CY, { listingId: 2, anyStaff: true }))).ok, true, 'staff may clear a listing');
});

test('two buyers at the same moment: one gets it and pays, the other pays nothing', async () => {
    await trades.sell(at(ANN, { id: 1, price: 80 }));
    const r = await Promise.all([trades.buy(at(BO, { listingId: 1 })), trades.buy(at(CY, { listingId: 1 }))]);
    assert.equal(r.filter((x) => x.ok).length, 1);
    const [buyer, other] = r[0].ok ? [BO, CY] : [CY, BO];
    assert.equal(owner(1), buyer);
    assert.equal(coins(buyer), (buyer === BO ? 100 : 500) - 80);
    assert.equal(coins(other), other === BO ? 100 : 500);
    assert.equal(coins(ANN), 80, 'the seller is paid, also when they never had an inventory');
    assert.deepEqual(listed(), []);
    assert.equal(db.rows('user_pokemon').find((p) => p.id === 1).is_favorite, 0);
});

test('a sale looks again at who owns the Pokémon', async () => {
    await trades.sell(at(ANN, { id: 1, price: 80 }));
    await db.execute('UPDATE user_pokemon SET user_id = ? WHERE id = ?', [CY, 1]);     // it changed hands in some other way
    const r = await trades.buy(at(BO, { listingId: 1 }));
    assert.match(r.why, /doesn't have that Pokemon any more.*You paid nothing/);
    assert.deepEqual([owner(1), coins(BO), listed()], [CY, 100, []]);
    assert.match((await trades.buy(at(BO, { listingId: 1 }))).why, /doesn't exist/);
    await trades.sell(at(CY, { id: 1, price: 101 }));
    assert.match((await trades.buy(at(BO, { listingId: 2 }))).why, /Need 101, have 100/);
    assert.match((await trades.buy(at(CY, { listingId: 2 }))).why, /your own listing/);
    assert.equal((await trades.listings(G)).length, 1);
});

test('changing an offer takes both confirmations back', async () => {
    await trades.begin(at(ANN, { partnerId: BO }));
    await trades.offer(at(ANN, { id: 1 }));
    assert.match((await trades.confirm(at(BO))).why, /Both users must offer/);
    await trades.offer(at(BO, { id: 3 }));
    assert.deepEqual([(await trades.confirm(at(ANN))).done, owner(1)], [false, ANN]);
    const swapped = await trades.offer(at(BO, { id: 4 }));      // Bo puts another one in after Ann said yes
    assert.equal(swapped.hadConfirmed, true);
    assert.equal((await trades.confirm(at(BO))).done, false, 'Ann has to agree to the new offer');
    assert.deepEqual([owner(1), owner(3), owner(4)], [ANN, BO, BO]);
    const done = await trades.confirm(at(ANN));
    assert.deepEqual([done.done, done.gives.name, done.gets.name], [true, 'Pikachu', 'Squirtle']);
    assert.deepEqual([owner(1), owner(3), owner(4)], [BO, BO, ANN]);
    assert.equal(db.rows('pokemon_trades')[0].status, 'completed');
    assert.equal(await trades.tradeOf(G, ANN), null);
});

test('both confirm at the same moment: the trade happens once; what is not theirs any more does not change hands', async () => {
    await trades.begin(at(ANN, { partnerId: BO }));
    await trades.offer(at(ANN, { id: 1 })); await trades.offer(at(BO, { id: 3 }));
    const r = await Promise.all([trades.confirm(at(ANN)), trades.confirm(at(BO)), trades.confirm(at(ANN))]);
    assert.equal(r.filter((x) => x.done).length, 1);
    assert.deepEqual([owner(1), owner(3)], [BO, ANN]);

    await trades.begin(at(ANN, { partnerId: BO }));
    await trades.offer(at(ANN, { id: 3 })); await trades.offer(at(BO, { id: 4 }));
    await trades.confirm(at(ANN));
    await db.execute('UPDATE user_pokemon SET user_id = ? WHERE id = ?', [CY, 3]);
    assert.match((await trades.confirm(at(BO))).why, /The other trainer doesn't have Charmander any more/);
    assert.deepEqual([owner(3), owner(4)], [CY, BO]);
    assert.equal((await trades.tradeOf(G, BO)).user1_accepted, 0);
});

test('market and trade do not get in each other\'s way; a trade nobody finished is over after a day', async () => {
    await trades.sell(at(ANN, { id: 1, price: 50 }));
    await trades.begin(at(ANN, { partnerId: BO }));
    assert.match((await trades.offer(at(ANN, { id: 1 }))).why, /for sale\. Take it off the market first/);
    assert.match((await trades.begin(at(CY, { partnerId: ANN }))).why, /You are already in a trade/);
    assert.match((await trades.begin(at(BO, { partnerId: CY }))).why, /The other trainer is already in a trade/);
    assert.equal((await trades.cancel(at(BO))).otherId, ANN);
    assert.match((await trades.cancel(at(BO))).why, /don't have an active trade/);
    db.insert('pokemon_trades', { guild_id: G, user1_id: ANN, user2_id: BO, created_at: new Date(Date.now() - 25 * 3600_000) });
    assert.equal(await trades.tradeOf(G, ANN), null);
});

// ── through the command ──
const person = (id) => ({ id, username: `u${id.slice(-2)}`, bot: false });
function run(userId, group, sub, options = {}) {
    const said = [];
    const interaction = {
        guild: { id: G, members: { cache: new Map() } }, guildId: G, user: person(userId), memberPermissions: { has: () => false },
        options: { getSubcommand: () => sub, getSubcommandGroup: () => group, getUser: () => options.user && person(options.user), getInteger: (n) => options[n] ?? null },
        reply: async (m) => { said.push(m); }, editReply: async (m) => { said.push(m); },
    };
    return command.execute(interaction).then(() => said.at(-1));
}

test('/pokemon trade start asks first: nothing begins until the partner accepts', async () => {
    const asked = await run(ANN, 'trade', 'start', { user: BO });
    assert.deepEqual(asked.allowedMentions, { users: [BO] });
    assert.deepEqual(db.rows('pokemon_trades'), []);
    const [yes, no] = asked.components[0].components.map((b) => b.data.custom_id);
    const press = async (customId, userId) => { const out = []; await handleTradeAnswer({ customId, guildId: G, user: person(userId), reply: async (m) => out.push(['reply', m]), update: async (m) => out.push(['update', m]) }); return out[0]; };
    assert.match((await press(yes, CY))[1].content, /Only .* can answer/);
    assert.match((await press(yes, ANN))[1].content, /Only .* can answer/, 'also not the one who asked');
    assert.match((await press(no, BO))[1].embeds[0].data.description, /declined/);
    assert.deepEqual(db.rows('pokemon_trades'), []);
    const [kind, started] = await press(yes, BO);
    assert.equal(kind, 'update');
    assert.match(started.embeds[0].data.description, /trade confirm/);
    assert.equal(db.rows('pokemon_trades').length, 1);

    await run(ANN, 'trade', 'offer', { number: 1 });
    const second = await run(BO, 'trade', 'offer', { number: 3 });
    assert.match(second.content, /Charmander \(level 5\).*Both of you can now send/);
    await run(ANN, 'trade', 'confirm');
    const done = await run(BO, 'trade', 'confirm');
    assert.match(done.embeds[0].data.description, /got Pikachu.*got Charmander/);
});

test('/pokemon market sell, remove, buy', async () => {
    assert.match((await run(ANN, 'market', 'sell', { number: 1, price: 40 })).embeds[0].data.description, /market remove listing_id:1/);
    assert.match((await run(BO, 'market', 'remove', { listing_id: 1 })).content, /not your listing/);
    assert.match((await run(ANN, 'market', 'remove', { listing_id: 1 })).content, /Pikachu is off the market/);
    await run(ANN, 'market', 'sell', { number: 1, price: 40 });
    assert.match((await run(BO, 'market', 'buy', { listing_id: 2 })).embeds[0].data.description, /purchased Pikachu for \*\*40\*\*/);
    assert.equal(owner(1), BO);
});
