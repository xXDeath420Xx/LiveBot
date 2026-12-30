/*
 * The wild Pokemon of a channel (pokemon_spawns): one at a time, and whoever takes the row away has caught it.
 *
 * Until 29 December 2026 the row was read together with the species, whose id took the place of the spawn's, so the delete
 * after a catch hit nothing (or another server's spawn): the same Pokemon could be caught again by everybody.
 */
import pool from '../utils/db.js';

/** Half of all kinds are hard to catch (catch rate 45 or less). One wild Pokemon in ten is one of them. */
export const RARE_CHANCE = 0.1;

/**
 * The next wild Pokemon: a row of pokemon_data. The common kinds are all as likely. Among the rare ones the catch rate decides: a legendary (3)
 * comes a fifteenth as often as a starter (45), about once in 800 wild Pokemon for all legendaries together.
 */
export async function pickWild(db = pool, random = Math.random) {
    const [rows] = await db.execute(random() < RARE_CHANCE
        ? 'SELECT * FROM pokemon_data WHERE catch_rate <= 45 ORDER BY -LOG(1 - RAND()) / GREATEST(catch_rate, 1) LIMIT 1'
        : 'SELECT * FROM pokemon_data WHERE catch_rate > 45 ORDER BY RAND() LIMIT 1');
    return rows[0] || null;
}

/** The wild Pokemon in this channel with its species' data, or null. `spawn_id` is the row, `pokemon_id` the species. */
export async function wildPokemon(guildId, channelId, db = pool) {
    const [rows] = await db.execute(
        `SELECT p.*, s.id AS spawn_id, s.pokemon_id, s.is_shiny
           FROM pokemon_spawns s JOIN pokemon_data p ON p.id = s.pokemon_id
          WHERE s.guild_id = ? AND s.channel_id = ? ORDER BY s.id DESC LIMIT 1`,
        [guildId, channelId]);
    return rows[0] || null;
}

/** True for the one person who gets it. */
export async function claimSpawn(spawnId, db = pool) {
    const [r] = await db.execute('DELETE FROM pokemon_spawns WHERE id = ?', [spawnId]);
    return r.affectedRows === 1;
}

export default { RARE_CHANCE, pickWild, wildPokemon, claimSpawn };
