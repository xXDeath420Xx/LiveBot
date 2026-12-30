/**
 * Wave 610: why an auto-response is off (core/auto-response-manager.js).
 *
 *   autoresponders.disabled_reason   set when the bot switched one off itself, because its pattern took too long to check a
 *                                    message. The Auto-responses page shows it; switching the response on again clears it.
 *
 * Until this has run, a slow pattern is switched off all the same, without the reason. Re-runnable.
 * Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query('ALTER TABLE autoresponders ADD COLUMN IF NOT EXISTS disabled_reason VARCHAR(200) NULL DEFAULT NULL AFTER enabled');
}

export async function down(pool) {
    await pool.query('ALTER TABLE autoresponders DROP COLUMN IF EXISTS disabled_reason');
}

export default { up, down };
