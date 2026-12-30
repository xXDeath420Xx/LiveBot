/**
 * Wave 578 — Room for long webhook names in the old bot scan (core/guild-analyzer.js; audit of 29 December 2026, MOD-52).
 * A bot that posts through a webhook is filed under "wh:" and the webhook's name, up to 83 characters, in a column of
 * 32. Eleven channels in seven scans were not saved for it.
 *
 *   guild_scan_bots, guild_scan_templates, guild_retire_state   bot_id VARCHAR(32) -> VARCHAR(100)
 *
 * Small tables. Before it has run a long name fails as before, and the page names the channel. Re-runnable. Apply
 * directly: import { up } and call up(pool).
 */
const TABLES = ['guild_scan_bots', 'guild_scan_templates', 'guild_retire_state'];

export async function up(pool) {
    for (const table of TABLES) {
        const [[column]] = await pool.query(
            `SELECT CHARACTER_MAXIMUM_LENGTH AS size FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'bot_id'`, [table]);
        if (column && Number(column.size) < 100) await pool.query(`ALTER TABLE ${table} MODIFY bot_id VARCHAR(100) NOT NULL`);
    }
}

/** Names longer than the old column may be saved by now: the wider column stays. */
export async function down() {}

export default { up, down };
