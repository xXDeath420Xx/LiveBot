#!/usr/bin/env node
/**
 * Build-time generator for data/pokemon-learnsets.json (read by data/pokemon-learnsets.js). Run it again
 * whenever the PokeAPI CSVs are updated, and commit the output.
 *
 *   node scripts/build-pokemon-learnsets.mjs <dir-with-pokeapi-csvs> [--out data/pokemon-learnsets.json]
 *
 * Input: CSVs from PokeAPI (https://github.com/PokeAPI/pokeapi, data/v2/csv), pinned to POKEAPI_COMMIT below:
 *   pokemon_moves.csv, moves.csv, move_names.csv, types.csv, move_damage_classes.csv, version_groups.csv,
 *   pokemon_move_methods.csv, pokemon.csv, pokemon_species.csv, pokemon_evolution.csv, evolution_triggers.csv
 * Download them into an empty directory outside the repo, e.g.
 *   for f in pokemon_moves moves move_names types move_damage_classes version_groups pokemon_move_methods \
 *            pokemon pokemon_species pokemon_evolution evolution_triggers; do
 *     curl -sSfL -o "$f.csv" "https://raw.githubusercontent.com/PokeAPI/pokeapi/$POKEAPI_COMMIT/data/v2/csv/$f.csv"
 *   done
 * The files are treated as data only: they are parsed here, never executed or imported.
 *
 * Rules (see data/pokemon-learnsets.js for how the bot uses the result):
 *   - Species: national dex 1..MAX_SPECIES, the default form of each (pokemon.id === species_id, is_default = 1),
 *     which is how the bot identifies a Pokémon (pokemon_data.id, user_pokemon.pokemon_id). Regional and other
 *     alternate forms are not separate Pokémon in the bot.
 *   - Version: for each species, the FIRST group in VERSION_GROUP_PREFERENCE (below) in which that species has
 *     level-up moves. Turn-based main-series games come first, newest first; the action games (Legends: Z-A,
 *     Legends: Arceus) are only a fallback for species with no main-series level-up data at all.
 *   - Level 0 in PokeAPI means "learned on evolution". Such a move is written at the level the species evolves
 *     at (the lowest minimum_level of a level-up evolution into it, pokemon_evolution.csv), or level 1 when it
 *     evolves another way (stone, trade, friendship, ...), placed before the moves learned at that same level.
 *     The same moves are also listed under `evo` so the bot can teach them when a Pokémon evolves.
 *   - Within a level, moves keep PokeAPI's `order`, then file order.
 * Output (compact JSON, no pretty-printing):
 *   { source, rule, types: [name], categories: ['physical','special','status'],
 *     versionGroups: [identifier], learnsetMoveCount,
 *     moves: [[englishName, typeIdx, categoryIdx, power|null, accuracy|null]] (the first learnsetMoveCount are the
 *            moves learnsets use, then every other main-series move),
 *     species: { dex: [versionGroupIdx, level, moveIdx, level, moveIdx, ...] }, evo: { dex: [moveIdx, ...] } }
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const POKEAPI_COMMIT = '8ad646541e6b13fd4a51734ea7444bfd4da224be';
const MAX_SPECIES = 1025; // pokemon_data holds dex numbers 1..1025
const ENGLISH = '9';
const LEVEL_UP = 'level-up';
const LEVEL_UP_TRIGGER = 'level-up';
const BATTLE_TYPES = ['Normal', 'Fighting', 'Flying', 'Poison', 'Ground', 'Rock', 'Bug', 'Ghost', 'Steel',
    'Fire', 'Water', 'Grass', 'Electric', 'Psychic', 'Ice', 'Dragon', 'Dark', 'Fairy'];
const CATEGORIES = ['physical', 'special', 'status'];

/**
 * THE VERSION-GROUP SELECTION RULE (the only place it is decided). A species uses the first group in this list
 * in which it has level-up moves (PokeAPI version_groups.identifier). Decision 2026-12-14: prefer the turn-based
 * main-series games, newest first; Legends: Z-A and Legends: Arceus only when no main-series group has data.
 * Not listed, so never used: Let's Go Pikachu/Eevee (every species it has is covered by a later main-series
 * game), Colosseum / XD (spin-offs), the DLC groups (PokeAPI files DLC Pokémon under the base game), and groups
 * without level-up data (mega-dimension, champions). A version group that has level-up data but is not in this
 * list stops the build, so a future PokeAPI update forces an explicit decision.
 */
