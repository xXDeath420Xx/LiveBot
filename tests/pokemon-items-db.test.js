import './fixtures/test-log-dir.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import * as items from '../core/pokemon-items.js';
import { pickWild } from '../core/pokemon-spawns.js';

/* GAME-55 and GAME-56 on a real database: the statements themselves, the column of migration 676, and how rare the rare kinds are. */
const G = '100000000000000001', ANN = '100000000000000010';
const [EEVEE, VAPOREON, JOLTEON] = [9_000_133, 9_000_134, 9_000_135];
const who = { guildId: G, userId: ANN };
const clean = async () => {
    for (const t of ['user_pokemon', 'user_inventory']) await pool.query(`DELETE FROM ${t} WHERE guild_id = ?`, [G]);
    await pool.query('DELETE FROM pokemon_data WHERE id >= 9000000');
};
before(async () => {
    await clean();
    for (const [id, name, from] of [[EEVEE, 'Eevee', null], [VAPOREON, 'Vaporeon', EEVEE], [JOLTEON, 'Jolteon', EEVEE]]) {
        await pool.query(`INSERT INTO pokemon_data (id, name, type1, base_hp, base_attack, base_defense, base_sp_attack, base_sp_defense, base_speed, evolution_from, generation)
            VALUES (?, ?, 'Normal', 1, 1, 1, 1, 1, 1, ?, 1)`, [id, name, from]);
    }
});
after(async () => { await clean(); await pool.end().catch(() => {}); });

test('coins buy a stone and candies, and both are used up', async () => {
    const [{ insertId: id }] = await pool.query('INSERT INTO user_pokemon (user_id, guild_id, pokemon_id, xp) VALUES (?, ?, ?, 40)', [ANN, G, EEVEE]);
    assert.equal(Number((await items.inventory(who)).evolution_stones), 0, 'migration 676');
    assert.match((await items.evolve({ ...who, id, into: 'jolteon' })).why, /needs an Evolution Stone to evolve, and you have none/);
    assert.match((await items.buy({ ...who, key: 'stone' })).why, /costs 500 Pokecoins, and you have 0/);

    await pool.query('UPDATE user_inventory SET pokecoins = 1250 WHERE user_id = ? AND guild_id = ?', [ANN, G]);
    const both = await Promise.all([items.buy({ ...who, key: 'stone' }), items.buy({ ...who, key: 'candy', amount: 3 })]);
    assert.deepEqual(both.map((r) => r.ok), [true, true]);
    const fed = await items.feed({ ...who, id, amount: 2 });
    assert.deepEqual([fed.ok, fed.level], [true, 3]);
    const twice = await Promise.all([1, 2].map(() => items.evolve({ ...who, id, into: 'jolteon' })));
    assert.deepEqual(twice.map((r) => r.ok).sort(), [false, true]);

    const [[p]] = await pool.query('SELECT pokemon_id, level, xp FROM user_pokemon WHERE id = ?', [id]);
    const left = await items.inventory(who);
    assert.deepEqual({ ...p }, { pokemon_id: JOLTEON, level: 3, xp: 40 });
    assert.deepEqual([left.pokecoins, left.evolution_stones, left.rare_candies], [0, 0, 1]);
});

test('among the kinds that are hard to catch the catch rate decides', async () => {
    const conn = await pool.getConnection();
    try {
        // Only this connection sees it: three kinds instead of the real ones.
        await conn.query('CREATE TEMPORARY TABLE pokemon_data (id INT PRIMARY KEY, catch_rate INT NOT NULL)');
        await conn.query('INSERT INTO pokemon_data VALUES (1, 45), (2, 3), (3, 200)');
        const seen = { 1: 0, 2: 0, 3: 0 };
        for (let i = 0; i < 600; i++) seen[(await pickWild(conn, () => 0)).id]++;
        assert.equal(seen[3], 0);
        assert.ok(seen[2] > 0 && seen[1] > 5 * seen[2], `about 15 to 1 is right, it was ${seen[1]} to ${seen[2]}`);
        assert.equal((await pickWild(conn, () => 0.9)).id, 3);
    } finally {
        await conn.query('DROP TEMPORARY TABLE IF EXISTS pokemon_data');
        conn.release();
    }
});
