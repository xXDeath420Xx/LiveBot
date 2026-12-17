// H-876: D&D 5E ability score generation for /rpg characters (roll 4d6 drop lowest, standard array,
// 27-point buy), the one-time choice for older characters, and the button/menu flow that drives it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as G from '../core/rpg-stat-gen.js';
import { startStatSetup, handleStatsComponent, _sessions } from '../commands/games/rpg/handlers/stat-setup.js';

const seq = (...vals) => { let i = 0; return () => vals[i++ % vals.length]; };
// rng values for d6 faces: face = 1 + floor(v * 6)
const face = f => (f - 1) / 6 + 0.01;

test('4d6 drop lowest keeps the three highest dice', () => {
    const r = G.roll4d6DropLowest(seq(face(6), face(2), face(5), face(4)));
    assert.deepEqual(r.rolls, [6, 2, 5, 4]);
    assert.equal(r.dropped, 2);
    assert.equal(r.total, 15);
});

test('a roll is six scores, each 3 to 18, in rolled order', () => {
    const r = G.rollScores();
    assert.equal(r.scores.length, 6);
    assert.deepEqual(r.scores, r.details.map(d => d.total));
    for (const s of r.scores) assert.ok(s >= 3 && s <= 18);
});

test('a stored roll is reused for 24 hours, then a new one is made', () => {
    const now = 1_800_000_000_000;
    assert.equal(G.isRollReusable(now - 60_000, now), true);
    assert.equal(G.isRollReusable(now - G.ROLL_REUSE_MS + 1, now), true);
    assert.equal(G.isRollReusable(now - G.ROLL_REUSE_MS, now), false);
    assert.equal(G.isRollReusable(null, now), false);
});

test('scores are placed STR to CHA, each pool slot once, with undo', () => {
    const pool = [...G.STANDARD_ARRAY];
    let picks = {};
    assert.equal(G.nextAbility(picks), 'str');
    picks = G.pickScore(pool, picks, 0);          // STR 15
    assert.equal(G.pickScore(pool, picks, 0), null, 'the same slot cannot be used twice');
    assert.equal(G.pickScore(pool, picks, 9), null, 'no such slot');
    picks = G.pickScore(pool, picks, 5);          // DEX 8
    assert.deepEqual(G.remainingIndexes(pool, picks), [1, 2, 3, 4]);
    picks = G.unpickLast(picks);
    assert.equal(G.nextAbility(picks), 'dex');
    for (const i of [5, 1, 2, 3, 4]) picks = G.pickScore(pool, picks, i);
    assert.equal(G.nextAbility(picks), null);
    assert.deepEqual(G.baseStatsFromPicks(pool, picks), { str: 15, dex: 8, con: 14, int: 13, wis: 12, cha: 10 });
});

test('point buy: 27 points, scores 8 to 15, PHB costs', () => {
    let pb = G.newPointBuy();
    assert.equal(G.pointBuySpent(pb), 0);
    assert.equal(G.adjustPointBuy(pb, 'str', -1), null, 'not below 8');
    for (const a of ['str', 'dex', 'con']) for (let i = 0; i < 7; i++) pb = G.adjustPointBuy(pb, a, 1);
    assert.deepEqual([pb.str, pb.dex, pb.con], [15, 15, 15]);
    assert.equal(G.pointBuySpent(pb), 27);
    assert.equal(G.adjustPointBuy(pb, 'int', 1), null, 'over budget');
    assert.equal(G.adjustPointBuy(G.newPointBuy(), 'str', 2), null, 'one step at a time');
    let p2 = G.newPointBuy();
    for (let i = 0; i < 7; i++) p2 = G.adjustPointBuy(p2, 'wis', 1);
    assert.equal(G.adjustPointBuy(p2, 'wis', 1), null, 'not above 15');
    assert.equal(G.POINT_BUY_COST[14], 7);
});

test('an older character keeps level-scaled HP and gets AC 10 + DEX', () => {
    const c = { level: 5, health: 30, max_health: 40, constitution: 12, dexterity: 10 };
    const d = G.rebaseDerived(c, { con: 16, dex: 15 });    // CON mod +1 -> +3 over 5 levels
    assert.equal(d.hpDelta, 10);
    assert.equal(d.maxHealth, 50);
    assert.equal(d.health, 40);
    assert.equal(d.armorClass, 12);
    assert.equal(d.initiative, 2);
    const down = G.rebaseDerived({ level: 1, health: 0, max_health: 8, constitution: 14, dexterity: 10 }, { con: 8, dex: 10 });
    assert.equal(down.health, 0, 'a downed character stays at 0');
    assert.equal(down.maxHealth, 5);
    const low = G.rebaseDerived({ level: 1, health: 2, max_health: 8, constitution: 14, dexterity: 10 }, { con: 6, dex: 10 });
    assert.equal(low.health, 1, 'never knocked out by the change');
});

// ── the button/menu flow, with fake interactions ───────────────────────────────────────────────

function fakeManager({ roll = [14, 9, 16, 11, 13, 8] } = {}) {
    return {
        rollCalls: 0,
        async getStatRoll() {
            this.rollCalls++;
            return { scores: roll, details: roll.map(t => ({ rolls: [6, 4, 3, 1], dropped: 1, kept: [6, 4, 3], total: t })), rolledAt: Date.now(), reused: false };
        },
        applyRacialBonuses(base, race) {
            const bonuses = race === 'dwarf' ? { con: 2 } : {};
            const stats = { ...base };
            for (const [k, v] of Object.entries(bonuses)) stats[k] += v;
            return { stats, bonusesApplied: bonuses, traits: [], speed: 30, hpBonus: 0 };
        },
    };
}

