/*
 * Stream bot Wave G (2026-11-23, competitor-gap-analysis.md items 14, 15, 41, 56): the rules and odds of the points games,
 * loyalty tiers, the season pass and point resets. Pure: every random choice takes an rng() so tests can seed it.
 *
 *   seeded(seed)                       a small deterministic rng (mulberry32) for tests and replays
 *   ROULETTE_REDS, rouletteBet(text), spinRoulette(rng), rouletteNet(bet, kind, n)
 *   FISH_TIERS, castLine(cost, rng, tiers)            → { tier, name, multiplier, net }
 *   BOMB_WIRES, cutWire(bet, wire, payout, rng)       → { safe, won, net }
 *   stealOutcome(chancePct, rng)                      → true when the steal works
 *   lockboxCode(digits, rng), lockboxHits(code, guess)
 *   potatoOutcome(players, rng)                       → { burned, payouts: Map(key → gross back) }
 *   parimutuel(bets, winner)                          → Map(key → gross payout) | null (nobody backed the winner: refund all)
 *   runRace(racers, rng)                              → { winner, order, ticks }
 *   lastStanding(keys, rng)                           → { winner, rounds: [[out…]…] }
 *   scrambleWord(word, rng), maskWord(word, guessed), hangmanGuess(state, text)
 *   normAnswer(text)
 *   tierFor(tiers, { watchMinutes, points, grants })  → the tier that applies (highest multiplier) | null
 *   passTierIndex(tiers, xp), passTiersCrossed(tiers, before, after)
 *   resetDue(reset, state, now, seasonEndsAt)         → true when a scheduled point reset should run now
 *
 * Every game here is a free channel tally on loyalty points. Points have no cash value, cannot be bought and cannot be
 * cashed out; nothing here touches money or Bits. Tested in tests/wave-g-rules.test.js.
 */

