/**
 * Migration 501: rules and repeat draws for the chat giveaways (Studio Web giveaways, 2026-11-22; the StreamElements /
 * Streamlabs "!join" giveaway on Twitch and Kick, services/certifried-bot/giveaway.js). Extends migration 129's tables:
 *
 *   tokes_giveaways.rules               JSON text: { eligible: 'everyone' | 'subscribers', subLuck 1-10, skipWinnersDays 0-90 }.
 *                                       NULL (every giveaway before this) means everyone may enter, one ticket each.
 *   tokes_giveaway_entries.tickets      how many tickets this entry holds (subscriber luck); 1 before this
 *   tokes_giveaway_entries.is_sub       the viewer was a subscriber when they entered
 *   tokes_giveaway_entries.won_at       when this entry was drawn (milliseconds, so the order of draws is kept); a redraw skips entries that already won, and
 *                                       skipWinnersDays reads it (+ idx_won for that lookup)
 *
 * Idempotent; a table that does not exist yet is skipped.
 */
async function tableExists(db, table) {
    const [rows] = await db.execute('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return rows.length > 0;
}
async function columnExists(db, table, column) {
    const [rows] = await db.execute('SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]);
    return rows.length > 0;
}
async function indexExists(db, table, name) {
    const [rows] = await db.execute('SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?', [table, name]);
    return rows.length > 0;
}

const COLUMNS = [
    ['tokes_giveaways', 'rules', 'TEXT NULL DEFAULT NULL'],
    ['tokes_giveaway_entries', 'tickets', 'SMALLINT UNSIGNED NOT NULL DEFAULT 1'],
    ['tokes_giveaway_entries', 'is_sub', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['tokes_giveaway_entries', 'won_at', 'TIMESTAMP(3) NULL DEFAULT NULL'],
];

export async function up(db) {
    for (const [table, column, type] of COLUMNS) {
        if (!(await tableExists(db, table))) continue;
        if (await columnExists(db, table, column)) continue;
        await db.execute(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${type}`);
        console.log(`[migrate 501] added ${table}.${column}`);
    }
    if (await tableExists(db, 'tokes_giveaway_entries') && !(await indexExists(db, 'tokes_giveaway_entries', 'idx_won'))) {
        await db.execute('ALTER TABLE `tokes_giveaway_entries` ADD INDEX `idx_won` (`platform_user_id`, `won_at`)');
    }
}

export async function down(db) {
    if (await tableExists(db, 'tokes_giveaway_entries') && await indexExists(db, 'tokes_giveaway_entries', 'idx_won')) {
        await db.execute('ALTER TABLE `tokes_giveaway_entries` DROP INDEX `idx_won`');
    }
    for (const [table, column] of COLUMNS) {
        if (await tableExists(db, table) && await columnExists(db, table, column)) await db.execute(`ALTER TABLE \`${table}\` DROP COLUMN \`${column}\``);
    }
}
