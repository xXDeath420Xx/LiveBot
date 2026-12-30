// Coins, items and moves when two presses of one person arrive in the same moment: a claim pays once, a refund comes back once, an item is
// sold once, a move is one move. The managers and commands are the real ones, the tables are in memory and really interleave.
import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { miniSql } from './fixtures/mini-mysql.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { runFish, runBakery } = await import('../core/catbot/game-runner.js');
const { bakeryCost } = await import('../core/catbot/minigames.js');
const { buyPerk, refundPerk, getPerk } = await import('../core/catbot/catnip.js');
const { default: digimon } = await import('../commands/games/digimon.js');
const { default: pokemon } = await import('../commands/games/pokemon.js');
const { default: Characters, payOut } = await import('../core/rpg-character-manager.js');
const { default: Shop } = await import('../core/rpg-shop-manager.js');
const { default: Combat } = await import('../core/rpg-combat-manager.js');
const { default: Duels } = await import('../core/rpg-pvp-manager.js');
const { default: Dungeons } = await import('../core/rpg-dungeon-manager.js');
const { default: State } = await import('../core/rpg-state-manager.js');
const { default: Boards } = await import('../core/rpg-leaderboard-manager.js');
Object.assign(Boards, { trackStat() {}, trackAchievements() {}, trackKill() {} });   // boards are not what this is about

const G = '100000000000000001', ANN = '300000000000000011';
const both = (work) => Promise.all([work(), work()]);
const settled = async (work) => (await Promise.allSettled([work(), work()])).map((r) => (r.status === 'fulfilled' ? 'done' : r.reason.message));
function tables(spec, answers = []) {
    const db = miniSql(spec);
    const known = new RegExp(`\\b(${Object.keys(spec).join('|')})\\b`);
    for (const [re, rows] of answers) db.on(re, () => rows);
    const execute = async (sql, params) => (answers.some(([re]) => re.test(sql.replace(/\s+/g, ' '))) || known.test(sql) ? db.execute(sql, params) : [/^\s*select/i.test(sql) ? [] : { affectedRows: 1, insertId: 1 }]);
    pool.execute = pool.query = execute;
    pool.getConnection = db.getConnection;
    return db;
}
function press(options = {}) {
    const said = [];
    const say = async (m) => { said.push(typeof m === 'string' ? m : m.content ?? JSON.stringify(m.embeds?.[0])); };
    return { said, guildId: G, guild: { id: G }, user: { id: ANN, username: 'ann' }, member: { displayName: 'ann' }, reply: say, editReply: say, followUp: say, deferReply: async () => {},
        options: { getSubcommand: () => options.sub, getSubcommandGroup: () => null, getString: (n) => options[n] ?? null, getInteger: (n) => options[n] ?? null, getUser: () => null } };
}

const cat = (coins, profile = {}, perks = []) => tables({
    catbot_wallets: { unique: [['guild_id', 'user_id']], defaults: { lifetime: 0 }, rows: [{ guild_id: G, user_id: ANN, coins, lifetime: 0 }] },
    catbot_game_profile: { unique: [['guild_id', 'user_id']], defaults: { cookies: 0, bakery_level: 0, bakery_at: 0, fish_caught: 0, best_fish: null, last_fish_at: 0, best_pig: 0 }, rows: [{ guild_id: G, user_id: ANN, cookies: 0, bakery_level: 0, bakery_at: 0, fish_caught: 0, best_fish: null, last_fish_at: 0, best_pig: 0, ...profile }] },
    catbot_catnip: { unique: [['guild_id', 'user_id', 'perk_id']], rows: perks.map(([perk_id, level]) => ({ guild_id: G, user_id: ANN, perk_id, level, active: 0 })) },
});
const coins = (db) => db.rows('catbot_wallets')[0].coins;

test('cat games: one fish per cast, the bakery is emptied once, two upgrades are two levels at two prices', async () => {
    let db = cat(0);
    await both(() => runFish(press()));
    assert.equal(db.rows('catbot_game_profile')[0].fish_caught, 1);

    db = cat(0, { bakery_level: 2, bakery_at: Date.now() - 3600000, cookies: 7 });
    await both(() => runBakery(press(), 'collect'));
    const baked = db.rows('catbot_game_profile')[0].cookies - 7;
    assert.ok(baked > 0);
    assert.equal(coins(db), baked);

    db = cat(bakeryCost(0) + bakeryCost(1), {});
    await both(() => runBakery(press(), 'upgrade'));
    assert.deepEqual([db.rows('catbot_game_profile')[0].bakery_level, coins(db)], [2, 0]);
});

