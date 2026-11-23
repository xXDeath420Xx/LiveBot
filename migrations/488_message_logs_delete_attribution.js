/*
 * Migration 488 (2026-11-22): message_logs stores every message and who deleted it.
 *
 * Delete logs said "Content unavailable (sent before bot restart)" for bot and webhook posts (go-live announcements
 * removed by the stale-announcement cleanup, our own posts, other bots): messageCreate returned for bots before saving,
 * the startup seed skipped bots, embeds were never stored, and nothing recorded who deleted a message.
 *
 *   embeds_json      compact summary of the embeds / Components V2 text (utils/embed-summary.js; at most 6000 chars)
 *   is_bot           1 when the author is a bot or a webhook
 *   webhook_id       the webhook that posted it, if any
 *   deleted_at       when the delete was logged
 *   deleted_by_id    who deleted it (a bot, a moderator, the author), when known
 *   deleted_by_tag   their name at the time
 *   delete_source    'author' | 'moderator' | 'bot' | 'unknown'
 *   delete_reason    the feature that deleted it (our bots), the audit-log reason (moderators), or why it is unknown
 *
 * Retention (owner decision 2026-11-22): no bot-wide time limit any more. data_retention_policy.message_logs is set
 * to enabled = 0, so jobs/retention-sweeper.js no longer removes copies after 90 days: a copy stays while the message
 * exists in Discord, and a deleted message's row stays as the deleted-message record. A server's own shorter window
 * (log_retention_policy.message_logs_days, the dashboard's "Log retention" card) still applies: with the bot-wide
 * policy disabled, sweepGuildOverrides treats it as "no cap" and applies the server's window. /privacy opt-out and
 * /privacy delete are unchanged. Measured then: 96k rows = 56 MB, ~1.1k rows/day, ~5k/day expected with bots and
 * embeds (~2 GB/year); /api/health reports the table size (storage.messageLogs) for the 20 GB alert.
 *
 * Indexes: idx_message (message_id) duplicates the unique idx_message_id_unique, and idx_retention_timestamp
 * (timestamp) duplicates idx_timestamp. Both are dropped to keep the (now much more frequent) writes cheap. Nothing
 * references them by name (no FORCE/USE INDEX in the code).
 *
 * Idempotent: every change is guarded by information_schema. Run: npm run migrate -- 488_message_logs_delete_attribution.js
 */

export const DUPLICATE_INDEXES = [
    // [dropped, the index that already covers it]
    ['idx_message', 'idx_message_id_unique'],
    ['idx_retention_timestamp', 'idx_timestamp'],
];

// data_retention_policy.notes is VARCHAR(255).
export const RETENTION_NOTE = 'No bot-wide limit (owner, 2026-11-22): kept while the message exists; a deleted one keeps its row as the record. Servers may set less (log_retention_policy). /privacy opt-out: none; /privacy delete removes cached copies.';

async function hasIndex(db, table, index) {
    const [rows] = await db.execute(
        'SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?',
        [table, index]
    );
    return rows.length > 0;
}

export const COLUMNS = [
    ['embeds_json', 'TEXT NULL DEFAULT NULL'],
    ['is_bot', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['webhook_id', 'VARCHAR(20) NULL DEFAULT NULL'],
    ['deleted_at', 'TIMESTAMP NULL DEFAULT NULL'],
    ['deleted_by_id', 'VARCHAR(20) NULL DEFAULT NULL'],
    ['deleted_by_tag', 'VARCHAR(100) NULL DEFAULT NULL'],
    ['delete_source', 'VARCHAR(16) NULL DEFAULT NULL'],
    ['delete_reason', 'VARCHAR(500) NULL DEFAULT NULL'],
];

async function hasColumn(db, table, column) {
    const [rows] = await db.execute(
        'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
        [table, column]
    );
    return rows.length > 0;
}

async function hasTable(db, table) {
    const [rows] = await db.execute(
        'SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return rows.length > 0;
}

export async function up(db) {
    if (!(await hasTable(db, 'message_logs'))) {
        console.log('[migrate 488] message_logs does not exist; nothing to do');
        return;
    }
    for (const [column, ddl] of COLUMNS) {
        if (await hasColumn(db, 'message_logs', column)) continue;
        await db.execute(`ALTER TABLE message_logs ADD COLUMN \`${column}\` ${ddl}`);
        console.log(`[migrate 488] message_logs.${column} added`);
    }
    for (const [dropped, keeper] of DUPLICATE_INDEXES) {
        // Only drop a duplicate while the index that covers it exists.
        if (!(await hasIndex(db, 'message_logs', dropped)) || !(await hasIndex(db, 'message_logs', keeper))) continue;
        await db.execute(`ALTER TABLE message_logs DROP INDEX \`${dropped}\``);
        console.log(`[migrate 488] message_logs index ${dropped} dropped (duplicate of ${keeper})`);
    }
    if (await hasTable(db, 'data_retention_policy')) {
        await db.execute(
            `INSERT INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes)
             VALUES ('message_logs', 'timestamp', 0, 0, ?)
             ON DUPLICATE KEY UPDATE enabled = 0, notes = VALUES(notes)`,
            [RETENTION_NOTE]
        );
        console.log('[migrate 488] data_retention_policy.message_logs disabled (no bot-wide time limit)');
    }
}
