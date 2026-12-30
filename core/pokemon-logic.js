/**
 * Pure rules for /pokemon (commands/games/pokemon.js): starter lookup, type matchups, damage, stats and moves.
 * No database or Discord here, so tests/pokemon-logic.test.js can pin the numbers.
 */
import { LEARNSETS, MOVES, EVOLUTION_MOVES } from '../data/pokemon-learnsets.js';

export const MAX_MOVES = 4;

// Starter Pokemon IDs by generation. The key `gen1_charmander` is what the slash command picker sends.
export const STARTERS = {
    gen1: { bulbasaur: 1, charmander: 4, squirtle: 7 },
    gen2: { chikorita: 152, cyndaquil: 155, totodile: 158 },
    gen3: { treecko: 252, torchic: 255, mudkip: 258 },
    gen4: { turtwig: 387, chimchar: 390, piplup: 393 },
    gen5: { snivy: 495, tepig: 498, oshawott: 501 },
    gen6: { chespin: 650, fennekin: 653, froakie: 656 },
    gen7: { rowlet: 722, litten: 725, popplio: 728 },
    gen8: { grookey: 810, scorbunny: 813, sobble: 816 },
    gen9: { sprigatito: 906, fuecoco: 909, quaxly: 912 }
};

const STARTER_EMOJI = ['🌱', '🔥', '💧']; // each generation lists Grass, Fire, Water in that order

const titleCase = s => s.charAt(0).toUpperCase() + s.slice(1);
const genNumber = gen => Number(String(gen).replace(/\D/g, ''));

/** Every starter in offer order: { key: 'gen1_charmander', gen: 'gen1', name: 'Charmander', pokemonId: 4, emoji }. */
export const STARTER_LIST = Object.entries(STARTERS).flatMap(([gen, mons]) =>
    Object.entries(mons).map(([name, pokemonId], i) =>
        ({ key: `${gen}_${name}`, gen, name: titleCase(name), pokemonId, emoji: STARTER_EMOJI[i] ?? '' })));

/** Lower-case letters and digits only ("Mr. Mime" -> "mrmime"); resolveStarter strips "(Gen 1)" first. */
const lettersOnly = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** A name without accents, signs, spaces and capitals: "Flabébé" -> "flabebe", "Mr. Mime" -> "mrmime", "Nidoran♀" -> "nidoranfemale". */
export const plainName = s => lettersOnly(String(s ?? '').replace(/♀/g, 'female').replace(/♂/g, 'male').normalize('NFD'));

/**
 * Whether somebody typed the name of this kind. "nidoran" is right for both Nidoran; who adds which ("nidoran f", "nidoran male") has to be
 * right about it. "Zygarde50% Forme" is a Zygarde.
 */
export function sameName(typed, name) {
    const said = plainName(typed);
    const short = plainName(String(name).replace(/[♀♂]|\d+% Forme$/g, ''));
    const sign = name.includes('♀') ? 'f' : name.includes('♂') ? 'm' : '';
    return !!said && [plainName(name), short, short + sign].includes(said);
}

/**
 * Turn what a player typed into a starter. Accepts the name in any case ("Charmander", "charmander",
 * "CHARMANDER"), the picker's id ("gen1_charmander"), and the picker's label ("🔥 Charmander (Gen 1)").
 * If one name were offered in more than one generation (none is today), the lowest generation wins, so the
 * same word always gives the same Pokémon. Returns null when nothing matches.
 */
export function resolveStarter(input) {
    const raw = String(input ?? '').trim();
    if (!raw) return null;
    const byKey = STARTER_LIST.find(s => s.key === raw.toLowerCase());
    if (byKey) return byKey;
    // Drop a trailing "(Gen 1)" and any emoji/punctuation, keep the letters of the name.
    const name = lettersOnly(raw.replace(/\(.*?\)/g, ''));
    if (!name) return null;
    const hits = STARTER_LIST.filter(s => lettersOnly(s.name) === name);
    if (!hits.length) return null;
    return hits.sort((a, b) => genNumber(a.gen) - genNumber(b.gen))[0];
}

/** "Bulbasaur, Charmander, Squirtle, ..." for an error message. */
export function starterNamesText() {
    return STARTER_LIST.map(s => s.name).join(', ');
}

/** Autocomplete rows for the `starter` option: friendly label, the stable key as the value, at most 25. */
export function starterSuggestions(query = '') {
    const q = lettersOnly(query);
    return STARTER_LIST
        .filter(s => !q || lettersOnly(s.name).includes(q) || lettersOnly(s.key).includes(q))
        .slice(0, 25)
        .map(s => ({ name: `${s.emoji} ${s.name} (Gen ${genNumber(s.gen)})`.trim(), value: s.key }));
}