export const VERSION_GROUP_PREFERENCE = [
    // Main series (turn-based), newest first
    'scarlet-violet', 'sword-shield', 'brilliant-diamond-shining-pearl', 'ultra-sun-ultra-moon', 'sun-moon',
    'omega-ruby-alpha-sapphire', 'x-y', 'black-2-white-2', 'black-white', 'heartgold-soulsilver', 'platinum',
    'diamond-pearl', 'emerald', 'firered-leafgreen', 'ruby-sapphire', 'crystal', 'gold-silver', 'yellow',
    'red-blue', 'blue-japan', 'red-green-japan',
    // Fallback: action games, newest first
    'legends-za', 'legends-arceus',
];
const IGNORED_VERSION_GROUPS = ['lets-go-pikachu-lets-go-eevee', 'colosseum', 'xd'];

/** The preferred version group (identifier) among those a species has level-up moves in, or null. */
export function pickVersionGroup(identifiers) {
    for (const vg of identifiers) {
        if (!VERSION_GROUP_PREFERENCE.includes(vg) && !IGNORED_VERSION_GROUPS.includes(vg)) {
            throw new Error(`version group ${vg} has level-up data but is not in VERSION_GROUP_PREFERENCE`);
        }
    }
    return VERSION_GROUP_PREFERENCE.find(vg => identifiers.includes(vg)) ?? null;
}

/** RFC 4180 CSV -> array of objects keyed by the header row. */
export function parseCsv(text) {
    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quoted) {
            if (c === '"') {
                if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
            } else field += c;
        } else if (c === '"') quoted = true;
        else if (c === ',') { row.push(field); field = ''; }
        else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
        else if (c !== '\r') field += c;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    const [header, ...body] = rows;
    return body.filter(r => r.length === header.length).map(r => Object.fromEntries(header.map((k, i) => [k, r[i]])));
}

const titleCase = s => s.charAt(0).toUpperCase() + s.slice(1);
const intOrNull = v => (v === '' || v == null ? null : Number(v));

