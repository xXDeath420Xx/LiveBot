import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { miniSql } from './fixtures/mini-mysql.js';

/*
 * GAME-28: one clock makes a pet hungry, bored and tired (core/pets.js), looking after it never makes it worse, points make it a level
 * higher, and it can be renamed and let go. Also the "are you sure?" question (interactions/buttons/are_you_sure.js). Tables in memory.
 */
const G = '100000000000000001', ANN = '100000000000000010', BO = '100000000000000011';
const HOUR = 3600_000;
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
let db;
const ago = (hours) => new Date(Date.now() - hours * HOUR - 1000);
function start(pet = {}) {
    db = miniSql({ user_pets: { auto: 'id', unique: [['user_id', 'guild_id']], defaults: { level: 1, xp: 0, happiness: 100, hunger: 0, energy: 100 }, rows: pet && [{ user_id: ANN, guild_id: G, pet_name: 'Rex', pet_type: 'dog', last_fed: ago(0), last_played: ago(0), last_slept: ago(0), ...pet }] } });
    pool.execute = pool.query = db.execute; pool.getConnection = db.getConnection;
}
beforeEach(() => start());
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { petNow, grow } = await import('../core/pets.js');
const cmd = await import('../commands/economy/economy-pet-handler.js');
const { handleAreYouSure } = await import('../interactions/buttons/are_you_sure.js');
const pet = () => db.rows('user_pets')[0];
async function run(handler, options = {}, userId = ANN) {
    let last = null;
    const save = async (m) => { last = m; };
    await handler({ guild: { id: G }, guildId: G, user: { id: userId }, options: { getString: (n) => options[n] ?? null }, deferReply: async () => {}, reply: save, editReply: save, update: save, customId: options.customId });
    return last;
}

test('four hours: hungrier by 20, less happy by 12, less energy by 16, whatever else runs', () => {
    assert.deepEqual(petNow({ hunger: 10, happiness: 100, energy: 90, last_fed: ago(4), last_played: ago(4), last_slept: ago(4) }), { hunger: 30, happiness: 88, energy: 74 });
    assert.deepEqual(petNow({ hunger: 10, happiness: 10, energy: 10, last_fed: ago(500), last_played: ago(500), last_slept: ago(500) }), { hunger: 100, happiness: 0, energy: 0 });
});

test('feeding a tired pet gives energy, and it keeps it', async () => {
    start({ last_fed: ago(10), last_played: ago(10), last_slept: ago(10) });
    const before = petNow(pet());
    assert.deepEqual(before, { hunger: 50, happiness: 70, energy: 60 });
    assert.match((await run(cmd.handleFeed)).content, /Hunger: 10\/100 \| Energy: 70\/100/);
    assert.deepEqual(petNow(pet()), { hunger: 10, happiness: 70, energy: 70 }, 'the next look shows the same, not the ten hours again');
    assert.match((await run(cmd.handleFeed)).content, /isn't hungry/);
    assert.match((await run(cmd.handlePlay)).content, /Happiness: 100\/100 \| Energy: 50\/100/);
    assert.match((await run(cmd.handleSleep)).content, /Energy: 100\/100/);
    assert.match((await run(cmd.handleSleep)).content, /isn't sleepy yet/);
});

test('points become levels: 100 for level 2, 200 more for level 3', async () => {
    assert.deepEqual(grow({ level: 1, xp: 90 }, 15), { level: 2, xp: 5, grew: 1 });
    assert.deepEqual(grow({ level: 1, xp: 0 }, 300), { level: 3, xp: 0, grew: 2 });
    start({ xp: 95 });
    assert.match((await run(cmd.handlePlay)).content, /\*\*Rex\*\* is level 2 now/);
    assert.deepEqual([pet().level, pet().xp], [2, 10]);
    const view = (await run(cmd.handleView)).embeds[0].data;
    assert.match(view.description, /Level 2/);
    assert.ok(view.fields.some((f) => f.value === '10/200'));
});

test('two commands at once feed it once', async () => {
    start({ last_fed: ago(9), last_played: ago(9), last_slept: ago(9) });
    const said = (await Promise.all([run(cmd.handleFeed), run(cmd.handleFeed)])).map((m) => m.content);
    assert.equal(said.filter((s) => /You fed/.test(s)).length, 1);
    assert.equal(pet().xp, 10);
});

test('adopt, rename, and let go only after "Let go"', async () => {
    assert.match((await run(cmd.handleAdopt, { type: 'cat', name: 'Tom' })).content, /already have a pet named \*\*Rex\*\*/);
    assert.match((await run(cmd.handleRename, { name: '  Max   the 1st ' })).content, /\*\*Max the 1st\*\*/);
    assert.equal(pet().pet_name, 'Max the 1st');

    const asked = await run(cmd.handleRelease);
    assert.match(asked.content, /Let \*\*Max the 1st\*\* go\?.*cannot be undone/);
    const [yes, no] = asked.components[0].components.map((b) => b.data.custom_id);
    assert.equal(db.rows('user_pets').length, 1, 'nothing happens before the answer');
    assert.match((await run(handleAreYouSure, { customId: yes }, BO)).content, /for somebody else/);
    assert.match((await run(handleAreYouSure, { customId: no })).content, /Nothing was changed/);
    const old = yes.replace(/:\d{10}:/, `:${Math.floor(Date.now() / 1000) - 3600}:`);
    assert.match((await run(handleAreYouSure, { customId: old })).content, /expired/);
    assert.equal(db.rows('user_pets').length, 1);
    assert.match((await run(handleAreYouSure, { customId: yes })).content, /You let \*\*Max the 1st\*\* go/);
    assert.equal(db.rows('user_pets').length, 0);
    assert.match((await run(cmd.handleRelease)).content, /don't have a pet yet/);
    await run(cmd.handleAdopt, { type: 'cat', name: 'Tom' });
    assert.equal(pet().pet_name, 'Tom');
});
