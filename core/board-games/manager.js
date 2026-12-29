/*
 * Board games (2026-12-28): Four in a Row, Tic-tac-toe, Memory and Go Fish, member against member or against the bot
 * (Memory also solo, for a best score).
 *
 * /arcade fourinarow|tictactoe|memory|gofish play|stats|leaderboard (commands/games/arcade-boardgames-handler.js) call in here; the
 * buttons come back through interactions/handlerRegistry.js as `bgm:<matchId>:<action>`:
 *   yes / no      accept or decline a challenge (the challenger's "no" calls it off)
 *   m<n>          a move: column n (Four in a Row), cell n (Tic-tac-toe) or card n (Memory)
 *   quit          give up
 *   hand / view   Go Fish: your cards, privately (hand = a new private reply, view = refresh it)
 *   ask           Go Fish: the rank picked in the private hand view's menu (a select menu, interaction.values[0])
 *   again         rematch (open for REMATCH_MS after a finished game; whoever went first goes second)
 *
 * Matches live in memory only: a restart ends them, and their buttons then say so and are taken off. One match at a
 * time per member per server. Results go to board_game_stats (migration 563), one row per server, member and game;
 * games against the bot count separately (bot_*), solo Memory in solo_*. Settings: the Board games dashboard page
 * (core/feature-config-spec.js `boardgames`); COMMAND_FEATURE_MAP gates the commands on its `enabled` and channels.
 * The rules and the bot opponents are pure modules: ./four-in-a-row.js, ./tic-tac-toe.js and ./memory.js.
 * Memory differs from the other two: a turn is two flips, a missed pair stays visible for SHOW_MS before it turns
 * back, and the bot's turn plays out as a few timed edits (runMemoryBot) instead of one instant move. Go Fish keeps
 * hands secret: the channel message shows books, card counts and a short log; each player sees their own cards in a
 * private reply (handView), and asks from there.
 */
import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, StringSelectMenuBuilder } from 'discord.js';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { themeColor } from '../guild-theme.js';
import { getConfig } from '../feature-config.js';
import { payCoins, giveXP } from '../bgames-rewards.js';
import * as FIAR from './four-in-a-row.js';
import * as TTT from './tic-tac-toe.js';
import * as MEM from './memory.js';
import * as GF from './go-fish.js';

export const PREFIX = 'bgm:';

export const GAMES = Object.freeze({
    fourinarow: Object.freeze({
        key: 'fourinarow', title: 'Four in a Row', icon: '🔴', pieces: ['🔴', '🟡'], winPieces: ['🟥', '🟨'], empty: '⚫',
        rules: 'Drop a piece into a column. Four in a line across, down or diagonally wins.',
        logic: FIAR,
    }),
    tictactoe: Object.freeze({
        key: 'tictactoe', title: 'Tic-tac-toe', icon: '❌', pieces: ['❌', '⭕'],
        rules: 'Three in a line across, down or diagonally wins.',
        logic: TTT,
    }),
    memory: Object.freeze({
        key: 'memory', title: 'Memory', icon: '🃏', pieces: ['🔵', '🟣'],
        rules: 'Flip two cards a turn. A pair scores and you go again; otherwise the cards turn back over.',
        logic: MEM,
    }),
    gofish: Object.freeze({
        key: 'gofish', title: 'Go Fish', icon: '🐟', pieces: ['🔵', '🟣'],
        rules: 'Ask for a rank you hold. Four of a rank is a book; most books wins. Press "My hand" to see your cards.',
        logic: GF,
    }),
});

export const LEVEL_LABELS = Object.freeze({ easy: 'Easy', normal: 'Normal', hard: 'Hard' });

/** Must match the `boardgames` spec defaults in core/feature-config-spec.js (tests/board-games.test.js checks). */
export const DEFAULTS = Object.freeze({
    enabled: true,
    allow_bot_games: true,
    challenge_timeout_seconds: 60,
    turn_timeout_seconds: 120,
    coins_per_win: 0,
    xp_per_win: 0,
});

const LIMITS = Object.freeze({
    challenge_timeout_seconds: [15, 600],
    turn_timeout_seconds: [30, 900],
    coins_per_win: [0, 100000],
    xp_per_win: [0, 10000],
});

const KEYCAPS = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣'];
const REMATCH_MS = 5 * 60_000;
const MAX_MATCHES = 5000;
const STAT_COLUMNS = new Set(['wins', 'losses', 'draws', 'bot_wins', 'bot_losses', 'bot_draws']);
/** How long a missed Memory pair stays face up, and the pause between the bot's flips. */
export const SHOW_MS = 1800;
export const BOT_STEP_MS = 1100;
const sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });

const matches = new Map();  // match id -> match
const seats = new Map();    // `${guildId}:${userId}` -> id of the member's running match

let db = pool;
/** Tests swap the database for a fake. */
export function _setDb(next) { db = next ?? pool; }
/** Tests: drop every match and its timers. */
export function _reset() {
    for (const m of matches.values()) clearTimeout(m.timer);
    matches.clear();
    seats.clear();
}
export function _matchCount() { return matches.size; }

let seq = 0;
function newId() {
    seq = (seq + 1) % 1_679_616;
    return Date.now().toString(36).slice(-5) + seq.toString(36).padStart(4, '0');
}

