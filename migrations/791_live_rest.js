/**
 * Migration 791: four columns for the stream alerts.
 *
 *   twitter_feeds.failing_since             since when the X account of this feed cannot be read while others can
 *   twitter_feeds.gone_told_at              when the server was told that the X account of this feed cannot be read any more
 *                                           (core/feeds/x-gone.js), so that it is told once, also after a restart
 *   stream_signup_config.check_owner        1: somebody who signs up a channel that is not known to be theirs waits for staff
 *                                           (core/stream-signup.js). Servers that have a sign-up channel now keep 0, as it was;
 *                                           new ones start with 1
 *   stream_requests.announce_channel_id     for a sign-up that waits: where it is announced once staff approve
 *
 * The code runs without the columns: nobody is told then, and sign-ups are not checked. Re-runnable: servers are only set to 0 when
 * the column is made. Apply directly: import { up } and call up(pool).
 */
async function hasColumn(pool, table, column) {
    const [rows] = await pool.query('SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?', [table, column]);
    return rows.length > 0;
}

export async function up(pool) {
    await pool.query('ALTER TABLE twitter_feeds ADD COLUMN IF NOT EXISTS failing_since DATETIME DEFAULT NULL, ADD COLUMN IF NOT EXISTS gone_told_at DATETIME DEFAULT NULL');
    await pool.query('ALTER TABLE stream_requests ADD COLUMN IF NOT EXISTS announce_channel_id VARCHAR(20) DEFAULT NULL');
    if (!await hasColumn(pool, 'stream_signup_config', 'check_owner')) {
        // Made with 0, so that every server that is there keeps what it has; then 1 for the ones to come.
        await pool.query('ALTER TABLE stream_signup_config ADD COLUMN IF NOT EXISTS check_owner TINYINT(1) NOT NULL DEFAULT 0');
    }
    await pool.query('ALTER TABLE stream_signup_config ALTER COLUMN check_owner SET DEFAULT 1');
}

export async function down(pool) {
    await pool.query('ALTER TABLE twitter_feeds DROP COLUMN IF EXISTS failing_since, DROP COLUMN IF EXISTS gone_told_at');
    await pool.query('ALTER TABLE stream_requests DROP COLUMN IF EXISTS announce_channel_id');
    await pool.query('ALTER TABLE stream_signup_config DROP COLUMN IF EXISTS check_owner');
}

export default { up, down };
