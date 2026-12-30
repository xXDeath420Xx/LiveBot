import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { miniSql } from './fixtures/mini-mysql.js';

/*
 * GAME-39 and GAME-50: a duel moves gold and never makes it, only the two it is about can decline it, running from a fight keeps the wounds,
 * and /rpg rest and its neighbours use the character of the server you are in. The managers are the real ones, the tables are in memory.
 */
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
const HERE = '900000000000000001', THERE = '900000000000000002';
const A = '100000000000000001', B = '100000000000000002', C = '100000000000000003';
let db;
beforeEach(() => {
    db = miniSql({
        dnd_characters: { auto: 'character_id', rows: [
            { character_id: 1, user_id: A, guild_id: HERE, character_name: 'Ayla', class: 'fighter', level: 3, health: 30, max_health: 30, gold: 100, created_at: new Date('2026-01-01') },
            { character_id: 2, user_id: B, guild_id: HERE, character_name: 'Bram', class: 'rogue', level: 3, health: 30, max_health: 30, gold: 40, created_at: new Date('2026-01-01') },
            { character_id: 3, user_id: A, guild_id: THERE, character_name: 'Zed', class: 'wizard', level: 1, health: 3, max_health: 8, gold: 0, created_at: new Date('2026-06-01'), inspiration: 1 },
        ] },
        dnd_pvp_matches: { auto: 'match_id', defaults: { wager_gold: 0, winner_id: null, board_channel_id: null, board_message_id: null } },
        dnd_pvp_stats: { auto: 'id', unique: [['character_id', 'guild_id']], defaults: { elo_rating: 1000, wins: 0, losses: 0, win_streak: 0, best_streak: 0 }, rows: [{ character_id: 1, guild_id: HERE }, { character_id: 2, guild_id: HERE }] },
        dnd_enemies: { rows: [{ enemy_id: 1, enemy_name: 'Bear', level: 1, health: 500, damage: 10, exp_reward: 10, gold_reward: 5 }] },
        dnd_battles: { auto: 'battle_id' },
        dnd_character_quests: {}, dnd_quests: {},
    });
    db.on(/dnd_(active_)?conditions|dnd_achievements|dnd_character_achievements|total_monsters_killed|total_damage_dealt|gold_earned|deaths|achievement|GROUP BY/, () => []);
    pool.execute = pool.query = db.execute; pool.getConnection = db.getConnection;
});
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { default: Duels } = await import('../core/rpg-pvp-manager.js');
const { default: RPGCombatManager } = await import('../core/rpg-combat-manager.js');
const { default: RPGCharacterManager } = await import('../core/rpg-character-manager.js');
const { buildPvpBoardEmbed } = await import('../commands/games/rpg/handlers/pvpBoard.js');
const { handleCondition, handleRest } = await import('../commands/games/rpg/handlers/index.js');
const gold = (id) => db.rows('dnd_characters').find((c) => c.character_id === id).gold;
const setGold = (id, n) => pool.execute('UPDATE dnd_characters SET gold = ? WHERE character_id = ?', [n, id]);
const challenge = (bet) => Duels.createMatch(HERE, { userId: A, characterId: 1 }, { userId: B, characterId: 2 }, 'duel', bet);

test('a bet both can pay changes hands once, also when the last blow is clicked twice', async () => {
    const { match_id } = await challenge(40);
    await Duels.acceptMatch(match_id, B, HERE);
    const both = await Promise.allSettled([Duels.endMatch(match_id, 1), Duels.endMatch(match_id, 1)]);
    assert.equal(both.filter((r) => r.status === 'fulfilled').length, 1);
    assert.deepEqual([gold(1), gold(2)], [140, 0]);
    assert.deepEqual(db.rows('dnd_pvp_stats').map((s) => [s.character_id, s.wins, s.losses]), [[1, 1, 0], [2, 0, 1]]);
});

test('nobody accepts a bet one of the two cannot pay', async () => {
    const tooMuch = await challenge(50);
    await assert.rejects(Duels.acceptMatch(tooMuch.match_id, B, HERE), /You need 50 gold for this bet and have 40/);
    const fine = await challenge(40);
    await setGold(1, 10);
    await assert.rejects(Duels.acceptMatch(fine.match_id, B, HERE), /Ayla no longer has the 40 gold/);
    assert.ok(db.rows('dnd_pvp_matches').every((m) => m.status === 'pending'));
});