function clampInt(v, [min, max], fallback) {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

/** The server's settings with defaults and limits applied. getConfig never throws (defaults on a failed read). */
export async function settingsFor(guildId) {
    const cfg = { ...DEFAULTS, ...(await getConfig('boardgames', guildId)) };
    const truthy = (v) => v === true || v === 1 || v === '1' || v === 'true';
    const out = { enabled: truthy(cfg.enabled), allow_bot_games: truthy(cfg.allow_bot_games) };
    for (const [k, range] of Object.entries(LIMITS)) out[k] = clampInt(cfg[k], range, DEFAULTS[k]);
    return out;
}

const seatKey = (guildId, userId) => `${guildId}:${userId}`;

/** The member's unfinished match in this server, or null. */
export function activeMatchOf(guildId, userId) {
    const k = seatKey(guildId, userId);
    const m = matches.get(seats.get(k));
    if (!m || m.status === 'over') {
        seats.delete(k);
        return null;
    }
    return m;
}

function takeSeats(match) {
    for (const p of match.players) if (!p.bot) seats.set(seatKey(match.guildId, p.id), match.id);
}

function freeSeats(match) {
    for (const p of match.players) {
        const k = seatKey(match.guildId, p.id);
        if (!p.bot && seats.get(k) === match.id) seats.delete(k);
    }
}

/**
 * A new match. `starter` 0 = the challenger moves first, 1 = the other player, 'random' = a coin toss. players[0]
 * always moves first and has piece 1 (🔴 / ❌ / 🔵). `solo` (Memory only): one player, no opponent.
 */
export function createMatch({
    game, guildId, channelId, challengerId, otherId, vsBot, level = 'normal', settings, starter = 0, solo = false, size = 'small',
}) {
    const challenger = { id: challengerId, bot: false };
    const other = { id: otherId, bot: !!vsBot };
    const first = starter === 'random' ? (Math.random() < 0.5 ? 0 : 1) : starter;
    solo = !!solo && game === 'memory';
    const match = {
        id: newId(),
        game, guildId, channelId,
        players: solo ? [challenger] : first === 0 ? [challenger, other] : [other, challenger],
        challengerId, invitedId: vsBot || solo ? null : otherId, vsBot: !!vsBot && !solo, solo,
        level: LEVEL_LABELS[level] ? level : 'normal',
        settings: settings || { ...DEFAULTS },
        status: vsBot || solo ? 'playing' : 'invite',
        board: game === 'memory' ? MEM.newBoard(size) : GAMES[game].logic.newBoard(),
        turn: 0, moves: 0, last: null, outcome: null,
        message: null, timer: null, deadline: 0, rematchOpen: false,
        // Memory: the card face up this turn, a missed pair being shown, pairs per player, every card seen (the bot's
        // memory), and turns taken.
        first: null, shown: null, showing: false, scores: [0, 0], seen: new Map(), turns: 0,
        // Go Fish: the last few plays (shown to everyone), and the ranks the human is known to hold (the bot's memory).
        log: [], memory: new Set(),
    };
    matches.set(match.id, match);
    takeSeats(match);
    return match;
}

/** Play `n` (a column or a cell) for whoever is to move. False if the move is not allowed. May finish the match. */
export function applyMove(match, n) {
    if (match.status !== 'playing') return false;
    const piece = match.turn + 1;
    let cells = null;
    if (match.game === 'fourinarow') {
        const row = FIAR.drop(match.board, n, piece);
        if (row < 0) return false;
        cells = FIAR.lineThrough(match.board, row, n);
    } else {
        if (!TTT.place(match.board, n, piece)) return false;
        cells = TTT.findWinner(match.board)?.cells || null;
    }
    match.last = n;
    match.moves++;
    if (cells) finish(match, { reason: 'line', winner: match.turn, cells, played: true });
    else if (GAMES[match.game].logic.isFull(match.board)) finish(match, { reason: 'draw', winner: null, played: true });
    else match.turn = 1 - match.turn;
    return true;
}

/** Let the bot move for as long as it is the bot's turn (once, in practice). */
export function advanceBot(match) {
    if (match.game === 'memory') return; // runMemoryBot: the bot's flips are shown one by one
    if (match.game === 'gofish') return goFishBot(match);
    while (match.status === 'playing' && match.players[match.turn].bot) {
        const n = GAMES[match.game].logic.botMove(match.board, match.turn + 1, match.level);
        if (n < 0 || !applyMove(match, n)) {
            finish(match, { reason: 'draw', winner: null, played: true });
            return;
        }
    }
}

/**
 * Flip Memory card `i` for whoever is to move: 'first' (one card up), 'pair' (found, same player goes again),
 * 'miss' (both stay up until memoryHide) or 'invalid'. A pair may finish the match.
 */
export function memoryFlip(match, i) {
    const b = match.board;
    if (match.status !== 'playing' || match.showing || !MEM.canFlip(b, i, match.first)) return 'invalid';
    match.seen.set(i, b.cards[i]);
    if (match.first == null) {
        match.first = i;
        return 'first';
    }
    const a = match.first;
    match.first = null;
    match.moves++;
    match.turns++;
    match.last = [a, i];
    if (MEM.isPair(b, a, i)) {
        MEM.claimPair(b, a, i);
        match.scores[match.turn]++;
        if (MEM.isFull(b)) finishMemory(match);
        return 'pair';
    }
    match.shown = [a, i];
    match.showing = true;
    return 'miss';
}

/** Turn a missed pair back over and pass the turn. */
export function memoryHide(match) {
    match.shown = null;
    match.showing = false;
    if (!match.solo && match.status === 'playing') match.turn = 1 - match.turn;
}

function finishMemory(match) {
    if (match.solo) return finish(match, { reason: 'cleared', winner: 0, played: true });
    const [x, y] = match.scores;
    return finish(match, { reason: x === y ? 'draw' : 'pairs', winner: x === y ? null : x > y ? 0 : 1, played: true });
}

/** The bot's Memory turn(s), shown flip by flip through `edit` (editReply or message.edit). */
export async function runMemoryBot(match, edit) {
    while (match.status === 'playing' && match.players[match.turn]?.bot) {
        clearTimeout(match.timer);
        const pair = MEM.botPair(match.board, match.seen, match.level);
        if (!pair) return;
        await sleep(BOT_STEP_MS);
        if (memoryFlip(match, pair[0]) !== 'first') return;
        await edit(render(match));
        await sleep(BOT_STEP_MS);
        const result = memoryFlip(match, pair[1]);
        await edit(render(match));
        if (result === 'miss') {
            await sleep(SHOW_MS);
            if (match.status !== 'playing') return;
            memoryHide(match);
        } else if (result !== 'pair') {
            return;
        }
    }
}

// ─── Go Fish turns ─────────────────────────────────────────────────────────

function logPlay(match, line) {
    match.log.push(line);
    if (match.log.length > 4) match.log.shift();
}

const rankName = (r) => GF.RANK_NAMES[r];
const booksText = (ranks) => ` 📚 Book of ${ranks.map(rankName).join(' and ')}.`;

function finishGoFish(match) {
    const [x, y] = match.board.books.map((b) => b.length);
    finish(match, { reason: x === y ? 'draw' : 'books', winner: x === y ? null : x > y ? 0 : 1, played: true });
}

/** Whoever is to move with an empty hand draws one; if they cannot, the turn passes; if nobody can, the game ends. */
function startGoFishTurn(match) {
    let passes = 0;
    for (let guard = 0; guard < 60 && match.status === 'playing'; guard++) {
        if (GF.isOver(match.board)) return finishGoFish(match);
        const p = match.turn;
        if (match.board.hands[p].length) return;
        const prep = GF.prepareTurn(match.board, p);
        if (!prep) {
            if (++passes >= 2) return finishGoFish(match);
            match.turn = 1 - p;
            continue;
        }
        passes = 0;
        prep.books.forEach((r) => match.memory.delete(r));
        logPlay(match, `${mention(match.players[p].id)} had no cards and drew one.${prep.books.length ? booksText(prep.books) : ''}`);
    }
}

/**
 * Whoever is to move asks for `rank`. Returns GF.ask's result ({ ok: false } if they do not hold it). Logs the play,
 * passes the turn unless they go again, and may finish the game.
 */
export function goFishAsk(match, rank) {
    if (match.status !== 'playing' || match.game !== 'gofish') return { ok: false };
    const p = match.turn;
    const res = GF.ask(match.board, p, rank);
    if (!res.ok) return res;
    match.moves++;
    const asker = match.players[p];
    // The bot remembers what the member asked for (they hold it); once the bot asks for a rank the member has none.
    if (asker.bot) match.memory.delete(rank);
    else match.memory.add(rank);
    res.books.forEach((r) => match.memory.delete(r));

    const who = mention(asker.id);
    const other = mention(match.players[1 - p].id);
    let line = res.given
        ? `${who} asked ${other} for ${rankName(rank)} and got ${res.given}.`
        : `${who} asked ${other} for ${rankName(rank)}. Go fish!${res.lucky ? ' They drew one and go again.' : ''}`;
    if (!res.given && !res.drawn) line += ' The deck is empty.';
    if (res.books.length) line += booksText(res.books);
    logPlay(match, line);
    if (GF.isOver(match.board)) {
        finishGoFish(match);
        return res;
    }
    if (!res.again) match.turn = 1 - p;
    startGoFishTurn(match);
    return res;
}

/** The bot's Go Fish turns, all at once (the log shows what it did). */
function goFishBot(match) {
    for (let guard = 0; guard < 200 && match.status === 'playing' && match.players[match.turn].bot; guard++) {
        const rank = GF.botAsk(match.board.hands[match.turn], match.memory, match.level);
        if (!rank || !goFishAsk(match, rank).ok) {
            startGoFishTurn(match);
            if (match.status === 'playing' && match.players[match.turn].bot && !match.board.hands[match.turn].length) break;
        }
    }
}

/** A player's private view of their Go Fish hand, with the ask menu when it is their turn. */
export function handView(match, seat) {
    const g = GAMES.gofish;
    const hand = match.board.hands[seat] || [];
    const groups = GF.ranksIn(hand).map((r) => hand.filter((c) => GF.rankOf(c) === r).join(' '));
    const opp = match.players[1 - seat];
    const myTurn = match.status === 'playing' && match.turn === seat;
    const embed = new EmbedBuilder()
        .setColor(themeColor(match.guildId))
        .setTitle(`${g.icon} Your hand`)
        .setDescription([
            groups.length ? groups.join('   ') : 'No cards.',
            '',
            `Your books: ${match.board.books[seat].map(rankName).join(', ') || 'none yet'}`,
            match.status !== 'playing' ? 'This game is over.'
                : myTurn ? `Your turn: pick a rank to ask ${mention(opp.id)} for.`
                    : `${mention(match.players[match.turn].id)} is playing. Press Refresh when it is your turn.`,
        ].join('\n'));
    const rows = [];
    if (myTurn && groups.length) {
        rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
            .setCustomId(customId(match, 'ask'))
            .setPlaceholder('Ask for…')
            .addOptions(GF.ranksIn(hand).map((r) => {
                const n = hand.filter((c) => GF.rankOf(c) === r).length;
                return { label: `${rankName(r)} (you have ${n})`, value: r };
            }))));
    }
    if (match.status === 'playing') {
        rows.push(new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(customId(match, 'view')).setLabel('Refresh').setStyle(ButtonStyle.Secondary),
        ));
    }
    return { embeds: [embed], components: rows, allowedMentions: { parse: [] } };
}

