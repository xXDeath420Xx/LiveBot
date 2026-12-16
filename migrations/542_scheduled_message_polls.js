/**
 * Migration 542: a scheduled message can post a Discord poll.
 *
 * scheduled_announcements + poll_data: JSON { question, answers: [text, ...], hours, multi }, or NULL for a plain
 * message. The same poll is posted every time the message runs (core/scheduled-announcements-manager.js,
 * buildPollData / buildPayload), so a server that asks the same question before each event sets it up once.
 */
async function hasColumn(db) {
    const [rows] = await db.execute(
        `SELECT COUNT(*) AS n FROM information_schema.columns
          WHERE table_schema = DATABASE() AND table_name = 'scheduled_announcements' AND column_name = 'poll_data'`);
    return Number(rows[0].n) > 0;
}

export async function up(db) {
    if (await hasColumn(db)) return;
    await db.query('ALTER TABLE scheduled_announcements ADD COLUMN poll_data TEXT NULL DEFAULT NULL AFTER embed_data');
    console.log('[542] scheduled_announcements.poll_data added');
}

export async function down(db) {
    if (!(await hasColumn(db))) return;
    await db.query('ALTER TABLE scheduled_announcements DROP COLUMN poll_data');
}

export default { up, down };
