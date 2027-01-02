/**
 * Migration 797: roles that cannot verify.
 *
 *   verify_config.held_role_ids   a JSON list of role ids, empty (NULL) for every server until staff pick some on the
 *                                 Verification page. A member with one of them who presses the verify button is told that a
 *                                 moderator is holding their verification: no role is given, no wrong code is counted, the
 *                                 fail action does not run, and the time limit and the "still unverified after N days" rule
 *                                 leave them alone (core/verification.js).
 *   join_gate_events.action       gains 'verify_role_held', the row written when such a member tries to verify. It shows in
 *                                 the page's activity log under Verification. Every value already in the list is kept.
 *
 * The list is a setting staff chose, so it goes into the server's backup; a restore adds to it and takes nothing off it
 * (core/backup-tables.js). The code runs without the column (no roles are held then). Re-runnable.
 */
export const EVENT_ACTION = 'verify_role_held';

/** The values of an ENUM column, in order (none when the column is missing). */
async function enumValues(db, table, column) {
    const [rows] = await db.query(
        'SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
        [table, column]);
    const type = String(rows[0]?.t ?? '');
    return [...type.matchAll(/'((?:[^']|'')*)'/g)].map(m => m[1]);
}
const enumOf = (values) => `ENUM(${values.map(v => `'${v}'`).join(',')})`;

export async function up(pool) {
    await pool.query('ALTER TABLE verify_config ADD COLUMN IF NOT EXISTS held_role_ids TEXT DEFAULT NULL');
    const actions = await enumValues(pool, 'join_gate_events', 'action');
    if (actions.length && !actions.includes(EVENT_ACTION)) {
        await pool.query(`ALTER TABLE join_gate_events MODIFY action ${enumOf([...actions, EVENT_ACTION])} NULL DEFAULT NULL`);
    }
}

export async function down(pool) {
    const actions = await enumValues(pool, 'join_gate_events', 'action');
    if (actions.includes(EVENT_ACTION)) {
        await pool.query('DELETE FROM join_gate_events WHERE action = ?', [EVENT_ACTION]);
        await pool.query(`ALTER TABLE join_gate_events MODIFY action ${enumOf(actions.filter(a => a !== EVENT_ACTION))} NULL DEFAULT NULL`);
    }
    await pool.query('ALTER TABLE verify_config DROP COLUMN IF EXISTS held_role_ids');
}

export default { up, down };