/** End a match. `outcome.played` = a real game took place (it is recorded and can be rematched). */
export function finish(match, outcome) {
    if (match.status === 'over') return;
    clearTimeout(match.timer);
    match.status = 'over';
    match.outcome = outcome;
    freeSeats(match);
    if (!outcome.played) {
        matches.delete(match.id);
        return;
    }
    match.rematchOpen = true;
    match.timer = setTimeout(() => closeRematch(match.id), REMATCH_MS);
    match.timer.unref?.();
    recordResult(match).catch((err) => logger.error('[BoardGames] Saving a result failed', {
        guildId: match.guildId, game: match.game, error: err.message,
    }));
}

async function closeRematch(id) {
    const match = matches.get(id);
    if (!match) return;
    matches.delete(id);
    match.rematchOpen = false;
    await match.message?.edit(render(match)).catch((err) => logger.warn('[BoardGames] Could not take the Rematch button off', {
        guildId: match.guildId, error: err.message,
    }));
}

function arm(match) {
    clearTimeout(match.timer);
    const seconds = match.status === 'invite' ? match.settings.challenge_timeout_seconds : match.settings.turn_timeout_seconds;
    match.deadline = Date.now() + seconds * 1000;
    match.timer = setTimeout(() => {
        onTimeout(match.id).catch((err) => logger.error('[BoardGames] Timeout handling failed', { guildId: match.guildId, error: err.message }));
    }, seconds * 1000);
    match.timer.unref?.();
}