// Type effectiveness chart: attacking type -> defending type -> multiplier (missing = 1).
export const TYPE_CHART = {
    Normal: { Rock: 0.5, Ghost: 0, Steel: 0.5 },
    Fire: { Fire: 0.5, Water: 0.5, Grass: 2, Ice: 2, Bug: 2, Rock: 0.5, Dragon: 0.5, Steel: 2 },
    Water: { Fire: 2, Water: 0.5, Grass: 0.5, Ground: 2, Rock: 2, Dragon: 0.5 },
    Electric: { Water: 2, Electric: 0.5, Grass: 0.5, Ground: 0, Flying: 2, Dragon: 0.5 },
    Grass: { Fire: 0.5, Water: 2, Grass: 0.5, Poison: 0.5, Ground: 2, Flying: 0.5, Bug: 0.5, Rock: 2, Dragon: 0.5, Steel: 0.5 },
    Ice: { Fire: 0.5, Water: 0.5, Grass: 2, Ice: 0.5, Ground: 2, Flying: 2, Dragon: 2, Steel: 0.5 },
    Fighting: { Normal: 2, Ice: 2, Poison: 0.5, Flying: 0.5, Psychic: 0.5, Bug: 0.5, Rock: 2, Ghost: 0, Dark: 2, Steel: 2, Fairy: 0.5 },
    Poison: { Grass: 2, Poison: 0.5, Ground: 0.5, Rock: 0.5, Ghost: 0.5, Steel: 0, Fairy: 2 },
    Ground: { Fire: 2, Electric: 2, Grass: 0.5, Poison: 2, Flying: 0, Bug: 0.5, Rock: 2, Steel: 2 },
    Flying: { Electric: 0.5, Grass: 2, Fighting: 2, Bug: 2, Rock: 0.5, Steel: 0.5 },
    Psychic: { Fighting: 2, Poison: 2, Psychic: 0.5, Dark: 0, Steel: 0.5 },
    Bug: { Fire: 0.5, Grass: 2, Fighting: 0.5, Poison: 0.5, Flying: 0.5, Psychic: 2, Ghost: 0.5, Dark: 2, Steel: 0.5, Fairy: 0.5 },
    Rock: { Fire: 2, Ice: 2, Fighting: 0.5, Ground: 0.5, Flying: 2, Bug: 2, Steel: 0.5 },
    Ghost: { Normal: 0, Psychic: 2, Ghost: 2, Dark: 0.5 },
    Dragon: { Dragon: 2, Steel: 0.5, Fairy: 0 },
    Dark: { Fighting: 0.5, Psychic: 2, Ghost: 2, Dark: 0.5, Fairy: 0.5 },
    Steel: { Fire: 0.5, Water: 0.5, Electric: 0.5, Ice: 2, Rock: 2, Steel: 0.5, Fairy: 2 },
    Fairy: { Fire: 0.5, Fighting: 2, Poison: 0.5, Dragon: 2, Dark: 2, Steel: 0.5 }
};

/** "fire" / "FIRE" / "Fire" -> "Fire"; null/empty -> null. */
export function normalizeType(t) {
    const s = String(t ?? '').trim().toLowerCase();
    return s ? titleCase(s) : null;
}

/** The database stores 'physical' | 'special' | 'status' (lower case); accept any case. */
export function normalizeCategory(c) {
    const s = String(c ?? '').trim().toLowerCase();
    return s === 'physical' || s === 'special' ? s : 'status';
}

/** Multiplier of an attacking type against one or two defending types (dual types multiply). */
export function typeEffectiveness(attackType, defenderType1, defenderType2 = null) {
    const row = TYPE_CHART[normalizeType(attackType)];
    if (!row) return 1;
    let m = 1;
    for (const t of [defenderType1, defenderType2]) {
        const d = normalizeType(t);
        if (d && row[d] !== undefined) m *= row[d];
    }
    return m;
}

/** Same formula the bot has always used (no EVs, no nature). */
export function calculateStat(base, iv, level, stat) {
    if (stat === 'hp') {
        return Math.floor(((2 * base + iv) * level / 100) + level + 10);
    }
    return Math.floor(((2 * base + iv) * level / 100) + 5);
}

