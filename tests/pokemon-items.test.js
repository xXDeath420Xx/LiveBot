import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Collection } from 'discord.js';
import pool from '../utils/db.js';
import { miniSql } from './fixtures/mini-mysql.js';
import { plainName, sameName, defaultMoveset } from '../core/pokemon-logic.js';
import { pickWild, RARE_CHANCE } from '../core/pokemon-spawns.js';

/*
 * GAME-55 and GAME-56: Pokecoins buy something, candies and stones do something, a Pokemon is let go only after a question, rare kinds appear in
 * chat, and a name counts without its signs. The tables are in memory with real row locks (fixtures/mini-mysql.js); the commands run through
 * the real /pokemon.
 */
const G = '100000000000000001';
const [ANN, BO] = ['100000000000000010', '100000000000000011'];
const KINDS = [
    // id, name, evolution_from, evolution_to, evolution_level
    [4, 'Charmander', null, 5, 16], [5, 'Charmeleon', 4, 6, 36], [6, 'Charizard', 5, null, null],
    [25, 'Pikachu', null, 26, null], [26, 'Raichu', 25, null, null], [172, 'Pichu', null, 25, null],
    [133, 'Eevee', null, null, null], [134, 'Vaporeon', 133, null, null], [135, 'Jolteon', 133, null, null], [700, 'Sylveon', 133, null, null],
    [281, 'Kirlia', 280, 475, 30], [282, 'Gardevoir', 281, null, null], [475, 'Gallade', 281, null, null], [669, 'Flabébé', null, 670, null],
];
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
let db;
beforeEach(() => {
    const mon = (id, user_id, pokemon_id, level, over = {}) => ({ id, user_id, guild_id: G, pokemon_id, level, ...over });
    db = miniSql({
        user_pokemon: { auto: 'id', defaults: { nickname: null, moves: null, level: 1, xp: 0, is_selected: 0, is_favorite: 0, is_shiny: 0 }, rows: [
            mon(1, ANN, 4, 15), mon(2, ANN, 133, 3), mon(3, ANN, 25, 1), mon(4, ANN, 281, 30), mon(5, BO, 172, 2),
            mon(6, ANN, 4, 8, { moves: JSON.stringify(defaultMoveset(4, 8)) }),
            mon(7, ANN, 5, 36, { moves: '["Fire Fang","Fire Spin","Slash","Flamethrower"]' }), mon(8, ANN, 5, 36)] },
        pokemon_data: { rows: KINDS.map(([id, name, evolution_from, evolution_to, evolution_level]) => ({ id, name, type1: 'x', type2: null, evolution_from, evolution_to, evolution_level })) },
        pokemon_spawns: { auto: 'id' },
        user_pokedex: { unique: [['user_id', 'guild_id', 'pokemon_id']], defaults: { times_caught: 0 } },
        user_inventory: { unique: [['user_id', 'guild_id']], defaults: { pokecoins: 0, pokeballs: 5, greatballs: 0, ultraballs: 0, masterballs: 0, rare_candies: 0, evolution_stones: 0 },
            rows: [{ user_id: ANN, guild_id: G, pokecoins: 1000, rare_candies: 2 }] },
    });
    pool.execute = pool.query = db.execute; pool.getConnection = db.getConnection;
});
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const items = await import('../core/pokemon-items.js');
const { default: command } = await import('../commands/games/pokemon.js');
const { handleAreYouSure } = await import('../interactions/buttons/are_you_sure.js');
const mon = (id) => db.rows('user_pokemon').find((p) => p.id === id);
const purse = (userId = ANN) => db.rows('user_inventory').find((r) => r.user_id === userId);
const person = (id) => ({ id, username: `u${id.slice(-2)}`, bot: false });
async function run(userId, sub, options = {}) {
    const said = [];
    await command.execute({
        guild: { id: G, members: { cache: new Map() } }, guildId: G, channel: { id: 'c1' }, user: person(userId), memberPermissions: { has: () => false },
        options: { getSubcommand: () => sub, getSubcommandGroup: () => null, getInteger: (n) => options[n] ?? null, getString: (n) => options[n] ?? null },
        reply: async (m) => { said.push(m); }, editReply: async (m) => { said.push(m); },
    });
    const m = said.at(-1);
    return Object.assign(m, { text: m.content || m.embeds.map((e) => `${e.data.title}\n${e.data.description || ''}`).join('\n') });
}