async function onTimeout(id) {
    const match = matches.get(id);
    if (!match || match.status === 'over') return;
    if (match.status === 'invite') finish(match, { reason: 'expired', winner: null, played: false });
    else if (match.solo) finish(match, { reason: 'idle', winner: null, played: false });
    else finish(match, { reason: 'timeout', by: match.turn, winner: 1 - match.turn, played: true });
    await match.message?.edit(render(match)).catch((err) => logger.warn('[BoardGames] Could not edit a timed-out game', {
        guildId: match.guildId, error: err.message,
    }));
}

/** One stats row per human player; games against the bot go in the bot_* columns. Winners of real lines get rewards. */
async function recordResult(match) {
    const { winner, reason } = match.outcome;
    if (match.solo) {
        // Fewest turns to clear the board, per board size (column name from a fixed set, never from input).
        const best = match.board.size === 'large' ? 'solo_best_large' : 'solo_best_small';
        await db.execute(
            `INSERT INTO board_game_stats (guild_id, user_id, game, solo_games, ${best}, last_played_at) VALUES (?, ?, ?, 1, ?, NOW())
             ON DUPLICATE KEY UPDATE solo_games = solo_games + 1, ${best} = LEAST(COALESCE(${best}, VALUES(${best})), VALUES(${best})),
                 last_played_at = NOW()`,
            [match.guildId, match.players[0].id, match.game, match.turns],
        );
        logger.info('[BoardGames] Solo game finished', { guildId: match.guildId, game: match.game, size: match.board.size, turns: match.turns });
        return;
    }
    for (let i = 0; i < match.players.length; i++) {
        const p = match.players[i];
        if (p.bot) continue;
        const result = winner == null ? 'draws' : winner === i ? 'wins' : 'losses';
        const col = (match.vsBot ? 'bot_' : '') + result;
        if (!STAT_COLUMNS.has(col)) continue;
        await db.execute(
            `INSERT INTO board_game_stats (guild_id, user_id, game, ${col}, last_played_at) VALUES (?, ?, ?, 1, NOW())
             ON DUPLICATE KEY UPDATE ${col} = ${col} + 1, last_played_at = NOW()`,
            [match.guildId, p.id, match.game],
        );
    }
    logger.info('[BoardGames] Game finished', {
        guildId: match.guildId, game: match.game, vsBot: match.vsBot, level: match.vsBot ? match.level : undefined,
        reason, moves: match.moves,
    });

    // Rewards only for beating a member outright (a line, or more Memory pairs): games against the bot, give-ups and
    // timeouts pay nothing, so nobody farms coins with a second account that resigns.
    if (match.vsBot || winner == null || !['line', 'pairs', 'books'].includes(reason)) return;
    const winnerId = match.players[winner].id;
    const { coins_per_win: coins, xp_per_win: xp } = match.settings;
    const what = `${GAMES[match.game].title} win`;
    if (coins > 0) {
        await payCoins(match.guildId, winnerId, coins, what)
            .catch((err) => logger.error('[BoardGames] Coin reward failed', { guildId: match.guildId, userId: winnerId, error: err.message }));
    }
    if (xp > 0) {
        await giveXP(match.guildId, winnerId, xp, 'board game win')
            .catch((err) => logger.error('[BoardGames] XP reward failed', { guildId: match.guildId, userId: winnerId, error: err.message }));
    }
}

// ─── Rendering ──────────────────────────────────────────────────────────────

const mention = (id) => `<@${id}>`;
const relTime = (ms) => `<t:${Math.floor(ms / 1000)}:R>`;
const customId = (match, action) => `${PREFIX}${match.id}:${action}`;

