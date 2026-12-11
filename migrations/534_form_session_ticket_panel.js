/**
 * Migration 534: a form asked one question at a time can end in a ticket (interactions/buttons/form_flow.js).
 *
 *   form_sessions.panel_id   INT NULL   the ticket panel whose button started this attempt; NULL = a form panel
 *                                       (every existing row): the answers go to the form's inbox as before
 *
 * A ticket panel with a form of more than 5 questions used to open a Discord pop-up, which holds 5 fields, so
 * questions 6 and on were never asked. It now asks them one at a time, like a form panel, and opens the ticket on
 * Submit; the session has to remember which panel's ticket to open. No column names a person.
 *
 * Idempotent: the column is added only when information_schema says it is missing; a database without
 * form_sessions is left alone. down() drops it.
 */
const TABLE = 'form_sessions';
const COLUMN = 'panel_id';

async function hasTable(db, table) {
    const [rows] = await db.query('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return rows.length > 0;
}

async function hasColumn(db, table, column) {
    const [rows] = await db.query(
        'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]);
    return rows.length > 0;
}

export async function up(db, table = TABLE) {
    if (!/^[a-z0-9_]{1,64}$/.test(table)) throw new Error('bad table name');
    if (!(await hasTable(db, table))) { console.log(`534: ${table} does not exist; nothing to do`); return; }
    if (await hasColumn(db, table, COLUMN)) return;
    await db.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${COLUMN}\` INT NULL DEFAULT NULL`);
}

export async function down(db, table = TABLE) {
    if (!/^[a-z0-9_]{1,64}$/.test(table)) throw new Error('bad table name');
    if (!(await hasTable(db, table))) return;
    if (await hasColumn(db, table, COLUMN)) await db.query(`ALTER TABLE \`${table}\` DROP COLUMN \`${COLUMN}\``);
}

export default { up, down };
