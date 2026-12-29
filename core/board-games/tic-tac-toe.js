/*
 * Tic-tac-toe: the rules and the bot opponent (2026-12-28, /arcade tictactoe). Pure functions, no Discord and no
 * database (tests/board-games.test.js).
 *
 * The board is 9 cells, 0-8 left to right and top to bottom. A cell holds 0 (empty) or the piece of player 1 or 2.
 */
export const SIZE = 9;
export const LINES = Object.freeze([
    [0, 1, 2], [3, 4, 5], [6, 7, 8],
    [0, 3, 6], [1, 4, 7], [2, 5, 8],
    [0, 4, 8], [2, 4, 6],
]);

export function newBoard() {
    return Array(SIZE).fill(0);
}

export function freeCells(board) {
    const out = [];
    for (let i = 0; i < SIZE; i++) if (board[i] === 0) out.push(i);
    return out;
}

export function isFull(board) {
    return board.every((cell) => cell !== 0);
}

/** Put `piece` on `cell` (mutates the board). False if the cell is taken or not on the board. */
export function place(board, cell, piece) {
    if (!Number.isInteger(cell) || cell < 0 || cell >= SIZE || board[cell] !== 0) return false;
    board[cell] = piece;
    return true;
}

/** `{ piece, cells }` for a completed line, or null. */
export function findWinner(board) {
    for (const line of LINES) {
        const [a, b, c] = line;
        if (board[a] && board[a] === board[b] && board[a] === board[c]) return { piece: board[a], cells: [...line] };
    }
    return null;
}

/** Negamax over the whole game tree (at most 9! leaves): the value for `piece`, to move. Faster wins score higher. */
function solve(board, piece) {
    const free = freeCells(board);
    if (!free.length) return 0;
    let best = -Infinity;
    for (const i of free) {
        board[i] = piece;
        const v = findWinner(board) ? 10 + free.length : -solve(board, 3 - piece);
        board[i] = 0;
        if (v > best) best = v;
    }
    return best;
}

/** As in four-in-a-row.js: `blunder` = chance of a random move, `blocks` = chance of stopping a one-move win. */
export const LEVELS = Object.freeze({
    easy: Object.freeze({ blunder: 0.5, blocks: 0.5 }),
    normal: Object.freeze({ blunder: 0.15, blocks: 1 }),
    hard: Object.freeze({ blunder: 0, blocks: 1 }),
});

function winningCell(board, piece) {
    for (const i of freeCells(board)) {
        board[i] = piece;
        const won = !!findWinner(board);
        board[i] = 0;
        if (won) return i;
    }
    return -1;
}

/** The cell the bot takes, or -1 if the board is full. `hard` never loses. `rng` is injectable for tests. */
export function botMove(board, piece, level = 'normal', rng = Math.random) {
    const cfg = LEVELS[level] || LEVELS.normal;
    const free = freeCells(board);
    if (!free.length) return -1;
    const work = board.slice();

    const win = winningCell(work, piece);
    if (win >= 0) return win;
    if (rng() < cfg.blocks) {
        const block = winningCell(work, 3 - piece);
        if (block >= 0) return block;
    }
    if (rng() < cfg.blunder) return free[Math.floor(rng() * free.length)];
    // Opening move: the centre or a corner is perfect play, and skips searching the whole tree (~550k positions).
    if (free.length === SIZE) return [0, 2, 4, 6, 8][Math.floor(rng() * 5)];

    let best = -Infinity;
    let choices = [];
    for (const i of free) {
        work[i] = piece;
        const v = findWinner(work) ? 10 + free.length : -solve(work, 3 - piece);
        work[i] = 0;
        if (v > best) {
            best = v;
            choices = [i];
        } else if (v === best) {
            choices.push(i);
        }
    }
    return choices[Math.floor(rng() * choices.length)];
}