/** All six stats of an owned Pokémon row (pokemon_data base_* joined with user_pokemon iv_* and level). */
export function statsOf(p) {
    return {
        hp: calculateStat(p.base_hp, p.iv_hp, p.level, 'hp'),
        attack: calculateStat(p.base_attack, p.iv_attack, p.level),
        defense: calculateStat(p.base_defense, p.iv_defense, p.level),
        sp_attack: calculateStat(p.base_sp_attack, p.iv_sp_attack, p.level),
        sp_defense: calculateStat(p.base_sp_defense, p.iv_sp_defense, p.level),
        speed: calculateStat(p.base_speed, p.iv_speed, p.level)
    };
}

/** A move deals damage when it has a power and is physical or special. */
export function isDamaging(move) {
    return !!move && normalizeCategory(move.category) !== 'status' && Number(move.power) > 0;
}

/**
 * Damage of one hit, main-series formula without the random roll, crits or accuracy:
 *   floor(floor(floor(2*L/5 + 2) * Power * A / D) / 50) + 2, then x1.5 for STAB, x type effectiveness.
 * attacker / defender: { level, type1, type2, stats: { attack, defense, sp_attack, sp_defense } }.
 * Physical moves use Attack vs Defense, special moves Sp. Atk vs Sp. Def. A 0x matchup deals 0; any other
 * damaging hit deals at least 1. Status moves deal 0.
 */
export function moveDamage(attacker, defender, move) {
    const category = normalizeCategory(move?.category);
    const effectiveness = typeEffectiveness(move?.type, defender.type1, defender.type2);
    const moveType = normalizeType(move?.type);
    const stab = moveType && (moveType === normalizeType(attacker.type1) || moveType === normalizeType(attacker.type2)) ? 1.5 : 1;
    if (!isDamaging(move)) return { damage: 0, effectiveness, stab, category };
    const a = category === 'physical' ? attacker.stats.attack : attacker.stats.sp_attack;
    const d = category === 'physical' ? defender.stats.defense : defender.stats.sp_defense;
    const base = Math.floor(Math.floor(Math.floor(2 * attacker.level / 5 + 2) * Number(move.power) * a / Math.max(1, d)) / 50) + 2;
    const damage = effectiveness === 0 ? 0 : Math.max(1, Math.floor(base * stab * effectiveness));
    return { damage, effectiveness, stab, category };
}

/** The battle line after a hit. */
export function effectivenessText(effectiveness) {
    if (effectiveness === 0) return ' It had no effect...';
    if (effectiveness > 1) return ' It\'s super effective!';
    if (effectiveness < 1) return ' It\'s not very effective...';
    return '';
}

// ── Movesets ──────────────────────────────────────────────────────────────────────────────────────────────

/** Whether the bot has level-up data for this species (see data/pokemon-learnsets.js). */
export function hasLearnset(speciesId) {
    return Array.isArray(LEARNSETS[Number(speciesId)]);
}

/**
 * The moves a newly obtained Pokémon knows, like the main games: the last (up to) four moves it learns by
 * level-up at or below its level, oldest first. A move listed twice counts at its later level.
 * Returns null for a species without learnset data (the caller keeps the old random-by-type moves).
 */
export function defaultMoveset(speciesId, level) {
    const set = LEARNSETS[Number(speciesId)];
    if (!set) return null;
    const known = [];
    for (const [lvl, name] of set) {
        if (lvl > level) break;
        const at = known.indexOf(name);
        if (at !== -1) known.splice(at, 1);
        known.push(name);
    }
    return known.slice(-MAX_MOVES);
}

/** Moves this species learns on reaching a level in (fromLevel, toLevel], in order. */
export function movesLearnedBetween(speciesId, fromLevel, toLevel) {
    const set = LEARNSETS[Number(speciesId)];
    if (!set) return [];
    return set.filter(([lvl]) => lvl > fromLevel && lvl <= toLevel).map(([, name]) => name);
}

/**
 * Teach moves to a Pokémon that knows `current`. With four moves known the oldest one is forgotten to make room
 * (the main games ask the player; the bot has no prompt). A move it already knows is not learned again; it only
 * counts as its newest move, the same way defaultMoveset counts a move a learnset lists twice at its later
 * level, so levelling up always ends with the moves a Pokémon obtained at that level would have.
 * Returns { moves, learned, forgotten }.
 */
export function learnMoves(current, newMoves) {
    const moves = [...(current ?? [])];
    const learned = [];
    const forgotten = [];
    for (const name of newMoves) {
        const at = moves.indexOf(name);
        if (at !== -1) { moves.push(...moves.splice(at, 1)); continue; }
        if (moves.length >= MAX_MOVES) forgotten.push(moves.shift());
        moves.push(name);
        learned.push(name);
    }
    return { moves, learned, forgotten };
}

