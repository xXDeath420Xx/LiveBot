/**
 * Migration 547: Knock to join (core/voice-knock.js). One row per server that has saved the setting on the
 * Utilities page: `enabled` (off by default) and `speak` (say "Name is knocking." in the call). No row = off.
 */
export async function up(db) {
    await db.query(`CREATE TABLE IF NOT EXISTS voice_knock_config (
        guild_id VARCHAR(20) NOT NULL PRIMARY KEY,
        enabled TINYINT(1) NOT NULL DEFAULT 0,
        speak TINYINT(1) NOT NULL DEFAULT 1,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

export async function down(db) {
    await db.query('DROP TABLE IF EXISTS voice_knock_config');
}

export default { up, down };
