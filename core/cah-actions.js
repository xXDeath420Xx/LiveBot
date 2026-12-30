/**
 * Every CAH action that reads or changes a game (the /cah command's start, join, leave, end, deck pick and config
 * change, and the Discord buttons, select menu and modals: join, leave, start, view hand, status, judge, submit), and
 * the relay that runs them in the process that holds the games.
 *
 * Why the relay: a game lives in the memory of ONE process (core/cah-manager.js activeGames). The bot process owns
 * them all: games made on the website live there (cf-edge sends /cah and socket.io there, services/edge/edge.js
 * BOT_ONLY), it rehydrates them after a restart, and it runs the cleanup (index.js). A server served by a custom bot
 * gets its commands and clicks in that bot's cf-bots worker. Clicks used to be answered from the worker's memory
 * ("Game no longer exists" while the website showed the game), and `/cah start` used to make the game in the worker,
 * so the website said "Game not found" and a bot-process restart loaded a second copy (H-842). A worker now asks the
 * bot process over the bot bridge (rpc 'cah.action', core/bot-bridge/server.js) and only renders the answer, so every
 * game is in the bot process, made and played exactly like the main bot's. The results are plain JSON for that reason.
 *
 * Messages in the channel still come from the server's own bot: the command's reply and the button answers are sent
 * by the worker (the custom bot), and the bot process posts and edits the game messages through its REST client for
 * that same bot (botManager.getClient(botId), the way a website-made game posts to a custom bot's server).
 *
 * Tested in tests/cah-actions.test.js.
 */
import {
    getGame, getGameByChannel, rehydrateOneGame, activeGameIdForChannel, createGame,
    findBlockedDecks, findNsfwDecks, updateGuildConfig, STATES, managerEvents,
} from './cah-manager.js';
import { attachDiscordAdapter, getAdapterState } from './cah-discord-adapter.js';
import { isWorkerProcess } from '../utils/process-role.js';
import logger from '../utils/logger.js';

export const CAH_ACTIONS = Object.freeze([
    'create', 'set_message', 'join', 'leave', 'start', 'end', 'decks', 'config',
    'hand', 'status', 'judge', 'submit',
]);

/** The bot process owns CAH games (and rehydrates them from the DB); custom-bot workers only relay. */
export const ownsCahGames = (env = process.env) => !isWorkerProcess(env);

const SNOWFLAKE = /^\d{17,20}$/;
const MAX_DECK_PICK = 200;

/**
 * The Discord client the bot process posts a game's messages with: the bot that got the command (its REST client
 * here when its gateway session is in a worker), else whichever bot serves the server.
 */
export function discordClientFor({ guildId, botId, isDefaultBot } = {}, botManager = globalThis.botManager) {
    if (!botManager) return null;
    const own = isDefaultBot ? botManager.getDefaultClient?.() : (botId ? botManager.getClient?.(botId) : null);
    if (own) return own;
    return guildId ? (botManager.getClientForGuild?.(guildId) || null) : null;
}

export const DEFAULT_DEPS = Object.freeze({
    getGame, getGameByChannel, rehydrateOneGame, activeGameIdForChannel, createGame,
    findBlockedDecks, findNsfwDecks, updateGuildConfig, attachDiscordAdapter, discordClientFor, getAdapterState,
});

/**
 * A game reloaded after a bot-process restart gets its Discord adapter back, posting as the bot that posted its
 * messages (saved with the game) and editing the saved lobby message (H-852). The client is looked up when a message
 * goes out, because a custom bot may connect after the games are reloaded. Games with no Discord channel are skipped.
 */
export function reattachDiscord(game, deps = DEFAULT_DEPS) {
    if (!game?.channelId || !game.guildId) return false;
    if (deps.getAdapterState?.(game.id)) return false;      // already attached
    const bot = game._discordBot || {};
    const resolve = () => deps.discordClientFor({ guildId: game.guildId, botId: bot.botId, isDefaultBot: bot.isDefaultBot });
    deps.attachDiscordAdapter(game, resolve);
    logger.info(`[cah ${game.id}] reloaded: Discord messages re-attached (bot ${bot.isDefaultBot ? 'default' : (bot.botId || 'of the server')}, message ${game._mainMessageId || 'none saved'})`);
    return true;
}

