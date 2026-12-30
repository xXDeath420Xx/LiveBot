/**
 * Wave 620 — Games somebody is in the middle of (core/open-games.js): Cat Bot's tables, blackjack, trivia and hangman, so a
 * restart of the bot takes away neither the game nor the bet on it.
 *
 *   open_games   one row per running game, deleted when it ends. state is the game itself as JSON (cards, words, the bet).
 *                A game nobody touches is ended by the bot after a few minutes. What is left behind (the bot was removed
 *                from the server) goes 7 days after its time was up (data_retention_policy).
 *
 * Until this has run, games live in memory only, as before. Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS open_games (
            kind VARCHAR(30) NOT NULL,
            game_key VARCHAR(80) NOT NULL,
            guild_id VARCHAR(20) NOT NULL,
            user_id VARCHAR(20) NOT NULL,
            channel_id VARCHAR(20) NULL,
            message_id VARCHAR(20) NULL,
            state MEDIUMTEXT NOT NULL,
            started_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            expires_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (kind, game_key),
            KEY idx_open_games_due (expires_at),
            KEY idx_open_games_member (guild_id, user_id),
            KEY idx_open_games_user (user_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await pool.query(`INSERT IGNORE INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes)
        VALUES ('open_games', 'expires_at', 7, 1, 'Running games (core/open-games.js); normally deleted when they end')`).catch(() => {});
}

export async function down(pool) {
    await pool.query('DROP TABLE IF EXISTS open_games');
    await pool.query("DELETE FROM data_retention_policy WHERE table_name = 'open_games'").catch(() => {});
}

export default { up, down };
