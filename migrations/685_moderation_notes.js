/**
 * Wave 685 — Notes on a member (core/member-actions.js note; the member page of the dashboard, audit of 29 December 2026, MOD-21).
 *
 * infractions.type can be 'Note' too, so a note is a case like the others: numbered, in the member's history, kept as long. It is for
 * staff only: the member is not told and no rule counts it.
 *
 * Re-runnable: the value is only added when it is missing, and every value that is there stays.
 * Apply directly: import { up } and call up(pool).
 */
const NEW = 'Note';

/** The values the column allows now, or null without the table. */
async function allowed(pool) {
    const [rows] = await pool.query(
        `SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'infractions' AND COLUMN_NAME = 'type'`);
    return rows.length ? [...String(rows[0].t).matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1]) : null;
}
const modify = (values) => `ALTER TABLE infractions MODIFY COLUMN type ENUM(${values.map((v) => `'${v}'`).join(',')}) NOT NULL`;

export async function up(pool) {
    const now = await allowed(pool);
    if (now && !now.includes(NEW)) await pool.query(modify([...now, NEW]));
}

export async function down(pool) {
    const now = await allowed(pool);
    if (!now?.includes(NEW)) return;
    await pool.query('DELETE FROM infractions WHERE type = ?', [NEW]);
    await pool.query(modify(now.filter((v) => v !== NEW)));
}

export default { up, down };