/** Moves a Pokémon learns when it evolves into this species (PokeAPI level 0), in order; [] when none. */
export function evolutionMoves(speciesId) {
    return [...(EVOLUTION_MOVES[Number(speciesId)] ?? [])];
}

/** user_pokemon.moves as stored (JSON text, or already parsed by mysql2) -> array of names, or null. */
export function parseMoves(raw) {
    if (raw == null || raw === '') return null;
    let v = raw;
    if (typeof v === 'string') {
        try { v = JSON.parse(v); } catch { return null; }
    }
    return Array.isArray(v) ? v.filter(m => typeof m === 'string' && m).slice(0, MAX_MOVES) : null;
}

const MOVE_BY_LOWER = new Map(Object.keys(MOVES).map(n => [n.toLowerCase(), n]));

/**
 * Move details by name: a pokemon_moves row with the same name (case-insensitive) first, then
 * data/pokemon-learnsets.js. `dbRows` is the list of pokemon_moves rows. Unknown names give null.
 */
export function resolveMove(name, dbRows = []) {
    const want = String(name ?? '').toLowerCase();
    const row = dbRows.find(r => String(r.name).toLowerCase() === want);
    if (row) return { ...row, category: normalizeCategory(row.category), type: normalizeType(row.type) };
    const known = MOVE_BY_LOWER.get(want);
    return known ? { name: known, ...MOVES[known] } : null;
}

/** Every move name a learnset uses, so the battle can look them all up in pokemon_moves at once. */
export function learnsetMoveNames() {
    return Object.keys(MOVES);
}

// ── Poké Balls (/pokemon adventure) ──────────────────────────────────────────────────────────────
// A wild Pokémon found on an adventure costs one ball to throw. Better balls multiply the species'
// catch rate; a Master Ball always catches. Spawns (/pokemon catch) are caught by name and use no balls.

/** The balls in order from most basic to best; `column` is the user_inventory column. */
export const BALLS = Object.freeze([
    Object.freeze({ key: 'pokeball', column: 'pokeballs', name: 'Poké Ball', plural: 'Poké Balls', multiplier: 1 }),
    Object.freeze({ key: 'greatball', column: 'greatballs', name: 'Great Ball', plural: 'Great Balls', multiplier: 1.5 }),
    Object.freeze({ key: 'ultraball', column: 'ultraballs', name: 'Ultra Ball', plural: 'Ultra Balls', multiplier: 2 }),
    Object.freeze({ key: 'masterball', column: 'masterballs', name: 'Master Ball', plural: 'Master Balls', multiplier: Infinity }),
]);

/** Even a legendary (catch rate 3) can be caught with a Poké Ball one throw in ten. */
export const MIN_CATCH_CHANCE = 0.1;

export function ballByKey(key) {
    return BALLS.find(b => b.key === key) ?? null;
}

export function ballCount(inventory, ball) {
    return Math.max(0, Number(inventory?.[ball.column]) || 0);
}

/** "1 Great Ball", "3 Great Balls". */
export function ballAmountText(n, ball) {
    return `${n} ${n === 1 ? ball.name : ball.plural}`;
}

/**
 * The ball to throw: the one the member picked if they have it, otherwise their most basic ball.
 * A Master Ball is only ever thrown when picked, so one is never used up on a common Pokémon.
 * @returns {object|null} a BALLS entry, or null when there is nothing to throw
 */
export function chooseBall(inventory, requestedKey = null) {
    const requested = ballByKey(requestedKey);
    if (requested && ballCount(inventory, requested) > 0) return requested;
    return BALLS.find(b => b.key !== 'masterball' && ballCount(inventory, b) > 0) ?? null;
}

/** Chance (0 to 1) that one throw catches a species with this catch rate (3 to 255). */
export function catchChance(catchRate, ball) {
    if (!ball) return 0;
    if (ball.multiplier === Infinity) return 1;
    const rate = Math.min(255, Math.max(1, Number(catchRate) || 45));
    return Math.min(1, Math.max(MIN_CATCH_CHANCE, (rate * ball.multiplier) / 255));
}

/**
 * Balls found on an adventure: mostly Poké Balls, sometimes Great or Ultra Balls, very rarely a Master Ball.
 * @param {() => number} rand
 * @returns {{ ball: object, amount: number }}
 */
export function rollBallFind(rand = Math.random) {
    const r = rand();
    const between = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
    if (r < 0.70) return { ball: BALLS[0], amount: between(3, 7) };
    if (r < 0.92) return { ball: BALLS[1], amount: between(1, 3) };
    if (r < 0.99) return { ball: BALLS[2], amount: between(1, 2) };
    return { ball: BALLS[3], amount: 1 };
}
