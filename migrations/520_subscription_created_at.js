/**
 * Migration 520 — subscriptions.created_at (go-live catch-up posts, 2026-11-29).
 *
 *   subscriptions.created_at  TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP  when this subscription row was made
 *
 * Read by core/feeds/latency-ledger.js goLiveCatchUp (one indexed read, only when a NEW go-live post is made): a stream
 * that started before its subscription existed (a streamer added while live: dashboard, team roster sync, auto-track)
 * gets a catch-up post, whose stream start -> post time is how long the stream had been live, not our latency. Those
 * posts are marked note 'catchup' in feed_latency_ledger and left out of the GoLiveSlow p95
 * (jobs/go-live-speed-watch.js) and the owner console's Platform metrics. Incident 2026-11-29 02:50 UTC: seven Twitch
 * streamers live for hours were added in one server and their first posts put the Twitch p95 at 332 min.
 *
 * Rows that exist when this runs stay NULL (their creation time is unknown; the reader treats NULL as "not a catch-up
 * by subscription"); the default applies to rows inserted afterwards. No INSERT names the column. TIMESTAMP so the
 * reader's UNIX_TIMESTAMP() is exact whatever the session time zone. The reader tolerates the column missing.
 *
 * Additive and idempotent: both statements run every time (ADD COLUMN IF NOT EXISTS, then the MODIFY that sets the
 * default), so a run that added the column and failed before the MODIFY is completed by the next run instead of leaving
 * the default NULL. ALGORITHM=INSTANT on both: MariaDB refuses rather than silently copying the table. Skipped where the
 * table does not exist.
 */
async function hasTable(db) {
    const [t] = await db.query("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'subscriptions'");
    return t.length > 0;
}

export async function up(db) {
    if (!(await hasTable(db))) return;
    // NULL for the existing rows first; adding it with the CURRENT_TIMESTAMP default would stamp them all "now".
    // A no-op when the column is already there (a re-run, or a run that stopped before the MODIFY).
    await db.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS created_at TIMESTAMP NULL DEFAULT NULL, ALGORITHM=INSTANT');
    // Always: changes only the default (existing values are kept), and a no-op when it is already CURRENT_TIMESTAMP.
    await db.query('ALTER TABLE subscriptions MODIFY COLUMN created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP, ALGORITHM=INSTANT');
}

export async function down(db) {
    if (!(await hasTable(db))) return;
    await db.query('ALTER TABLE subscriptions DROP COLUMN IF EXISTS created_at');
}

export default { up, down };
