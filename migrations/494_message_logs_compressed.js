/*
 * Migration 494 (2026-11-22, data-handling work): message_logs in InnoDB ROW_FORMAT=COMPRESSED, KEY_BLOCK_SIZE=8.
 *
 * message_logs keeps every guild message with no time limit (migration 488), so it grows to several GB. Measured on a
 * copy of production (183,682 rows) in cert_staging, MariaDB 11.8.6:
 *   Dynamic (rebuilt)                  data 64.6 MB + index 35.6 MB
 *   COMPRESSED, KEY_BLOCK_SIZE=8       data 30.3 MB + index 17.8 MB  (-52%), ALTER 2.4 s
 *   COMPRESSED, KEY_BLOCK_SIZE=4       data 31.2 MB + index 11.2 MB  (data no smaller; more compression failures)
 *   PAGE_COMPRESSED=1 (zlib 6)         ~66% saved per page written, but only after the page cleaner rewrites each page,
 *                                      invisible in information_schema without PROCESS, and on 11.8.6 the option
 *                                      change alone is an INSTANT metadata change (MDEV-38079) that compresses nothing
 *   app-level compression of embeds_json only: 16.0 -> 11.3 MB of a 110 MB table (4%)
 * Lookups by message_id, IN-lists, per-guild retention ranges and purges timed the same on all of them (buffer-pool
 * resident). Full numbers: data-handling-report.md.
 *
 * Online: ALGORITHM=INPLACE, LOCK=NONE rebuilds the table while inserts, updates and reads continue (on staging a writer
 * ran throughout: 0 errors, insert p99 1.4 ms, max 9.7 ms). The foreign keys from message_attachments and
 * message_revisions are kept (tested with a referencing table). Run it in a quiet window (owner off-air):
 *   npm run migrate -- 494_message_logs_compressed.js
 * Rollback (also online): ALTER TABLE message_logs ROW_FORMAT=DYNAMIC, KEY_BLOCK_SIZE=0, ALGORITHM=INPLACE, LOCK=NONE
 * Safe to re-run: does nothing when the table is already compressed. A server that refuses COMPRESSED (MariaDB with
 * innodb_read_only_compressed=ON, a fresh CI database without file-per-table) is logged and skipped, never fatal.
 */
export const TABLE = 'message_logs';
export const UP = 'ALTER TABLE message_logs ROW_FORMAT=COMPRESSED, KEY_BLOCK_SIZE=8, ALGORITHM=INPLACE, LOCK=NONE';
export const DOWN = 'ALTER TABLE message_logs ROW_FORMAT=DYNAMIC, KEY_BLOCK_SIZE=0, ALGORITHM=INPLACE, LOCK=NONE';

async function rowFormat(db) {
    const [rows] = await db.execute(
        'SELECT ROW_FORMAT AS rf FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [TABLE]);
    return rows.length ? String(rows[0].rf || '') : null;
}

export async function up(db) {
    const rf = await rowFormat(db);
    if (rf === null) { console.log('[migrate 494] message_logs does not exist; nothing to do'); return; }
    if (/^compressed$/i.test(rf)) { console.log('[migrate 494] message_logs is already ROW_FORMAT=COMPRESSED'); return; }
    const t0 = Date.now();
    try {
        await db.query(UP);
    } catch (error) {
        // ER_ILLEGAL_HA_CREATE_OPTION / ER_UNSUPPORTED_EXTENSION: this server does not write COMPRESSED tables.
        console.log(`[migrate 494] message_logs left ${rf}: ${error.code || ''} ${error.message}`);
        return;
    }
    console.log(`[migrate 494] message_logs ${rf} -> ${await rowFormat(db)} in ${Date.now() - t0} ms`);
}

export async function down(db) {
    if (/^compressed$/i.test((await rowFormat(db)) || '')) await db.query(DOWN);
}