function fakeInteraction(extra = {}) {
    const calls = { reply: [], update: [], followUp: [] };
    return {
        calls,
        user: { id: 'u1' }, guild: { id: 'g1' }, guildId: 'g1',
        replied: false, deferred: false,
        async reply(p) { calls.reply.push(p); this.replied = true; },
        async update(p) { calls.update.push(p); },
        async followUp(p) { calls.followUp.push(p); },
        ...extra,
    };
}

const ids = payload => payload.components.flatMap(r => r.components.map(c => c.data.custom_id));
async function click(token, action, arg, values, user = 'u1') {
    const i = fakeInteraction({ customId: `rpgstats:${token}:${action}${arg ? `:${arg}` : ''}`, values, user: { id: user } });
    await handleStatsComponent(i);
    return i;
}

test('create flow: roll, place six scores, confirm -> finish gets the placed base scores', async () => {
    _sessions.clear();
    const mgr = fakeManager();
    let finished = null;
    const start = fakeInteraction();
    await startStatSetup(start, mgr, {
        mode: 'create', species: 'dwarf', classInfo: { hitDie: 'd10' },
        finish: async (ci, r) => { finished = r; await ci.update({ content: 'done', embeds: [], components: [] }); },
    });
    assert.equal(start.calls.reply[0].ephemeral, true, 'the setup is private to the player');
    const token = [..._sessions.keys()][0];
    assert.ok(ids(start.calls.reply[0]).includes(`rpgstats:${token}:m:class`), 'create offers class defaults');

    await click(token, 'm', 'roll');
    assert.equal(mgr.rollCalls, 1);
    // place 16 (slot 2) in STR, then the rest in order
    for (const slot of ['2', '0', '4', '3', '1', '5']) await click(token, 'a', null, [slot]);
    const preview = await click(token, 'a', null, ['0']);  // no ability left: ignored, still the preview
    const fields = preview.calls.update[0].embeds[0].data.fields;
    const con = fields.find(f => f.name === 'Constitution');
    assert.match(con.value, /\*\*15\*\*/, 'dwarf +2 CON applied in the preview (13 + 2)');
    const hp = fields.find(f => f.name === 'Max HP');
    assert.match(hp.value, /12/, 'd10 max + CON +2');

    await click(token, 'ok');
    assert.deepEqual(finished, { baseStats: { str: 16, dex: 14, con: 13, int: 11, wis: 9, cha: 8 }, method: 'roll' });
    assert.equal(_sessions.has(token), false, 'the setup ends after confirm');
});

test('point buy flow stays within 27 points and confirms the bought scores', async () => {
    _sessions.clear();
    let finished = null;
    await startStatSetup(fakeInteraction(), fakeManager(), {
        mode: 'create', method: 'pointbuy', species: 'human', classInfo: { hitDie: 'd8' },
        finish: async (ci, r) => { finished = r; },
    });
    const token = [..._sessions.keys()][0];
    for (let i = 0; i < 9; i++) await click(token, 'pb', 'str+');   // only 7 steps are legal
    await click(token, 'review');
    await click(token, 'ok');
    assert.equal(finished.method, 'pointbuy');
    assert.equal(finished.baseStats.str, 15);
    assert.equal(finished.baseStats.dex, 8);
});

test('existing characters: no class-defaults button, other members cannot click, expired setups say so', async () => {
    _sessions.clear();
    const start = fakeInteraction();
    await startStatSetup(start, fakeManager(), {
        mode: 'existing', species: 'human',
        character: { level: 1, health: 8, max_health: 8, constitution: 10, dexterity: 10, strength: 10, intelligence: 10, wisdom: 10, charisma: 10 },
        finish: async () => {},
    });
    const token = [..._sessions.keys()][0];
    assert.ok(!ids(start.calls.reply[0]).some(id => id.endsWith(':m:class')));
    const other = await click(token, 'm', 'roll', undefined, 'u2');
    assert.match(other.calls.reply[0].content, /belongs to someone else/);
    _sessions.get(token).expires = Date.now() - 1;
    const late = await click(token, 'm', 'roll');
    assert.match(late.calls.reply[0].content, /expired/);
});

test('wiring: create asks unless class defaults, rollstats exists, clicks are routed, DB columns exist', () => {
    const rpg = readFileSync(new URL('../commands/games/rpg.js', import.meta.url), 'utf8');
    assert.match(rpg, /setName\('stats'\)\.setDescription\('How to set ability scores/);
    assert.match(rpg, /setName\('rollstats'\)/);
    const events = readFileSync(new URL('../events/interactionCreate.js', import.meta.url), 'utf8');
    assert.equal((events.match(/customId\.startsWith\('rpgstats:'\)/g) || []).length, 2, 'buttons and the select menu');
    const mgr = readFileSync(new URL('../core/rpg-character-manager.js', import.meta.url), 'utf8');
    assert.match(mgr, /stats_method\n\s*\)\n\s*VALUES/);
    assert.match(mgr, /c\.stats_method\) \{ await conn\.rollback\(\); return \{ ok: false, reason: 'already_chosen' \}/);
    const mig = readFileSync(new URL('../migrations/544_rpg_stat_methods.js', import.meta.url), 'utf8');
    assert.match(mig, /SET stats_method = 'imported' WHERE player_name IS NOT NULL/);
    assert.match(mig, /CREATE TABLE IF NOT EXISTS rpg_stat_rolls/);
});
