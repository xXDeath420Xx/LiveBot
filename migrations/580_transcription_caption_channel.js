/**
 * Wave 580 — Live captions that survive a restart (core/voice-transcription-restore.js, core/voice-transcript.js).
 *
 * voice_transcription_sessions gets two columns:
 *   caption_channel_id   the channel a session posts its captions in when it was chosen with the command (/voice transcribe
 *                        start, or the channel it was typed in) and not on the dashboard, so that after a bot restart
 *                        captions go on there and nowhere else. NULL for older sessions.
 *   transcript_state     what became of the transcript: posted, kept (no channel it may go to: shown on the page), off
 *                        (the server does not want it posted) or empty (nothing was said). NULL for older sessions.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
const COLUMNS = { caption_channel_id: 'VARCHAR(20) NULL', transcript_state: 'VARCHAR(10) NULL' };
const has = async (pool, column) => (await pool.query(
    `SELECT 1 FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'voice_transcription_sessions' AND COLUMN_NAME = ?`, [column]))[0].length > 0;

export async function up(pool) {
    for (const [column, type] of Object.entries(COLUMNS)) {
        if (!(await has(pool, column))) await pool.query(`ALTER TABLE voice_transcription_sessions ADD COLUMN ${column} ${type}`);
    }
}

export async function down(pool) {
    for (const column of Object.keys(COLUMNS)) {
        if (await has(pool, column)) await pool.query(`ALTER TABLE voice_transcription_sessions DROP COLUMN ${column}`);
    }
}

export default { up, down };