/** mulberry32: a deterministic 0 <= x < 1 generator. */
export function seeded(seed = 1) {
    let a = (Number(seed) >>> 0) || 1;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const pick = (list, rng) => list[Math.min(list.length - 1, Math.floor(rng() * list.length))];

// ── roulette (a single-zero wheel: 0 to 36) ──
export const ROULETTE_REDS = Object.freeze([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
const RED = new Set(ROULETTE_REDS);
export const ROULETTE_KINDS = Object.freeze(['red', 'black', 'even', 'odd', 'low', 'high', 'green', 'number']);
/** What a viewer bet on: 'red' | 'black' | 'even' | 'odd' | 'low' (1-18) | 'high' (19-36) | 'green' (0) | a number 0-36. */
export function rouletteBet(text) {
    const t = String(text ?? '').trim().toLowerCase();
    const alias = { r: 'red', b: 'black', g: 'green', zero: 'green', '0': 'green', e: 'even', o: 'odd', lo: 'low', hi: 'high' };
    const k = alias[t] || t;
    if (['red', 'black', 'even', 'odd', 'low', 'high', 'green'].includes(k)) return { kind: k, number: k === 'green' ? 0 : null };
    if (/^\d{1,2}$/.test(t) && Number(t) >= 1 && Number(t) <= 36) return { kind: 'number', number: Number(t) };
    return null;
}
export const spinRoulette = (rng) => Math.min(36, Math.floor(rng() * 37));
export const rouletteColour = (n) => (n === 0 ? 'green' : RED.has(n) ? 'red' : 'black');
/** Net points for a bet once the ball stops on n: even-money bets pay 1 to 1, a single number or green pays 35 to 1. */
export function rouletteNet(bet, b, n) {
    const amount = Math.max(0, Math.round(Number(bet) || 0));
    if (!b) return -amount;
    let win;
    switch (b.kind) {
        case 'red': case 'black': win = n !== 0 && rouletteColour(n) === b.kind; break;
        case 'even': win = n !== 0 && n % 2 === 0; break;
        case 'odd': win = n % 2 === 1; break;
        case 'low': win = n >= 1 && n <= 18; break;
        case 'high': win = n >= 19 && n <= 36; break;
        case 'green': win = n === 0; break;
        case 'number': win = n === b.number; break;
        default: win = false;
    }
    if (!win) return -amount;
    return ['number', 'green'].includes(b.kind) ? amount * 35 : amount;
}

// ── fishing: four outcomes, the payout a multiple of the bait cost (expected return about 0.94 of the cost) ──
export const FISH_TIERS = Object.freeze([
    { tier: 'nothing', chance: 50, min: 0, max: 0, names: ['an old boot', 'a tangle of weed', 'nothing at all', 'a soggy map'] },
    { tier: 'common', chance: 35, min: 0.5, max: 1.1, names: ['a perch', 'a minnow', 'a carp', 'a bream'] },
    { tier: 'rare', chance: 12, min: 2, max: 3, names: ['a golden trout', 'a moonfish', 'a silver eel'] },
    { tier: 'legendary', chance: 3, min: 10, max: 14, names: ['the Lantern Pike', 'an ancient sturgeon', 'the river king'] },
]);
/** Expected return per point of bait, for the page and the tests. */
export function fishExpectedReturn(tiers = FISH_TIERS) {
    const total = tiers.reduce((s, t) => s + t.chance, 0) || 1;
    return tiers.reduce((s, t) => s + (t.chance / total) * ((t.min + t.max) / 2), 0);
}
export function castLine(cost, rng, tiers = FISH_TIERS) {
    const total = tiers.reduce((s, t) => s + t.chance, 0) || 1;
    let roll = rng() * total;
    let t = tiers[tiers.length - 1];
    for (const x of tiers) { if (roll < x.chance) { t = x; break; } roll -= x.chance; }
    const multiplier = t.max > 0 ? Math.round((t.min + rng() * (t.max - t.min)) * 100) / 100 : 0;
    const back = Math.round(Math.max(0, Number(cost) || 0) * multiplier);
    return { tier: t.tier, name: pick(t.names, rng), multiplier, back, net: back - Math.max(0, Math.round(Number(cost) || 0)) };
}

// ── bomb: three wires, one of them stops the bomb ──
export const BOMB_WIRES = Object.freeze(['red', 'blue', 'green']);
export function cutWire(bet, wire, payout, rng) {
    const safe = pick(BOMB_WIRES, rng);
    const amount = Math.max(0, Math.round(Number(bet) || 0));
    const won = String(wire || '').toLowerCase() === safe;
    return { safe, won, net: won ? Math.floor(amount * (Number(payout) || 0)) : -amount };
}

// ── steal ──
export const stealOutcome = (chancePct, rng) => rng() * 100 < Math.min(100, Math.max(0, Number(chancePct) || 0));

// ── lock box: a code of digits; each wrong guess says how many digits are right and in place ──
export function lockboxCode(digits, rng) {
    const n = Math.min(6, Math.max(2, Math.round(Number(digits) || 3)));
    let s = '';
    for (let i = 0; i < n; i++) s += String(Math.min(9, Math.floor(rng() * 10)));
    return s;
}
export function lockboxHits(code, guess) {
    const c = String(code || '');
    const g = String(guess || '');
    if (!/^\d+$/.test(g) || g.length !== c.length) return null;
    let n = 0;
    for (let i = 0; i < c.length; i++) if (c[i] === g[i]) n++;
    return n;
}

// ── hot potato: everyone stakes the same; whoever holds the potato when it goes off loses their stake to the others ──
export function potatoOutcome(players, rng) {
    const list = (players || []).filter((p) => p && p.key != null);
    if (list.length < 2) return null;
    const burned = pick(list, rng);
    const others = list.filter((p) => p !== burned);
    const share = Math.floor(burned.stake / others.length);
    let rest = burned.stake - share * others.length;
    const payouts = new Map();
    for (const p of others) { payouts.set(p.key, p.stake + share + (rest > 0 ? 1 : 0)); if (rest > 0) rest--; }
    payouts.set(burned.key, 0);
    return { burned: burned.key, passes: 3 + Math.floor(rng() * 6), payouts };
}

// ── pool betting (pari-mutuel): the winners share everything that was bet, in proportion to their own bet ──
export function parimutuel(bets, winner) {
    const list = (bets || []).filter((b) => b && b.amount > 0);
    const total = list.reduce((s, b) => s + b.amount, 0);
    const won = list.filter((b) => b.option === winner);
    const wonTotal = won.reduce((s, b) => s + b.amount, 0);
    if (!won.length || !wonTotal) return null;
    const out = new Map(list.map((b) => [b.key, 0]));
    let paid = 0;
    for (const b of won) { const p = Math.floor((b.amount * total) / wonTotal); out.set(b.key, p); paid += p; }
    // Rounding leftovers go to the biggest winning bet (earliest on a tie), so every point bet is paid out.
    const top = [...won].sort((a, b) => b.amount - a.amount)[0];
    out.set(top.key, out.get(top.key) + (total - paid));
    return out;
}

// ── race: each tick every runner moves 5 to 15; the first past 100 wins (every runner has the same chance) ──
export function runRace(racers, rng) {
    const n = Math.min(8, Math.max(2, Math.round(Number(racers) || 4)));
    const pos = new Array(n).fill(0);
    let ticks = 0;
    while (ticks < 200) {
        ticks++;
        for (let i = 0; i < n; i++) pos[i] += 5 + Math.floor(rng() * 11);
        const best = Math.max(...pos);
        if (best >= 100) {
            const leaders = pos.map((p, i) => [p, i]).filter(([p]) => p === best).map(([, i]) => i);
            const winner = leaders.length === 1 ? leaders[0] : pick(leaders, rng);
            const order = pos.map((p, i) => [p, i]).sort((a, b) => b[0] - a[0] || (a[1] === winner ? -1 : b[1] === winner ? 1 : a[1] - b[1])).map(([, i]) => i);
            return { winner, order, ticks };
        }
    }
    return { winner: 0, order: pos.map((_, i) => i), ticks };
}

// ── last viewer standing: about a third are out each round until one is left ──
export function lastStanding(keys, rng) {
    let left = [...new Set(keys || [])];
    if (left.length < 2) return null;
    const rounds = [];
    while (left.length > 1) {
        const outN = Math.max(1, Math.floor(left.length / 3));
        const out = [];
        for (let i = 0; i < outN && left.length > 1; i++) {
            const k = pick(left, rng);
            out.push(k);
            left = left.filter((x) => x !== k);
        }
        rounds.push(out);
    }
    return { winner: left[0], rounds };
}

// ── word games ──
export function normAnswer(text) {
    return String(text ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
export function scrambleWord(word, rng) {
    const w = String(word || '').toLowerCase();
    const letters = [...w];
    if (letters.length < 2 || new Set(letters).size < 2) return w;
    for (let tries = 0; tries < 20; tries++) {
        const a = [...letters];
        for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
        const s = a.join('');
        if (s !== w) return s;
    }
    return [...letters].reverse().join('');
}
export function maskWord(word, guessed) {
    const g = guessed instanceof Set ? guessed : new Set(guessed || []);
    return [...String(word || '').toLowerCase()].map((ch) => (/[a-z]/.test(ch) ? (g.has(ch) ? ch : '_') : ch)).join(' ');
}
/** A hangman guess: one letter or the whole word. → { kind: 'hit'|'miss'|'repeat'|'solved'|'lost'|'bad', state } (state copied). */
export function hangmanGuess(state, text) {
    const s = { word: state.word, guessed: new Set(state.guessed), wrong: [...state.wrong], lives: state.lives };
    const t = String(text ?? '').trim().toLowerCase();
    const letters = new Set([...s.word].filter((ch) => /[a-z]/.test(ch)));
    if (/^[a-z]$/.test(t)) {
        if (s.guessed.has(t) || s.wrong.includes(t)) return { kind: 'repeat', state: s };
        if (letters.has(t)) {
            s.guessed.add(t);
            const done = [...letters].every((ch) => s.guessed.has(ch));
            return { kind: done ? 'solved' : 'hit', state: s };
        }
        s.wrong.push(t);
        return { kind: s.wrong.length >= s.lives ? 'lost' : 'miss', state: s };
    }
    if (/^[a-z][a-z' -]{1,40}$/.test(t)) {
        if (t === s.word) { for (const ch of letters) s.guessed.add(ch); return { kind: 'solved', state: s }; }
        s.wrong.push(t);
        return { kind: s.wrong.length >= s.lives ? 'lost' : 'miss', state: s };
    }
    return { kind: 'bad', state: s };
}

// ── loyalty tiers ──
export const TIER_BASES = Object.freeze(['watch', 'points', 'grant']);
/**
 * The tier that applies to a viewer: of the tiers they qualify for (watch hours or points reached, or a grant that has not
 * expired), the one with the highest earn multiplier; on a tie the later one in the list. null when none applies.
 */
export function tierFor(tiers, { watchMinutes = 0, points = 0, grants = [] } = {}) {
    const g = new Set((grants || []).map(String));
    let best = null;
    for (const t of tiers || []) {
        const ok = t.basis === 'grant' ? g.has(t.key)
            : t.basis === 'points' ? Number(points) >= t.min
                : Number(watchMinutes) >= t.min * 60;
        if (ok && (!best || t.multiplier >= best.multiplier)) best = t;
    }
    return best;
}

// ── the season pass ──
/** The index of the highest tier reached with this much XP, or -1. Tiers are sorted by XP. */
export function passTierIndex(tiers, xp) {
    let hit = -1;
    (tiers || []).forEach((t, i) => { if (Number(xp) >= t.xp) hit = i; });
    return hit;
}
/** The tiers reached by going from `before` to `after` XP (in order). */
export function passTiersCrossed(tiers, before, after) {
    return (tiers || []).map((t, i) => ({ ...t, index: i })).filter((t) => Number(before) < t.xp && Number(after) >= t.xp);
}

// ── scheduled point resets ──
const monthKey = (ms) => { const d = new Date(ms); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`; };
/**
 * Whether a scheduled reset is due. reset: { mode: 'off' | 'monthly' | 'season' }; state: { lastResetAt (ms) }.
 * Monthly: once per calendar month (UTC), never on the first check after it is switched on (that only starts the clock).
 * Season: when the season pass's season has ended and no reset ran since it ended.
 */
export function resetDue(reset, state, now, seasonEndsAt = null) {
    const mode = reset?.mode;
    const last = Number(state?.lastResetAt) || 0;
    if (mode === 'monthly') return !!last && monthKey(last) !== monthKey(now);
    if (mode === 'season') { const end = Number(seasonEndsAt) || 0; return !!end && now >= end && last < end; }
    return false;
}

export default {
    seeded, ROULETTE_REDS, rouletteBet, spinRoulette, rouletteColour, rouletteNet, FISH_TIERS, fishExpectedReturn, castLine, BOMB_WIRES, cutWire,
    stealOutcome, lockboxCode, lockboxHits, potatoOutcome, parimutuel, runRace, lastStanding, normAnswer, scrambleWord, maskWord, hangmanGuess,
    TIER_BASES, tierFor, passTierIndex, passTiersCrossed, resetDue,
};