function statusLine(match) {
    const g = GAMES[match.game];
    if (match.status === 'invite') {
        return `${mention(match.invitedId)}, ${mention(match.challengerId)} challenged you. The challenge runs out ${relTime(match.deadline)}.`;
    }
    if (match.status === 'playing' && match.game === 'memory') {
        const p = match.players[match.turn];
        if (match.showing) return 'No pair. The cards turn back over in a moment.';
        const what = match.first == null ? 'two cards' : 'a second card';
        const who = match.solo ? `${mention(p.id)}, flip` : `${g.pieces[match.turn]} ${mention(p.id)} to flip`;
        return `${who} ${what}${p.bot ? '' : `, time runs out ${relTime(match.deadline)}`}.`;
    }
    if (match.status === 'playing' && match.game === 'gofish') {
        const p = match.players[match.turn];
        return `${g.pieces[match.turn]} ${mention(p.id)} to ask${p.bot ? '' : `, time runs out ${relTime(match.deadline)}`}. Press My hand to see your cards.`;
    }
    if (match.status === 'playing') {
        const p = match.players[match.turn];
        const last = match.game === 'fourinarow' && match.last != null ? `Last move: column ${match.last + 1}. ` : '';
        return `${last}${g.pieces[match.turn]} ${mention(p.id)} to move${p.bot ? '' : `, time runs out ${relTime(match.deadline)}`}.`;
    }
    const o = match.outcome;
    const winner = o.winner != null ? `${g.pieces[o.winner]} ${mention(match.players[o.winner].id)} wins` : '';
    switch (o.reason) {
        case 'line': return `🏆 ${winner}!`;
        case 'books': return `🏆 ${winner} with ${plural(match.board.books[o.winner].length, 'book', 'books')}!`;
        case 'pairs': return `🏆 ${winner} with ${plural(match.scores[o.winner], 'pair', 'pairs')}!`;
        case 'cleared': return `🎉 All ${MEM.SIZES[match.board.size].pairs} pairs found in ${plural(match.turns, 'turn', 'turns')}.`;
        case 'idle': return `⏰ The game stopped: no flip in time (${plural(match.turns, 'turn', 'turns')} played).`;
        case 'draw': return match.game === 'memory' ? `🤝 A draw: ${plural(match.scores[0], 'pair', 'pairs')} each.` : '🤝 A draw.';
        case 'quit': return match.solo
            ? `${mention(match.players[0].id)} stopped after ${plural(match.turns, 'turn', 'turns')}.`
            : `🏳️ ${mention(match.players[o.by].id)} gave up. ${winner}.`;
        case 'timeout': return `⏰ ${mention(match.players[o.by].id)} ran out of time. ${winner}.`;
        case 'declined': return `${mention(match.invitedId)} declined the challenge.`;
        case 'cancelled': return `${mention(match.challengerId)} called off the challenge.`;
        case 'expired': return `The challenge ran out before ${mention(match.invitedId)} answered.`;
        default: return 'Game over.';
    }
}

function fourInARowText(match) {
    const g = GAMES.fourinarow;
    const won = new Set((match.outcome?.cells || []).map(([r, c]) => `${r},${c}`));
    const rows = match.board.map((row, r) => row.map((cell, c) => {
        if (!cell) return g.empty;
        return won.has(`${r},${c}`) ? g.winPieces[cell - 1] : g.pieces[cell - 1];
    }).join(''));
    return [KEYCAPS.join(''), ...rows].join('\n');
}

function boardShown(match) {
    return match.status === 'playing' || (match.status === 'over' && match.outcome?.played);
}

function buildEmbed(match) {
    const g = GAMES[match.game];
    const [a, b] = match.players;
    const level = match.vsBot ? ` (${LEVEL_LABELS[match.level]})` : '';
    const parts = [];
    if (match.solo) {
        parts.push(`${mention(a.id)} · ${plural(match.turns, 'turn', 'turns')} · ${match.scores[0]} of ${MEM.SIZES[match.board.size].pairs} pairs`);
    } else if (match.game === 'gofish' && match.status !== 'invite') {
        const side = (i) => `${g.pieces[i]} ${mention(match.players[i].id)} 📚 **${match.board.books[i].length}** · ${plural(match.board.hands[i].length, 'card', 'cards')}`;
        parts.push(`${side(0)}  vs  ${side(1)}${level}`);
    } else if (match.game === 'memory' && match.status !== 'invite') {
        parts.push(`${g.pieces[0]} ${mention(a.id)} **${match.scores[0]}**  vs  ${g.pieces[1]} ${mention(b.id)} **${match.scores[1]}**${level}`);
    } else {
        parts.push(`${g.pieces[0]} ${mention(a.id)}  vs  ${g.pieces[1]} ${mention(b.id)}${level}`);
    }
    if (match.game === 'fourinarow' && boardShown(match)) parts.push('', fourInARowText(match));
    if (match.game === 'gofish' && boardShown(match)) {
        parts.push('', `🂠 Deck: ${plural(match.board.deck.length, 'card', 'cards')}`);
        if (match.log.length) parts.push(...match.log.map((l) => `> ${l}`));
        if (match.status === 'over') {
            for (let i = 0; i < 2; i++) parts.push(`${g.pieces[i]} books: ${match.board.books[i].map(rankName).join(', ') || 'none'}`);
        }
    }
    parts.push('', statusLine(match));
    return new EmbedBuilder()
        .setColor(themeColor(match.guildId))
        .setTitle(`${g.icon} ${g.title}`)
        .setDescription(parts.join('\n'))
        .setFooter({ text: g.rules });
}

function ticTacToeRows(match, locked) {
    const g = GAMES.tictactoe;
    const won = new Set(match.outcome?.cells || []);
    const rows = [];
    for (let r = 0; r < 3; r++) {
        const row = new ActionRowBuilder();
        for (let c = 0; c < 3; c++) {
            const i = r * 3 + c;
            const cell = match.board[i];
            const b = new ButtonBuilder()
                .setCustomId(customId(match, `m${i}`))
                .setStyle(won.has(i) ? ButtonStyle.Success : ButtonStyle.Secondary)
                .setDisabled(locked || cell !== 0);
            if (cell) b.setEmoji(g.pieces[cell - 1]);
            else b.setLabel('\u200b');
            row.addComponents(b);
        }
        rows.push(row);
    }
    return rows;
}

/** The Memory cards as buttons. Face down: blank; face up this turn: the symbol in blue; found: green. */
function memoryRows(match, locked) {
    const b = match.board;
    const { rows: nRows, cols } = MEM.SIZES[b.size];
    const up = new Set([match.first, ...(match.shown || [])].filter((x) => x != null));
    const over = match.status === 'over';
    const rows = [];
    for (let r = 0; r < nRows; r++) {
        const row = new ActionRowBuilder();
        for (let c = 0; c < cols; c++) {
            const i = r * cols + c;
            const faceUp = b.matched[i] || up.has(i) || over;
            const btn = new ButtonBuilder()
                .setCustomId(customId(match, `m${i}`))
                .setStyle(b.matched[i] ? ButtonStyle.Success : up.has(i) ? ButtonStyle.Primary : ButtonStyle.Secondary)
                .setDisabled(locked || faceUp || match.showing);
            if (faceUp) btn.setEmoji(MEM.symbolOf(b, i));
            else btn.setLabel('\u200b');
            row.addComponents(btn);
        }
        rows.push(row);
    }
    return rows;
}

