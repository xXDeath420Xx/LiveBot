/**
 * Wave 790: whether a server has its members called by the name they chose (/setnick) when messages are read aloud. On in every
 * server, as it was until now. Off: the name they have in that server (Voice chat reader page, "Use the names members choose").
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query('ALTER TABLE voice_reader_config ADD COLUMN IF NOT EXISTS chosen_names TINYINT(1) NOT NULL DEFAULT 1 AFTER read_names');
}

export async function down(pool) {
    await pool.query('ALTER TABLE voice_reader_config DROP COLUMN IF EXISTS chosen_names');
}

export default { up, down };
