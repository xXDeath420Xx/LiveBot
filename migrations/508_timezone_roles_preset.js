/**
 * Migration 508 (2026-11-23): the "Time zone roles" reaction-role preset (core/timezone-roles.js).
 *
 *   timezone_role_presets        one row per guild that installed the preset: its reaction_role_panels row
 *                                and when the offsets/local times on the dropdown were last refreshed.
 *   timezone_role_preset_zones   the preset's zones: role id ↔ IANA zone, the option name and its order.
 *   reaction_role_panels         + clear_option_label: when set, a dropdown panel gets one extra option with
 *                                this text that takes off every role of the panel the member holds.
 *
 * No personal data (guild, role and panel ids, zone names). Additive and idempotent.
 * Run: npm run migrate -- 508_timezone_roles_preset.js
 */
const TAIL = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

async function hasColumn(db, table, column) {
    const [rows] = await db.query('SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]);
    return rows.length > 0;
}

export async function up(db) {
    await db.query(`CREATE TABLE IF NOT EXISTS timezone_role_presets (
        guild_id VARCHAR(20) NOT NULL,
        panel_id INT NOT NULL,
        last_refresh_at DATETIME NULL,
        created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (guild_id),
        KEY idx_tzrp_panel (panel_id)
    ) ${TAIL}`);

    await db.query(`CREATE TABLE IF NOT EXISTS timezone_role_preset_zones (
        guild_id VARCHAR(20) NOT NULL,
        role_id VARCHAR(20) NOT NULL,
        zone VARCHAR(64) NOT NULL,
        label VARCHAR(80) NOT NULL,
        position SMALLINT UNSIGNED NOT NULL DEFAULT 0,
        PRIMARY KEY (guild_id, role_id)
    ) ${TAIL}`);

    if (!await hasColumn(db, 'reaction_role_panels', 'clear_option_label')) {
        await db.query(`ALTER TABLE reaction_role_panels
            ADD COLUMN clear_option_label VARCHAR(100) NULL DEFAULT NULL
            COMMENT 'Dropdown panels: text of an extra option that removes the member''s roles from this panel'`);
    }
}

export async function down(db) {
    await db.query('DROP TABLE IF EXISTS timezone_role_preset_zones');
    await db.query('DROP TABLE IF EXISTS timezone_role_presets');
    if (await hasColumn(db, 'reaction_role_panels', 'clear_option_label')) {
        await db.query('ALTER TABLE reaction_role_panels DROP COLUMN clear_option_label');
    }
}

export default { up, down };
