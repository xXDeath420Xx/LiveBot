/**
 * Migration 500: integration fixes (audit 2026-11-22, integrations-features.md).
 *
 *   twitch_analytics_alerts_config.ai_cloud_consent  B-2. 1 = the broadcaster allowed Google Gemini for the Twitch AI
 *                                                    features (core/twitch-ai.js providerPlan, core/twitch-vision.js).
 *                                                    Default 0: chat text never leaves the owner's machines unless
 *                                                    someone ticks the box on the Twitch analytics page.
 *   giveaways.end_reason                             B-10. Why a giveaway closed without a draw (its message or channel
 *                                                    was deleted); shown on the dashboard's giveaway list.
 *   cah_decks.language (+ idx_language)              Schema drift found by the command smoke test: production has this
 *                                                    column (added by hand, no migration), so on a database built from
 *                                                    the migrations /cah start and /cah decks list failed with
 *                                                    "Unknown column 'd.language'". Same definition as production.
 *
 * Idempotent; a table that does not exist yet is skipped.
 */
async function tableExists(db, table) {
    const [rows] = await db.execute(
        'SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return rows.length > 0;
}

async function columnExists(db, table, column) {
    const [rows] = await db.execute(
        'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
        [table, column]);
    return rows.length > 0;
}

const COLUMNS = [
    ['twitch_analytics_alerts_config', 'ai_cloud_consent', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['giveaways', 'end_reason', 'VARCHAR(120) NULL DEFAULT NULL'],
    ['cah_decks', 'language', 'VARCHAR(16) NULL DEFAULT NULL'],
];

async function indexExists(db, table, name) {
    const [rows] = await db.execute(
        'SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?', [table, name]);
    return rows.length > 0;
}

export async function up(db) {
    for (const [table, column, type] of COLUMNS) {
        if (!(await tableExists(db, table))) continue;
        if (await columnExists(db, table, column)) continue;
        await db.execute(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${type}`);
        console.log(`[migrate 500] added ${table}.${column}`);
    }
    if (await tableExists(db, 'cah_decks') && await columnExists(db, 'cah_decks', 'language') && !(await indexExists(db, 'cah_decks', 'idx_language'))) {
        await db.execute('ALTER TABLE `cah_decks` ADD INDEX `idx_language` (`language`)');
    }
}

export async function down(db) {
    // cah_decks.language predates this migration in production: never dropped here.
    for (const [table, column] of COLUMNS.filter(([t]) => t !== 'cah_decks')) {
        if (await tableExists(db, table) && await columnExists(db, table, column)) {
            await db.execute(`ALTER TABLE \`${table}\` DROP COLUMN \`${column}\``);
        }
    }
}

export default { up, down };
