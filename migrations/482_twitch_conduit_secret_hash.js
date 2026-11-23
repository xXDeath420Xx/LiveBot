/**
 * Migration 482: twitch_eventsub_conduit.secret_hash.
 *
 * Twitch never returns a conduit shard's secret, so ensureConduit() could not notice a
 * TWITCH_EVENTSUB_SECRET rotation and kept the old secret registered (every event then fails
 * HMAC). It now stores HMAC-SHA256(fixed label, secret) here and re-registers shard 0 when the
 * hash is missing or differs. NULL means "not recorded yet": the next boot PATCHes once.
 *
 * Idempotent.
 */
async function columnExists(db, table, column) {
    const [rows] = await db.execute(
        'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
        [table, column]);
    return rows.length > 0;
}

async function tableExists(db, table) {
    const [rows] = await db.execute(
        'SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return rows.length > 0;
}

export async function up(db) {
    if (!(await tableExists(db, 'twitch_eventsub_conduit'))) return;   // 345 creates it; nothing to extend yet
    if (!(await columnExists(db, 'twitch_eventsub_conduit', 'secret_hash'))) {
        await db.execute('ALTER TABLE twitch_eventsub_conduit ADD COLUMN secret_hash CHAR(64) NULL DEFAULT NULL AFTER shard_count');
        console.log('[migrate 482] added twitch_eventsub_conduit.secret_hash');
    }
}

export async function down(db) {
    if (await columnExists(db, 'twitch_eventsub_conduit', 'secret_hash')) {
        await db.execute('ALTER TABLE twitch_eventsub_conduit DROP COLUMN secret_hash');
    }
}

export default { up, down };
