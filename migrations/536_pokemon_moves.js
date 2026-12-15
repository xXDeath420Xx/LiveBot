/**
 * Migration 536: a Pokémon's own moveset (commands/games/pokemon.js, core/pokemon-logic.js).
 *
 *   user_pokemon.moves   TEXT NULL   JSON array of up to 4 move names, e.g. ["Scratch","Growl"]
 *
 * Pokémon obtained from now on (starter, catch, adventure) get the moves their species knows at their level,
 * and learn new ones as they level up (data/pokemon-learnsets.js). NULL, which every existing row keeps, means
 * the old behaviour: four random moves of the Pokémon's type are drawn at the start of each battle. No existing
 * row is changed. The code works with or without the column (it simply stores nothing until it exists).
 *
 * Idempotent: the column is added only when information_schema says it is missing; a database without
 * user_pokemon is left alone. down() drops it.
 */
const TABLE = 'user_pokemon';
const COLUMN = 'moves';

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
    if (!(await hasTable(db, table))) { console.log(`536: ${table} does not exist; nothing to do`); return; }
    if (!(await hasColumn(db, table, COLUMN))) await db.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${COLUMN}\` TEXT NULL DEFAULT NULL`);
}

export async function down(db, table = TABLE) {
    if (!/^[a-z0-9_]{1,64}$/.test(table)) throw new Error('bad table name');
    if (!(await hasTable(db, table))) return;
    if (await hasColumn(db, table, COLUMN)) await db.query(`ALTER TABLE \`${table}\` DROP COLUMN \`${COLUMN}\``);
}

export default { up, down };
