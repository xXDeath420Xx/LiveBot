import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
    STARTERS, STARTER_LIST, resolveStarter, starterNamesText, starterSuggestions, typeEffectiveness, normalizeCategory,
    moveDamage, statsOf, defaultMoveset, movesLearnedBetween, learnMoves, parseMoves, resolveMove, isDamaging, MAX_MOVES,
    evolutionMoves, TYPE_CHART, effectivenessText,
    BALLS, ballByKey, chooseBall, catchChance, rollBallFind, MIN_CATCH_CHANCE,
} from '../core/pokemon-logic.js';
import { LEARNSETS, MOVES, EVOLUTION_MOVES, LEARNSET_SOURCE, LEARNSET_GENERATION, learnsetVersionGroup } from '../data/pokemon-learnsets.js';
import pokemonCommand from '../commands/games/pokemon.js';
import { _internals as universal } from '../core/universal-commands.js';
import pool from '../utils/db.js';
import { parseCsv, pickVersionGroup, VERSION_GROUP_PREFERENCE, POKEAPI_COMMIT as GENERATOR_COMMIT } from '../scripts/build-pokemon-learnsets.mjs';
import migration538, { MOVES_538 } from '../migrations/538_pokemon_moves_steel_dark_fairy.js';
import migration540, { MOVES_540 } from '../migrations/540_pokemon_moves_bug_dragon_ice.js';

const realExecute = pool.execute;
after(async () => { pool.execute = realExecute; await pool.end().catch(() => {}); });

// pokemon_data rows as they are in production (base stats of the species).
const SPECIES = {
    4: { name: 'Charmander', type1: 'Fire', type2: null, base_hp: 39, base_attack: 52, base_defense: 43, base_sp_attack: 60, base_sp_defense: 50, base_speed: 65 },
    7: { name: 'Squirtle', type1: 'Water', type2: null, base_hp: 44, base_attack: 48, base_defense: 65, base_sp_attack: 50, base_sp_defense: 64, base_speed: 43 },
};
const IV15 = { iv_hp: 15, iv_attack: 15, iv_defense: 15, iv_sp_attack: 15, iv_sp_defense: 15, iv_speed: 15 };
const mon = (id, level) => {
    const row = { ...SPECIES[id], ...IV15, level };
    return { row, fighter: { level, type1: row.type1, type2: row.type2, stats: statsOf(row) } };
};
// The pokemon_moves rows the bot already had (category is lower case in the table: enum('physical','special','status')).
const FIRE_BLAST = { name: 'Fire Blast', type: 'Fire', category: 'special', power: 110 };
const HYDRO_PUMP = { name: 'Hydro Pump', type: 'Water', category: 'special', power: 110 };

// ── 1. starters by name ─────────────────────────────────────────────────────────────────────────────────

test('a starter can be named in any case, by the picker id, or by the old picker label', () => {
    for (const typed of ['Charmander', 'charmander', 'CHARMANDER', '  chArMander ', 'gen1_charmander', 'GEN1_CHARMANDER', '🔥 Charmander (Gen 1)']) {
        const s = resolveStarter(typed);
        assert.ok(s, typed);
        assert.equal(s.pokemonId, 4, typed);
        assert.equal(s.name, 'Charmander');
        assert.equal(s.key, 'gen1_charmander');
    }
    assert.equal(resolveStarter('Squirtle').pokemonId, 7);
    assert.equal(resolveStarter('piplup').pokemonId, 393);
});

test('every offered starter resolves by its name and its id; the last two Gen 9 starters are reachable too', () => {
    for (const [gen, mons] of Object.entries(STARTERS)) {
        for (const [name, id] of Object.entries(mons)) {
            assert.equal(resolveStarter(name).pokemonId, id, name);
            assert.equal(resolveStarter(name.toUpperCase()).pokemonId, id, name);
            assert.equal(resolveStarter(`${gen}_${name}`).pokemonId, id, `${gen}_${name}`);
        }
    }
    assert.equal(resolveStarter('Fuecoco').pokemonId, 909);
    assert.equal(resolveStarter('Quaxly').pokemonId, 912);
    assert.equal(STARTER_LIST.length, 27);
    // No name is offered twice, so the "lowest generation wins" tie-break never has to decide today.
    assert.equal(new Set(STARTER_LIST.map(s => s.name.toLowerCase())).size, STARTER_LIST.length);
});

test('anything else is not a starter', () => {
    for (const typed of ['', null, undefined, 'Pikachu', 'char', 'gen1_pikachu', 'gen9_charmander', '4', '🔥']) {
        assert.equal(resolveStarter(typed), null, String(typed));
    }
});

test('the starter list for the error message uses friendly names, not internal ids', () => {
    const text = starterNamesText();
    assert.ok(text.startsWith('Bulbasaur, Charmander, Squirtle, Chikorita, Cyndaquil, Totodile'), text);
    assert.ok(text.includes('Fuecoco, Quaxly'));
    assert.ok(!/gen\d_/.test(text), text);
});

test('autocomplete suggestions: at most 25, friendly label, value resolves back to the same starter', () => {
    const all = starterSuggestions('');
    assert.equal(all.length, 25);
    const char = starterSuggestions('char');
    assert.deepEqual(char, [{ name: '🔥 Charmander (Gen 1)', value: 'gen1_charmander' }, { name: '🔥 Chimchar (Gen 4)', value: 'gen4_chimchar' }]);
    assert.deepEqual(starterSuggestions('QUAX').map(s => s.value), ['gen9_quaxly']);
    for (const s of [...all, ...starterSuggestions('gen9')]) {
        assert.ok(s.name.length <= 100);
        assert.equal(resolveStarter(s.value).key, s.value);
    }
});

test('/pokemon start: the slash option is an autocomplete text option, so `!pokemon start Charmander` is not rejected by the text bridge', async () => {
    const json = pokemonCommand.data.toJSON();
    const start = json.options.find(o => o.name === 'start');
    const starter = start.options.find(o => o.name === 'starter');
    assert.equal(starter.autocomplete, true);
    assert.ok(!starter.choices?.length, 'no fixed choice list (Discord caps it at 25 and the text bridge matched it exactly)');
    // The text bridge (core/universal-commands.js) fills and validates the option exactly as it does for `!pokemon start`.
    for (const word of ['Charmander', 'charmander', 'CHARMANDER', 'gen1_charmander']) {
        const args = universal.parseOptions(start.options, [word]);
        assert.equal(args.starter, word);
        assert.equal(universal.validateOptions(start.options, args), null, word);
        assert.equal(resolveStarter(args.starter).pokemonId, 4);
    }
    // The command answers the picker with the same suggestions.
    let sent = null;
    await pokemonCommand.autocomplete({
        options: { getFocused: () => ({ name: 'starter', value: 'squ' }) },
        respond: async rows => { sent = rows; },
    });
    assert.deepEqual(sent, [{ name: '💧 Squirtle (Gen 1)', value: 'gen1_squirtle' }]);
});

// ── 2. type matchups and damage ─────────────────────────────────────────────────────────────────────────

test('type chart: Water->Fire 2x, Fire->Water 0.5x, Normal->Ghost 0x, dual types multiply, any letter case', () => {
    assert.equal(typeEffectiveness('Water', 'Fire'), 2);
    assert.equal(typeEffectiveness('Fire', 'Water'), 0.5);
    assert.equal(typeEffectiveness('Normal', 'Ghost'), 0);
    assert.equal(typeEffectiveness('Electric', 'Water', 'Flying'), 4); // Gyarados
    assert.equal(typeEffectiveness('Fire', 'Grass', 'Steel'), 4); // Ferrothorn
    assert.equal(typeEffectiveness('Grass', 'Water', 'Ground'), 4); // Swampert
    assert.equal(typeEffectiveness('Fire', 'Water', 'Ground'), 0.5 * 1); // Ground resists nothing from Fire
    assert.equal(typeEffectiveness('Water', 'Water', 'Dragon'), 0.25); // Kingdra
    assert.equal(typeEffectiveness('Ground', 'Fire', 'Flying'), 0); // Charizard
    assert.equal(typeEffectiveness('water', 'FIRE'), 2);
    assert.equal(typeEffectiveness('Fire', 'Normal', null), 1);
});