export function build(dir) {
    const read = f => parseCsv(fs.readFileSync(path.join(dir, f), 'utf8'));
    const methods = read('pokemon_move_methods.csv');
    const levelUpId = methods.find(m => m.identifier === LEVEL_UP)?.id;
    if (!levelUpId) throw new Error('no level-up move method');

    const versionGroups = new Map(read('version_groups.csv').map(v => [v.id, v]));
    const typeById = new Map(read('types.csv').map(t => [t.id, titleCase(t.identifier)]));
    const classById = new Map(read('move_damage_classes.csv').map(c => [c.id, c.identifier]));
    const englishName = new Map(read('move_names.csv').filter(n => n.local_language_id === ENGLISH).map(n => [n.move_id, n.name]));
    const moveRows = new Map(read('moves.csv').map(m => [m.id, m]));

    // Default form of every species the bot has.
    const defaults = new Set(read('pokemon.csv')
        .filter(p => p.is_default === '1' && p.id === p.species_id && Number(p.id) <= MAX_SPECIES).map(p => p.id));
    const speciesIds = read('pokemon_species.csv').map(s => s.id).filter(id => Number(id) <= MAX_SPECIES);
    for (const id of speciesIds) if (!defaults.has(id)) throw new Error(`species ${id} has no default form row`);

    // Level of a level-up evolution into a species (lowest across rows/games), for level-0 moves.
    const triggerIds = new Set((fs.existsSync(path.join(dir, 'evolution_triggers.csv'))
        ? read('evolution_triggers.csv').filter(t => t.identifier === LEVEL_UP_TRIGGER).map(t => t.id) : ['1']));
    const evoLevel = new Map();
    for (const e of read('pokemon_evolution.csv')) {
        const lvl = intOrNull(e.minimum_level);
        if (!triggerIds.has(e.evolution_trigger_id) || !lvl) continue;
        const prev = evoLevel.get(e.evolved_species_id);
        if (!prev || lvl < prev) evoLevel.set(e.evolved_species_id, lvl);
    }

    // Level-up rows of the default forms, grouped by species and version group.
    const bySpecies = new Map(); // id -> Map(vg -> rows)
    for (const r of read('pokemon_moves.csv')) {
        if (r.pokemon_move_method_id !== levelUpId || !defaults.has(r.pokemon_id)) continue;
        let groups = bySpecies.get(r.pokemon_id);
        if (!groups) bySpecies.set(r.pokemon_id, groups = new Map());
        if (!groups.has(r.version_group_id)) groups.set(r.version_group_id, []);
        groups.get(r.version_group_id).push(r);
    }

    const vgList = [];
    const moveIndex = new Map();
    const moves = [];
    const moveIdx = id => {
        if (moveIndex.has(id)) return moveIndex.get(id);
        const m = moveRows.get(id);
        if (!m) throw new Error(`move ${id} missing from moves.csv`);
        const name = englishName.get(id);
        const type = typeById.get(m.type_id);
        const category = classById.get(m.damage_class_id);
        if (!name) throw new Error(`move ${id} has no English name`);
        if (!BATTLE_TYPES.includes(type)) throw new Error(`move ${name} has type ${type}`);
        if (!CATEGORIES.includes(category)) throw new Error(`move ${name} has category ${category}`);
        const power = category === 'status' ? null : intOrNull(m.power);
        moves.push([name, BATTLE_TYPES.indexOf(type), CATEGORIES.indexOf(category), power, intOrNull(m.accuracy)]);
        moveIndex.set(id, moves.length - 1);
        return moves.length - 1;
    };

    const species = {};
    const evo = {};
    const usage = {};
    for (const id of speciesIds.sort((a, b) => a - b)) {
        const groups = bySpecies.get(id);
        if (!groups?.size) throw new Error(`species ${id} has no level-up moves in any version group`);
        const vgName = pickVersionGroup([...groups.keys()].map(v => versionGroups.get(v).identifier));
        if (!vgName) throw new Error(`species ${id} has level-up moves only in ignored version groups`);
        const vgId = [...groups.keys()].find(v => versionGroups.get(v).identifier === vgName);
        if (!vgList.includes(vgName)) vgList.push(vgName);
        usage[vgName] = (usage[vgName] ?? 0) + 1;

        const evoAt = evoLevel.get(id) ?? 1;
        const rows = groups.get(vgId).map((r, i) => {
            const level = Number(r.level);
            const isEvo = level === 0;
            return { move: r.move_id, isEvo, level: isEvo ? evoAt : Math.max(1, level), order: intOrNull(r.order) ?? 1e9, i };
        });
        // Level, then evolution moves first at their level, then PokeAPI order, then file order.
        rows.sort((a, b) => a.level - b.level || Number(b.isEvo) - Number(a.isEvo) || a.order - b.order || a.i - b.i);
        const flat = [vgList.indexOf(vgName)];
        const seen = new Set();
        for (const r of rows) {
            const key = `${r.level}:${r.move}`;
            if (seen.has(key)) continue; // the same move twice at one level adds nothing
            seen.add(key);
            flat.push(r.level, moveIdx(r.move));
        }
        species[id] = flat;
        const evoMoves = [...new Set(rows.filter(r => r.isEvo).map(r => moveIdx(r.move)))];
        if (evoMoves.length) evo[id] = evoMoves;
    }

    // Then every other main-series move (ids below 10000, a battle type and an English name), after the ones
    // learnsets use, so a move name stored on a Pokémon earlier (e.g. Bubble, from the older hand-written
    // Generation IV learnsets) still resolves even though no current learnset teaches it.
    // (Z-Moves exist once per category under one name; the first one is kept.)
    const learnsetMoveCount = moves.length;
    const taken = new Set(moves.map(m => m[0]));
    for (const [id, m] of moveRows) {
        if (Number(id) >= 10000 || moveIndex.has(id) || !englishName.get(id) || taken.has(englishName.get(id))) continue;
        taken.add(englishName.get(id));
        if (!BATTLE_TYPES.includes(typeById.get(m.type_id)) || !CATEGORIES.includes(classById.get(m.damage_class_id))) continue;
        moveIdx(id);
    }

    const names = moves.map(m => m[0]);
    if (new Set(names).size !== names.length) throw new Error('two moves share an English name');

    return {
        source: {
            name: 'PokeAPI', url: 'https://github.com/PokeAPI/pokeapi', path: 'data/v2/csv', commit: POKEAPI_COMMIT,
            license: 'BSD-3-Clause (Copyright (c) 2013-2023 Paul Hallett and PokeAPI contributors). Pokémon and Pokémon character names are trademarks of Nintendo.',
        },
        rule: 'level-up moves of each species default form from the first group in VERSION_GROUP_PREFERENCE that has any (main series newest first, Legends games as fallback); level 0 (on evolution) at the evolution level, else 1',
        versionGroupPreference: VERSION_GROUP_PREFERENCE,
        types: BATTLE_TYPES,
        categories: CATEGORIES,
        versionGroups: vgList,
        versionGroupUsage: usage,
        learnsetMoveCount,
        moves,
        species,
        evo,
    };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    const dir = process.argv[2];
    if (!dir) { console.error('usage: node scripts/build-pokemon-learnsets.mjs <csv-dir> [--out file]'); process.exit(2); }
    const outArg = process.argv.indexOf('--out');
    const out = outArg !== -1 ? process.argv[outArg + 1]
        : path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'pokemon-learnsets.json');
    const data = build(dir);
    fs.writeFileSync(out, JSON.stringify(data) + '\n');
    console.log(`${out}: ${fs.statSync(out).size} bytes, ${Object.keys(data.species).length} species, ${data.moves.length} moves`);
    console.log('version groups used:', JSON.stringify(data.versionGroupUsage));
}
