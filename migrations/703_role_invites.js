/**
 * Wave 703 — Invite links that give a role (29 December 2026, core/role-invites.js, made on the Utilities page).
 *
 *   role_invites   one row per link made on the dashboard: what it is for, the roles and the channel, and who made it. Discord keeps the rest
 *                  (uses, when it ends) and forgets a link once it has ended; the row stays until somebody removes it from the list
 *
 * Starts empty. Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS role_invites (
            guild_id VARCHAR(20) NOT NULL,
            code VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
            channel_id VARCHAR(20) NOT NULL,
            role_ids TEXT NOT NULL,
            label VARCHAR(80) NULL,
            max_uses SMALLINT NOT NULL DEFAULT 0,
            created_by VARCHAR(20) NOT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (guild_id, code)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

export async function down(pool) {
    await pool.query('DROP TABLE IF EXISTS role_invites');
}

export default { up, down };
