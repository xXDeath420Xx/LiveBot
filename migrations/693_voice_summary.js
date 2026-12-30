/**
 * Migration 693: After a captioned call the bot can write a short summary with its own language model. Off until a server
 * switches it on ("Write a short summary" on the Voice transcription page).
 *
 *   voice_transcription_config.summary                  the switch
 *   voice_transcription_sessions.summary                the text; goes with the session at the end of the keeping time
 *   voice_transcription_sessions.summary_state          'wanted' from the start of the session, 'done', or NULL: none
 *   voice_transcription_sessions.summary_message_id     where it was posted (in transcript_channel_id, migration 692)
 *
 * Until this has run there are no summaries. Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query('ALTER TABLE voice_transcription_config ADD COLUMN IF NOT EXISTS summary TINYINT(1) NOT NULL DEFAULT 0');
    await pool.query(`ALTER TABLE voice_transcription_sessions
        ADD COLUMN IF NOT EXISTS summary TEXT NULL DEFAULT NULL,
        ADD COLUMN IF NOT EXISTS summary_state VARCHAR(10) NULL DEFAULT NULL,
        ADD COLUMN IF NOT EXISTS summary_message_id VARCHAR(20) NULL DEFAULT NULL,
        ADD INDEX IF NOT EXISTS idx_vts_summary (summary_state)`);
}

export async function down(pool) {
    await pool.query('ALTER TABLE voice_transcription_config DROP COLUMN IF EXISTS summary');
    await pool.query(`ALTER TABLE voice_transcription_sessions DROP INDEX IF EXISTS idx_vts_summary,
        DROP COLUMN IF EXISTS summary, DROP COLUMN IF EXISTS summary_state, DROP COLUMN IF EXISTS summary_message_id`);
}

export default { up, down };
