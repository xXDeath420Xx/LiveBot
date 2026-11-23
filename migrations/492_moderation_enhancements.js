/**
 * Migration 492 (2026-11-22): moderation enhancements on top of automatic escalation (migration 490).
 *
 *   phishing_config (one row per server)
 *     esc_wave_enabled           raid waves (core/auto-escalation.js): several new members posting the same flagged or
 *                                link-bearing content at once are acted on as one (off by default)
 *     esc_wave_min_accounts      new members needed (2-20, default 3)
 *     esc_wave_window_seconds    within this time (60-1800, default 300)
 *     esc_wave_join_hours        "new" = joined within this many hours (1-168, default 24)
 *     esc_wave_guard             off | slowmode | lock: what the wave's channels get for a few minutes (default off)
 *     esc_wave_guard_minutes     how long (1-60, default 10)
 *     esc_wave_slowmode_seconds  the slow mode (5-21600, default 30)
 *     ai_mod_share_chosen        1 once a server saved the "share confirmed scams" switch itself. Sharing is now on by
 *                                default: every row that never chose gets ai_mod_share_network = 1 and the column
 *                                default becomes 1. Before this, every row held the 0 from migration 478's default
 *                                (no server had ever saved the switch), so there was no explicit "off" to keep; a row
 *                                with ai_mod_share_network = 1 already is marked chosen.
 *   ai_mod_signatures.kind       + 'image': a scam picture staff confirmed, as its fingerprint key (dHash + colour,
 *                                core/image-fingerprint.js imageKey), never the picture
 *   ai_mod_actions (no schema)   a category may now be 'ban_or_alert' ("Ban when certain, otherwise alert")
 *   raid_waves (new)             one row per wave: its members and their detections, its channels, the summary card,
 *                                the channel guard (what was changed, until when, when it was put back) and the undo
 *   data_retention_policy        raid_waves kept 180 days
 *
 * Safe to re-run. Run: npm run migrate -- 492_moderation_enhancements.js
 */
export const COLUMNS = [
    ['esc_wave_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['esc_wave_min_accounts', 'TINYINT NOT NULL DEFAULT 3'],
    ['esc_wave_window_seconds', 'INT NOT NULL DEFAULT 300'],
    ['esc_wave_join_hours', 'INT NOT NULL DEFAULT 24'],
    ['esc_wave_guard', "ENUM('off','slowmode','lock') NOT NULL DEFAULT 'off'"],
    ['esc_wave_guard_minutes', 'INT NOT NULL DEFAULT 10'],
    ['esc_wave_slowmode_seconds', 'INT NOT NULL DEFAULT 30'],
];

async function hasColumn(pool, table, column) {
    const [rows] = await pool.query(
        'SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?', [table, column]);
    return rows.length > 0;
}

export async function up(pool) {
    for (const [c, def] of COLUMNS) {
        if (!(await hasColumn(pool, 'phishing_config', c))) await pool.query(`ALTER TABLE phishing_config ADD COLUMN ${c} ${def}`);
    }

    // Sharing on by default, without overriding a choice.
    if (!(await hasColumn(pool, 'phishing_config', 'ai_mod_share_chosen'))) {
        await pool.query('ALTER TABLE phishing_config ADD COLUMN ai_mod_share_chosen TINYINT(1) NOT NULL DEFAULT 0 COMMENT "1 = the server saved the share switch itself"');
        await pool.query('UPDATE phishing_config SET ai_mod_share_chosen = 1 WHERE ai_mod_share_network = 1');
    }
    await pool.query('UPDATE phishing_config SET ai_mod_share_network = 1 WHERE ai_mod_share_chosen = 0 AND ai_mod_share_network = 0');
    await pool.query('ALTER TABLE phishing_config MODIFY ai_mod_share_network TINYINT(1) NOT NULL DEFAULT 1');

    const [[kind]] = await pool.query(
        "SELECT column_type FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'ai_mod_signatures' AND column_name = 'kind'");
    if (kind && !String(kind.column_type).includes("'image'")) {
        await pool.query("ALTER TABLE ai_mod_signatures MODIFY kind ENUM('text','domain','invite_guild','embedding','image') NOT NULL");
    }

    await pool.query(`CREATE TABLE IF NOT EXISTS raid_waves (
        id INT AUTO_INCREMENT PRIMARY KEY,
        guild_id VARCHAR(20) NOT NULL,
        trigger_kind ENUM('flag','link') NOT NULL,
        members TEXT NULL COMMENT 'JSON [{user, detection, outcome}]',
        channels TEXT NULL COMMENT 'JSON [channel id]',
        card_channel_id VARCHAR(20) NULL,
        card_message_id VARCHAR(20) NULL,
        guard_mode ENUM('off','slowmode','lock') NOT NULL DEFAULT 'off',
        guard_until DATETIME NULL,
        guard_state TEXT NULL COMMENT 'JSON {mode, until, channels:[{id, mode, prev, set, locked}], problems}',
        guard_released_at DATETIME NULL,
        undone_by VARCHAR(20) NULL,
        undone_at DATETIME NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_guild_time (guild_id, created_at),
        KEY idx_guard (guard_released_at, guard_until)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await pool.query(
        `INSERT INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes) VALUES (?, ?, ?, 1, ?)
         ON DUPLICATE KEY UPDATE timestamp_column = VALUES(timestamp_column), retain_days = VALUES(retain_days), notes = VALUES(notes)`,
        ['raid_waves', 'created_at', 180, 'Raid waves (migration 492): who was acted on, the channel guard and the undo']);
}

export async function down(pool) {
    for (const [c] of COLUMNS) {
        if (await hasColumn(pool, 'phishing_config', c)) await pool.query(`ALTER TABLE phishing_config DROP COLUMN ${c}`);
    }
    // Sharing goes back to its old default; servers that never chose go back to off.
    if (await hasColumn(pool, 'phishing_config', 'ai_mod_share_chosen')) {
        await pool.query('UPDATE phishing_config SET ai_mod_share_network = 0 WHERE ai_mod_share_chosen = 0');
        await pool.query('ALTER TABLE phishing_config DROP COLUMN ai_mod_share_chosen');
    }
    await pool.query('ALTER TABLE phishing_config MODIFY ai_mod_share_network TINYINT(1) NOT NULL DEFAULT 0');
    await pool.query("DELETE FROM ai_mod_signatures WHERE kind = 'image'");
    await pool.query("ALTER TABLE ai_mod_signatures MODIFY kind ENUM('text','domain','invite_guild','embedding') NOT NULL");
    await pool.query('DROP TABLE IF EXISTS raid_waves');
    await pool.query("DELETE FROM data_retention_policy WHERE table_name = 'raid_waves'");
}

export default { up, down, COLUMNS };