let reattachInstalled = false;
/** Bot process boot (index.js): re-attach Discord to every game rehydrated from now on (boot and on demand). Once. */
export function installDiscordReattach(events = managerEvents, deps = DEFAULT_DEPS) {
    if (reattachInstalled) return false;
    reattachInstalled = true;
    events.on('gameRehydrated', (game) => {
        try { reattachDiscord(game, deps); }
        catch (err) { logger.warn(`[cah ${game?.id}] Discord re-attach failed: ${err.message}`); }
    });
    return true;
}

/** Deck ids typed by a host: positive whole numbers, no repeats, at most 200. Pure. */
export function cleanDeckIds(raw) {
    const list = Array.isArray(raw) ? raw : String(raw ?? '').split(',');
    return [...new Set(list.map(s => parseInt(String(s).trim(), 10)).filter(n => Number.isInteger(n) && n > 0))].slice(0, MAX_DECK_PICK);
}

/** The game an action is about: by id (the buttons), or the live game in a channel (the /cah command). */
async function findGame({ gameId, channelId } = {}, rehydrate, deps) {
    if (typeof gameId === 'string' && gameId) {
        const game = deps.getGame(gameId);
        if (game || !rehydrate) return game || null;
        try { return (await deps.rehydrateOneGame(gameId)) || null; }
        catch (err) { logger.warn(`[cah-actions] rehydrate ${gameId} failed: ${err.message}`); return null; }
    }
    if (typeof channelId === 'string' && channelId) {
        const game = deps.getGameByChannel?.(channelId);
        if (game || !rehydrate || !deps.activeGameIdForChannel) return game || null;
        try {
            const id = await deps.activeGameIdForChannel(channelId);
            return id ? (await deps.rehydrateOneGame(id)) || null : null;
        } catch (err) { logger.warn(`[cah-actions] rehydrate for channel ${channelId} failed: ${err.message}`); return null; }
    }
    return null;
}

/** What the lobby embed shows, as plain JSON. */
function lobbySettings(s) {
    return {
        pointsToWin: s.pointsToWin, maxRounds: s.maxRounds, czarRotation: s.czarRotation,
        timeoutEnabled: s.timeoutEnabled, timeoutSeconds: s.timeoutSeconds, timeoutPolicy: s.timeoutPolicy,
        blankCardCount: s.blankCardCount, visibility: s.visibility, nsfw: s.nsfw, randoCount: s.randoCount,
        deckIds: Array.isArray(s.deckIds) ? s.deckIds.slice(0, 20) : [],
    };
}

/** Open a lobby here (the owner process): make the game, seat the host, post its messages as the server's bot. */
async function createHere(params, deps, client) {
    const { guildId = null, channelId, userId, displayName, settings, botId = null, isDefaultBot = false } = params;
    if (typeof channelId !== 'string' || !SNOWFLAKE.test(channelId) || typeof userId !== 'string' || !userId) return { ok: false, reason: 'insert_failed' };
    const r = await deps.createGame({ guildId, channelId, hostUserId: userId, settings: settings || {} });
    if (!r?.ok) {
        return {
            ok: false, reason: r?.reason || 'insert_failed',
            nsfwDeckNames: r?.nsfwDeckNames, deckNames: r?.deckNames, maxBlankCards: r?.maxBlankCards,
        };
    }
    const game = r.game;
    // Saved with the game (by the addPlayer just below) so a restart posts as this same bot (H-852)
    game.setDiscordBot({ botId: isDefaultBot ? null : botId, isDefaultBot });
    game.addPlayer({ userId, platform: 'discord', displayName });
    const discord = client || deps.discordClientFor({ guildId, botId, isDefaultBot });
    if (discord) deps.attachDiscordAdapter(game, discord);
    else logger.warn(`[cah ${game.id}] created for #${channelId} but no Discord client for guild ${guildId} (bot ${botId || 'default'}): no channel messages`);
    logger.info(`[cah] lobby opened in #${channelId} (game ${game.id}, bot ${isDefaultBot ? 'default' : (botId || '?')})`);
    return { ok: true, gameId: game.id, settings: lobbySettings(game.settings) };
}

