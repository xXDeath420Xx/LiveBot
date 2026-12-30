import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { miniSql } from './fixtures/mini-mysql.js';

/*
 * GAME-17: a quest can be finished. Defeating what it is about raises its progress (core/rpg-quest-goals.js), in /rpg combat, in a dungeon
 * and in the story; a finished quest is turned in once. The tables are in memory, the fight is the real combat manager.
 */
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
const QUESTS = ['Goblin Cleanup', 'Rats in the Cellar', 'Bandit Bounty', 'The Restless Dead', 'Spider’s Nest', 'Ogre Hunt', 'Tomb of the Wight', 'Slay the Dragon'];
let db;
beforeEach(() => {
    db = miniSql({
        dnd_quests: { rows: [...QUESTS, 'Something New'].map((quest_name, i) => ({ quest_id: i + 1, quest_name, required_level: 1, reward_exp: 50, reward_gold: 25, reward_item_id: null })) },
        dnd_character_quests: { auto: 'id', defaults: { status: 'active', progress: 0, completed_at: null, started_at: new Date() } },
        dnd_characters: { rows: [{ character_id: 7, character_name: 'Ayla', level: 5, experience: 0, gold: 0, constitution: 12, intelligence: 9, health: 80, max_health: 80, mana: 20, max_mana: 20 }] },
        dnd_enemies: { rows: [{ enemy_id: 1, enemy_name: 'Goblin', level: 1, health: 5, damage: 1, exp_reward: 10, gold_reward: 5 }, { enemy_id: 2, enemy_name: 'Wolf', level: 1, health: 5, damage: 1, exp_reward: 10, gold_reward: 5 }] },
        dnd_battles: { auto: 'battle_id', defaults: { status: 'ongoing', ended_at: null } },
        dnd_active_conditions: {}, dnd_conditions: {},
    });
    db.on(/dnd_(active_)?conditions|dnd_achievements|dnd_character_achievements|dnd_campaign|total_monsters_killed|total_damage_dealt|GROUP BY/, () => []);
    pool.execute = pool.query = db.execute; pool.getConnection = db.getConnection;
});
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { recordKills, goalOf, goalText, progressText, whereToFind } = await import('../core/rpg-quest-goals.js');
const { default: RPGQuestManager } = await import('../core/rpg-quest-manager.js');
const { default: RPGCombatManager } = await import('../core/rpg-combat-manager.js');
const purse = () => { const [c] = db.rows('dnd_characters'); return { gold: c.gold, xp: c.experience }; };
const characters = { calculateDamage: async () => 50, calculateDefense: async () => 0 };
const quests = new RPGQuestManager({}, characters);
const progress = (id) => db.rows('dnd_character_quests').find((q) => q.quest_id === id)?.progress;

test('every quest can be reached: the right enemies count, others do not', () => {
    const fallen = { 'Goblin Cleanup': ['Goblin', 'Goblin #2', 'Goblin Boss'], 'Rats in the Cellar': ['Giant Rat'], 'Bandit Bounty': ['Bandit #1'], 'The Restless Dead': ['Skeleton'], 'Spider’s Nest': ['Giant Spider'], 'Ogre Hunt': ['Ogre', 'Ogre (Boss)'], 'Tomb of the Wight': ['Wight'], 'Slay the Dragon': ['Young Dragon', 'Ancient Dragon'] };
    for (const quest_name of QUESTS) {
        const goal = goalOf({ quest_name });
        assert.equal(100 % goal.count, 0, `${quest_name}: the last one makes it exactly 100`);
        for (const name of fallen[quest_name]) assert.match(name, goal.match);
        for (const other of ['Wild Wolf', 'Bear', 'Dragon Cultist']) assert.doesNotMatch(other, goal.match, `${quest_name}: ${other}`);
    }
    assert.equal(goalText({ quest_name: 'Goblin Cleanup' }), 'Defeat 5 goblins');
    assert.equal(goalText({ quest_name: 'Ogre Hunt' }), 'Defeat 1 ogre');
    assert.equal(progressText({ quest_name: 'Goblin Cleanup' }, 60), '3 of 5 goblins');
    assert.equal(goalText({ quest_name: 'Something New' }), 'Defeat 5 enemies', 'a quest added later can be finished too');
});

test('five goblins, then the reward, once', async () => {
    await quests.startQuest(7, 1);
    await assert.rejects(quests.completeQuest(7, 1), /Not done yet: 0 of 5 goblins defeated\.\nGoblin \(level 1\): `\/rpg combat fight enemy_id:1`/);
    const combat = new RPGCombatManager({}, characters);
    let last;
    for (let i = 0; i < 5; i++) {
        await combat.startBattle(7, 1);
        last = await combat.attack(7);
        assert.equal(last.status, 'victory');
        assert.ok(last.playerDamage > 0, 'the reply can say how hard you hit');
        assert.equal(progress(1), (i + 1) * 20);
    }
    assert.match(last.rewards.quests[0], /Goblin Cleanup\*\* is done\. Turn it in with `\/rpg quest complete quest_id:1`/);
    await combat.startBattle(7, 2); await combat.attack(7);
    const before = purse();
    assert.deepEqual(before, { gold: 30, xp: 60 }, 'six fights');
    const both = await Promise.allSettled([quests.completeQuest(7, 1), quests.completeQuest(7, 1)]);
    assert.equal(both.filter((r) => r.status === 'fulfilled').length, 1);
    assert.deepEqual(purse(), { gold: before.gold + 25, xp: before.xp + 50 });
    assert.equal(db.rows('dnd_character_quests')[0].status, 'completed');
});

test('a quest says how to fight its enemies, also when they live in another zone than the character', async () => {
    const q = await import('../commands/games/rpg/handlers/index.js');
    const said = [];
    await q.handleQuest({ user: { id: '100000000000000001' }, guild: { id: '900000000000000001' }, guildId: '900000000000000001', options: { getInteger: () => 1 }, deferReply: async () => {}, editReply: async (p) => { said.push(p); } },
        'start', { getCharacter: async () => ({ character_id: 7, character_name: 'Ayla', level: 5, current_zone: 'swamp' }) }, quests);
    assert.match(said[0].embeds[0].data.fields[0].value, /^Defeat 5 goblins\..*\nGoblin \(level 1\): `\/rpg combat fight enemy_id:1`\nThen `\/rpg quest complete quest_id:1`/);
    assert.match(await whereToFind({ quest_name: 'Something New' }), /Any enemy/);
});

test('a dungeon room or a story fight counts all of its fallen, for every quest they belong to', async () => {
    await quests.startQuest(7, 1); await quests.startQuest(7, 3); await quests.startQuest(7, 6);
    const lines = await recordKills(7, ['Goblin #1', 'Goblin #2', 'Bandit', 'Wild Wolf']);
    assert.deepEqual([progress(1), progress(3), progress(6)], [40, 25, 0]);
    assert.deepEqual(lines, ['**Goblin Cleanup**: 2 of 5 goblins', '**Bandit Bounty**: 1 of 4 bandits']);
    assert.match((await recordKills(7, ['Ogre']))[0], /Ogre Hunt\*\* is done/);
    await recordKills(7, Array(9).fill('Goblin'));
    assert.equal(progress(1), 100, 'never more than done');
    assert.deepEqual(await recordKills(7, []), []);
});

test('a problem with the quests never costs the fight', async () => {
    pool.execute = async () => { throw new Error('down'); };
    assert.deepEqual(await recordKills(7, ['Goblin']), []);
});
