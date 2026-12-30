/**
 * Wave 687 — Erasing former members from the dashboard (core/member-erase.js; audit of 29 December 2026, MOD-19).
 *
 *   member_purge_jobs.result                  what a count or an erase found: people, channels, what stays. The page shows it, and an erase
 *                                             takes exactly what its count noted here. JSON.
 *   takeover_archived_messages.purge_job_id   the job that erased the message. The table also keeps posts removed when CertiFried replaced
 *                                             another bot; those have no number here and stay. Indexes: this for the download of a copy,
 *                                             archived_at for the sweep.
 *   data_retention_policy                     the copy of an erased message goes after 30 days (jobs/retention-sweeper.js SWEEP_GUARDS
 *                                             keeps the others), a job's row after 90. Both were kept for ever.
 *
 * Re-runnable: a column is only added when it is missing, and a number somebody changed on purpose stays.
 * Apply directly: import { up } and call up(pool).
 */
// [table, column, add, undo]
const COLUMNS = Object.freeze([
    ['member_purge_jobs', 'result', 'ADD COLUMN `result` MEDIUMTEXT NULL', 'DROP COLUMN `result`'],
    ['takeover_archived_messages', 'purge_job_id', 'ADD COLUMN `purge_job_id` INT UNSIGNED NULL, ADD KEY `idx_purge_job` (`purge_job_id`), ADD KEY `idx_archived_at` (`archived_at`)',
        'DROP COLUMN `purge_job_id`, DROP KEY `idx_archived_at`'],
]);
export const RETENTION_ROWS = Object.freeze([
    ['takeover_archived_messages', 'archived_at', 30, 'Copies of erased messages of former members: 30 days (687). Posts removed when replacing another bot stay.'],
    ['member_purge_jobs', 'started_at', 90, 'Jobs that erased former members, with the names a count found: 90 days (687).'],
]);

const missing = async (pool, table, column) => {
    const [rows] = await pool.query('SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]);
    return !rows.length;
};

export async function up(pool) {
    for (const [table, column, add] of COLUMNS) {
        if (await missing(pool, table, column)) await pool.query(`ALTER TABLE \`${table}\` ${add}`);
    }
    for (const row of RETENTION_ROWS) {
        await pool.query('INSERT IGNORE INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes) VALUES (?, ?, ?, 1, ?)', row);
    }
}

export async function down(pool) {
    // First the rules: without the column the sweeper could not tell the copies apart.
    for (const [table] of RETENTION_ROWS) await pool.query('DELETE FROM data_retention_policy WHERE table_name = ?', [table]);
    for (const [table, column, , undo] of COLUMNS) {
        if (!await missing(pool, table, column)) await pool.query(`ALTER TABLE \`${table}\` ${undo}`);
    }
}

export default { up, down, RETENTION_ROWS };
