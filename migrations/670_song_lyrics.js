/**
 * Wave 670 — Lyrics that were found are kept for a while, so a song that plays often is asked for once (core/music-lyrics.js).
 *
 *   song_lyrics            one row per song (artist, title and length). source NULL: nobody had them. No user ids.
 *   data_retention_policy  30 days after they were fetched (jobs/retention-sweeper.js)
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export const RETENTION_ROWS = Object.freeze([['song_lyrics', 'fetched_at', 30, 'Lyrics from lrclib.net and lyrics.ovh, kept so a song is asked for once (670).']]);

export async function up(pool) {
    await pool.query(`CREATE TABLE IF NOT EXISTS song_lyrics (
        song_key CHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        artist VARCHAR(255) NOT NULL,
        seconds INT UNSIGNED NOT NULL DEFAULT 0,
        source VARCHAR(20) NULL,
        instrumental TINYINT(1) NOT NULL DEFAULT 0,
        synced MEDIUMTEXT NULL,
        plain MEDIUMTEXT NULL,
        fetched_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_fetched (fetched_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    for (const [table, column, days, notes] of RETENTION_ROWS) {
        await pool.query(`INSERT INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes) VALUES (?, ?, ?, 1, ?)
                          ON DUPLICATE KEY UPDATE timestamp_column = VALUES(timestamp_column), notes = VALUES(notes)`, [table, column, days, notes]);
    }
}

export async function down(pool) {
    await pool.query('DELETE FROM data_retention_policy WHERE table_name = ?', ['song_lyrics']);
    await pool.query('DROP TABLE IF EXISTS song_lyrics');
}

export default { up, down, RETENTION_ROWS };
