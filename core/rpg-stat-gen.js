/**
 * D&D 5E ability score generation for /rpg characters (H-876).
 *
 * The three Player's Handbook methods: roll 4d6 and drop the lowest die six times, the standard array
 * (15, 14, 13, 12, 10, 8), and 27-point buy (every score starts at 8, at most 15 before racial bonuses).
 * Rolled and standard-array scores are placed by the player, one ability at a time. A roll is kept for
 * 24 hours per member and server, so cancelling or deleting a character never buys a fresh roll.
 *
 * Pure: no Discord, no database. core/rpg-character-manager.js stores rolls and applies the result;
 * commands/games/rpg/handlers/stat-setup.js drives the buttons and menus.
 */

export const ABILITIES = Object.freeze(['str', 'dex', 'con', 'int', 'wis', 'cha']);
export const ABILITY_NAMES = Object.freeze({
    str: 'Strength', dex: 'Dexterity', con: 'Constitution', int: 'Intelligence', wis: 'Wisdom', cha: 'Charisma',
});
export const STANDARD_ARRAY = Object.freeze([15, 14, 13, 12, 10, 8]);
export const POINT_BUY_BUDGET = 27;
export const POINT_BUY_MIN = 8;
export const POINT_BUY_MAX = 15;
export const POINT_BUY_COST = Object.freeze({ 8: 0, 9: 1, 10: 2, 11: 3, 12: 4, 13: 5, 14: 7, 15: 9 });
export const ROLL_REUSE_MS = 24 * 60 * 60 * 1000;
export const METHODS = Object.freeze(['roll', 'standard', 'pointbuy', 'class']);

export const modifier = (score) => Math.floor((Number(score) - 10) / 2);

/** One ability score: four d6, the lowest dropped. */
export function roll4d6DropLowest(rng = Math.random) {
    const rolls = Array.from({ length: 4 }, () => 1 + Math.floor(rng() * 6));
    const sorted = [...rolls].sort((a, b) => a - b);
    const dropped = sorted[0];
    const kept = sorted.slice(1);
    return { rolls, dropped, kept, total: kept.reduce((a, b) => a + b, 0) };
}

/** Six rolled scores, in the order they were rolled (the player places them). */
export function rollScores(rng = Math.random) {
    const details = Array.from({ length: 6 }, () => roll4d6DropLowest(rng));
    return { scores: details.map(d => d.total), details };
}

/** A stored roll is reused for 24 hours after it was made. */
export function isRollReusable(rolledAtMs, now = Date.now()) {
    const t = Number(rolledAtMs);
    return Number.isFinite(t) && t > 0 && now - t < ROLL_REUSE_MS;
}

// ── placing a pool of six scores (roll / standard array) ───────────────────────────────────────

/** The next ability still waiting for a score, or null when all six have one. */
export function nextAbility(picks) {
    return ABILITIES.find(a => !Number.isInteger(picks?.[a])) ?? null;
}

/** Indexes into `pool` not yet given to an ability. */
export function remainingIndexes(pool, picks) {
    const used = new Set(ABILITIES.map(a => picks?.[a]).filter(Number.isInteger));
    return pool.map((_, i) => i).filter(i => !used.has(i));
}

/** Give pool[index] to the next ability. Null if the index is invalid or already used. */
export function pickScore(pool, picks, index) {
    const ability = nextAbility(picks);
    const i = Number(index);
    if (!ability || !Number.isInteger(i) || !remainingIndexes(pool, picks).includes(i)) return null;
    return { ...picks, [ability]: i };
}

/** Undo the most recent placement. */
export function unpickLast(picks) {
    const placed = ABILITIES.filter(a => Number.isInteger(picks?.[a]));
    if (!placed.length) return { ...picks };
    const out = { ...picks };
    delete out[placed[placed.length - 1]];
    return out;
}

/** { str, dex, ... } once every ability has a score, otherwise null. */
export function baseStatsFromPicks(pool, picks) {
    if (nextAbility(picks)) return null;
    return Object.fromEntries(ABILITIES.map(a => [a, pool[picks[a]]]));
}

// ── point buy ──────────────────────────────────────────────────────────────────────────────────

export function newPointBuy() {
    return Object.fromEntries(ABILITIES.map(a => [a, POINT_BUY_MIN]));
}

export function pointBuySpent(stats) {
    return ABILITIES.reduce((sum, a) => sum + (POINT_BUY_COST[stats[a]] ?? Infinity), 0);
}

/** Raise or lower one score by 1. Null when that would leave 8–15 or go over 27 points. */
export function adjustPointBuy(stats, ability, delta) {
    if (!ABILITIES.includes(ability) || (delta !== 1 && delta !== -1)) return null;
    const next = { ...stats, [ability]: stats[ability] + delta };
    if (next[ability] < POINT_BUY_MIN || next[ability] > POINT_BUY_MAX) return null;
    if (pointBuySpent(next) > POINT_BUY_BUDGET) return null;
    return next;
}

// ── applying new scores to a character that already exists ────────────────────────────────────

/**
 * HP, AC and initiative after an existing character's ability scores change. Max HP moves by the
 * change in CON modifier for every level; current HP moves with it (never below 1 unless already 0).
 * AC is 10 + DEX modifier, as at creation (nothing else in the game sets it); initiative is the DEX modifier.
 */
export function rebaseDerived(character, finalStats) {
    const level = Math.max(1, Number(character.level) || 1);
    const hpDelta = (modifier(finalStats.con) - modifier(character.constitution)) * level;
    const maxHealth = Math.max(1, Number(character.max_health) + hpDelta);
    const current = Number(character.health);
    const health = current <= 0 ? 0 : Math.min(maxHealth, Math.max(1, current + hpDelta));
    return { hpDelta, maxHealth, health, armorClass: 10 + modifier(finalStats.dex), initiative: modifier(finalStats.dex) };
}
