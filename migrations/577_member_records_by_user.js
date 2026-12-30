/**
 * Wave 577 — Finding a person's servers quickly (core/network-intel.js serversOf; audit of 29 December 2026, MOD-38). The
 * lurker check on the join gate asks in how many of our servers somebody joined and was active. Both records are kept
 * per server and could only be searched server by server.
 *
 *   member_join_history  KEY idx_user (user_id)
 *   member_activity      KEY idx_user (user_id)
 *
 * Small tables (a few thousand rows). Without the keys the check works the same, only slower as they grow. Re-runnable.
 * Apply directly: import { up } and call up(pool).
 */
const TABLES = ['member_join_history', 'member_activity'];

async function has(pool, table) {
    const [rows] = await pool.query(
        `SELECT 1 FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = 'idx_user'`, [table]);
    return rows.length > 0;
}

export async function up(pool) {
    for (const table of TABLES) if (!await has(pool, table)) await pool.query(`ALTER TABLE ${table} ADD KEY idx_user (user_id)`);
}

export async function down(pool) {
    for (const table of TABLES) if (await has(pool, table)) await pool.query(`ALTER TABLE ${table} DROP KEY idx_user`);
}

export default { up, down };
