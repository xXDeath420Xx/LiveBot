/**
 * Migration 540: more Bug, Dragon and Ice moves for older Pokémon's battles (/pokemon, commands/games/pokemon.js).
 *
 * A Pokémon obtained before migration 536 has user_pokemon.moves NULL, and a battle draws up to four random moves
 * of its types from pokemon_moves (battleMoves: `WHERE type = ? OR type = ? ORDER BY RAND() LIMIT 4`; no level or
 * category filter). Bug, Dragon and Ice had only one row each (Bug Bite, Dragon Rage, Ice Beam), so a pure Bug,
 * Dragon or Ice Pokémon used the same single move every turn.
 *
 * This adds damaging moves for those three types, from weak to strong and a mix of physical and special, so each
 * type now has at least five (Bug 6, Dragon 6, Ice 7). Status moves are not added (they deal no damage in this
 * battle) and neither are moves that need their own rules (locked-in rampages, charge turns, set damage); every row
 * here is plain damage, the same way the existing rows are. No user_pokemon row is read or changed; only these
 * pokemon_moves rows are added.
 *
 * Type, category, power and accuracy are PokeAPI's (https://github.com/PokeAPI/pokeapi; see THIRD_PARTY_NOTICES.md),
 * exactly the numbers data/pokemon-learnsets.js has for these moves, so a Pokémon that knows one of them by its
 * learnset battles with the same numbers either way. PP is the main-series value. The descriptions are the bot's own.
 *
 * Idempotent: a move is inserted only when pokemon_moves has no row with that name (any case), so running it twice
 * adds nothing and an existing row is never changed. A database without pokemon_moves is left alone.
 * down() deletes only rows that still match what up() inserts (name and every value), so a same-name row that was
 * there before, or was edited since, stays.
 */
const TABLE = 'pokemon_moves';

//            name            type      category    power accuracy pp  description
export const MOVES_540 = [
    ['Fury Cutter',   'Bug',    'physical', 40, 95, 20, 'The target is slashed with scythes or claws.'],
    ['Signal Beam',   'Bug',    'special',  75, 100, 15, 'The user attacks with a sparkling beam of odd light.'],
    ['X-Scissor',     'Bug',    'physical', 80, 100, 15, 'The user slashes at the target by crossing its claws like a pair of scissors.'],
    ['Bug Buzz',      'Bug',    'special',  90, 100, 10, 'The user buzzes its wings to make a damaging sound wave.'],
    ['Megahorn',      'Bug',    'physical', 120, 85, 10, 'The user rams the target with its tough, impressive horn.'],
    ['Dragon Breath', 'Dragon', 'special',  60, 100, 20, 'The user exhales a mighty gust of dragon breath.'],
    ['Dragon Claw',   'Dragon', 'physical', 80, 100, 15, 'The user slashes the target with sharp claws.'],
    ['Dragon Tail',   'Dragon', 'physical', 60, 90, 10, 'The user smashes the target with its powerful tail.'],
    ['Dragon Pulse',  'Dragon', 'special',  85, 100, 10, 'The user sends a shock wave of draconic power at the target.'],
    ['Dragon Rush',   'Dragon', 'physical', 100, 75, 10, 'The user charges at the target with a terrifying roar.'],
    ['Ice Shard',     'Ice',    'physical', 40, 100, 30, 'The user hurls a chunk of ice that strikes before the target can react.'],
    ['Ice Fang',      'Ice',    'physical', 65, 95, 15, 'The user bites the target with cold-infused fangs.'],
    ['Aurora Beam',   'Ice',    'special',  65, 100, 20, 'The user fires a rainbow-colored beam at the target.'],
    ['Ice Punch',     'Ice',    'physical', 75, 100, 15, 'The user punches the target with an icy fist.'],
    ['Icicle Crash',  'Ice',    'physical', 85, 90, 10, 'The user drops large icicles on the target.'],
    ['Blizzard',      'Ice',    'special',  110, 70, 5, 'A howling blizzard is whipped up to strike the target.'],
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
    if (!(await hasTable(db, table))) { console.log(`540: ${table} does not exist; nothing to do`); return; }
    const [rows] = await db.query(
        `SELECT name FROM \`${table}\` WHERE name IN (${MOVES_540.map(() => '?').join(', ')})`, MOVES_540.map(m => m.name));
    const have = new Set(rows.map(r => String(r.name).toLowerCase()));
    let added = 0;
    for (const m of MOVES_540) {
        if (have.has(m.name.toLowerCase())) continue;
        await db.query(`INSERT INTO \`${table}\` (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`,
            COLUMNS.map(c => m[c]));
        have.add(m.name.toLowerCase());
        added++;
    }
    console.log(`540: added ${added} move(s) to ${table}; ${MOVES_540.length - added} were already there`);
}

export async function down(db, table = TABLE) {
    checkTable(table);
    if (!(await hasTable(db, table))) return;
    for (const m of MOVES_540) {
        await db.query(`DELETE FROM \`${table}\` WHERE ${COLUMNS.map(c => `${c} <=> ?`).join(' AND ')}`, COLUMNS.map(c => m[c]));
    }
}

export default { up, down };
