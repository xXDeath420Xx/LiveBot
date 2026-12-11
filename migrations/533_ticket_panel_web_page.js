/**
 * Migration 533: a website application page for any ticket panel (dashboard/routes/public/stream-team.js).
 *
 *   ticket_panels.web_slug             VARCHAR(40) NULL UNIQUE  the page address, /apply/<web_slug>; NULL = no page
 *                                                               (every existing row)
 *   ticket_panels.web_open             TINYINT(1) 0             1 = the page takes applications; 0 = it says
 *                                                               "not open yet" (the server's admins still see a
 *                                                               preview of the questions)
 *   ticket_panels.web_twitch_required  TINYINT(1) 0             1 = the question whose wording mentions Twitch must
 *                                                               name a real Twitch channel; 0 = it may be left blank
 *                                                               (a given channel is still checked)
 *
 * Until now the only page was /stream-team, wired by hand to one panel of one server. The old page keeps working
 * exactly as before; these columns let every server give one of its panels the same page. No column names a person.
 *
 * Idempotent: each column (and the unique key) is added only when information_schema says it is missing; a
 * database without ticket_panels is left alone. down() drops them. `webPageColumns()` lists them for tests.
 */
const TABLE = 'ticket_panels';
const KEY = 'uq_ticket_panels_web_slug';

export function webPageColumns() {
    return [
        ['web_slug', 'VARCHAR(40) CHARACTER SET ascii COLLATE ascii_general_ci NULL DEFAULT NULL'],
        ['web_open', 'TINYINT(1) NOT NULL DEFAULT 0'],
        ['web_twitch_required', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ];
}

async function hasTable(db, table) {
    const [rows] = await db.query('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return rows.length > 0;
}

async function hasColumn(db, table, column) {
    const [rows] = await db.query(
        'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]);
    return rows.length > 0;
}

async function hasIndex(db, table, index) {
    const [rows] = await db.query(
        'SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?', [table, index]);
    return rows.length > 0;
}

export async function up(db, table = TABLE) {
    if (!/^[a-z0-9_]{1,64}$/.test(table)) throw new Error('bad table name');
    if (!(await hasTable(db, table))) { console.log(`533: ${table} does not exist; nothing to do`); return; }
    for (const [name, def] of webPageColumns()) {
        if (await hasColumn(db, table, name)) continue;
        await db.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${name}\` ${def}`);
    }
    if (!(await hasIndex(db, table, KEY))) await db.query(`ALTER TABLE \`${table}\` ADD UNIQUE KEY \`${KEY}\` (\`web_slug\`)`);
}

export async function down(db, table = TABLE) {
    if (!/^[a-z0-9_]{1,64}$/.test(table)) throw new Error('bad table name');
    if (!(await hasTable(db, table))) return;
    if (await hasIndex(db, table, KEY)) await db.query(`ALTER TABLE \`${table}\` DROP INDEX \`${KEY}\``);
    for (const [name] of [...webPageColumns()].reverse()) {
        if (await hasColumn(db, table, name)) await db.query(`ALTER TABLE \`${table}\` DROP COLUMN \`${name}\``);
    }
}

export default { up, down };
