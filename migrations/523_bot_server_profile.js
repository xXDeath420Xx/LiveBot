/**
 * Migration 523 - the bot's own profile in a server (Bot appearance page, "Profile in this server").
 *
 *   bot_server_profile   one row per server whose admin has saved the bot's server profile. Discord's guild member
 *                        object does not return the bio, so the bio we last set is kept here to show it again on the
 *                        page. changed_at (epoch ms) is the time of the last save: the page allows one change per
 *                        server per minute, so a restart or a second dashboard process cannot be used to skip it.
 *                        Holds no member data (the admin who saved is named in the server log and the audit-log reason,
 *                        not here). Guild-keyed, so the departed-server purge removes it with the server's other data.
 *
 * Additive and idempotent: the table is created only when it is missing. down() drops it.
 */
async function hasTable(db, name) {
    const [t] = await db.query('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [name]);
    return t.length > 0;
}

export async function up(db) {
    if (await hasTable(db, 'bot_server_profile')) return;
    await db.query(`
        CREATE TABLE bot_server_profile (
            guild_id VARCHAR(32) NOT NULL,
            bio VARCHAR(400) NULL,
            changed_at BIGINT NOT NULL DEFAULT 0,
            PRIMARY KEY (guild_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
}

export async function down(db) {
    await db.query('DROP TABLE IF EXISTS bot_server_profile');
}

export default { up, down };
