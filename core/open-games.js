/*
 * Games somebody is in the middle of (29 December 2026): Cat Bot's tables, blackjack, trivia, hangman.
 *
 * A game lives in memory and, next to it, in open_games (migration 620), so a restart of the bot takes away neither the game nor the
 * bet on it. A game nobody touches for its time limit is closed once, and the game says what happens then (result, bet back).
 *
 *   const tables = openGames('cat-blackjack', { minutes: 5, timeout: async (game) => { ... } });
 *   const game = await tables.open({ key, guildId, userId, channelId, messageId, state });
 *   await tables.get(key)               the game: from memory, or after a restart from the database; null when it is over
 *   await tables.of(guildId, userId)    the game this member is in, in this server
 *   await tables.save(game)             after game.state changed: stored, and the time limit starts again
 *   if (await tables.close(game)) ...   true for exactly one caller, however many clicks arrive: pay and post the result there
 *
 * `state` must survive JSON (no Set, no Map). Until the migration has run, games live in memory only, as they did before.
 * startOpenGames() (index.js, the bot process and each worker) looks for games whose time is up, for the servers this process holds
 * the session of (core/bot-workers.js).
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { ownedGuildPredicate } from './bot-workers.js';
import { fetchChannelIn } from '../utils/guild-channel.js';

const SWEEP_MS = 20_000;
const kinds = new Map();     // kind -> { minutes, timeout }
const live = new Map();      // `${kind}|${key}` -> game
const id = (kind, key) => `${kind}|${key}`;

let warned = false;
/** One database call for a game. A missing table or a database that is away must never stop somebody's game. */
async function store(sql, params) {
    try {
        const [r] = await pool.execute(sql, params);
        return r;
    } catch (error) {
        if (!warned) logger.warn(`[OpenGames] Running games are kept in memory only for now: ${error.message}`);
        warned = true;
        return null;
    }
}

const COLUMNS = 'kind, game_key, guild_id, user_id, channel_id, message_id, state, UNIX_TIMESTAMP(expires_at) AS expires_unix';
function fromRow(row) {
    const known = live.get(id(row.kind, row.game_key));
    if (known) return known;
    let state;
    try { state = JSON.parse(row.state); } catch { return null; }
    const game = {
        kind: row.kind, key: row.game_key, guildId: row.guild_id, userId: row.user_id, channelId: row.channel_id, messageId: row.message_id,
        state, expiresAt: Number(row.expires_unix) * 1000, stored: Promise.resolve(true),
    };
    live.set(id(game.kind, game.key), game);
    return game;
}

export function openGames(kind, { minutes, timeout }) {
    kinds.set(kind, { minutes, timeout });
    const seconds = Math.round(minutes * 60);

    return {
        async open({ key, guildId, userId, channelId = null, messageId = null, state }) {
            const game = { kind, key: String(key), guildId, userId, channelId, messageId, state, expiresAt: Date.now() + seconds * 1000, stored: null };
            live.set(id(kind, game.key), game);
            game.stored = store(
                `INSERT INTO open_games (kind, game_key, guild_id, user_id, channel_id, message_id, state, expires_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, NOW() + INTERVAL ? SECOND)`,
                [kind, game.key, guildId, userId, channelId, messageId, JSON.stringify(state), seconds]).then((r) => !!r);
            await game.stored;
            return game;
        },

        async get(key) {
            const known = live.get(id(kind, String(key)));
            if (known) return known;
            const rows = await store(`SELECT ${COLUMNS} FROM open_games WHERE kind = ? AND game_key = ?`, [kind, String(key)]);
            return rows?.[0] ? fromRow(rows[0]) : null;
        },

        async of(guildId, userId) {
            for (const g of live.values()) if (g.kind === kind && g.guildId === guildId && g.userId === userId) return g;
            const rows = await store(`SELECT ${COLUMNS} FROM open_games WHERE guild_id = ? AND user_id = ? AND kind = ?`, [guildId, userId, kind]);
            return rows?.[0] ? fromRow(rows[0]) : null;
        },

        /** False when the game has ended meanwhile: then nothing is stored, and the caller has nothing left to show. */
        async save(game) {
            if (live.get(id(kind, game.key)) !== game) return false;
            game.expiresAt = Date.now() + seconds * 1000;
            const state = JSON.stringify(game.state);
            // One write after the other, so an older state can never land on top of a newer one.
            game.stored = game.stored.then(async (inTable) => (inTable
                ? !!await store('UPDATE open_games SET state = ?, channel_id = ?, message_id = ?, expires_at = NOW() + INTERVAL ? SECOND WHERE kind = ? AND game_key = ?',
                    [state, game.channelId, game.messageId, seconds, kind, game.key])
                : false));
            await game.stored;
            return true;
        },

        close: (game) => closeGame(game),
    };
}

/** End a game. Memory decides between two clicks in this process, the deleted row between two processes (a restart that overlaps). */
async function closeGame(game) {
    if (!game || live.get(id(game.kind, game.key)) !== game) return false;
    live.delete(id(game.kind, game.key));
    if (!await game.stored) return true;    // never reached the table: memory is all there is
    const r = await store('DELETE FROM open_games WHERE kind = ? AND game_key = ?', [game.kind, game.key]);
    return r ? r.affectedRows === 1 : true;
}

/** Edit the message a game is shown on, also long after the command that started it. Never throws. */
export async function editGameMessage(game, payload) {
    try {
        const client = global.botManager?.getClientForGuild?.(game.guildId);
        const channel = client && game.channelId ? await fetchChannelIn(client, game.guildId, game.channelId) : null;
        if (!channel?.messages || !game.messageId) return null;
        return await channel.messages.edit(game.messageId, { allowedMentions: { parse: [] }, ...payload });
    } catch (error) {
        logger.debug(`[OpenGames] could not edit the message of a ${game.kind} game: ${error.message}`);
        return null;
    }
}

/** Close every game whose time is up, here and (after a restart) in the table. Returns how many. */
export async function sweepOpenGames({ now = Date.now(), owns = null } = {}) {
    const due = [...live.values()].filter((g) => g.expiresAt <= now);
    const rows = await store(`SELECT ${COLUMNS} FROM open_games WHERE expires_at <= NOW() ORDER BY expires_at LIMIT 100`, []);
    if (rows?.length) {
        const mine = owns || await ownedGuildPredicate({ db: pool }).catch(() => () => false);
        for (const row of rows) {
            if (!kinds.has(row.kind) || !mine(row.guild_id)) continue;
            const game = fromRow(row);
            if (game && game.expiresAt <= now && !due.includes(game)) due.push(game);
        }
    }
    let n = 0;
    for (const game of due) {
        if (!await closeGame(game)) continue;
        n++;
        try { await kinds.get(game.kind)?.timeout?.(game); } catch (error) {
            logger.error(`[OpenGames] Ending a ${game.kind} game failed: ${error.message}`, { guildId: game.guildId, stack: error.stack });
        }
    }
    return n;
}

let timer = null;
export function startOpenGames() {
    if (timer) return;
    let running = false;
    timer = setInterval(async () => {
        if (running) return;
        running = true;
        try { await sweepOpenGames(); } catch (error) { logger.warn(`[OpenGames] sweep failed: ${error.message}`); } finally { running = false; }
    }, SWEEP_MS);
    timer.unref?.();
}

/** Tests: forget what is in memory, as a restart does. */
export function _forget() { live.clear(); warned = false; }

export default { openGames, editGameMessage, sweepOpenGames, startOpenGames };
