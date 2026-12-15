/**
 * Migration 538: Steel, Dark and Fairy moves for older Pokémon's battles (H-847; /pokemon, commands/games/pokemon.js).
 *
 * A Pokémon obtained before migration 536 has user_pokemon.moves NULL, and a battle draws up to four random moves
 * of its types from pokemon_moves (battleMoves: `WHERE type = ? OR type = ? ORDER BY RAND() LIMIT 4`; no level or
 * category filter). pokemon_moves had no Steel, Dark or Fairy rows, so a Pokémon of only those types (Umbreon,
 * Sylveon, Klefki, Registeel, ...) had no move at all and the battle stopped with "No moves available".
 *
 * This adds damaging moves of those three types, a mix of physical and special so both kinds of attacker hit
 * properly. Status moves are not added: the random draw would pick them and they deal no damage in this battle.
 * No user_pokemon row is read or changed; only these pokemon_moves rows are added.
 *
 * Type, category, power, accuracy and PP are PokeAPI's (https://github.com/PokeAPI/pokeapi, data/v2/csv at commit
 * 8ad646541e6b13fd4a51734ea7444bfd4da224be: moves.csv, types.csv, move_names.csv, move_damage_classes.csv; see
 * THIRD_PARTY_NOTICES.md), the same numbers data/pokemon-learnsets.js has for these moves, so a Pokémon that knows
 * one of them by its learnset battles with the same numbers either way. The descriptions are the bot's own.
 *
 * Idempotent: a move is inserted only when pokemon_moves has no row with that name (any case), so running it twice
 * adds nothing and an existing row is never changed. A database without pokemon_moves is left alone.
 * down() deletes only rows that still match what up() inserts (name and every value), so a same-name row that was
 * there before, or was edited since, stays.
 */
const TABLE = 'pokemon_moves';

//            name              type     category    power accuracy pp  description
export const MOVES_538 = [
    ['Metal Claw',     'Steel', 'physical', 50, 95, 35, 'The target is raked with claws as hard as steel.'],
    ['Steel Wing',     'Steel', 'physical', 70, 90, 25, 'The target is struck with wings of steel.'],
    ['Iron Head',      'Steel', 'physical', 80, 100, 15, 'The user rams the target with its iron-hard head.'],
    ['Mirror Shot',    'Steel', 'special', 65, 85, 10, 'A flash of light from the user\'s polished body hits the target.'],
    ['Flash Cannon',   'Steel', 'special', 80, 100, 10, 'The user fires a burst of light gathered from its steel body.'],
    ['Bite',           'Dark', 'physical', 60, 100, 25, 'The user bites the target with sharp fangs.'],
    ['Night Slash',    'Dark', 'physical', 70, 100, 15, 'The user slashes the target the moment it sees an opening.'],
    ['Crunch',         'Dark', 'physical', 80, 100, 15, 'The user crunches down on the target with strong fangs.'],
    ['Snarl',          'Dark', 'special', 55, 95, 15, 'The user yells at the target as if it were telling it off.'],
    ['Dark Pulse',     'Dark', 'special', 80, 100, 15, 'The user releases a wave of dark energy at the target.'],
    ['Fairy Wind',     'Fairy', 'special', 40, 100, 30, 'The user stirs up a fairy wind that strikes the target.'],
    ['Draining Kiss',  'Fairy', 'special', 50, 100, 10, 'The user steals the target\'s energy with a kiss.'],
    ['Dazzling Gleam', 'Fairy', 'special', 80, 100, 10, 'The user lets out a powerful flash of light.'],
    ['Moonblast',      'Fairy', 'special', 95, 100, 15, 'The user borrows the power of the moon to attack the target.'],
    ['Spirit Break',   'Fairy', 'physical', 75, 100, 15, 'The user attacks the target with great force.'],
    ['Play Rough',     'Fairy', 'physical', 90, 90, 10, 'The user plays rough with the target and attacks it.'],
].map(([name, type, category, power, accuracy, pp, description]) => ({ name, type, category, power, accuracy, pp, description }));

const COLUMNS = ['name', 'type', 'category', 'power', 'accuracy', 'pp', 'description'];

async function hasTable(db, table) {
    const [rows] = await db.query('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return rows.length > 0;
}

function checkTable(table) {
    if (!/^[a-z0-9_]{1,64}$/.test(table)) throw new Error('bad table name');
}

export async function up(db, table = TABLE) {
    checkTable(table);
    if (!(await hasTable(db, table))) { console.log(`538: ${table} does not exist; nothing to do`); return; }
    const [rows] = await db.query(
        `SELECT name FROM \`${table}\` WHERE name IN (${MOVES_538.map(() => '?').join(', ')})`, MOVES_538.map(m => m.name));
    const have = new Set(rows.map(r => String(r.name).toLowerCase()));
    let added = 0;
    for (const m of MOVES_538) {
        if (have.has(m.name.toLowerCase())) continue;
        await db.query(`INSERT INTO \`${table}\` (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`,
            COLUMNS.map(c => m[c]));
        have.add(m.name.toLowerCase());
        added++;
    }
    console.log(`538: added ${added} move(s) to ${table}; ${MOVES_538.length - added} were already there`);
}

export async function down(db, table = TABLE) {
    checkTable(table);
    if (!(await hasTable(db, table))) return;
    for (const m of MOVES_538) {
        await db.query(`DELETE FROM \`${table}\` WHERE ${COLUMNS.map(c => `${c} <=> ?`).join(' AND ')}`, COLUMNS.map(c => m[c]));
    }
}

export default { up, down };