test('the shop shows what there is and sells it, as long as the coins last', async () => {
    const shop = await run(ANN, 'shop');
    for (const i of items.SHOP) assert.ok(shop.text.includes(`**${i.name}**: ${i.price} Pokecoins`), i.name);
    assert.match(shop.text, /You have \*\*1000\*\* Pokecoins/);
    assert.equal(items.SHOP.some((i) => i.key === 'masterball'), false, 'a Master Ball is only ever found');

    assert.equal((await run(ANN, 'shop', { item: 'greatball', amount: 2 })).text, 'You bought 2 Great Balls for 300 Pokecoins. You have 2 now, and 700 Pokecoins left.');
    assert.equal((await run(ANN, 'shop', { item: 'stone' })).text, 'You bought 1 Evolution Stone for 500 Pokecoins. You have 1 now, and 200 Pokecoins left.');
    const no = await run(ANN, 'shop', { item: 'ultraball' });
    assert.equal(no.text, '1 Ultra Ball costs 300 Pokecoins, and you have 200. `/pokemon daily` gives 500 every day.');
    assert.equal(no.ephemeral, true);
    assert.match((await run(BO, 'shop', { item: 'pokeball', amount: 3 })).text, /^3 Poké Balls cost 150 Pokecoins, and you have 0\./, 'somebody without an inventory gets one');
    assert.deepEqual([purse().pokecoins, purse().ultraballs, purse(BO).pokeballs], [200, 0, 5]);
});

test('two purchases at once with coins for one: one goes through', async () => {
    const r = await Promise.all([1, 2].map(() => items.buy({ guildId: G, userId: ANN, key: 'candy', amount: 3 })));
    assert.deepEqual(r.map((x) => x.ok).sort(), [false, true]);
    assert.deepEqual([purse().pokecoins, purse().rare_candies], [250, 5]);
});

test('a candy is a level: moves are learned on the way, an older Pokemon without a moveset stays without', async () => {
    const before = JSON.parse(mon(6).moves);
    assert.match((await run(ANN, 'candy', { number: 6, amount: 2 })).text, /^Your Charmander is level 10 now\.$/);
    assert.deepEqual([mon(6).level, mon(6).xp, purse().rare_candies, JSON.parse(mon(6).moves)], [10, 0, 0, before]);
    assert.equal((await run(ANN, 'candy', { number: 6 })).text, 'You have no Rare Candies. `/pokemon shop item:Rare Candy` buys one for 250 Pokecoins.');

    await items.buy({ guildId: G, userId: ANN, key: 'candy', amount: 4 });
    const learned = await run(ANN, 'candy', { number: 6, amount: 4 });
    assert.match(learned.text, /level 14 now\.\nCharmander .*(learned|forgot)/s);
    assert.deepEqual(JSON.parse(mon(6).moves), defaultMoveset(4, 14), 'what one caught at that level would know');

    await db.execute('UPDATE user_inventory SET rare_candies = 1 WHERE user_id = ?', [ANN]);
    assert.match((await run(ANN, 'candy', { number: 1, amount: 2 })).text, /^You have only 1 Rare Candy\./);
    assert.equal((await run(ANN, 'candy', { number: 1 })).text, 'Your Charmander is level 16 now.');
    assert.equal(mon(1).moves, null);
    assert.equal((await run(ANN, 'candy', { number: 5 })).text, 'You don\'t own a Pokemon with that number.');
    assert.equal(mon(5).level, 2);
});

test('evolving by level is as before; where a kind has a choice it is asked for', async () => {
    assert.equal((await run(ANN, 'evolve', { number: 1 })).text, 'Charmander needs to be level 16 to evolve! (Current: 15)');
    await run(ANN, 'candy', { number: 1 });
    assert.equal((await run(ANN, 'evolve', { number: 1 })).text, 'Congratulations!\nYour Charmander evolved into Charmeleon!');
    assert.deepEqual([mon(1).pokemon_id, mon(1).moves, purse().evolution_stones], [5, null, 0]);

    assert.equal((await run(ANN, 'evolve', { number: 4 })).text, 'Kirlia can become Gardevoir or Gallade. Say which: `/pokemon evolve number:4 into:Gardevoir`');
    assert.match((await run(ANN, 'evolve', { number: 4, into: 'Raichu' })).text, /^Kirlia can become Gardevoir or Gallade/);
    assert.equal(mon(4).pokemon_id, 281);
    assert.match((await run(ANN, 'evolve', { number: 4, into: 'gardevoir' })).text, /evolved into Gardevoir!$/);
    assert.equal(mon(4).pokemon_id, 282);
    assert.equal((await run(ANN, 'evolve', { number: 4 })).text, 'Gardevoir cannot evolve!');
});

