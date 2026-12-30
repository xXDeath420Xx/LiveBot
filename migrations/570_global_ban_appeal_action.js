/**
 * Wave 570 — The global ban log can record that a server accepted an appeal for itself.
 *
 * core/global-ban-manager.js approveAppealForServer writes the action 'appeal_server_allow', which global_ban_action_log.action did
 * not allow, so the row was refused and the decision was missing from the server's history. The decision itself is saved elsewhere
 * (protection_allowlist, kind 'globalban') and was never lost.
 *
 * Re-runnable: the value is only added when it is missing, and every value that is there stays.
 * Apply directly: import { up } and call up(pool).
 */
const NEW = 'appeal_server_allow';

/** The values the column allows now, or null without the table. */
async function allowed(pool) {
    const [rows] = await pool.query(
        `SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'global_ban_action_log' AND COLUMN_NAME = 'action'`);
    return rows.length ? [...String(rows[0].t).matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1]) : null;
}
const modify = (values) => `ALTER TABLE global_ban_action_log MODIFY COLUMN action ENUM(${values.map((v) => `'${v}'`).join(',')}) NOT NULL`;

export async function up(pool) {
    const now = await allowed(pool);
    if (now && !now.includes(NEW)) await pool.query(modify([...now, NEW]));
}

export async function down(pool) {
    const now = await allowed(pool);
    if (!now?.includes(NEW)) return;
    await pool.query('DELETE FROM global_ban_action_log WHERE action = ?', [NEW]);
    await pool.query(modify(now.filter((v) => v !== NEW)));
}

export default { up, down };
