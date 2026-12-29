/*
 * Memory (matching pairs): the deck and the bot opponent (2026-12-28, /arcade memory). Pure functions, no Discord and
 * no database (tests/board-games.test.js).
 *
 * The board is a shuffled deck of face-down cards, two of each symbol. A turn flips two cards: a pair stays face up
 * and scores, and the same player goes again; otherwise both turn back over and the turn passes.
 */
export const SYMBOLS = Object.freeze(['🍎', '🍌', '🍇', '🍉', '🍒', '🍓', '🍍', '🥝', '🥥', '🍑']);

/** Board sizes: rows x columns of buttons (Discord allows 5 per row; one row stays free for Give up). */
export const SIZES = Object.freeze({
    small: Object.freeze({ rows: 4, cols: 4, pairs: 8, label: '4 × 4 (8 pairs)' }),
    large: Object.freeze({ rows: 4, cols: 5, pairs: 10, label: '4 × 5 (10 pairs)' }),
});

/** A shuffled deck: `cards[i]` is the symbol index of card i; `matched[i]` once its pair is found. */
export function newBoard(size = 'small', rng = Math.random) {
    const { pairs } = SIZES[size] || SIZES.small;
    const cards = [];
    for (let s = 0; s < pairs; s++) cards.push(s, s);
    for (let i = cards.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [cards[i], cards[j]] = [cards[j], cards[i]];
    }
    return { size: SIZES[size] ? size : 'small', cards, matched: cards.map(() => false) };
}

export function symbolOf(board, i) {
    return SYMBOLS[board.cards[i]];
}

/** Cards that can still be flipped. */
export function hiddenCards(board) {
    const out = [];
    for (let i = 0; i < board.cards.length; i++) if (!board.matched[i]) out.push(i);
    return out;
}

export function isFull(board) {
    return board.matched.every(Boolean);
}

/** Can `i` be flipped now, given the card already face up this turn (`first`, or null)? */
export function canFlip(board, i, first = null) {
    return Number.isInteger(i) && i >= 0 && i < board.cards.length && !board.matched[i] && i !== first;
}

export function isPair(board, a, b) {
    return a !== b && board.cards[a] === board.cards[b];
}

/** Mark a found pair. */
export function claimPair(board, a, b) {
    board.matched[a] = true;
    board.matched[b] = true;
}

/** `recall`: the chance the bot remembers a card it has seen. */
export const LEVELS = Object.freeze({
    easy: Object.freeze({ recall: 0.25 }),
    normal: Object.freeze({ recall: 0.6 }),
    hard: Object.freeze({ recall: 0.95 }),
});

/**
 * The bot's two flips. `seen` maps card index -> symbol index for every card either player has turned over. The bot
 * plays like a person: a remembered pair first, else an unseen card, then that card's partner if it remembers one.
 */
export function botPair(board, seen, level = 'normal', rng = Math.random) {
    const { recall } = LEVELS[level] || LEVELS.normal;
    const hidden = hiddenCards(board);
    if (hidden.length < 2) return null;
    const remembers = (i) => seen.has(i) && rng() < recall;
    const known = hidden.filter((i) => seen.has(i));

    // A pair it has already seen both halves of.
    for (const a of known) {
        const b = known.find((x) => x !== a && seen.get(x) === seen.get(a));
        if (b !== undefined && remembers(a) && remembers(b)) return [a, b];
    }
    const unseen = hidden.filter((i) => !seen.has(i));
    const pool = unseen.length ? unseen : hidden;
    const first = pool[Math.floor(rng() * pool.length)];
    const partner = known.find((x) => x !== first && seen.get(x) === board.cards[first]);
    if (partner !== undefined && remembers(partner)) return [first, partner];
    const rest = hidden.filter((i) => i !== first && !(seen.has(i) && seen.get(i) !== board.cards[first] && rng() < recall));
    const choices = rest.length ? rest : hidden.filter((i) => i !== first);
    return [first, choices[Math.floor(rng() * choices.length)]];
}
