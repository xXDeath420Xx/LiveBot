/*
 * Four in a Row: the rules and the bot opponent (2026-12-28, /arcade fourinarow). Pure functions, no Discord and no
 * database, so tests/board-games.test.js can play whole games.
 *
 * The board is ROWS rows of COLS cells, row 0 at the top. A cell holds 0 (empty) or the piece of player 1 or 2.
 * Pieces drop to the lowest empty cell of a column; four in a line (across, down or diagonal) wins.
 */
export const ROWS = 6;
export const COLS = 7;
export const CONNECT = 4;

/** Centre columns first: they take part in the most lines, and trying them first makes the search prune more. */
const ORDER = [3, 2, 4, 1, 5, 0, 6];
const DIRS = [[0, 1], [1, 0], [1, 1], [1, -1]];
const WIN = 1_000_000;

export function newBoard() {
    return Array.from({ length: ROWS }, () => Array(COLS).fill(0));
}

export function cloneBoard(board) {
    return board.map((row) => row.slice());
}

export function canDrop(board, col) {
    return Number.isInteger(col) && col >= 0 && col < COLS && board[0][col] === 0;
}

export function legalColumns(board) {
    return ORDER.filter((c) => board[0][c] === 0).sort((a, b) => a - b);
}

export function isFull(board) {
    return board[0].every((cell) => cell !== 0);
}

/** Drop `piece` into `col` (mutates the board). Returns the row it landed in, or -1 if the column is full or invalid. */
export function drop(board, col, piece) {
    if (!canDrop(board, col)) return -1;
    for (let r = ROWS - 1; r >= 0; r--) {
        if (board[r][col] === 0) {
            board[r][col] = piece;
            return r;
        }
    }
    return -1;
}

/** The cells of a line of CONNECT or more through (row, col), or null. */
export function lineThrough(board, row, col) {
    const piece = board[row]?.[col];
    if (!piece) return null;
    for (const [dr, dc] of DIRS) {
        const cells = [[row, col]];
        for (const step of [1, -1]) {
            let r = row + dr * step;
            let c = col + dc * step;
            while (r >= 0 && r < ROWS && c >= 0 && c < COLS && board[r][c] === piece) {
                cells.push([r, c]);
                r += dr * step;
                c += dc * step;
            }
        }
        if (cells.length >= CONNECT) return cells;
    }
    return null;
}

/** `{ piece, cells }` for a line anywhere on the board, or null. */
export function findWinner(board) {
    for (let r = 0; r < ROWS; r++) {
        for (let c = 0; c < COLS; c++) {
            const cells = board[r][c] ? lineThrough(board, r, c) : null;
            if (cells) return { piece: board[r][c], cells };
        }
    }
    return null;
}

/** Would dropping `piece` into `col` win at once? (Leaves the board as it was.) */
function winsNow(board, col, piece) {
    const r = drop(board, col, piece);
    if (r < 0) return false;
    const won = !!lineThrough(board, r, col);
    board[r][col] = 0;
    return won;
}

/** How good the position is for `piece`: open lines of four, weighted by how full they are, plus the centre. */
export function evaluate(board, piece) {
    const opp = 3 - piece;
    let score = 0;
    for (let r = 0; r < ROWS; r++) {
        if (board[r][3] === piece) score += 3;
        else if (board[r][3] === opp) score -= 3;
    }
    for (let r = 0; r < ROWS; r++) {
        for (let c = 0; c < COLS; c++) {
            for (const [dr, dc] of DIRS) {
                const endR = r + dr * (CONNECT - 1);
                const endC = c + dc * (CONNECT - 1);
                if (endR < 0 || endR >= ROWS || endC < 0 || endC >= COLS) continue;
                let mine = 0;
                let theirs = 0;
                for (let i = 0; i < CONNECT; i++) {
                    const cell = board[r + dr * i][c + dc * i];
                    if (cell === piece) mine++;
                    else if (cell === opp) theirs++;
                }
                if (mine && theirs) continue;
                if (mine === 3) score += 5;
                else if (mine === 2) score += 2;
                else if (theirs === 3) score -= 4;
                else if (theirs === 2) score -= 1;
            }
        }
    }
    return score;
}

/** Negamax with alpha-beta: the value of the position for `piece`, who is to move. */
function search(board, depth, alpha, beta, piece, ctx) {
    ctx.nodes++;
    const cols = ORDER.filter((c) => board[0][c] === 0);
    if (!cols.length) return 0;
    if (depth === 0 || ctx.nodes > ctx.budget) return evaluate(board, piece);
    let best = -Infinity;
    for (const c of cols) {
        const r = drop(board, c, piece);
        const v = lineThrough(board, r, c) ? WIN + depth : -search(board, depth - 1, -beta, -alpha, 3 - piece, ctx);
        board[r][c] = 0;
        if (v > best) best = v;
        if (best > alpha) alpha = best;
        if (alpha >= beta) break;
    }
    return best;
}

/**
 * How the bot plays at each level. `depth` is how many moves it looks ahead; `blunder` the chance of a random move
 * instead of a considered one; `blocks` the chance it stops a member's one-move win. Every level takes its own
 * one-move win: a bot that misses one looks broken rather than easy.
 */
export const LEVELS = Object.freeze({
    easy: Object.freeze({ depth: 2, blunder: 0.35, blocks: 0.6 }),
    normal: Object.freeze({ depth: 4, blunder: 0.08, blocks: 1 }),
    hard: Object.freeze({ depth: 6, blunder: 0, blocks: 1 }),
});

/** Nodes the search may visit for one move: keeps the hard bot from holding up the shared event loop. */
export const NODE_BUDGET = 120_000;

/** The column the bot drops into, or -1 if the board is full. `rng` is injectable for tests. */
export function botMove(board, piece, level = 'normal', rng = Math.random) {
    const cfg = LEVELS[level] || LEVELS.normal;
    const cols = ORDER.filter((c) => board[0][c] === 0);
    if (!cols.length) return -1;
    const work = cloneBoard(board);
    const opp = 3 - piece;

    for (const c of cols) if (winsNow(work, c, piece)) return c;
    if (rng() < cfg.blocks) {
        for (const c of cols) if (winsNow(work, c, opp)) return c;
    }
    if (rng() < cfg.blunder) return cols[Math.floor(rng() * cols.length)];

    const ctx = { nodes: 0, budget: NODE_BUDGET };
    let best = -Infinity;
    let choices = [];
    for (const c of cols) {
        const r = drop(work, c, piece);
        // Window (-Inf, -best + 1) so moves that tie the best keep an exact score and can share the pick.
        const v = -search(work, cfg.depth - 1, -Infinity, -best + 1, opp, ctx);
        work[r][c] = 0;
        if (v > best) {
            best = v;
            choices = [c];
        } else if (v === best) {
            choices.push(c);
        }
    }
    return choices[Math.floor(rng() * choices.length)] ?? cols[0];
}