/**
 * Run one action against a game held in THIS process.
 * @param {string} action  one of CAH_ACTIONS
 * @param {object} params  { gameId | channelId, userId, displayName?, password?, isAdmin? (in guildId), submissionId?, picks?,
 *                           deckIds?, messageId?, patch?, guildId?, settings?, botId?, isDefaultBot? }
 * @param {{ rehydrate?: boolean, deps?: object, client?: object }} opts  rehydrate: load the game from the DB when it
 *   is not in memory (owner process only); client: the Discord client to post with when the command ran here
 */
export async function runCahAction(action, params = {}, { rehydrate = false, deps = {}, client = null } = {}) {
    deps = { ...DEFAULT_DEPS, ...deps };
    params = params && typeof params === 'object' ? params : {};
    const { userId } = params;
    if (!CAH_ACTIONS.includes(action)) return { ok: false, reason: 'no_such_game' };

    if (action === 'create') return createHere(params, deps, client);
    if (action === 'config') {
        if (!params.isAdmin) return { ok: false, reason: 'not_host' };
        if (typeof params.guildId !== 'string' || !SNOWFLAKE.test(params.guildId)) return { ok: false, reason: 'no_valid_fields' };
        const r = await deps.updateGuildConfig(params.guildId, params.patch && typeof params.patch === 'object' ? params.patch : {});
        return { ok: r?.ok !== false, reason: r?.reason };
    }

    const game = await findGame(params, rehydrate, deps);
    if (!game) return { ok: false, reason: 'no_such_game' };
    const runsIt = game.hostUserId === userId || (!!params.isAdmin && params.guildId === game.guildId);

    switch (action) {
        case 'set_message': {
            // The lobby message is the command's reply, sent by the worker: the adapter edits it from here on.
            if (userId !== game.hostUserId) return { ok: false, reason: 'not_host' };
            const messageId = String(params.messageId ?? '');
            if (!SNOWFLAKE.test(messageId)) return { ok: false, reason: 'not_found' };
            game.setMainMessage(messageId);        // saved with the game: a restart keeps editing it (H-852)
            return { ok: true };
        }
        case 'join': {
            if (game.state !== STATES.LOBBY) return { ok: false, reason: 'game_in_progress' };
            if (game.players.has(userId)) return { ok: false, reason: 'already_joined' };
            const password = typeof params.password === 'string' ? params.password : null;
            // No password yet: the caller shows the password modal (cah_pwjoin) and comes back with one.
            if (game.passwordHash && userId !== game.hostUserId && password === null) return { ok: false, needsPassword: true, gameId: game.id };
            const r = game.addPlayer({ userId, platform: 'discord', displayName: params.displayName, password });
            return { ok: r.ok, reason: r.reason, playerCount: game.players.size, gameId: game.id };
        }
        case 'leave': {
            const r = await game.removePlayer(userId);
            return { ok: r?.ok !== false, reason: r?.reason };
        }
        case 'start': {
            if (!runsIt) return { ok: false, reason: 'not_host' };
            const r = await game.startGame();
            // load_failed carries the raw error in `message`: keep it in the log, not in the reply
            if (r?.reason === 'load_failed') logger.warn(`[cah ${game.id}] start: deck load failed: ${r.message}`);
            return { ok: r?.ok !== false, reason: r?.reason, neededMore: r?.neededMore, current: r?.current, randos: r?.randos };
        }
        case 'end': {
            if (!runsIt) return { ok: false, reason: 'not_host' };
            const r = game.endGame('ended_by_host');
            return { ok: true, cancelled: !!r?.cancelled };
        }
        case 'decks': {
            if (game.hostUserId !== userId) return { ok: false, reason: 'not_host' };
            if (game.state !== STATES.LOBBY) return { ok: false, reason: 'not_in_lobby' };
            const ids = cleanDeckIds(params.deckIds);
            if (!ids.length) return { ok: false, reason: 'no_deck_ids' };
            // Someone else's private deck cannot be picked by id (on the website its owner shares a code instead)
            const blocked = await deps.findBlockedDecks(ids, userId);
            if (blocked.length) return { ok: false, reason: 'deck_not_allowed', deckNames: blocked.map(d => d.name) };
            // The same NSFW gate as opening the lobby: an NSFW pack needs the game's NSFW option on
            if (!game.settings.nsfw) {
                const nsfw = await deps.findNsfwDecks(ids);
                if (nsfw.length) return { ok: false, reason: 'nsfw_deck_requires_opt_in', nsfwDeckNames: nsfw.map(d => d.name) };
            }
            await game.setDecks(ids);              // saved with the game: a restart keeps the pick (H-853)
            return { ok: true, deckIds: ids };
        }
        case 'hand': {
            if (game.state !== STATES.SUBMITTING || !game.currentBlack) return { ok: false, reason: 'not_submitting' };
            if (userId === game.czarUserId) return { ok: false, reason: 'czar_cannot_submit' };
            const player = game.players.get(userId);
            if (!player) return { ok: false, reason: 'not_in_game' };
            if (game.submissions.has(userId)) return { ok: false, reason: 'already_submitted' };
            return {
                ok: true,
                hand: game._handPayload(player),
                blackCard: { text: game.currentBlack.text, pick: game.currentBlack.pick },
            };
        }
        case 'status': {
            const players = game._playerSummaries();
            return {
                ok: true, state: game.state, round: game.round, players: players.length,
                submitted: players.filter(p => p.hasSubmitted).length, expected: game._expectedSubmitters(),
            };
        }
        case 'judge': {
            const submissionId = Number(params.submissionId);
            if (!Number.isInteger(submissionId)) return { ok: false, reason: 'bad_submission' };
            if (userId !== game.czarUserId) return { ok: false, reason: 'not_czar' };
            try {
                const r = await game.pickWinner(userId, submissionId);
                return { ok: r?.ok !== false, reason: r?.reason };
            } catch (err) {
                logger.error(`[cah-trace ${game.id}] judge pickWinner THREW: ${err.message}\n${err.stack}`);
                return { ok: false, reason: 'round_error' };
            }
        }
        case 'submit': {
            const picks = Array.isArray(params.picks) ? params.picks : [];
            const r = game.submitCards(userId, picks);
            return { ok: r.ok, reason: r.reason };
        }
        default:
            return { ok: false, reason: 'no_such_game' };
    }
}

