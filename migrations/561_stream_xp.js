/**
 * Wave 561 — Stream XP (core/stream-xp; owner request 2026-12-27, for Member72's server).
 *
 * Servers give members server XP for supporting each other on Twitch: watching (lurking counts) and chatting in
 * another member's live stream, and raiding another member. Members take part by linking their Twitch account at
 * /link/twitch. Off for every server until its Leveling page switches it on.
 *
 * level_config columns (saved by core/leveling-settings.js, read by core/stream-xp/rules.js streamXpConfig):
 *   stream_xp_enabled                TINYINT(1)  0 = off (the default for every server)
 *   stream_xp_watch                  INT         XP per 5-minute check in another member's live chat
 *   stream_xp_chat                   INT         XP per counted chat message there
 *   stream_xp_chat_cooldown_seconds  INT         per member, between chat awards
 *   stream_xp_raid                   INT         XP for raiding another member (not capped)
 *   stream_xp_daily_cap              INT         most watch + chat XP per member per day (UTC), 0 = no cap
 *
 * stream_xp_daily: one row per server, member and day, the daily cap's running total and what the member did.
 * Totals only (minutes, message count, raids, XP): no chat text, no channel names. /privacy delete removes a
 * member's rows (core/privacy-map.js); kept 400 days (data_retention_policy).
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
const COLUMNS = [
    ['stream_xp_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['stream_xp_watch', 'INT NOT NULL DEFAULT 10'],
    ['stream_xp_chat', 'INT NOT NULL DEFAULT 5'],
    ['stream_xp_chat_cooldown_seconds', 'INT NOT NULL DEFAULT 60'],
    ['stream_xp_raid', 'INT NOT NULL DEFAULT 100'],
    ['stream_xp_daily_cap', 'INT NOT NULL DEFAULT 500'],
];

export const RETENTION_ROWS = [
    ['stream_xp_daily', 'updated_at', 400, 'Stream XP daily totals per member (561): 400 days.'],
];

export async function up(pool) {
    const [have] = await pool.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'level_config'`,
    );
    const existing = new Set(have.map((r) => r.COLUMN_NAME));
    for (const [name, def] of COLUMNS) {
        if (!existing.has(name)) await pool.query(`ALTER TABLE level_config ADD COLUMN ${name} ${def}`);
    }
    await pool.query(`
        CREATE TABLE IF NOT EXISTS stream_xp_daily (
            guild_id VARCHAR(20) NOT NULL,
            discord_user_id VARCHAR(20) NOT NULL,
            day DATE NOT NULL,
            watch_minutes INT NOT NULL DEFAULT 0,
            messages INT NOT NULL DEFAULT 0,
            raids INT NOT NULL DEFAULT 0,
            xp INT NOT NULL DEFAULT 0,
            capped_xp INT NOT NULL DEFAULT 0,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (guild_id, discord_user_id, day),
            KEY idx_stream_xp_daily_user (discord_user_id),
            KEY idx_stream_xp_daily_updated (updated_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    const [policy] = await pool.query(
        "SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'data_retention_policy'",
    );
    if (policy.length) {
        for (const [table, column, days, notes] of RETENTION_ROWS) {
            await pool.query(
                `INSERT INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes) VALUES (?, ?, ?, 1, ?)
                 ON DUPLICATE KEY UPDATE timestamp_column = VALUES(timestamp_column), retain_days = VALUES(retain_days), enabled = VALUES(enabled), notes = VALUES(notes)`,
                [table, column, days, notes],
            );
        }
    }
}

export async function down(pool) {
    await pool.query("DELETE FROM data_retention_policy WHERE table_name = 'stream_xp_daily'").catch(() => {});
    await pool.query('DROP TABLE IF EXISTS stream_xp_daily');
    for (const [name] of COLUMNS) {
        await pool.query(`ALTER TABLE level_config DROP COLUMN IF EXISTS ${name}`);
    }
}

export default { up, down, RETENTION_ROWS };
