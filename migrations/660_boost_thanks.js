/**
 * Migration 660: Members who boost the server can be thanked with a message in a channel, made like the welcome message,
 * and get an extra role for as long as they boost. Off until you switch it on, on the Welcome messages page.
 *
 * welcome_settings.boost_* are the settings; guild_boosters has one row per member who boosts a server that uses this, so each
 * boost is thanked once and the role is taken back when it ends (core/boost-thanks.js). Re-runnable: adds only what is missing.
 */
const COLUMNS = {
    boost_enabled: 'TINYINT(1) NOT NULL DEFAULT 0',
    boost_channel_id: 'VARCHAR(20) NULL DEFAULT NULL',
    boost_message: 'TEXT NULL DEFAULT NULL',
    boost_message_type: 'VARCHAR(8) NULL DEFAULT NULL',
    boost_embed_color: 'VARCHAR(7) NULL DEFAULT NULL',
    boost_banner_enabled: 'TINYINT(1) NOT NULL DEFAULT 0',
    boost_card_title: 'VARCHAR(255) NULL DEFAULT NULL',
    boost_card_subtitle: 'VARCHAR(255) NULL DEFAULT NULL',
    boost_card_background_url: 'TEXT NULL DEFAULT NULL',
    boost_card_style: "VARCHAR(16) NOT NULL DEFAULT 'dark'",
    boost_card_pool: 'TEXT NULL DEFAULT NULL',
    boost_card_rotation: "VARCHAR(16) NOT NULL DEFAULT 'fixed'",
    boost_role_id: 'VARCHAR(20) NULL DEFAULT NULL',
    boost_turn: 'INT UNSIGNED NOT NULL DEFAULT 0',
};

async function existing(db) {
    const [rows] = await db.query('SHOW COLUMNS FROM welcome_settings');
    return new Set(rows.map((r) => r.Field));
}

export async function up(db) {
    const have = await existing(db);
    const add = Object.entries(COLUMNS).filter(([name]) => !have.has(name)).map(([name, type]) => `ADD COLUMN ${name} ${type}`);
    if (add.length) await db.query(`ALTER TABLE welcome_settings ${add.join(', ')}`);
    await db.query(`CREATE TABLE IF NOT EXISTS guild_boosters (
        guild_id VARCHAR(20) NOT NULL,
        user_id VARCHAR(20) NOT NULL,
        boosting_since DATETIME NOT NULL,
        role_id VARCHAR(20) NULL DEFAULT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (guild_id, user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

export async function down(db) {
    await db.query('DROP TABLE IF EXISTS guild_boosters');
    const have = await existing(db);
    const drop = Object.keys(COLUMNS).filter((name) => have.has(name)).map((name) => `DROP COLUMN ${name}`);
    if (drop.length) await db.query(`ALTER TABLE welcome_settings ${drop.join(', ')}`);
}

export default { up, down };