/**
 * Run an action wherever the games are: here in the bot process (or when this worker still holds an old game it made
 * itself), else in the bot process over the bot bridge. Never throws; an unreachable bot process is
 * { ok: false, reason: 'unreachable' }.
 * @param {{ botManager?: object, owner?: boolean, deps?: object, client?: object }} opts  client: the Discord client
 *   the command came in on, used to post the game's messages when the action runs here
 */
export async function cahAction(action, params, {
    botManager = globalThis.botManager,
    owner = ownsCahGames(),
    deps = {},
    client = null,
} = {}) {
    const d = { ...DEFAULT_DEPS, ...deps };
    const heldHere = action !== 'create' && action !== 'config' && !!(
        (params?.gameId && d.getGame(params.gameId))
        || (!params?.gameId && params?.channelId && d.getGameByChannel?.(params.channelId))
    );
    if (owner || heldHere) return runCahAction(action, params, { rehydrate: owner, deps, client });
    if (typeof botManager?.remoteRpc !== 'function') {
        logger.warn(`[cah-actions] ${action} for game ${params?.gameId || `in #${params?.channelId}`}: not held here and no bot bridge to the bot process`);
        return { ok: false, reason: 'unreachable' };
    }
    try {
        const r = await botManager.remoteRpc('cah.action', [{ action, params }], 'default');
        return r?.result && typeof r.result === 'object' ? r.result : { ok: false, reason: 'unreachable' };
    } catch (err) {
        logger.warn(`[cah-actions] ${action} for game ${params?.gameId || `in #${params?.channelId}`}: bot process not reachable: ${err.message}`);
        return { ok: false, reason: 'unreachable' };
    }
}
