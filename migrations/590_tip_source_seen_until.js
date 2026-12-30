/**
 * Wave 590 — where a polled tip service was left off.
 *
 * DonorDrive (core/stream-bot/extras/tips.js) is asked once a minute, and what had been seen was kept in memory only: a donation
 * made while the bot restarted never showed. The time of the newest donation seen now stays with the tip service, so the first
 * look after a restart goes on from there. NULL (every row until its next look): that look only notes what is there, as before.
 *
 *   stream_bot_tip_sources.seen_until   VARCHAR(40) NULL   ISO time, written by the poller
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query('ALTER TABLE stream_bot_tip_sources ADD COLUMN IF NOT EXISTS seen_until VARCHAR(40) NULL');
}

export async function down(pool) {
    await pool.query('ALTER TABLE stream_bot_tip_sources DROP COLUMN IF EXISTS seen_until');
}

export default { up, down };