test('cat perks: a refund comes back once, and the second level costs what the second level costs', async () => {
    let db = cat(0, {}, [['twin_cats', 2]]);
    const back = (await both(() => refundPerk(G, ANN, 'twin_cats'))).filter((r) => r.ok);
    assert.equal(back.length, 1);
    assert.equal(coins(db), back[0].refund);
    const perk = getPerk('twin_cats');
    db = cat(perk.cost(1) + perk.cost(2));
    await both(() => buyPerk(G, ANN, 'twin_cats'));
    assert.deepEqual([db.rows('catbot_catnip')[0].level, coins(db)], [2, 0]);
});

test('Digimon and Pokemon: the daily pays once, a trip is one trip, there is one starter', async () => {
    const partner = { id: 1, guild_id: G, user_id: ANN, digimon_id: 5, name: 'Agumon', stage: 'Rookie', levels: '["Rookie"]', attributes: '["Vaccine"]', fields: '[]', skills: '[]', card_dps: '[]', card_keywords: '[]', card_inherited: null,
        level: 3, xp: 0, hunger: 0, strength: 2, team_slot: 1, is_partner: 1, hunger_at: Date.now(), strength_at: Date.now(), aged_at: Date.now(), age_ms: 0, care_mistakes: 0, total_mistakes: 0, last_trained_at: 0, forms: '{}' };
    let db = tables({ digimon_inventory: { unique: [['guild_id', 'user_id']], defaults: { bits: 0, meat: 0, last_daily_at: null, last_explore_at: null }, rows: [] } }, [[/FROM user_digimon u JOIN/, [partner]]]);
    await both(() => digimon.execute(press({ sub: 'daily' })));
    assert.deepEqual([db.rows('digimon_inventory')[0].bits, db.rows('digimon_inventory')[0].meat], [150, 3]);
    await both(() => digimon.execute(press({ sub: 'explore' })));
    assert.equal(db.log.filter((s) => /SET last_explore_at/.test(s)).length, 1);

    db = tables({
        user_inventory: { unique: [['user_id', 'guild_id']], defaults: { pokecoins: 0, pokeballs: 5, last_daily: null }, rows: [{ user_id: ANN, guild_id: G, pokecoins: 0, pokeballs: 0, last_daily: null }] },
        user_pokemon: { auto: 'id', defaults: { xp: 0, moves: null }, rows: [] },
    }, [[/FROM pokemon_data/, [{ id: 4, name: 'Charmander', type1: 'fire', type2: null }]]]);
    db.on(/UNIX_TIMESTAMP\(last_daily\)/, () => db.rows('user_inventory').map((r) => ({ ...r, last_daily_unix: r.last_daily ? Math.floor(new Date(r.last_daily) / 1000) : null })));
    await both(() => pokemon.execute(press({ sub: 'daily' })));
    assert.deepEqual([db.rows('user_inventory')[0].pokecoins, db.rows('user_inventory')[0].pokeballs], [500, 5]);
    await both(() => pokemon.execute(press({ sub: 'start', starter: 'Charmander' })));
    assert.equal(db.rows('user_pokemon').length, 1);
});

const world = (over = {}) => tables({
    dnd_characters: { auto: 'character_id', rows: [{ character_id: 1, user_id: ANN, guild_id: G, character_name: 'Ayla', class: 'fighter', level: 1, experience: 0, health: 30, max_health: 30, gold: 100 }, { character_id: 2, user_id: '2', guild_id: G, character_name: 'Bram', class: 'rogue', level: 1, experience: 0, health: 30, max_health: 30, gold: 100 }] },
    dnd_items: { rows: [{ item_id: 7, item_name: 'Potion', item_type: 'potion', value: 20 }] },
    dnd_shops: { rows: [{ shop_id: 1, item_id: 7, zone: 'town', price: 10, stock: 1 }] },
    dnd_inventory: { auto: 'inventory_id', rows: [] },
    dnd_enemies: { rows: [{ enemy_id: 1, enemy_name: 'Bear', level: 1, health: 500, damage: 10, exp_reward: 0, gold_reward: 0 }] },
    dnd_battles: { auto: 'battle_id', rows: [{ battle_id: 1, character_id: 1, enemy_id: 1, character_health: 30, enemy_health: 500, turn: 1, status: 'ongoing' }] },
    ...over,
}, [[/dnd_(active_)?conditions/, []]]);
const gold = (db, id = 1) => db.rows('dnd_characters').find((c) => c.character_id === id).gold;
const bag = (db, id = 1) => db.rows('dnd_inventory').filter((i) => i.character_id === id).map((i) => i.quantity);