test('a new form brings its moves; an older Pokemon, which has no moveset, is left alone', async () => {
    assert.equal((await run(ANN, 'evolve', { number: 7 })).text,
        'Congratulations!\nYour Charmeleon evolved into Charizard!\nCharizard forgot Fire Fang to make room.\nCharizard learned **Air Slash**!');
    assert.equal(mon(7).moves, '["Fire Spin","Slash","Flamethrower","Air Slash"]');
    await run(ANN, 'evolve', { number: 8 });
    assert.deepEqual([mon(8).pokemon_id, mon(8).moves], [6, null]);
});

test('Eevee and the other kinds without a level evolve with a stone, and only with one', async () => {
    // One sentence says what is missing and where it is, before anything else is asked.
    for (const into of [undefined, 'jolteon']) {
        assert.equal((await run(ANN, 'evolve', { number: 2, into })).text, 'Eevee needs an Evolution Stone to evolve, and you have none: `/pokemon shop item:Evolution Stone` buys one for 500 Pokecoins.');
    }
    assert.match((await run(BO, 'evolve', { number: 5 })).text, /^Pichu needs an Evolution Stone to evolve, and you have none: /);
    assert.deepEqual([mon(2).pokemon_id, mon(5).pokemon_id], [133, 172]);

    await run(ANN, 'shop', { item: 'stone', amount: 2 });
    assert.match((await run(ANN, 'evolve', { number: 2 })).text, /^Eevee can become Vaporeon, Jolteon or Sylveon\./);
    assert.equal((await run(ANN, 'evolve', { number: 2, into: 'jolteon' })).text, 'Congratulations!\nYour Eevee evolved into Jolteon!\nThe Evolution Stone is used up.');
    assert.deepEqual([mon(2).pokemon_id, purse().evolution_stones], [135, 1]);

    // Sent twice at the same moment: one stone, one step.
    const twice = await Promise.all([1, 2].map(() => items.evolve({ guildId: G, userId: ANN, id: 3 })));
    assert.deepEqual(twice.map((r) => r.ok).sort(), [false, true]);
    assert.deepEqual([mon(3).pokemon_id, purse().evolution_stones], [26, 0]);
});