test('the move category stored lower case in pokemon_moves counts as physical/special (it used to deal 1 damage every hit)', () => {
    assert.equal(normalizeCategory('special'), 'special');
    assert.equal(normalizeCategory('Physical'), 'physical');
    assert.equal(normalizeCategory('status'), 'status');
    const { fighter: squirtle } = mon(7, 5);
    const { fighter: charmander } = mon(4, 5);
    assert.ok(moveDamage(squirtle, charmander, HYDRO_PUMP).damage > 1);
    // The old battle code compared against 'Physical' / 'Special', which never matched the table.
    const src = fs.readFileSync(new URL('../commands/games/pokemon.js', import.meta.url), 'utf8');
    assert.ok(!/category === '(Physical|Special)'/.test(src));
});

test('the reported battle: level 5 Charmander Fire Blast vs level 5 Squirtle Hydro Pump, exact damage', () => {
    const { row: c, fighter: charmander } = mon(4, 5);
    const { row: s, fighter: squirtle } = mon(7, 5);
    assert.deepEqual(statsOf(c), { hp: 19, attack: 10, defense: 10, sp_attack: 11, sp_defense: 10, speed: 12 });
    assert.deepEqual(statsOf(s), { hp: 20, attack: 10, defense: 12, sp_attack: 10, sp_defense: 12, speed: 10 });

    const fire = moveDamage(charmander, squirtle, FIRE_BLAST);
    // floor(floor(floor(4) * 110 * 11 / 12) / 50) + 2 = 10; x1.5 STAB x0.5 not very effective = 7
    assert.deepEqual(fire, { damage: 7, effectiveness: 0.5, stab: 1.5, category: 'special' });
    const water = moveDamage(squirtle, charmander, HYDRO_PUMP);
    // floor(floor(4 * 110 * 10 / 10) / 50) + 2 = 10; x1.5 STAB x2 super effective = 30
    assert.deepEqual(water, { damage: 30, effectiveness: 2, stab: 1.5, category: 'special' });
    assert.ok(water.damage >= statsOf(c).hp, 'Hydro Pump knocks Charmander out in one hit');
    assert.ok(fire.damage * 2 < statsOf(s).hp, 'Fire Blast needs three hits on Squirtle');
});

test('STAB: the same move hits 1.5x harder from a Pokémon of its type', () => {
    const { fighter: charmander } = mon(4, 20);
    const { fighter: squirtle } = mon(7, 20);
    const neutralTarget = { ...squirtle, type1: 'Normal' };
    const fromFire = moveDamage(charmander, neutralTarget, FIRE_BLAST);
    const fromWater = moveDamage({ ...squirtle, stats: charmander.stats }, neutralTarget, FIRE_BLAST);
    assert.equal(fromFire.stab, 1.5);
    assert.equal(fromWater.stab, 1);
    assert.ok(fromFire.damage > fromWater.damage);
});

test('immune targets take no damage, status moves deal none, every other hit deals at least 1', () => {
    const { fighter: a } = mon(4, 5);
    const ghost = { ...mon(7, 5).fighter, type1: 'Ghost' };
    assert.equal(moveDamage(a, ghost, { name: 'Tackle', type: 'Normal', category: 'physical', power: 40 }).damage, 0);
    assert.equal(moveDamage(a, mon(7, 5).fighter, { name: 'Growl', type: 'Normal', category: 'status', power: null }).damage, 0);
    const kingdra = { ...mon(7, 100).fighter, type1: 'Water', type2: 'Dragon' };
    assert.equal(moveDamage({ ...a, level: 1 }, kingdra, { name: 'Weak', type: 'Fire', category: 'special', power: 10 }).damage, 1);
});

/** Average damage per turn of a random pick among a Pokémon's damaging moves, as a share of the target's HP. */
function expectedShare(attacker, defender, moveNames) {
    const moves = moveNames.map(n => resolveMove(n)).filter(isDamaging);
    assert.ok(moves.length, `no damaging move in ${moveNames}`);
    const avg = moves.reduce((s, m) => s + moveDamage(attacker, defender, m).damage, 0) / moves.length;
    return avg / defender.stats.hp;
}

test('equal-level Squirtle vs Charmander with their level-based moves: Squirtle deals more of its foe\'s HP per turn', () => {
    for (const level of [5, 10, 13, 16, 20, 25, 30]) {
        const { fighter: c } = mon(4, level);
        const { fighter: s } = mon(7, level);
        const squirtleShare = expectedShare(s, c, defaultMoveset(7, level));
        const charmanderShare = expectedShare(c, s, defaultMoveset(4, level));
        assert.ok(squirtleShare > charmanderShare, `level ${level}: Squirtle ${squirtleShare.toFixed(3)} vs Charmander ${charmanderShare.toFixed(3)}`);
    }
    // With both Pokémon's strongest special moves of their type the gap is large.
    const { fighter: c } = mon(4, 40);
    const { fighter: s } = mon(7, 40);
    assert.ok(moveDamage(s, c, HYDRO_PUMP).damage > 3 * moveDamage(c, s, FIRE_BLAST).damage);
});

// ── 3. moves by level ───────────────────────────────────────────────────────────────────────────────────

const POKEAPI_COMMIT = '8ad646541e6b13fd4a51734ea7444bfd4da224be';
// A spread across every generation: starters, evolved forms, stone/trade evolutions, legendaries, Gen 9.
const SAMPLE = [1, 4, 6, 7, 25, 133, 135, 152, 158, 197, 252, 303, 387, 448, 495, 650, 700, 707, 722, 810, 906, 1025];

test('a level 5 starter knows its early moves, not Fire Blast / Hydro Pump', () => {
    assert.ok(!defaultMoveset(4, 5).includes('Fire Blast'), String(defaultMoveset(4, 5)));
    assert.ok(!defaultMoveset(7, 5).includes('Hydro Pump'), String(defaultMoveset(7, 5)));
    for (const id of Object.values(STARTERS).flatMap(g => Object.values(g))) {
        const moves = defaultMoveset(id, 5);
        assert.ok(moves.length >= 1 && moves.length <= MAX_MOVES, `${id}: ${moves}`);
        for (const m of moves) assert.ok(!/^(Fire Blast|Hydro Pump|Solar Beam|Hyper Beam)$/.test(m), `${id} knows ${m} at level 5`);
    }
    // Pinned to the generated data (Scarlet/Violet learnsets): regenerate and update together.
    for (const id of [1, 4, 7]) assert.equal(learnsetVersionGroup(id), 'scarlet-violet');
    assert.deepEqual(defaultMoveset(1, 5), ['Tackle', 'Growl', 'Vine Whip']);
    assert.deepEqual(defaultMoveset(4, 5), ['Scratch', 'Growl', 'Ember']);
    assert.deepEqual(defaultMoveset(7, 5), ['Tackle', 'Tail Whip', 'Water Gun']);
    for (const id of SAMPLE) {
        for (const level of [1, 5, 50, 100]) assert.ok(defaultMoveset(id, level).length <= MAX_MOVES);
    }
    assert.equal(defaultMoveset(0, 5), null, 'an unknown species keeps the old random moves');
    assert.equal(defaultMoveset(1026, 5), null);
});

test('levelling up teaches the moves of each level passed; the oldest is forgotten at four', () => {
    assert.deepEqual(movesLearnedBetween(4, 3, 4), ['Ember']);
    assert.deepEqual(movesLearnedBetween(4, 4, 4), []);
    assert.deepEqual(movesLearnedBetween(4, 7, 12), ['Smokescreen', 'Dragon Breath']);
    assert.deepEqual(learnMoves(['Tackle', 'Growl'], ['Ember']), { moves: ['Tackle', 'Growl', 'Ember'], learned: ['Ember'], forgotten: [] });
    assert.deepEqual(
        learnMoves(['Tackle', 'Tail Whip', 'Water Gun', 'Bite'], ['Bubble Beam']),
        { moves: ['Tail Whip', 'Water Gun', 'Bite', 'Bubble Beam'], learned: ['Bubble Beam'], forgotten: ['Tackle'] });
    // A move it already knows is not learned again; it only becomes its newest move.
    assert.deepEqual(learnMoves(['Tackle'], ['Tackle']), { moves: ['Tackle'], learned: [], forgotten: [] });
    assert.deepEqual(learnMoves(['A', 'B', 'C', 'D'], ['A', 'E']), { moves: ['C', 'D', 'A', 'E'], learned: ['E'], forgotten: ['B'] });
    assert.deepEqual(movesLearnedBetween(0, 1, 100), [], 'no data, nothing learned');
});

