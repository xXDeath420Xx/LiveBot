/**
 * Migration 504: indexes for reading the stream bot event log by time (2026-11-22).
 *
 * The history backfill (core/stream-bot/backfill.js) adds events from before a channel was linked, with new ids, so the
 * readers that took "newest" to mean "highest id" now order by occurred_at, then id (store.listEvents, the overlay store's
 * eventsSince / latestEvent, the song-request live state, the leaderboard's stream start):
 *
 *   stream_bot_events.idx_profile_occurred       (profile_id, occurred_at)        the Events page, the dock, the overview
 *   stream_bot_events.idx_profile_type_occurred  (profile_id, type, occurred_at)   one type: live state, labels, stats
 *
 * InnoDB appends the primary key (id) to both, which is the tie-break. Idempotent (each index is added only when missing).
 */
const INDEXES = [
    ['idx_profile_occurred', '(profile_id, occurred_at)'],
    ['idx_profile_type_occurred', '(profile_id, type, occurred_at)'],
];

async function has(db, name) {
    const [rows] = await db.query(`SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stream_bot_events' AND INDEX_NAME = ? LIMIT 1`, [name]);
    return rows.length > 0;
}

export async function up(db) {
    for (const [name, cols] of INDEXES) {
        if (!(await has(db, name))) await db.query(`ALTER TABLE stream_bot_events ADD INDEX ${name} ${cols}`);
    }
}

export async function down(db) {
    for (const [name] of INDEXES) {
        if (await has(db, name)) await db.query(`ALTER TABLE stream_bot_events DROP INDEX ${name}`);
    }
}