function buildComponents(match) {
    const quit = new ButtonBuilder().setCustomId(customId(match, 'quit')).setLabel(match.solo ? 'Stop' : 'Give up').setStyle(ButtonStyle.Danger);
    if (match.status === 'invite') {
        return [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(customId(match, 'yes')).setLabel('Accept').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(customId(match, 'no')).setLabel('Decline').setStyle(ButtonStyle.Danger),
        )];
    }
    if (match.status === 'over') {
        const played = match.outcome?.played;
        const rows = match.game === 'tictactoe' && played ? ticTacToeRows(match, true)
            : match.game === 'memory' && played ? memoryRows(match, true) : [];
        if (match.rematchOpen) {
            rows.push(new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(customId(match, 'again')).setLabel(match.solo ? 'Play again' : 'Rematch').setStyle(ButtonStyle.Primary),
            ));
        }
        return rows;
    }
    if (match.game === 'memory') return [...memoryRows(match, false), new ActionRowBuilder().addComponents(quit)];
    if (match.game === 'gofish') {
        return [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(customId(match, 'hand')).setLabel('My hand').setEmoji('🃏').setStyle(ButtonStyle.Primary),
            quit,
        )];
    }
    if (match.game === 'fourinarow') {
        const cols = Array.from({ length: FIAR.COLS }, (_, c) => new ButtonBuilder()
            .setCustomId(customId(match, `m${c}`))
            .setLabel(String(c + 1))
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(!FIAR.canDrop(match.board, c)));
        return [
            new ActionRowBuilder().addComponents(...cols.slice(0, 4)),
            new ActionRowBuilder().addComponents(...cols.slice(4), quit),
        ];
    }
    return [...ticTacToeRows(match, false), new ActionRowBuilder().addComponents(quit)];
}

/** The message for a match in its current state: { embeds, components, allowedMentions }. */
export function render(match) {
    return {
        content: match.status === 'invite' ? mention(match.invitedId) : null,
        embeds: [buildEmbed(match)],
        components: buildComponents(match),
        // Only a challenge pings, and only the member challenged.
        allowedMentions: match.status === 'invite' ? { users: [match.invitedId] } : { parse: [] },
    };
}

// ─── Commands ───────────────────────────────────────────────────────────────

function ephemeral(interaction, content) {
    const payload = { content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };
    return (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload))
        .catch((err) => logger.warn('[BoardGames] Could not reply', { error: err.message }));
}

function messageLink(match) {
    const m = match.message;
    return m?.id ? ` (https://discord.com/channels/${match.guildId}/${match.channelId}/${m.id})` : '';
}

/** The opponent problem for a new match, as a reply for the member, or null if it may start. */
function refusal({ guildId, userId, opponent, vsBot, settings, gameTitle, solo = false }) {
    if (solo) {
        if (opponent) return 'Solo is a game on your own. Leave out the opponent, or turn solo off to challenge them.';
        const mine = activeMatchOf(guildId, userId);
        if (mine) return `You are already in a game${messageLink(mine)}. Finish it or give up first.`;
        return matches.size >= MAX_MATCHES ? 'Too many games are running right now. Try again in a few minutes.' : null;
    }
    if (opponent && !vsBot && opponent.bot) return 'Other bots cannot play. Leave out the opponent to play me.';
    if (opponent && opponent.id === userId) return 'You cannot play yourself. Name another member, or leave out the opponent to play me.';
    if (vsBot && !settings.allow_bot_games) return `Games of ${gameTitle} against the bot are turned off in this server. Challenge a member instead.`;
    const mine = activeMatchOf(guildId, userId);
    if (mine) return `You are already in a game${messageLink(mine)}. Finish it or give up first.`;
    if (!vsBot && activeMatchOf(guildId, opponent.id)) return `${mention(opponent.id)} is already in a game. Try again when it ends.`;
    if (matches.size >= MAX_MATCHES) return 'Too many games are running right now. Try again in a few minutes.';
    return null;
}

/** /arcade <game> play [opponent] [difficulty] */
export async function handlePlay(interaction, game) {
    const g = GAMES[game];
    if (!g) return ephemeral(interaction, 'Unknown game.');
    if (!interaction.guild) return ephemeral(interaction, `${g.title} is played in a server.`);
    const guildId = interaction.guild.id;
    const settings = await settingsFor(guildId);
    const opponent = interaction.options.getUser('opponent');
    const solo = game === 'memory' && interaction.options.getBoolean('solo') === true;
    const vsBot = !solo && (!opponent || opponent.id === interaction.client.user.id);

    const problem = refusal({ guildId, userId: interaction.user.id, opponent, vsBot, settings, gameTitle: g.title, solo });
    if (problem) return ephemeral(interaction, problem);

    const match = createMatch({
        game, guildId, channelId: interaction.channelId,
        challengerId: interaction.user.id,
        otherId: solo ? null : vsBot ? interaction.client.user.id : opponent.id,
        vsBot,
        solo,
        size: game === 'memory' ? interaction.options.getString('size') || 'small' : undefined,
        level: interaction.options.getString('difficulty') || 'normal',
        settings,
        starter: vsBot || solo ? 0 : 'random',
    });
    arm(match);
    try {
        await interaction.reply(render(match));
        match.message = await interaction.fetchReply().catch(() => null);
    } catch (err) {
        clearTimeout(match.timer);
        freeSeats(match);
        matches.delete(match.id);
        logger.error('[BoardGames] Could not post a new game', { guildId, game, error: err.message });
        return;
    }
    logger.info('[BoardGames] Game started', { guildId, game, vsBot, solo, level: vsBot ? match.level : undefined });
}

