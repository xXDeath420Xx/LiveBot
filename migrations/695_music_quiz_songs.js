/**
 * Wave 695 — A server's own songs for the music quiz (core/music-quiz-songs.js, the LFG & Music Quiz page).
 *
 *   music_quiz_songs   one row per song. hints is a JSON list of up to three, or NULL. No member is named; the rows are
 *                      settings and stay until the server removes them or is gone.
 *
 * Until this has run the quiz has the built-in songs only. Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS music_quiz_songs (
            id INT NOT NULL AUTO_INCREMENT,
            guild_id VARCHAR(20) NOT NULL,
            artist VARCHAR(200) NOT NULL,
            title VARCHAR(200) NOT NULL,
            hints VARCHAR(1000) NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            KEY idx_music_quiz_songs_guild (guild_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

export async function down(pool) {
    await pool.query('DROP TABLE IF EXISTS music_quiz_songs');
}

export default { up, down };
