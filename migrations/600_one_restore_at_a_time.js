/**
 * Wave 600 — A backup restore that is running shows as running to everybody who opens the Backups page, and a second one
 * cannot be started beside it. Before, the page could call it interrupted and offer to resume it.
 *
 * The dashboard is two processes and the bots run in others; each knew only the long jobs it ran itself
 * (core/long-jobs.js).
 *
 *   long_jobs   one row per kind of job and server: which run holds it, its last sign of life, and how it ended. A run
 *               without a finish and without a recent sign was cut off. No user ids; the row is reused by the next run.
 *
 * Until it has run, a job is only known to the process that runs it, as before. Re-runnable. Apply directly: import
 * { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS long_jobs (
            kind VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
            guild_id VARCHAR(20) NOT NULL,
            run_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
            started_at DATETIME(3) NOT NULL,
            signed_at DATETIME(3) NOT NULL,
            finished_at DATETIME(3) NULL,
            outcome VARCHAR(30) NULL,
            PRIMARY KEY (kind, guild_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

export async function down(pool) {
    await pool.query('DROP TABLE IF EXISTS long_jobs');
}

export default { up, down };