/** A rematch: the member who pressed challenges the other player again; whoever went first goes second. */
async function rematch(interaction, old) {
    const userId = interaction.user.id;
    const other = old.solo ? null : old.players.find((p) => p.id !== userId);
    const settings = await settingsFor(old.guildId);
    const opponent = !other || other.bot ? null : { id: other.id, bot: false };
    const problem = refusal({
        guildId: old.guildId, userId, opponent, vsBot: old.vsBot, settings, gameTitle: GAMES[old.game].title, solo: old.solo,
    });
    if (problem) return ephemeral(interaction, problem);

    clearTimeout(old.timer);
    old.rematchOpen = false;
    matches.delete(old.id);

    const match = createMatch({
        game: old.game, guildId: old.guildId, channelId: old.channelId,
        challengerId: userId, otherId: other?.id ?? null, vsBot: old.vsBot, level: old.level, settings,
        solo: old.solo, size: old.game === 'memory' ? old.board.size : undefined,
        starter: old.solo ? 0 : old.players[0].id === userId ? 1 : 0,
    });
    advanceBot(match);
    if (match.status !== 'over') arm(match);
    try {
        await interaction.update(render(old));
        match.message = await interaction.followUp(render(match));
        if (match.game === 'memory' && match.players[match.turn]?.bot) {
            const edit = (payload) => match.message.edit(payload).catch((err) => logger.warn('[BoardGames] Memory edit failed', { error: err.message }));
            await runMemoryBot(match, edit);
            if (match.status === 'playing') arm(match);
            await edit(render(match));
        }
    } catch (err) {
        clearTimeout(match.timer);
        freeSeats(match);
        matches.delete(match.id);
        logger.error('[BoardGames] Could not post a rematch', { guildId: old.guildId, error: err.message });
    }
}

/** Every `bgm:` button. */
export async function handleButton(interaction) {
    const [, id, action = ''] = String(interaction.customId).split(':');
    const match = matches.get(id);
    if (!match) {
        // Ended, timed out or the bot restarted (matches are not kept across restarts): take the buttons off.
        await interaction.update({ components: [] }).catch(() => {});
        return ephemeral(interaction, 'This game is no longer running. Start a new one with /arcade fourinarow, tictactoe, memory or gofish play.');
    }
    const g = GAMES[match.game];
    const userId = interaction.user.id;
    const seat = match.players.findIndex((p) => !p.bot && p.id === userId);

    if (action === 'yes' || action === 'no') {
        if (match.status !== 'invite') return ephemeral(interaction, 'That challenge is no longer open.');
        if (action === 'yes') {
            if (userId !== match.invitedId) return ephemeral(interaction, `Only ${mention(match.invitedId)} can accept this challenge.`);
            match.status = 'playing';
            arm(match);
        } else if (userId === match.invitedId) {
            finish(match, { reason: 'declined', winner: null, played: false });
        } else if (userId === match.challengerId) {
            finish(match, { reason: 'cancelled', winner: null, played: false });
        } else {
            return ephemeral(interaction, 'This challenge is not yours to answer.');
        }
        return interaction.update(render(match));
    }

    if (action === 'again') {
        if (match.status !== 'over' || !match.rematchOpen) return ephemeral(interaction, 'The rematch is no longer open.');
        if (seat < 0) return ephemeral(interaction, 'Only the two players can start a rematch.');
        return rematch(interaction, match);
    }

    if (match.status !== 'playing') return ephemeral(interaction, 'This game is over.');
    if (seat < 0) return ephemeral(interaction, `This is not your game. Start your own with /arcade ${match.game} play.`);

    if (match.game === 'gofish' && (action === 'hand' || action === 'view' || action === 'ask')) {
        return goFishAction(interaction, match, seat, action);
    }

    if (action === 'quit') {
        if (match.solo) {
            finish(match, { reason: 'quit', by: 0, winner: null, played: false });
        } else {
            finish(match, { reason: 'quit', by: seat, winner: 1 - seat, played: true });
        }
        return interaction.update(render(match));
    }

    if (!/^m\d{1,2}$/.test(action)) return ephemeral(interaction, 'That button is not part of this game.');
    if (seat !== match.turn) return ephemeral(interaction, `It is ${mention(match.players[match.turn].id)}'s turn.`);
    if (match.game === 'memory') return memoryButton(interaction, match, Number(action.slice(1)));
    if (!applyMove(match, Number(action.slice(1)))) {
        return ephemeral(interaction, match.game === 'fourinarow' ? 'That column is full.' : 'That square is taken.');
    }
    advanceBot(match);
    if (match.status === 'playing') arm(match);
    return interaction.update(render(match)).catch((err) => logger.warn('[BoardGames] Could not update a game', {
        guildId: match.guildId, game: g.key, error: err.message,
    }));
}

/** Go Fish: open or refresh your private hand, or ask from it. */
async function goFishAction(interaction, match, seat, action) {
    if (action === 'hand') {
        return interaction.reply({ ...handView(match, seat), flags: MessageFlags.Ephemeral });
    }
    if (action === 'view') return interaction.update(handView(match, seat));
    if (seat !== match.turn) return ephemeral(interaction, `It is ${mention(match.players[match.turn].id)}'s turn.`);
    const rank = interaction.values?.[0];
    if (!goFishAsk(match, rank).ok) return ephemeral(interaction, 'You can only ask for a rank you hold.');
    advanceBot(match);
    if (match.status === 'playing') arm(match);
    await interaction.update(handView(match, seat)).catch((err) => logger.warn('[BoardGames] Could not update a hand', {
        guildId: match.guildId, error: err.message,
    }));
    await match.message?.edit(render(match)).catch((err) => logger.warn('[BoardGames] Could not update a Go Fish table', {
        guildId: match.guildId, error: err.message,
    }));
}

