/**
 * Migration 550: game patch watchers back off when their feed keeps failing (core/game-patch-watcher-manager.js
 * BACKOFF_MINUTES_SQL), and watchers on IGN's old feed address move to the one it now redirects to.
 */
export async function up(db) {
    const [cols] = await db.query("SHOW COLUMNS FROM game_patch_watchers LIKE 'consecutive_failures'");
    if (!cols.length) {
        await db.query(`ALTER TABLE game_patch_watchers
            ADD COLUMN consecutive_failures SMALLINT UNSIGNED NOT NULL DEFAULT 0 AFTER last_error`);
    }
    await db.query(`UPDATE game_patch_watchers
        SET provider_config = REPLACE(provider_config, 'https://feeds.ign.com/ign/games-all', 'https://www.ign.com/rss/articles/feed?tags=games')
        WHERE provider = 'rss' AND provider_config LIKE '%feeds.ign.com/ign/games-all%'`);
}

export async function down(db) {
    const [cols] = await db.query("SHOW COLUMNS FROM game_patch_watchers LIKE 'consecutive_failures'");
    if (cols.length) await db.query('ALTER TABLE game_patch_watchers DROP COLUMN consecutive_failures');
}

export default { up, down };
