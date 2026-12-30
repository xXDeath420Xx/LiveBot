/*
 * Numbers counted per server (tickets, suggestions): one counter row per server that only goes up, so a number is never
 * given out twice, even after the thing that had it is deleted.
 */
import pool from '../utils/db.js';

/**
 * The next number for a server, taken atomically: LAST_INSERT_ID(expr) makes the new value this statement's insertId, so two
 * things made at once never get the same number.
 * @param {'ticket_counters'|'suggestion_counters'} table  (guild_id PRIMARY KEY, last_number)
 * @param {string} guildId
 * @param {{ execute: Function }} [db]
 * @returns {Promise<number>}
 */
export async function nextNumber(table, guildId, db = pool) {
    const [res] = await db.execute(
        `INSERT INTO ${table} (guild_id, last_number) VALUES (?, LAST_INSERT_ID(1))
         ON DUPLICATE KEY UPDATE last_number = LAST_INSERT_ID(last_number + 1)`,
        [String(guildId)]);
    return Number(res.insertId);
}

export default { nextNumber };