test('RPG: the last potion is sold once and bought once; two new ones share a row; gold is spent only while it is there', async () => {
    const characters = new Characters(null), shop = new Shop(null, characters);
    let db = world({ dnd_inventory: { auto: 'inventory_id', rows: [{ inventory_id: 1, character_id: 1, item_id: 7, quantity: 1, equipped: 0 }] } });
    assert.deepEqual((await settled(() => shop.sellItem(1, 7))).sort(), ['Not enough items in inventory', 'done']);
    assert.deepEqual([gold(db), bag(db)], [110, []]);

    db = world();
    const bought = await Promise.allSettled([shop.buyItem(1, 7), shop.buyItem(2, 7)]);
    assert.equal(bought.filter((r) => r.status === 'fulfilled').length, 1);
    assert.deepEqual([db.rows('dnd_shops')[0].stock, gold(db, 1) + gold(db, 2), bag(db, 1).length + bag(db, 2).length], [0, 190, 1]);

    db = world();
    await both(() => payOut(1, async () => ({ items: [[7, 1]] })));
    assert.deepEqual(bag(db), [2]);
    await both(() => State.updateCharacterGold(1, -80));
    assert.equal(gold(db), 20);
});

test('RPG: one move at a time in a battle and in a duel, and a dungeon room is cleared once', async () => {
    const combat = new Combat(null, { calculateDamage: async () => 10, calculateDefense: async () => 0 });
    let db = world();
    assert.deepEqual((await settled(() => combat.attack(1))).sort(), ['Your last move is still being played.', 'done']);
    assert.equal(db.rows('dnd_battles')[0].turn, 2);
    assert.deepEqual(await settled(async () => { await combat.attack(1); }).then((r) => r.filter((x) => x === 'done').length), 1, 'free again afterwards');

    Duels.getMatch = async () => ({ ...db.rows('dnd_pvp_matches')[0] });
    Duels._buildLiveCombatant = async (side, characterId) => ({ name: `c${characterId}`, hp: 30, maxHp: 30, ac: 10, damage: 5, defense: 0, attackBonus: 5 });
    Duels.getLiveState = async () => ({});
    db = world({ dnd_pvp_matches: { rows: [{ match_id: 1, guild_id: G, status: 'active', challenger_id: 1, defender_id: 2, challenger_user_id: ANN, defender_user_id: '2', challenger_hp: 30, defender_hp: 30, active_turn: '1', round_number: 1, defending: null, combat_log: '' }] } });
    assert.deepEqual((await settled(() => Duels.applyAction(1, 1, 'defend', null))).sort(), ['It is not your turn', 'done']);

    db = world({
        dnd_dungeon_runs: { rows: [{ run_id: 1, dungeon_id: 1, current_room: 1, status: 'active', total_exp: 0, total_gold: 0, rooms_cleared: 0, character_id: 1, difficulty: 'normal' }] },
        dnd_dungeons: { rows: [{ dungeon_id: 1, dungeon_name: 'Cave', total_rooms: 3 }] },
        dnd_dungeon_rooms: { rows: [1, 2, 3].map((room_number) => ({ dungeon_id: 1, room_number, room_type: 'treasure', enemies: '[]', loot_table: '[]' })) },
    });
    assert.deepEqual((await settled(() => Dungeons.completeRoom(1, { xp: 5, gold: 9 }))).sort(), ['You have cleared this room already.', 'done']);
    const [run] = db.rows('dnd_dungeon_runs');
    assert.deepEqual([run.current_room, run.total_gold, run.rooms_cleared], [2, 9, 1]);
});
