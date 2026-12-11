/**
 * Migration 532: "Only while my category is ..." for stream bot timers (core/stream-bot/timers.js fireTimer).
 *
 *   tokes_timers.only_category      VARCHAR(300) NULL   one or more categories separated by |, such as
 *                                                       "Fortnite | Fortnite Creative"; NULL = any category (every
 *                                                       existing row, and every Kick channel page timer)
 *   tokes_timers.only_category_op   VARCHAR(8) 'eq'     'eq' (the category is one of them) or 'contains'
 *
 * The timer posts in a chat only while that channel's category matches (case-insensitive, like the automation
 * condition 'stream.category'); when the category cannot be read it does not post there. No column names a person.
 *
 * Idempotent: each column is added only when information_schema says it is missing; a database without
 * tokes_timers is left alone. down() drops both columns. `timerCategoryColumns()` lists them for tests
 * (migrations/456_stream_bot_timers.js timersTestDdl already has them).
 */
const TABLE = 'tokes_timers';

export function timerCategoryColumns() {
    return [
        ['only_category', 'VARCHAR(300) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL DEFAULT NULL'],
        ['only_category_op', "VARCHAR(8) NOT NULL DEFAULT 'eq'"],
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

export async function up(db, table = TABLE) {
    if (!/^[a-z0-9_]{1,64}$/.test(table)) throw new Error('bad table name');
    if (!(await hasTable(db, table))) { console.log(`532: ${table} does not exist; nothing to do`); return; }
    for (const [name, def] of timerCategoryColumns()) {
        if (await hasColumn(db, table, name)) continue;
        await db.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${name}\` ${def}`);
    }
}

export async function down(db, table = TABLE) {
    if (!/^[a-z0-9_]{1,64}$/.test(table)) throw new Error('bad table name');
    if (!(await hasTable(db, table))) return;
    for (const [name] of [...timerCategoryColumns()].reverse()) {
        if (await hasColumn(db, table, name)) await db.query(`ALTER TABLE \`${table}\` DROP COLUMN \`${name}\``);
    }
}

export default { up, down };
