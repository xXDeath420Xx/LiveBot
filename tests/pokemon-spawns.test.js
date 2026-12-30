/* A wild Pokemon is caught once (core/pokemon-spawns.js). */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claimSpawn, wildPokemon } from '../core/pokemon-spawns.js';

test('the spawn\'s own number is used, not the species\'', async () => {
    const asked = [];
    const db = { execute: async (sql, p) => { asked.push([sql.replace(/\s+/g, ' '), p]); return [[{ id: 25, name: 'pikachu', spawn_id: 9001, pokemon_id: 25, is_shiny: 0 }]]; } };
    const s = await wildPokemon('g', 'c', db); assert.deepEqual([s.spawn_id, s.pokemon_id, s.name], [9001, 25, 'pikachu']);
    assert.match(asked[0][0], /SELECT p\.\*, s\.id AS spawn_id, s\.pokemon_id/, 'the species first, so its id cannot replace the spawn\'s');
    assert.equal(await wildPokemon('g', 'c', { execute: async () => [[]] }), null);
});

test('two people at once: one gets it', async () => {
    const rows = new Set([9001]); const db = { execute: async (_q, [id]) => { await null; return [{ affectedRows: rows.delete(id) ? 1 : 0 }]; } };
    assert.deepEqual((await Promise.all([claimSpawn(9001, db), claimSpawn(9001, db)])).sort(), [false, true]);
});

test('/pokemon catch takes the spawn before it gives the Pokemon', () => {
    const s = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../commands/games/pokemon.js'), 'utf8');
    const f = s.slice(s.indexOf('async function handleCatch('), s.indexOf('function awardPokemonCatch('));
    assert.ok(f.indexOf('await claimSpawn(spawn.spawn_id)') > 0 && f.indexOf('await claimSpawn(spawn.spawn_id)') < f.indexOf('INSERT INTO user_pokemon'));
    assert.doesNotMatch(f, /SELECT s\.\*, p\.\*|spawn\.id\b/);
});

test('info shows the member\'s own number, and choosing a number they do not own changes nothing', () => {
    const s = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../commands/games/pokemon.js'), 'utf8');
    assert.match(s, /SELECT pd\.\*, up\.\*/); assert.doesNotMatch(s, /SELECT up\.\*, pd\.\*/);
    const f = s.slice(s.indexOf('async function handleSelect('), s.indexOf('async function handleSelect(') + 1200);
    assert.ok(f.indexOf('if (!own)') < f.indexOf('UPDATE user_pokemon SET is_selected = (id = ?)'));
});