test('levelling one level at a time from 1 to 100 ends with the moves a Pokémon obtained at that level starts with', () => {
    // The sample (~20 species across generations) is checked by name in the message; every species is checked.
    const ids = [...new Set([...SAMPLE, ...Object.keys(LEARNSETS).map(Number)])];
    for (const id of ids) {
        let moves = defaultMoveset(id, 1);
        for (let level = 2; level <= 100; level++) {
            moves = learnMoves(moves, movesLearnedBetween(id, level - 1, level)).moves;
            assert.deepEqual(moves, defaultMoveset(id, level), `species ${id} level ${level}`);
        }
    }
});

test('every species the game can spawn (dex 1-1025) has a non-empty learnset from PokeAPI, in level order', () => {
    // pokemon_data holds dex numbers 1..1025 (spawns, catches and adventures all pick from it).
    for (let id = 1; id <= 1025; id++) {
        const set = LEARNSETS[id];
        assert.ok(Array.isArray(set) && set.length > 0, `species ${id} has no learnset`);
        set.forEach(([lvl], i) => {
            assert.ok(Number.isInteger(lvl) && lvl >= 1 && lvl <= 100, `species ${id}: level ${lvl}`);
            if (i) assert.ok(lvl >= set[i - 1][0], `species ${id} out of level order at ${i}`);
        });
        assert.ok(defaultMoveset(id, 100).length > 0, `species ${id}`);
        assert.ok(VERSION_GROUP_PREFERENCE.includes(learnsetVersionGroup(id)), `${id}: ${learnsetVersionGroup(id)}`);
        // At this PokeAPI commit every species has main-series level-up data, so no Legends fallback is used.
        assert.ok(!/^legends-/.test(learnsetVersionGroup(id)), `${id}: ${learnsetVersionGroup(id)}`);
    }
    assert.equal(Object.keys(LEARNSETS).length, 1025);
    assert.equal(LEARNSET_SOURCE.commit, POKEAPI_COMMIT);
    assert.equal(GENERATOR_COMMIT, POKEAPI_COMMIT);
    assert.match(LEARNSET_SOURCE.license, /BSD-3-Clause/);
    assert.ok(LEARNSET_GENERATION.includes(POKEAPI_COMMIT.slice(0, 12)));
    // Attribution with the pinned commit: the data file header, the generator and THIRD_PARTY_NOTICES.md.
    for (const file of ['../data/pokemon-learnsets.js', '../scripts/build-pokemon-learnsets.mjs', '../THIRD_PARTY_NOTICES.md']) {
        const text = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
        assert.ok(text.includes(POKEAPI_COMMIT), `${file} names the pinned PokeAPI commit`);
        assert.match(text, /PokeAPI|PokéAPI/);
    }
});

test('version groups: turn-based main series newest first, the Legends games only as a fallback, unknown groups stop the build', () => {
    assert.deepEqual(VERSION_GROUP_PREFERENCE.slice(0, 7), ['scarlet-violet', 'sword-shield', 'brilliant-diamond-shining-pearl',
        'ultra-sun-ultra-moon', 'sun-moon', 'omega-ruby-alpha-sapphire', 'x-y']);
    assert.deepEqual(VERSION_GROUP_PREFERENCE.slice(-2), ['legends-za', 'legends-arceus']);
    assert.equal(pickVersionGroup(['legends-za', 'scarlet-violet', 'sword-shield']), 'scarlet-violet');
    assert.equal(pickVersionGroup(['legends-za', 'brilliant-diamond-shining-pearl', 'ultra-sun-ultra-moon']), 'brilliant-diamond-shining-pearl');
    assert.equal(pickVersionGroup(['legends-arceus', 'legends-za']), 'legends-za');
    assert.equal(pickVersionGroup(['lets-go-pikachu-lets-go-eevee', 'red-blue']), 'red-blue');
    assert.equal(pickVersionGroup(['colosseum']), null);
    assert.throws(() => pickVersionGroup(['some-new-game', 'scarlet-violet']), /not in VERSION_GROUP_PREFERENCE/);
});

test('the generator reads quoted CSV fields', () => {
    assert.deepEqual(parseCsv('id,name\r\n1,"Double-Edge"\r\n2,"King\'s ""Shield"", 2"\n'),
        [{ id: '1', name: 'Double-Edge' }, { id: '2', name: 'King\'s "Shield", 2' }]);
});

test('every learnset move resolves to a move with a battle type and a category', () => {
    const used = new Set(Object.values(LEARNSETS).flatMap(set => set.map(([, n]) => n)));
    for (const name of used) {
        const m = resolveMove(name);
        assert.ok(m, `${name} is not in the move table`);
        assert.ok(TYPE_CHART[m.type], `${name}: type ${m.type}`);
        assert.ok(['physical', 'special', 'status'].includes(m.category), `${name}: ${m.category}`);
        if (m.category === 'status') assert.equal(m.power, null, name);
        else assert.ok(m.power === null || m.power > 0, `${name}: power ${m.power}`);
    }
    // Every other main-series move is in the table too, so a name stored on a Pokémon before this data (the older
    // hand-written Generation IV learnsets taught e.g. Bubble and Rage) still resolves.
    for (const name of ['Bubble', 'Rage', 'Bide', 'Pursuit', 'Natural Gift', 'Mud Sport', 'Water Sport', 'Mirror Move', 'Dragon Rage']) {
        assert.ok(resolveMove(name), name);
    }
    for (const [name, m] of Object.entries(MOVES)) assert.ok(TYPE_CHART[m.type] && ['physical', 'special', 'status'].includes(m.category), name);
    // The moves the bot already had in pokemon_moves use the same English names.
    for (const name of ['Tackle', 'Ember', 'Flamethrower', 'Fire Blast', 'Water Gun', 'Bubble Beam', 'Hydro Pump', 'Solar Beam', 'Thunder Shock', 'Poison Sting', 'Dragon Rage']) {
        assert.ok(MOVES[name], name);
    }
});

test('moves learned on evolving: at the evolution level in the learnset, and taught by evolutionMoves', () => {
    assert.deepEqual(evolutionMoves(6), ['Air Slash']); // Charmeleon -> Charizard at 36
    assert.ok(LEARNSETS[6].some(([lvl, n]) => lvl === 36 && n === 'Air Slash'));
    assert.deepEqual(evolutionMoves(135), ['Thunder Shock']); // Jolteon: stone evolution, placed at level 1
    assert.ok(LEARNSETS[135].some(([lvl, n]) => lvl === 1 && n === 'Thunder Shock'));
    assert.deepEqual(evolutionMoves(4), []);
    for (const [id, names] of Object.entries(EVOLUTION_MOVES)) {
        for (const n of names) assert.ok(LEARNSETS[id].some(([, m]) => m === n), `${id} ${n}`);
    }
});

test('Steel, Dark and Fairy Pokémon get damaging moves of their own (they had none in pokemon_moves)', () => {
    // Pure or main-type Steel/Dark/Fairy species: Registeel, Umbreon, Sylveon, Klefki, Mawile, Absol.
    // (A level 20 Clefairy knows only status moves in Scarlet/Violet; the battle test below covers that case.)
    for (const id of [379, 197, 700, 707, 303, 359]) {
        const moves = defaultMoveset(id, 20).map(n => resolveMove(n)).filter(isDamaging);
        assert.ok(moves.length > 0, `species ${id} at level 20: ${defaultMoveset(id, 20)}`);
    }
});

