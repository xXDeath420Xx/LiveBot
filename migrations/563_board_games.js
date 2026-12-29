/**
 * Wave 563 — Board games (core/board-games; owner request 2026-12-28): Four in a Row, Tic-tac-toe and Memory under
 * /arcade, member against member, against the bot, or (Memory) solo.
 *
 * board_game_stats: one row per server, member and game ('fourinarow' | 'tictactoe' | 'memory'). Totals only:
 *   wins / losses / draws              against other members (the leaderboard counts these)
 *   bot_wins / bot_losses / bot_draws  against the bot
 *   solo_games                         solo Memory boards cleared
 *   solo_best_small / solo_best_large  fewest turns to clear a 4 × 4 / 4 × 5 solo board (NULL = never cleared)
 * Kept for the life of the server (lifetime records); /privacy delete removes a member's rows (core/privacy-map.js).
 * Settings live in guild_feature_config (feature 'boardgames'), which needs no migration.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS board_game_stats (
            guild_id VARCHAR(20) NOT NULL,
            user_id VARCHAR(20) NOT NULL,
            game VARCHAR(20) NOT NULL,
            wins INT UNSIGNED NOT NULL DEFAULT 0,
            losses INT UNSIGNED NOT NULL DEFAULT 0,
            draws INT UNSIGNED NOT NULL DEFAULT 0,
            bot_wins INT UNSIGNED NOT NULL DEFAULT 0,
            bot_losses INT UNSIGNED NOT NULL DEFAULT 0,
            bot_draws INT UNSIGNED NOT NULL DEFAULT 0,
            solo_games INT UNSIGNED NOT NULL DEFAULT 0,
            solo_best_small INT UNSIGNED NULL,
            solo_best_large INT UNSIGNED NULL,
            last_played_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (guild_id, user_id, game),
            KEY idx_board_game_stats_board (guild_id, game, wins),
            KEY idx_board_game_stats_user (user_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

export async function down(pool) {
    await pool.query('DROP TABLE IF EXISTS board_game_stats');
}

export default { up, down };
