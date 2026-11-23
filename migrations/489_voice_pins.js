/**
 * Migration 489 (2026-11-21): voice_pins, the channel /voice join pinned each guild's bot to (core/voice-pin.js).
 *
 * One row per guild while it is pinned: which bot, which voice channel, who pinned it and when. The row is deleted
 * when the pin ends (/voice leave, the channel empties, the bot is moved or kicked out), so it only outlives a pin
 * when the process stops mid-pin; restorePins() then rejoins on ready if people are still in the channel, or
 * deletes it. Kept at most 90 days after its last update (a pin that old is long over).
 *
 * Personal data: pinned_by is a Discord user id (who ran /voice join), needed to let only them or staff unpin.
 * Safe to re-run. Run: npm run migrate -- 489_voice_pins.js
 */
const TAIL = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export const DDL = [
    `CREATE TABLE IF NOT EXISTS voice_pins (
        guild_id VARCHAR(20) NOT NULL,
        bot_id VARCHAR(20) NOT NULL,
        channel_id VARCHAR(20) NOT NULL,
        pinned_by VARCHAR(20) NOT NULL,
        pinned_at DATETIME NOT NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (guild_id),
        KEY idx_bot (bot_id)
    ) ${TAIL}`,
];

const RETENTION = [
    ['voice_pins', 'updated_at', 90, 'Voice channel pins (/voice join, migration 489): deleted when a pin ends; 90 days at most.'],
];

export async function up(pool) {
    for (const sql of DDL) await pool.query(sql);
    for (const [table, column, days, notes] of RETENTION) {
        await pool.query(`INSERT INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes) VALUES (?, ?, ?, 1, ?)
                          ON DUPLICATE KEY UPDATE timestamp_column = VALUES(timestamp_column), retain_days = VALUES(retain_days), enabled = VALUES(enabled), notes = VALUES(notes)`,
        [table, column, days, notes]);
    }
}

export async function down(pool) {
    for (const [table] of RETENTION) await pool.query('DELETE FROM data_retention_policy WHERE table_name = ?', [table]);
    await pool.query('DROP TABLE IF EXISTS voice_pins');
}