test('stored moves parse from the column; move details prefer the pokemon_moves row', () => {
    assert.deepEqual(parseMoves('["Scratch","Growl"]'), ['Scratch', 'Growl']);
    assert.deepEqual(parseMoves(['Scratch']), ['Scratch']);
    assert.equal(parseMoves(null), null);
    assert.equal(parseMoves(undefined), null, 'no column yet (migration not run)');
    assert.equal(parseMoves('not json'), null);
    assert.deepEqual(parseMoves('["a","b","c","d","e"]'), ['a', 'b', 'c', 'd']);

    const db = [{ id: 8, name: 'Fire Blast', type: 'Fire', category: 'special', power: 110 }, { id: 1, name: 'Tackle', type: 'Normal', category: 'physical', power: 40 }];
    assert.equal(resolveMove('tackle', db).id, 1);
    assert.equal(resolveMove('Ember', db).power, 40);
    assert.equal(resolveMove('Ember', db).category, 'special');
    assert.equal(resolveMove('No Such Move', db), null);
});

// ── the command itself, against a fake database ─────────────────────────────────────────────────────────

function fakeInteraction({ sub, strings = {}, user = { id: 'u1' }, target = null }) {
    const sent = [];
    return {
        sent,
        user, guildId: 'g1', guild: { id: 'g1', members: { cache: new Map() } },
        options: {
            getSubcommand: () => sub, getSubcommandGroup: () => null,
            getString: k => strings[k] ?? null, getUser: () => target, getInteger: k => strings[k] ?? null,
        },
        deferred: false, replied: false,
        async reply(r) { this.replied = true; sent.push(r); },
        async deferReply() { this.deferred = true; },
        async editReply(r) { sent.push(r); },
    };
}

test('/pokemon start Pikachu answers with the friendly starter names; Charmander starts at level 5 with its level 5 moves', async () => {
    const calls = [];
    pool.execute = async (sql, params) => {
        calls.push([sql, params]);
        if (/SELECT id FROM user_pokemon/.test(sql)) return [[], []];
        if (/INSERT INTO user_pokemon/.test(sql)) return [{ insertId: 77 }, []];
        if (/SELECT name FROM pokemon_data/.test(sql)) return [[{ name: 'Charmander' }], []];
        return [{ affectedRows: 1 }, []];
    };
    const bad = fakeInteraction({ sub: 'start', strings: { starter: 'Pikachu' } });
    await pokemonCommand.execute(bad);
    assert.match(bad.sent[0].content, /Pick one of: Bulbasaur, Charmander, Squirtle,/);
    assert.ok(!/gen\d_/.test(bad.sent[0].content));
    assert.ok(!calls.some(([q]) => /INSERT INTO user_pokemon/.test(q)), 'nothing is created for an unknown starter');

    calls.length = 0;
    const ok = fakeInteraction({ sub: 'start', strings: { starter: 'CHARMANDER' } });
    await pokemonCommand.execute(ok);
    const insert = calls.find(([q]) => /INSERT INTO user_pokemon/.test(q));
    assert.equal(insert[1][2], 4, 'species Charmander');
    assert.equal(insert[1][3], 5, 'level 5');
    const moves = calls.find(([q]) => /UPDATE user_pokemon SET moves/.test(q));
    assert.deepEqual(moves[1], ['["Scratch","Growl","Ember"]', 77]);
    assert.match(ok.sent[0].embeds[0].data.description, /It knows Scratch, Growl, Ember\./);
});