test('until the column for the stones is there, everything else works', async () => {
    const gone = () => { throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' }); };
    db.on(/evolution_stones/, gone);
    assert.match((await run(ANN, 'evolve', { number: 3 })).text, /^Pikachu needs an Evolution Stone/);
    assert.equal((await run(ANN, 'shop', { item: 'stone' })).text, 'Evolution Stones are not here yet. Try again in a few minutes.');
    assert.match((await run(ANN, 'shop', { item: 'pokeball' })).text, /^You bought 1 Poké Ball/);
    assert.deepEqual([mon(3).pokemon_id, purse().pokecoins], [25, 950]);
});

test('letting a Pokemon go asks first', async () => {
    await db.execute('UPDATE user_pokemon SET is_favorite = 1, nickname = ?, is_shiny = 1 WHERE id = 3', ['Sparky']);
    const asked = await run(ANN, 'release', { number: 3 });
    assert.equal(asked.text, 'Let **Pikachu** "Sparky" go? It is your #3, level 1, shiny. It is one of your favorites. Nothing brings it back.');
    assert.deepEqual(asked.allowedMentions, { parse: [] });
    assert.ok(mon(3));
    const [yes, no] = asked.components[0].components.map((b) => b.data.custom_id);
    const press = async (customId, userId = ANN) => { let out; await handleAreYouSure({ customId, guildId: G, user: person(userId), reply: async (m) => { out = m; }, update: async (m) => { out = m; } }); return out.content; };
    assert.equal(await press(yes, BO), 'This question was for somebody else.');
    assert.equal(await press(no), 'Cancelled. Nothing was changed.');
    assert.ok(mon(3));
    assert.equal(await press(yes), 'You released Pikachu. Goodbye, friend!');
    assert.equal(mon(3), undefined);

    // It changed hands between the question and the answer.
    const again = (await run(ANN, 'release', { number: 2 })).components[0].components[0].data.custom_id;
    await db.execute('UPDATE user_pokemon SET user_id = ? WHERE id = 2', [BO]);
    assert.equal(await press(again), 'You don\'t own a Pokemon with that number.');
    assert.equal(mon(2).user_id, BO);
    assert.equal((await run(ANN, 'release', { number: 5 })).text, 'You don\'t own a Pokemon with that number.');
});

test('a name counts without its signs', async () => {
    const right = { 'Flabébé': ['Flabébé', 'flabebe', 'FLABEBE '], 'Mr. Mime': ['mr mime', 'Mr.Mime', 'mrmime'], 'Farfetch\'d': ['farfetchd', 'Farfetch’d'], 'Ho-oh': ['ho oh', 'hooh'],
        'Nidoran♀': ['nidoran', 'Nidoran♀', 'nidoran f', 'nidoran female', 'nidoran ♀️'], 'Nidoran♂': ['nidoran', 'nidoran-m', 'nidoran male'],
        'Type: Null': ['type null'], 'Zygarde50% Forme': ['zygarde', 'Zygarde50% Forme'], Porygon2: ['porygon2', 'porygon 2'] };
    for (const [name, typed] of Object.entries(right)) for (const t of typed) assert.equal(sameName(t, name), true, `${t} is ${name}`);
    const wrong = [['', 'Mew'], ['...', 'Mew'], ['nidoran m', 'Nidoran♀'], ['nidoran♀', 'Nidoran♂'], ['porygon', 'Porygon2'], ['mewtwo', 'Mew'], ['mew', 'Mewtwo'], ['zygarde50', 'Zygarde50% Forme'], [null, 'Mew']];
    for (const [t, name] of wrong) assert.equal(sameName(t, name), false, `${t} is not ${name}`);
    assert.equal(plainName('Flabébé'), 'flabebe');

    db.insert('pokemon_spawns', { guild_id: G, channel_id: 'c1', pokemon_id: 669, is_shiny: 0 });
    assert.match((await run(BO, 'catch', { name: 'floette' })).text, /not the right Pokemon/);
    assert.match((await run(BO, 'catch', { name: 'flabebe' })).text, /caught Flabébé!/);
    assert.equal(db.rows('user_pokemon').at(-1).pokemon_id, 669);
    assert.match((await run(BO, 'index', { search: 'flabe' })).embeds[0].data.description, /Flabébé.*Caught 1x/);
    assert.equal((await run(BO, 'index', { search: '!!' })).text, 'No Pokemon found matching "!!".');
});

test('one wild Pokemon in ten is of a kind that is hard to catch', async () => {
    const asked = [];
    const answer = { execute: async (sql) => { asked.push(sql); return [[{ id: 1 }]]; } };
    await pickWild(answer, () => RARE_CHANCE - 0.001); await pickWild(answer, () => RARE_CHANCE);
    assert.equal(RARE_CHANCE, 0.1);
    assert.match(asked[0], /catch_rate <= 45 /); assert.match(asked[1], /catch_rate > 45 /);
    assert.equal(await pickWild({ execute: async () => [[]] }), null);
});

test('typed lines reach the new options', async () => {
    const { buildIndex, resolve, parseOptions, validateOptions } = await import('../core/universal-commands.js');
    buildIndex({ commands: new Collection([['pokemon', command]]) });
    const read = (line) => { const hit = resolve(line.split(' ')); const values = parseOptions(hit.entry.options, hit.rest, { guild: null }, hit.path); return [values, validateOptions(hit.entry.options, values, { guild: null }) || null]; };
    assert.deepEqual(read('pokemon shop'), [{}, null]);
    assert.deepEqual(read('pokemon shop item:Evolution Stone amount:2'), [{ item: 'stone', amount: '2' }, null]);
    assert.deepEqual(read('pokemon shop great ball 2'), [{ item: 'greatball', amount: '2' }, null]);
    assert.deepEqual(read('pokemon candy 12 3'), [{ number: '12', amount: '3' }, null]);
    assert.deepEqual(read('pokemon evolve 12 vaporeon'), [{ number: '12', into: 'vaporeon' }, null]);
    assert.deepEqual(read('pokemon catch Type: Null'), [{ name: 'Type: Null' }, null]);
    assert.ok(read('pokemon shop item:bicycle')[1], 'something the shop does not have is refused');
});