async function memoryButton(interaction, match, i) {
    if (match.showing) return ephemeral(interaction, 'Wait for the cards to turn back over.');
    const result = memoryFlip(match, i);
    if (result === 'invalid') return ephemeral(interaction, 'That card is already face up.');
    if (result !== 'miss') {
        if (match.status === 'playing') arm(match);
        return interaction.update(render(match)).catch((err) => logger.warn('[BoardGames] Could not update a game', {
            guildId: match.guildId, game: 'memory', error: err.message,
        }));
    }
    clearTimeout(match.timer);
    const edit = (payload) => interaction.editReply(payload)
        .catch(() => match.message?.edit(payload))
        .catch((err) => logger.warn('[BoardGames] Memory edit failed', { guildId: match.guildId, error: err.message }));
    await interaction.update(render(match)).catch((err) => logger.warn('[BoardGames] Could not update a game', {
        guildId: match.guildId, game: 'memory', error: err.message,
    }));
    await sleep(SHOW_MS);
    if (match.status !== 'playing') return;
    memoryHide(match);
    await edit(render(match));
    await runMemoryBot(match, edit);
    if (match.status === 'playing') {
        arm(match);
        await edit(render(match));
    }
}

// ─── Stats ──────────────────────────────────────────────────────────────────

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const record = (w, l, d) => `${plural(w, 'win', 'wins')}, ${plural(l, 'loss', 'losses')}, ${plural(d, 'draw', 'draws')}`;

/** /arcade <game> stats [user] */
export async function handleStats(interaction, game) {
    const g = GAMES[game];
    if (!interaction.guild) return ephemeral(interaction, `${g.title} stats are kept per server.`);
    const user = interaction.options.getUser('user') || interaction.user;
    let row;
    try {
        [[row]] = await db.execute(
            `SELECT wins, losses, draws, bot_wins, bot_losses, bot_draws, solo_games, solo_best_small, solo_best_large
             FROM board_game_stats WHERE guild_id = ? AND user_id = ? AND game = ?`,
            [interaction.guild.id, user.id, game],
        );
    } catch (err) {
        logger.error('[BoardGames] Stats query failed', { guildId: interaction.guild.id, error: err.message });
        return ephemeral(interaction, 'Could not load the stats. Try again in a minute.');
    }
    const embed = new EmbedBuilder().setColor(themeColor(interaction.guild.id)).setTitle(`${g.icon} ${g.title} record`);
    if (!row) {
        embed.setDescription(`${mention(user.id)} has not played ${g.title} in this server yet.`);
    } else {
        const n = (v) => Number(v) || 0;
        embed.setDescription(mention(user.id)).addFields(
            { name: 'Against members', value: record(n(row.wins), n(row.losses), n(row.draws)) },
            { name: 'Against the bot', value: record(n(row.bot_wins), n(row.bot_losses), n(row.bot_draws)) },
        );
        if (game === 'memory') {
            const best = (v, size) => (v == null ? `${MEM.SIZES[size].label}: not cleared yet` : `${MEM.SIZES[size].label}: ${plural(Number(v), 'turn', 'turns')}`);
            embed.addFields({
                name: 'Solo',
                value: `${plural(n(row.solo_games), 'board', 'boards')} cleared\nBest ${best(row.solo_best_small, 'small')}\nBest ${best(row.solo_best_large, 'large')}`,
            });
        }
    }
    return interaction.reply({ embeds: [embed], allowedMentions: { parse: [] } });
}

/** /arcade <game> leaderboard: most wins against members (games against the bot do not count). */
export async function handleLeaderboard(interaction, game) {
    const g = GAMES[game];
    if (!interaction.guild) return ephemeral(interaction, `${g.title} leaderboards are kept per server.`);
    let rows;
    try {
        [rows] = await db.execute(
            `SELECT user_id, wins, losses, draws FROM board_game_stats
             WHERE guild_id = ? AND game = ? AND wins > 0
             ORDER BY wins DESC, losses ASC, last_played_at ASC LIMIT 10`,
            [interaction.guild.id, game],
        );
    } catch (err) {
        logger.error('[BoardGames] Leaderboard query failed', { guildId: interaction.guild.id, error: err.message });
        return ephemeral(interaction, 'Could not load the leaderboard. Try again in a minute.');
    }
    const embed = new EmbedBuilder().setColor(themeColor(interaction.guild.id)).setTitle(`${g.icon} ${g.title} leaderboard`)
        .setFooter({ text: 'Wins against members. Games against the bot are in /arcade ' + game + ' stats.' });
    embed.setDescription(rows.length
        ? rows.map((r, i) => `**${i + 1}.** ${mention(r.user_id)}: ${record(Number(r.wins) || 0, Number(r.losses) || 0, Number(r.draws) || 0)}`).join('\n')
        : `Nobody has won a game of ${g.title} against another member here yet.`);
    if (game === 'memory') {
        try {
            const [solo] = await db.execute(
                `SELECT user_id, solo_best_small FROM board_game_stats
                 WHERE guild_id = ? AND game = 'memory' AND solo_best_small IS NOT NULL
                 ORDER BY solo_best_small ASC, last_played_at ASC LIMIT 5`,
                [interaction.guild.id],
            );
            if (solo.length) {
                embed.addFields({
                    name: `Fewest turns, solo ${MEM.SIZES.small.label}`,
                    value: solo.map((r, i) => `**${i + 1}.** ${mention(r.user_id)}: ${plural(Number(r.solo_best_small), 'turn', 'turns')}`).join('\n'),
                });
            }
        } catch (err) {
            logger.warn('[BoardGames] Solo leaderboard query failed', { guildId: interaction.guild.id, error: err.message });
        }
    }
    return interaction.reply({ embeds: [embed], allowedMentions: { parse: [] } });
}
