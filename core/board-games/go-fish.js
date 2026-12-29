/*
 * Go Fish for two players: the deck, the rules and the bot opponent (2026-12-28, /arcade gofish). Pure functions, no
 * Discord and no database (tests/board-games.test.js).
 *
 * 52 cards, 7 each. On your turn ask the other player for a rank you hold: they hand over every card of it and you go
 * again; if they have none, "Go fish": draw one, and if it is the rank you asked for you go again. Four of a rank is a
 * book, laid down at once. With an empty hand you draw one at the start of your turn. All 13 books made = game over;
 * most books wins (with two players and 13 books there is no tie).
 */
export const RANKS = Object.freeze(['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K']);
export const SUITS = Object.freeze(['♠', '♥', '♦', '♣']);
export const HAND_SIZE = 7;
export const RANK_NAMES = Object.freeze({
    A: 'Aces', 2: 'Twos', 3: 'Threes', 4: 'Fours', 5: 'Fives', 6: 'Sixes', 7: 'Sevens',
    8: 'Eights', 9: 'Nines', 10: 'Tens', J: 'Jacks', Q: 'Queens', K: 'Kings',
});

export const rankOf = (card) => card.slice(0, -1);

function byRank(a, b) {
    return RANKS.indexOf(rankOf(a)) - RANKS.indexOf(rankOf(b)) || SUITS.indexOf(a.slice(-1)) - SUITS.indexOf(b.slice(-1));
}

/** Lay down every complete book in player p's hand; returns the ranks booked. */
export function takeBooks(state, p) {
    const made = [];
    for (const r of RANKS) {
        if (state.hands[p].filter((c) => rankOf(c) === r).length === SUITS.length) {
            state.hands[p] = state.hands[p].filter((c) => rankOf(c) !== r);
            state.books[p].push(r);
            made.push(r);
        }
    }
    return made;
}

/** A shuffled deal: `{ deck, hands: [[], []], books: [[], []] }`, hands sorted by rank. */
export function newBoard(rng = Math.random) {
    const deck = [];
    for (const r of RANKS) for (const s of SUITS) deck.push(r + s);
    for (let i = deck.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    const state = { deck, hands: [deck.splice(0, HAND_SIZE), deck.splice(0, HAND_SIZE)], books: [[], []] };
    for (const p of [0, 1]) {
        takeBooks(state, p);
        state.hands[p].sort(byRank);
    }
    return state;
}

/** The ranks player p can ask for, in rank order. */
export function ranksIn(hand) {
    return RANKS.filter((r) => hand.some((c) => rankOf(c) === r));
}

export function isOver(state) {
    return state.books[0].length + state.books[1].length === RANKS.length;
}

/** Draw one card for player p (null when the deck is empty), laying down any book it completes. */
export function draw(state, p) {
    const card = state.deck.shift() ?? null;
    if (card) {
        state.hands[p].push(card);
        state.hands[p].sort(byRank);
    }
    return card;
}

/**
 * Start of player p's turn: with an empty hand they draw one card. Returns `{ drew, books }`, or null if they cannot
 * play at all (empty hand, empty deck: the turn passes).
 */
export function prepareTurn(state, p) {
    if (state.hands[p].length) return { drew: null, books: [] };
    const drew = draw(state, p);
    return drew ? { drew, books: takeBooks(state, p) } : null;
}

/**
 * Player p asks the other for `rank`. Returns `{ ok, rank, given, drawn, lucky, books, again }`: `given` cards taken,
 * `drawn` the card fished (if any), `lucky` = it was the rank asked for, `again` = p goes again.
 */
export function ask(state, p, rank) {
    const q = 1 - p;
    if (!RANKS.includes(rank) || !state.hands[p].some((c) => rankOf(c) === rank)) return { ok: false };
    const given = state.hands[q].filter((c) => rankOf(c) === rank);
    state.hands[q] = state.hands[q].filter((c) => rankOf(c) !== rank);
    state.hands[p].push(...given);
    state.hands[p].sort(byRank);
    let drawn = null;
    let lucky = false;
    if (!given.length) {
        drawn = draw(state, p);
        lucky = !!drawn && rankOf(drawn) === rank;
    }
    const books = takeBooks(state, p);
    return { ok: true, rank, given: given.length, drawn, lucky, books, again: given.length > 0 || lucky };
}

/** `recall`: the chance the bot uses what it remembers (the ranks the other player has asked for). */
export const LEVELS = Object.freeze({
    easy: Object.freeze({ recall: 0.2, greedy: false }),
    normal: Object.freeze({ recall: 0.6, greedy: true }),
    hard: Object.freeze({ recall: 1, greedy: true }),
});

/**
 * The rank the bot asks for. `memory` is a Set of ranks the other player is known to hold (they asked for them and
 * have not handed them over since). Greedy levels otherwise ask for the rank they hold most of.
 */
export function botAsk(hand, memory, level = 'normal', rng = Math.random) {
    const cfg = LEVELS[level] || LEVELS.normal;
    const ranks = ranksIn(hand);
    if (!ranks.length) return null;
    const known = ranks.filter((r) => memory.has(r));
    if (known.length && rng() < cfg.recall) return known[Math.floor(rng() * known.length)];
    if (!cfg.greedy) return ranks[Math.floor(rng() * ranks.length)];
    const count = (r) => hand.filter((c) => rankOf(c) === r).length;
    const most = Math.max(...ranks.map(count));
    const top = ranks.filter((r) => count(r) === most);
    return top[Math.floor(rng() * top.length)];
}