test('whoever spent the bet during the duel pays what is left, and the winner gets no more than that', async () => {
    const { match_id } = await challenge(40);
    await Duels.acceptMatch(match_id, B, HERE);
    await setGold(2, 15);
    const result = await Duels.endMatch(match_id, 1);
    assert.deepEqual([gold(1), gold(2)], [115, 0]);
    assert.equal(gold(1) + gold(2), 115, 'no gold out of nothing');
    const state = { challenger: { characterId: 1, name: 'Ayla', hp: 5, maxHp: 30 }, defender: { characterId: 2, name: 'Bram', hp: 0, maxHp: 30 }, round: 3, log: [] };
    const bet = buildPvpBoardEmbed(state, { ended: true, result }).data.fields.find((f) => f.name === 'Bet');
    assert.match(bet.value, /15 gold to the winner\. The bet was 40/);
});

test('a challenge is declined by the one who got it or taken back by the one who made it, not by others', async () => {
    const one = await challenge(0), two = await challenge(0);
    await assert.rejects(Duels.declineMatch(one.match_id, C, HERE), /between two other people/);
    await Duels.declineMatch(one.match_id, B, HERE);
    await Duels.declineMatch(two.match_id, A, HERE);
    assert.deepEqual(db.rows('dnd_pvp_matches').map((m) => m.status), ['declined', 'declined']);
});

test('a challenge is only found in the server it was made in', async () => {
    const { match_id } = await challenge(0);
    await assert.rejects(Duels.acceptMatch(match_id, B, THERE), /not found/);
    await assert.rejects(Duels.declineMatch(match_id, B, THERE), /not found/);
    assert.equal(db.rows('dnd_pvp_matches')[0].status, 'pending');
    assert.equal((await Duels.acceptMatch(match_id, B, HERE)).status, 'active');
});

test('running from a fight keeps the wounds', async (t) => {
    const manager = { calculateDamage: async () => 5, calculateDefense: async () => 0, addGold: async () => {}, addExperience: async () => ({}) };
    const combat = new RPGCombatManager({}, manager);
    await combat.startBattle(1, 1);
    await combat.attack(1);
    const left = db.rows('dnd_battles')[0].character_health;
    assert.ok(left < 30);
    t.mock.method(Math, 'random', () => 0.1);
    const fled = await combat.flee(1);
    assert.equal(fled.status, 'fled');
    assert.equal(db.rows('dnd_characters')[0].health, left);
    assert.equal(db.rows('dnd_battles')[0].status, 'fled');
    await assert.rejects(combat.endBattle(1, 'victory'), /already over/);
});

test('rest, death saves, exhaustion and inspiration use the character of this server', async () => {
    const manager = new RPGCharacterManager({});
    const asked = [];
    manager.shortRest = async (id) => { asked.push(id); return { previousHP: 1, newHP: 2, hitDiceSpent: 0, hitDiceRemaining: 1, healingRolls: [], totalHealing: 1 }; };
    manager.makeDeathSave = async (id) => { asked.push(id); return { error: 'You are not dying.' }; };
    const said = [];
    const ctx = () => ({ user: { id: A }, guild: { id: HERE }, guildId: HERE, options: { getString: () => null, getInteger: () => null }, deferReply: async () => {}, reply: async (p) => said.push(p), editReply: async (p) => said.push(p) });
    await handleRest(ctx(), 'short', manager);
    await handleCondition(ctx(), 'deathsave', manager);
    await handleCondition(ctx(), 'exhaustion', manager);
    await handleCondition(ctx(), 'inspiration', manager);
    assert.deepEqual(asked, [1, 1]);
    for (const i of [0, 2, 3]) assert.match(said[i].embeds[0].data.description, /Ayla/);
    assert.equal(await manager.getActiveCharacter(C, HERE), null);
});

test('gold can only be spent while it is there', async () => {
    const manager = new RPGCharacterManager({});
    const twice = await Promise.allSettled([manager.removeGold(2, 30), manager.removeGold(2, 30)]);
    assert.equal(twice.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(gold(2), 10);
});