test('a battle: an older Pokémon (no stored moves) uses its type moves with real damage; a new one learns Ember on levelling', async () => {
    const species = { Squirtle: { ...SPECIES[7], pokemon_id: 7 }, Charmander: { ...SPECIES[4], pokemon_id: 4 } };
    const owned = {
        u1: { user_pokemon_id: 11, id: 7, ...species.Squirtle, ...IV15, level: 5, xp: 0, moves: null },
        u2: { user_pokemon_id: 22, id: 4, ...species.Charmander, ...IV15, level: 3, xp: 90, moves: '["Tackle","Growl"]' },
    };
    const updates = [];
    pool.execute = async (sql, params) => {
        if (/FROM user_pokemon up/.test(sql)) return [[owned[params[0]]], []];
        if (/FROM pokemon_moves WHERE type/.test(sql)) {
            return [[{ id: 9, name: 'Water Gun', type: 'Water', category: 'special', power: 40 }], []];
        }
        if (/FROM pokemon_moves WHERE name IN/.test(sql)) return [[{ id: 1, name: 'Tackle', type: 'Normal', category: 'physical', power: 40 }], []];
        if (/SELECT \* FROM user_pokemon WHERE id/.test(sql)) {
            const row = Object.values(owned).find(r => r.user_pokemon_id === params[0]);
            return [[{ ...row, id: row.user_pokemon_id }], []];
        }
        if (/^UPDATE user_pokemon/.test(sql.trim())) updates.push([sql, params]);
        return [{ affectedRows: 1 }, []];
    };
    const i = fakeInteraction({ sub: 'battle', user: { id: 'u1', username: 'a' }, target: { id: 'u2', username: 'b', bot: false } });
    await pokemonCommand.execute(i);
    const embed = i.sent.at(-1).embeds[0].data;
    const hits = [...embed.description.matchAll(/used \*\*(.+?)\*\*! \((\d+) damage\)/g)];
    assert.ok(hits.length > 0, embed.description);
    for (const [, move, dmg] of hits) {
        assert.ok(['Water Gun', 'Tackle'].includes(move), `${move} (Growl is a status move and is never picked)`);
        if (move === 'Water Gun') assert.ok(Number(dmg) > 1, 'a type move deals real damage');
    }
    assert.match(embed.description, /Squirtle used \*\*Water Gun\*\*! \(\d+ damage\) It's super effective!/);
    // Charmander gains a level (3 -> 4) whether it wins or loses, and learns Ember.
    const movesUpdate = updates.find(([q]) => /SET moves/.test(q));
    assert.deepEqual(movesUpdate[1], ['["Tackle","Growl","Ember"]', 22]);
    assert.match(embed.fields.find(f => f.name === 'New moves').value, /Charmander learned \*\*Ember\*\*!/);
    // The older Pokémon is never given a moveset.
    assert.ok(!updates.some(([q, p]) => /SET moves/.test(q) && p[1] === 11));
});

test('evolving: a Pokémon with stored moves learns its new form\'s evolution moves; an older one is left alone', async () => {
    const rows = {
        31: { id: 31, pokemon_id: 5, name: 'Charmeleon', evolution_to: 6, evolution_level: 36, evo_name: 'Charizard', level: 36, moves: '["Fire Fang","Fire Spin","Slash","Flamethrower"]' },
        32: { id: 32, pokemon_id: 5, name: 'Charmeleon', evolution_to: 6, evolution_level: 36, evo_name: 'Charizard', level: 36, moves: null },
    };
    const updates = [];
    pool.execute = async (sql, params) => {
        if (/FROM user_pokemon up/.test(sql)) return [[rows[params[0]]], []];
        if (/^UPDATE user_pokemon/.test(sql.trim())) updates.push([sql, params]);
        return [{ affectedRows: 1 }, []];
    };
    const i = fakeInteraction({ sub: 'evolve', strings: { number: 31 } });
    await pokemonCommand.execute(i);
    assert.deepEqual(updates.find(([q]) => /SET moves/.test(q))[1], ['["Fire Spin","Slash","Flamethrower","Air Slash"]', 31]);
    assert.match(i.sent[0].embeds[0].data.description, /evolved into Charizard!\nCharizard forgot Fire Fang to make room\.\nCharizard learned \*\*Air Slash\*\*!/);

    updates.length = 0;
    const old = fakeInteraction({ sub: 'evolve', strings: { number: 32 } });
    await pokemonCommand.execute(old);
    assert.ok(updates.some(([q]) => /SET pokemon_id/.test(q)));
    assert.ok(!updates.some(([q]) => /SET moves/.test(q)), 'an older Pokémon is never given a moveset');
});

test('a battle: a Pokémon whose stored moves deal no damage, of a type with no pokemon_moves (Fairy), struggles instead of failing', async () => {
    assert.ok(!defaultMoveset(35, 20).some(n => isDamaging(resolveMove(n))), 'level 20 Clefairy knows only status moves');
    const owned = {
        u1: { user_pokemon_id: 41, id: 35, name: 'Clefairy', type1: 'Fairy', type2: null, base_hp: 70, base_attack: 45, base_defense: 48, base_sp_attack: 60, base_sp_defense: 65, base_speed: 35, ...IV15, level: 20, xp: 0, moves: JSON.stringify(defaultMoveset(35, 20)) },
        u2: { user_pokemon_id: 42, id: 7, ...SPECIES[7], ...IV15, level: 20, xp: 0, moves: null },
    };
    pool.execute = async (sql, params) => {
        if (/FROM user_pokemon up/.test(sql)) return [[owned[params[0]]], []];
        if (/FROM pokemon_moves WHERE type/.test(sql)) {
            return params[0] === 'Fairy' ? [[], []] : [[{ id: 9, name: 'Water Gun', type: 'Water', category: 'special', power: 40 }], []];
        }
        if (/FROM pokemon_moves WHERE name IN/.test(sql)) return [[], []];
        if (/SELECT \* FROM user_pokemon WHERE id/.test(sql)) {
            const row = Object.values(owned).find(r => r.user_pokemon_id === params[0]);
            return [[{ ...row, id: row.user_pokemon_id }], []];
        }
        return [{ affectedRows: 1 }, []];
    };
    const i = fakeInteraction({ sub: 'battle', user: { id: 'u1', username: 'a' }, target: { id: 'u2', username: 'b', bot: false } });
    await pokemonCommand.execute(i);
    const reply = i.sent.at(-1);
    assert.ok(reply.embeds, `no battle: ${reply.content}`);
    assert.match(reply.embeds[0].data.description, /Clefairy used \*\*Struggle\*\*! \(\d+ damage\)/);
});

// ── H-847: older Steel, Dark and Fairy Pokémon (moves NULL) draw from pokemon_moves (migration 538) ─────

// pokemon_moves as it is in production before migration 538 (36 rows; descriptions left out).
const POKEMON_MOVES_BEFORE_538 = [
    ['Tackle', 'Normal', 'physical', 40, 100, 35], ['Scratch', 'Normal', 'physical', 40, 100, 35], ['Quick Attack', 'Normal', 'physical', 40, 100, 30],
    ['Body Slam', 'Normal', 'physical', 85, 100, 15], ['Hyper Beam', 'Normal', 'special', 150, 90, 5], ['Ember', 'Fire', 'special', 40, 100, 25],
    ['Flamethrower', 'Fire', 'special', 90, 100, 15], ['Fire Blast', 'Fire', 'special', 110, 85, 5], ['Water Gun', 'Water', 'special', 40, 100, 25],
    ['Bubble Beam', 'Water', 'special', 65, 100, 20], ['Surf', 'Water', 'special', 90, 100, 15], ['Hydro Pump', 'Water', 'special', 110, 80, 5],
    ['Vine Whip', 'Grass', 'physical', 45, 100, 25], ['Razor Leaf', 'Grass', 'physical', 55, 95, 25], ['Solar Beam', 'Grass', 'special', 120, 100, 10],
    ['Thunder Shock', 'Electric', 'special', 40, 100, 30], ['Thunderbolt', 'Electric', 'special', 90, 100, 15], ['Thunder', 'Electric', 'special', 110, 70, 10],
    ['Confusion', 'Psychic', 'special', 50, 100, 25], ['Psybeam', 'Psychic', 'special', 65, 100, 20], ['Psychic', 'Psychic', 'special', 90, 100, 10],
    ['Karate Chop', 'Fighting', 'physical', 50, 100, 25], ['Low Kick', 'Fighting', 'physical', 60, 100, 20], ['Poison Sting', 'Poison', 'physical', 15, 100, 35],
    ['Sludge', 'Poison', 'special', 65, 100, 20], ['Dig', 'Ground', 'physical', 80, 100, 10], ['Earthquake', 'Ground', 'physical', 100, 100, 10],
    ['Peck', 'Flying', 'physical', 35, 100, 35], ['Wing Attack', 'Flying', 'physical', 60, 100, 35], ['Bug Bite', 'Bug', 'physical', 60, 100, 20],
    ['Rock Throw', 'Rock', 'physical', 50, 90, 15], ['Rock Slide', 'Rock', 'physical', 75, 90, 10], ['Lick', 'Ghost', 'physical', 30, 100, 30],
    ['Shadow Ball', 'Ghost', 'special', 80, 100, 15], ['Ice Beam', 'Ice', 'special', 90, 100, 10], ['Dragon Rage', 'Dragon', 'special', 40, 100, 10],
].map(([name, type, category, power, accuracy, pp], i) => ({ id: i + 1, name, type, category, power, accuracy, pp, description: null }));

/** A pokemon_moves table in memory, answering the SQL migration 538 sends (names compare case-insensitively, as in MySQL). */
function fakeMovesDb(seed, { exists = true } = {}) {
    const rows = seed.map(r => ({ ...r }));
    let nextId = Math.max(0, ...rows.map(r => r.id)) + 1;
    const lower = v => String(v).toLowerCase();
    const db = {
        rows,
        async query(sql, params = []) {
            if (/information_schema\.TABLES/.test(sql)) return [exists ? [{ 1: 1 }] : [], []];
            if (/^SELECT name FROM `pokemon_moves` WHERE name IN/.test(sql)) {
                const want = new Set(params.map(lower));
                return [rows.filter(r => want.has(lower(r.name))).map(r => ({ name: r.name })), []];
            }
            const ins = sql.match(/^INSERT INTO `pokemon_moves` \((.+?)\) VALUES/);
            if (ins) {
                const cols = ins[1].split(', ');
                rows.push({ id: nextId++, ...Object.fromEntries(cols.map((c, i) => [c, params[i]])) });
                return [{ affectedRows: 1 }, []];
            }
            const del = sql.match(/^DELETE FROM `pokemon_moves` WHERE (.+)$/);
            if (del) {
                const cols = [...del[1].matchAll(/(\w+) <=> \?/g)].map(m => m[1]);
                const hit = r => cols.every((c, i) => (c === 'name' ? lower(r[c]) === lower(params[i]) : (r[c] ?? null) === (params[i] ?? null)));
                const before = rows.length;
                for (let i = rows.length - 1; i >= 0; i--) if (hit(rows[i])) rows.splice(i, 1);
                return [{ affectedRows: before - rows.length }, []];
            }
            throw new Error(`unexpected SQL: ${sql}`);
        },
    };
    return db;
}

/** pokemon_moves after migration 538, run quietly. */
async function movesAfter538(seed = POKEMON_MOVES_BEFORE_538) {
    const db = fakeMovesDb(seed);
    const log = console.log; console.log = () => {};
    try { await migration538.up(db); } finally { console.log = log; }
    return db;
}

test('migration 538: Steel, Dark and Fairy damaging moves with PokeAPI numbers, the same as the learnset data', () => {
    const byType = {};
    for (const m of MOVES_538) {
        assert.ok(isDamaging(m), `${m.name} deals damage (the random draw would waste a slot on a status move)`);
        assert.ok(['Steel', 'Dark', 'Fairy'].includes(m.type), m.name);
        const pokeapi = MOVES[m.name];
        assert.ok(pokeapi, `${m.name} is a PokeAPI move name`);
        assert.deepEqual({ type: m.type, category: m.category, power: m.power, accuracy: m.accuracy },
            { type: pokeapi.type, category: pokeapi.category, power: pokeapi.power, accuracy: pokeapi.accuracy }, m.name);
        assert.ok(Number.isInteger(m.pp) && m.pp > 0, `${m.name} pp`);
        assert.ok(m.description && m.name.length <= 50, m.name);
        (byType[m.type] ??= []).push(m);
    }
    for (const type of ['Steel', 'Dark', 'Fairy']) {
        assert.ok(byType[type].length >= 4, `${type}: a draw of 4 is filled`);
        assert.ok(byType[type].some(m => m.category === 'physical') && byType[type].some(m => m.category === 'special'),
            `${type}: physical and special, so both kinds of attacker hit properly`);
    }
    assert.equal(new Set(MOVES_538.map(m => m.name.toLowerCase())).size, MOVES_538.length, 'no name twice');
    assert.deepEqual(Object.fromEntries(Object.entries(byType).map(([t, ms]) => [t, ms.length])), { Steel: 5, Dark: 5, Fairy: 6 });
});

test('migration 538: adds only missing moves, never changes an existing row, is safe to run twice, and down() removes only its own rows', async () => {
    // A same-name row already there (any case, other numbers) is left exactly as it is.
    const seed = [...POKEMON_MOVES_BEFORE_538, { id: 99, name: 'bite', type: 'Dark', category: 'physical', power: 61, accuracy: 100, pp: 25, description: 'hand-made' }];
    const db = await movesAfter538(seed);
    assert.equal(db.rows.length, seed.length + MOVES_538.length - 1, 'Bite was there already');
    assert.deepEqual(db.rows.filter(r => r.id <= 99 && r.id !== 99), POKEMON_MOVES_BEFORE_538, 'existing rows unchanged');
    assert.deepEqual(db.rows.find(r => r.id === 99), seed.at(-1));
    assert.equal(db.rows.filter(r => r.name.toLowerCase() === 'bite').length, 1);

    const log = console.log; console.log = () => {};
    try {
        const count = db.rows.length;
        await migration538.up(db);
        assert.equal(db.rows.length, count, 'second run adds nothing');

        // An added row someone edited since is kept by down(); every other added row goes.
        db.rows.find(r => r.name === 'Crunch').power = 85;
        await migration538.down(db);
        assert.deepEqual(db.rows.filter(r => r.id <= 99), seed, 'what was there before stays');
        assert.deepEqual(db.rows.filter(r => r.id > 99).map(r => r.name), ['Crunch']);

        // No table: nothing is sent but the existence check.
        const none = fakeMovesDb([], { exists: false });
        await migration538.up(none);
        await migration538.down(none);
        assert.equal(none.rows.length, 0);
    } finally { console.log = log; }
});

test('migration 538: after it, a Pokémon of any single type can draw at least one damaging move (before, Steel, Dark and Fairy had none)', async () => {
    const before = new Set(POKEMON_MOVES_BEFORE_538.map(r => r.type));
    assert.deepEqual(Object.keys(TYPE_CHART).filter(t => !before.has(t)), ['Dark', 'Steel', 'Fairy']);
    const { rows } = await movesAfter538();
    for (const type of Object.keys(TYPE_CHART)) {
        assert.ok(rows.some(r => r.type === type && isDamaging({ ...r, category: normalizeCategory(r.category) })), type);
    }
});

test('the type chart: Steel, Dark and Fairy attack and defend with the main-series (Gen 6+) multipliers', () => {
    const ALL = Object.keys(TYPE_CHART);
    assert.equal(ALL.length, 18);
    const row = (exceptions) => Object.fromEntries(ALL.map(t => [t, exceptions[t] ?? 1]));
    const attacking = {
        Steel: row({ Fire: 0.5, Water: 0.5, Electric: 0.5, Ice: 2, Rock: 2, Steel: 0.5, Fairy: 2 }),
        Dark: row({ Fighting: 0.5, Psychic: 2, Ghost: 2, Dark: 0.5, Fairy: 0.5 }),
        Fairy: row({ Fire: 0.5, Fighting: 2, Poison: 0.5, Dragon: 2, Dark: 2, Steel: 0.5 }),
    };
    const defending = {
        Steel: row({ Normal: 0.5, Fire: 2, Grass: 0.5, Ice: 0.5, Fighting: 2, Poison: 0, Ground: 2, Flying: 0.5, Psychic: 0.5, Bug: 0.5, Rock: 0.5, Dragon: 0.5, Steel: 0.5, Fairy: 0.5 }),
        Dark: row({ Fighting: 2, Psychic: 0, Bug: 2, Ghost: 0.5, Dark: 0.5, Fairy: 2 }),
        Fairy: row({ Fighting: 0.5, Poison: 2, Bug: 0.5, Dragon: 0, Dark: 0.5, Steel: 2 }),
    };
    for (const [atk, want] of Object.entries(attacking)) {
        for (const def of ALL) assert.equal(typeEffectiveness(atk, def), want[def], `${atk} -> ${def}`);
    }
    for (const [def, want] of Object.entries(defending)) {
        for (const atk of ALL) assert.equal(typeEffectiveness(atk, def), want[atk], `${atk} -> ${def}`);
    }
    assert.equal(typeEffectiveness('Steel', 'Fairy', 'Dragon'), 2, 'dual types multiply');
    assert.equal(typeEffectiveness('Fairy', 'Steel', 'Fairy'), 0.5);
    assert.equal(typeEffectiveness('Dragon', 'Steel', 'Fairy'), 0);
});

// pokemon_data rows (production base stats) of the species the battles below use.
const SDF_SPECIES = {
    379: { name: 'Registeel', type1: 'Steel', type2: null, base_hp: 80, base_attack: 75, base_defense: 150, base_sp_attack: 75, base_sp_defense: 150, base_speed: 50 },
    197: { name: 'Umbreon', type1: 'Dark', type2: null, base_hp: 95, base_attack: 65, base_defense: 110, base_sp_attack: 60, base_sp_defense: 130, base_speed: 65 },
    700: { name: 'Sylveon', type1: 'Fairy', type2: null, base_hp: 95, base_attack: 65, base_defense: 65, base_sp_attack: 110, base_sp_defense: 130, base_speed: 60 },
    149: { name: 'Dragonite', type1: 'Dragon', type2: 'Flying', base_hp: 91, base_attack: 134, base_defense: 95, base_sp_attack: 100, base_sp_defense: 100, base_speed: 80 },
    65: { name: 'Alakazam', type1: 'Psychic', type2: null, base_hp: 55, base_attack: 50, base_defense: 45, base_sp_attack: 135, base_sp_defense: 95, base_speed: 120 },
};

test('damage with the new moves is type-correct: Fairy vs Dragon 2x, Steel vs Fairy 2x, Dark vs Psychic 2x (and the resisted ones)', async () => {
    const { rows } = await movesAfter538();
    const move = name => resolveMove(name, rows);
    const fighter = (id, level = 50) => {
        const row = { ...SDF_SPECIES[id], ...IV15, level };
        return { level, type1: row.type1, type2: row.type2, stats: statsOf(row) };
    };
    // The same defender with its types taken away, to compare against a neutral hit.
    const neutral = f => ({ ...f, type1: 'Normal', type2: null });
    const check = (atkId, defId, name, mult) => {
        const a = fighter(atkId); const d = fighter(defId);
        const hit = moveDamage(a, d, move(name));
        assert.equal(hit.effectiveness, mult, `${name} vs ${SDF_SPECIES[defId].name}`);
        assert.equal(hit.stab, 1.5, `${SDF_SPECIES[atkId].name} gets the same-type bonus with ${name}`);
        const plain = moveDamage(a, neutral(d), move(name)).damage;
        assert.ok(Math.abs(hit.damage - Math.floor(plain * mult)) <= 1, `${name}: ${hit.damage} vs ${plain} x${mult}`);
        return hit;
    };
    check(700, 149, 'Moonblast', 2); // Fairy vs Dragon/Flying
    check(700, 149, 'Play Rough', 2);
    check(379, 700, 'Flash Cannon', 2); // Steel vs Fairy
    check(379, 700, 'Iron Head', 2);
    check(197, 65, 'Crunch', 2); // Dark vs Psychic
    check(197, 65, 'Dark Pulse', 2);
    check(700, 379, 'Moonblast', 0.5); // Fairy vs Steel
    check(379, 379, 'Metal Claw', 0.5); // Steel vs Steel
    check(197, 700, 'Bite', 0.5); // Dark vs Fairy
    assert.equal(moveDamage(fighter(149), fighter(700), move('Dragon Rage')).damage, 0, 'Dragon vs Fairy: no effect');
    assert.equal(moveDamage(fighter(65), fighter(197), move('Psychic')).damage, 0, 'Psychic vs Dark: no effect');
    assert.equal(moveDamage(fighter(65), fighter(379), move('Sludge')).damage, 0, 'Poison vs Steel: no effect');
});

test('a battle: older pure Steel, Dark and Fairy Pokémon (moves NULL) fight with the new moves instead of "No moves available"', async () => {
    const fight = async (table, a, b) => {
        const owned = {
            u1: { user_pokemon_id: 51, id: a, pokemon_id: a, ...SDF_SPECIES[a], ...IV15, level: 30, xp: 0, moves: null },
            u2: { user_pokemon_id: 52, id: b, pokemon_id: b, ...SDF_SPECIES[b], ...IV15, level: 30, xp: 0, moves: null },
        };
        const updates = [];
        pool.execute = async (sql, params) => {
            if (/FROM user_pokemon up/.test(sql)) return [[owned[params[0]]], []];
            if (/FROM pokemon_moves WHERE type = \? OR type = \? ORDER BY RAND\(\) LIMIT 4/.test(sql)) {
                const want = params.map(t => String(t).toLowerCase());
                const pool4 = table.filter(r => want.includes(r.type.toLowerCase())).sort(() => Math.random() - 0.5).slice(0, 4);
                return [pool4.map(r => ({ ...r })), []];
            }
            if (/FROM pokemon_moves/.test(sql)) throw new Error('an older Pokémon only uses the random draw');
            if (/SELECT \* FROM user_pokemon WHERE id/.test(sql)) {
                const row = Object.values(owned).find(r => r.user_pokemon_id === params[0]);
                return [[{ ...row, id: row.user_pokemon_id }], []];
            }
            if (/^UPDATE user_pokemon/.test(sql.trim())) updates.push([sql, params]);
            return [{ affectedRows: 1 }, []];
        };
        const i = fakeInteraction({ sub: 'battle', user: { id: 'u1', username: 'a' }, target: { id: 'u2', username: 'b', bot: false } });
        await pokemonCommand.execute(i);
        assert.ok(!updates.some(([q]) => /SET moves/.test(q)), 'no stored moveset is written for an older Pokémon');
        return i.sent.at(-1);
    };

    // Before the migration: the bug (the battle stops).
    for (const [a, b] of [[379, 700], [197, 65], [700, 149]]) {
        const reply = await fight(POKEMON_MOVES_BEFORE_538, a, b);
        assert.equal(reply.content, 'Error: No moves available for battle!', SDF_SPECIES[a].name);
    }

    // After it: every hit of the Steel/Dark/Fairy Pokémon is one of its type's new moves, super effective here.
    const { rows } = await movesAfter538();
    for (const [a, b] of [[379, 700], [197, 65], [700, 149], [379, 197]]) {
        const reply = await fight(rows, a, b);
        assert.ok(reply.embeds, `${SDF_SPECIES[a].name}: ${reply.content}`);
        const text = reply.embeds[0].data.description;
        const name = SDF_SPECIES[a].name;
        const hits = [...text.matchAll(new RegExp(`${name} used \\*\\*(.+?)\\*\\*! \\((\\d+) damage\\)(.*)`, 'g'))];
        assert.ok(hits.length > 0, text);
        for (const [, moveName, dmg, after] of hits) {
            const m = MOVES_538.find(x => x.name === moveName);
            assert.ok(m && m.type === SDF_SPECIES[a].type1, `${name} used ${moveName}`);
            assert.ok(Number(dmg) > 1, `${moveName} deals real damage`);
            const mult = typeEffectiveness(m.type, SDF_SPECIES[b].type1, SDF_SPECIES[b].type2);
            assert.equal(after.trim(), effectivenessText(mult).trim(), `${moveName} vs ${SDF_SPECIES[b].name}`);
        }
    }
});

// ── Bug, Dragon and Ice had one move each in pokemon_moves (migration 540) ──────────────────────────────

/** pokemon_moves after migrations 538 and 540 (production had 538 applied), run quietly. */
async function movesAfter540(seed = POKEMON_MOVES_BEFORE_538) {
    const db = fakeMovesDb(seed);
    const log = console.log; console.log = () => {};
    try { await migration538.up(db); await migration540.up(db); } finally { console.log = log; }
    return db;
}

test('migration 540: Bug, Dragon and Ice damaging moves with PokeAPI numbers, the same as the learnset data', () => {
    const byType = {};
    for (const m of MOVES_540) {
        assert.ok(isDamaging(m), `${m.name} deals damage (the random draw would waste a slot on a status move)`);
        assert.ok(['Bug', 'Dragon', 'Ice'].includes(m.type), m.name);
        const pokeapi = MOVES[m.name];
        assert.ok(pokeapi, `${m.name} is a PokeAPI move name`);
        assert.deepEqual({ type: m.type, category: m.category, power: m.power, accuracy: m.accuracy },
            { type: pokeapi.type, category: pokeapi.category, power: pokeapi.power, accuracy: pokeapi.accuracy }, m.name);
        assert.ok(Number.isInteger(m.pp) && m.pp > 0, `${m.name} pp`);
        assert.ok(m.description && m.name.length <= 50, m.name);
        (byType[m.type] ??= []).push(m);
    }
    for (const type of ['Bug', 'Dragon', 'Ice']) {
        assert.ok(byType[type].some(m => m.category === 'physical') && byType[type].some(m => m.category === 'special'),
            `${type}: physical and special, so both kinds of attacker hit properly`);
    }
    assert.equal(new Set(MOVES_540.map(m => m.name.toLowerCase())).size, MOVES_540.length, 'no name twice');
    assert.deepEqual(Object.fromEntries(Object.entries(byType).map(([t, ms]) => [t, ms.length])), { Bug: 5, Dragon: 5, Ice: 6 });
    const existing = new Set(POKEMON_MOVES_BEFORE_538.map(r => r.name.toLowerCase()));
    assert.ok(MOVES_540.every(m => !existing.has(m.name.toLowerCase())), 'none of them is in production already');
});

test('migration 540: adds only missing moves, never changes an existing row, is safe to run twice, and down() removes only its own rows', async () => {
    // A same-name row already there (any case, other numbers) is left exactly as it is.
    const seed = [...POKEMON_MOVES_BEFORE_538, { id: 99, name: 'x-SCISSOR', type: 'Bug', category: 'physical', power: 81, accuracy: 100, pp: 15, description: 'hand-made' }];
    const db = fakeMovesDb(seed);
    const log = console.log; console.log = () => {};
    try {
        await migration540.up(db);
        assert.equal(db.rows.length, seed.length + MOVES_540.length - 1, 'X-Scissor was there already');
        assert.deepEqual(db.rows.filter(r => r.id <= 98), POKEMON_MOVES_BEFORE_538, 'existing rows unchanged');
        assert.deepEqual(db.rows.find(r => r.id === 99), seed.at(-1));
        assert.equal(db.rows.filter(r => r.name.toLowerCase() === 'x-scissor').length, 1);

        const count = db.rows.length;
        await migration540.up(db);
        assert.equal(db.rows.length, count, 'second run adds nothing');

        // An added row someone edited since is kept by down(); every other added row goes.
        db.rows.find(r => r.name === 'Blizzard').power = 105;
        await migration540.down(db);
        assert.deepEqual(db.rows.filter(r => r.id <= 99), seed, 'what was there before stays');
        assert.deepEqual(db.rows.filter(r => r.id > 99).map(r => r.name), ['Blizzard']);

        // No table: nothing is sent but the existence check.
        const none = fakeMovesDb([], { exists: false });
        await migration540.up(none);
        await migration540.down(none);
        assert.equal(none.rows.length, 0);
    } finally { console.log = log; }
});

test('migration 540: after it, Bug, Dragon and Ice each have at least five damaging moves (before: one), and every type still has one', async () => {
    const count = (rows, type) => rows.filter(r => r.type === type && isDamaging({ ...r, category: normalizeCategory(r.category) })).length;
    for (const type of ['Bug', 'Dragon', 'Ice']) assert.equal(count(POKEMON_MOVES_BEFORE_538, type), 1, `${type} before`);
    const { rows } = await movesAfter540();
    for (const type of ['Bug', 'Dragon', 'Ice']) assert.ok(count(rows, type) >= 5, `${type}: ${count(rows, type)}`);
    for (const type of Object.keys(TYPE_CHART)) assert.ok(count(rows, type) >= 1, type);
    // Steel, Dark and Fairy from 538 are untouched by 540.
    for (const m of MOVES_538) assert.deepEqual(rows.filter(r => r.name === m.name).length, 1, m.name);
});

// ── Poké Balls on /pokemon adventure ─────────────────────────────────────────────────────────────────────

test('balls: the one picked if you have it, else the most basic one, never an unpicked Master Ball', () => {
    const inv = { pokeballs: 0, greatballs: 2, ultraballs: 1, masterballs: 1 };
    assert.equal(chooseBall(inv).key, 'greatball', 'no Poké Balls: the next most basic');
    assert.equal(chooseBall(inv, 'ultraball').key, 'ultraball');
    assert.equal(chooseBall(inv, 'masterball').key, 'masterball', 'a Master Ball when picked');
    assert.equal(chooseBall({ ...inv, ultraballs: 0 }, 'ultraball').key, 'greatball', 'out of the picked ball: the most basic one left');
    assert.equal(chooseBall({ masterballs: 3 }), null, 'only Master Balls and none picked: nothing is thrown');
    assert.equal(chooseBall({}), null);
    assert.equal(chooseBall({ pokeballs: 4 }, 'nonsense').key, 'pokeball');
});

test('balls: catch chance from the species catch rate, better balls higher, a Master Ball always', () => {
    const [poke, great, ultra, master] = BALLS;
    assert.equal(catchChance(255, poke), 1, 'a common Pokémon');
    assert.equal(catchChance(45, poke).toFixed(3), (45 / 255).toFixed(3), 'a starter species');
    assert.ok(catchChance(45, great) > catchChance(45, poke));
    assert.ok(catchChance(45, ultra) > catchChance(45, great));
    assert.equal(catchChance(3, poke), MIN_CATCH_CHANCE, 'a legendary still has a chance');
    assert.equal(catchChance(3, master), 1);
    assert.equal(catchChance(45, null), 0);
});

test('balls found on an adventure: mostly Poké Balls, rarely a single Master Ball', () => {
    const seq = (...v) => () => v.shift();
    assert.deepEqual(rollBallFind(seq(0.1, 0)), { ball: ballByKey('pokeball'), amount: 3 });
    assert.deepEqual(rollBallFind(seq(0.1, 0.999)), { ball: ballByKey('pokeball'), amount: 7 });
    assert.equal(rollBallFind(seq(0.8, 0)).ball.key, 'greatball');
    assert.equal(rollBallFind(seq(0.95, 0)).ball.key, 'ultraball');
    assert.deepEqual(rollBallFind(seq(0.995, 0.5)), { ball: ballByKey('masterball'), amount: 1 });
});

function adventureDb({ inv, species = { id: 150, name: 'Mewtwo', catch_rate: 3 }, spend = 1 }) {
    const calls = [];
    pool.execute = async (sql, params) => {
        calls.push([sql, params]);
        if (/FROM pokemon_data ORDER BY RAND/.test(sql)) return [[species], []];
        if (/SELECT pokeballs, greatballs, ultraballs, masterballs/.test(sql)) return [[inv], []];
        if (/SET \w+balls = \w+balls - 1/.test(sql)) return [{ affectedRows: spend }, []];
        if (/INSERT INTO user_pokemon/.test(sql)) return [{ insertId: 90 }, []];
        if (/^\s*SELECT/.test(sql)) return [[], []];
        return [{ affectedRows: 1 }, []];
    };
    return calls;
}
// Math.random in the order the adventure asks: outcome, shiny, level, then the catch roll
async function adventure(userId, strings, rolls) {
    const realRandom = Math.random;
    const queue = [...rolls];
    Math.random = () => (queue.length ? queue.shift() : 0.5);
    try {
        const i = fakeInteraction({ sub: 'adventure', strings, user: { id: userId, username: userId } });
        await pokemonCommand.execute(i);
        return i.sent[0].embeds[0].data.description;
    } finally {
        Math.random = realRandom;
    }
}
const caught = (calls) => calls.some(([q]) => /INSERT INTO user_pokemon/.test(q));
const spentColumn = (calls) => calls.find(([q]) => /balls = \w+balls - 1/.test(q))?.[0].match(/SET (\w+)/)[1];

test('/pokemon adventure: no balls to throw and the wild Pokémon runs away', async () => {
    const calls = adventureDb({ inv: { pokeballs: 0, greatballs: 0, ultraballs: 0, masterballs: 2 } });
    const text = await adventure('adv1', {}, [0.1, 0.5, 0]);
    assert.match(text, /no Poké Balls to throw, so it ran away/);
    assert.match(text, /2 Master Balls.*only thrown when you pick it/s);
    assert.equal(spentColumn(calls), undefined, 'no ball spent');
    assert.ok(!caught(calls));
});

test('/pokemon adventure: a missed throw uses the ball and the Pokémon flees', async () => {
    const calls = adventureDb({ inv: { pokeballs: 4, greatballs: 0, ultraballs: 0, masterballs: 0 } });
    const text = await adventure('adv2', {}, [0.1, 0.5, 0, 0.5]);
    assert.equal(spentColumn(calls), 'pokeballs');
    assert.match(text, /You threw a Poké Ball at a wild \*\*Mewtwo\*\* \(Lv\.1\)\.\.\. it broke free and ran away!/);
    assert.match(text, /3 Poké Balls left/);
    assert.ok(!caught(calls));
});

test('/pokemon adventure: a picked Master Ball always catches', async () => {
    const calls = adventureDb({ inv: { pokeballs: 4, greatballs: 0, ultraballs: 0, masterballs: 1 } });
    const text = await adventure('adv3', { ball: 'masterball' }, [0.1, 0.5, 0, 0.999]);
    assert.equal(spentColumn(calls), 'masterballs');
    assert.match(text, /You threw a Master Ball at a wild \*\*Mewtwo\*\* \(Lv\.1\) and caught it!/);
    assert.match(text, /0 Master Balls left/);
    assert.ok(caught(calls));
});

test('/pokemon adventure: out of the picked ball, the most basic one is thrown instead', async () => {
    const calls = adventureDb({ inv: { pokeballs: 1, greatballs: 0, ultraballs: 0, masterballs: 0 }, species: { id: 19, name: 'Rattata', catch_rate: 255 } });
    const text = await adventure('adv4', { ball: 'greatball' }, [0.1, 0.5, 0, 0.5]);
    assert.equal(spentColumn(calls), 'pokeballs');
    assert.match(text, /You were out of Great Balls, so you threw a Poké Ball at a wild \*\*Rattata\*\*/);
    assert.ok(caught(calls));
});

test('/pokemon adventure: the last ball spent elsewhere first means no throw', async () => {
    const calls = adventureDb({ inv: { pokeballs: 1, greatballs: 0, ultraballs: 0, masterballs: 0 }, spend: 0 });
    const text = await adventure('adv5', {}, [0.1, 0.5, 0, 0]);
    assert.match(text, /ran away/);
    assert.ok(!caught(calls));
});

test('/pokemon adventure: found balls go in the right column', async () => {
    const calls = adventureDb({ inv: {} });
    // outcome 0.4 = balls; then the find: 0.8 = Great Balls, amount roll 0 = 1
    const text = await adventure('adv6', {}, [0.4, 0.8, 0]);
    const add = calls.find(([q]) => /balls = \w+balls \+ \?/.test(q));
    assert.match(add[0], /SET greatballs = greatballs \+ \?/);
    assert.equal(add[1][0], 1);
    assert.match(text, /You found \*\*1 Great Ball\*\*!/);
});

test('/pokemon adventure offers the four balls as a choice', () => {
    const adv = pokemonCommand.data.toJSON().options.find(o => o.name === 'adventure');
    const ball = adv.options.find(o => o.name === 'ball');
    assert.equal(ball.required, false);
    assert.deepEqual(ball.choices.map(c => c.name), ['Poké Ball', 'Great Ball', 'Ultra Ball', 'Master Ball']);
});

test('typed as text, `/pokemon adventure great` or `master` picks that ball', async () => {
    const { parseOptions, validateOptions } = await import('../core/universal-commands.js');
    const adv = pokemonCommand.data.toJSON().options.find(o => o.name === 'adventure');
    const pick = (...words) => { const a = parseOptions(adv.options, words); return [validateOptions(adv.options, a), a.ball]; };
    assert.deepEqual(pick('great'), [null, 'greatball']);
    assert.deepEqual(pick('ultra', 'ball'), [null, 'ultraball']);
    assert.deepEqual(pick('master'), [null, 'masterball']);
    assert.match(pick('rock')[0], /must be one of: `Poké Ball`, `Great Ball`, `Ultra Ball`, `Master Ball`/);
});
