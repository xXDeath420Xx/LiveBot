/**
 * Wave 702 — Roles for as long as somebody is in a voice channel (29 December 2026, core/voice-roles.js, set on the Utilities page).
 *
 *   voice_roles         one row per server and role. places NULL = every voice channel, else channel and category ids, comma separated
 *   voice_role_grants   who has such a role from the bot right now: a row goes when the role is taken back. Without it a restart would
 *                       leave roles behind, and a role somebody already had could not be told from one the bot gave
 *
 * Starts empty: nothing is given in any server until somebody sets it. Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS voice_roles (
            guild_id VARCHAR(20) NOT NULL,
            role_id VARCHAR(20) NOT NULL,
            places TEXT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (guild_id, role_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS voice_role_grants (
            guild_id VARCHAR(20) NOT NULL,
            user_id VARCHAR(20) NOT NULL,
            role_id VARCHAR(20) NOT NULL,
            granted_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (guild_id, user_id, role_id),
            KEY idx_voice_role_grants_user (user_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

export async function down(pool) {
    await pool.query('DROP TABLE IF EXISTS voice_role_grants');
    await pool.query('DROP TABLE IF EXISTS voice_roles');
}

export default { up, down };
