/**
 * Wave 785: renames of counter channels are left out of the Action log.
 *
 * A bot that shows a number or the time in a channel's name renames it every few minutes, and 83 of every 100 channel
 * changes in the log were that (core/counter-channels.js). They are not logged any more, except where a server asks for it:
 *
 *   logging_config.log_counter_channels   "Also log counter channels" on the Logging page. Off for everybody.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query('ALTER TABLE logging_config ADD COLUMN IF NOT EXISTS log_counter_channels TINYINT(1) NOT NULL DEFAULT 0 AFTER ignore_bots');
}

export async function down(pool) {
    await pool.query('ALTER TABLE logging_config DROP COLUMN IF EXISTS log_counter_channels');
}

export default { up, down };
