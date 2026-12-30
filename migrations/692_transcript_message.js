/**
 * Migration 692: Staff can open, download and delete the stored transcripts of captioned calls on the Voice transcription
 * page. To delete the file in Discord as well, the bot has to know which message it is:
 *
 *   voice_transcription_sessions.transcript_channel_id, transcript_message_id    where the bot posted the transcript
 *
 * Empty for transcripts posted before this has run: for those the page says that the file has to be deleted in Discord.
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query(`ALTER TABLE voice_transcription_sessions
        ADD COLUMN IF NOT EXISTS transcript_channel_id VARCHAR(20) NULL DEFAULT NULL,
        ADD COLUMN IF NOT EXISTS transcript_message_id VARCHAR(20) NULL DEFAULT NULL`);
}

export async function down(pool) {
    await pool.query('ALTER TABLE voice_transcription_sessions DROP COLUMN IF EXISTS transcript_channel_id, DROP COLUMN IF EXISTS transcript_message_id');
}

export default { up, down };
