/**
 * Migration 544 (H-876): D&D 5E stat generation for /rpg characters.
 *
 * dnd_characters.stats_method  how the scores were set: roll | standard | pointbuy | class | imported.
 *                              NULL = made before this existed; such a character may choose its scores once
 *                              (/rpg character rollstats). D&D Beyond imports (player_name set) are marked
 *                              'imported' so their sheet scores are kept.
 * dnd_characters.stats_chosen_at  when the one-time choice was used.
 * rpg_stat_rolls               a member's latest 4d6-drop-lowest roll per server, reused for 24 hours so
 *                              cancelling or deleting a character never buys a fresh roll.
 */
async function hasColumn(db, column) {
    const [rows] = await db.execute(
        `SELECT COUNT(*) AS n FROM information_schema.columns
          WHERE table_schema = DATABASE() AND table_name = 'dnd_characters' AND column_name = ?`, [column]);
    return Number(rows[0].n) > 0;
}

export async function up(db) {
    if (!(await hasColumn(db, 'stats_method'))) {
        await db.query("ALTER TABLE dnd_characters ADD COLUMN stats_method VARCHAR(16) NULL DEFAULT NULL");
        await db.query("UPDATE dnd_characters SET stats_method = 'imported' WHERE player_name IS NOT NULL AND stats_method IS NULL");
        console.log('[544] dnd_characters.stats_method added; imported characters marked');
    }
    if (!(await hasColumn(db, 'stats_chosen_at'))) {
        await db.query('ALTER TABLE dnd_characters ADD COLUMN stats_chosen_at DATETIME NULL DEFAULT NULL');
        console.log('[544] dnd_characters.stats_chosen_at added');
    }
    await db.query(`CREATE TABLE IF NOT EXISTS rpg_stat_rolls (
        user_id VARCHAR(20) NOT NULL,
        guild_id VARCHAR(20) NOT NULL,
        scores VARCHAR(64) NOT NULL,
        details TEXT NOT NULL,
        rolled_at DATETIME NOT NULL,
        PRIMARY KEY (user_id, guild_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

export async function down(db) {
    await db.query('DROP TABLE IF EXISTS rpg_stat_rolls');
    if (await hasColumn(db, 'stats_chosen_at')) await db.query('ALTER TABLE dnd_characters DROP COLUMN stats_chosen_at');
    if (await hasColumn(db, 'stats_method')) await db.query('ALTER TABLE dnd_characters DROP COLUMN stats_method');
}

export default { up, down };
