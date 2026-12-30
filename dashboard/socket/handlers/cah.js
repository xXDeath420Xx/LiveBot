/**
 * Socket.io handler for CAH dashboard players.
 * Clients join the public game room + their personal user room, then receive
 * the same event stream the Discord adapter consumes. Client → server actions
 * call into core/cah-manager.js directly.
 *
 * Every event goes through on(): the payload is whatever a client sent (null, a string, anything), so it is checked
 * before use, and a throw is logged instead of escaping the listener (socket.io runs listeners without a catch; in the
 * bot process that serves /socket.io an escaped throw is an uncaught exception).
 */
import logger from '../../../utils/logger.js';
import { getGame, rehydrateOneGame } from '../../../core/cah-manager.js';
import { cahErrorText } from '../../../core/cah-text.js';

/** cah:error with the player text next to the code (core/cah-text.js). */
function emitError(socket, reason, extra = {}) {
    socket.emit('cah:error', { reason, ...extra, message: cahErrorText(reason, extra, { web: true }) });
}

function webUserId(socket) {
    // Dashboard auth populates socket.user with the Discord OAuth user — same
    // id space as in-Discord players, so cross-platform play "just works"
    // without name mangling.
    return socket.user?.id || null;
}

const GAME_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The payload's fields, checked. Anything malformed comes back null / undefined. Exported for tests. */
export function cleanPayload(payload) {
    const p = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
    const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);
    const int = (v) => (Number.isInteger(v) ? v : (typeof v === 'string' && /^-?\d{1,9}$/.test(v) ? Number(v) : undefined));
    const picks = Array.isArray(p.picks) && p.picks.length <= 3
        ? p.picks.map(pk => (Number.isInteger(pk) ? pk
            : (pk && typeof pk === 'object' && Number.isInteger(pk.id)
                ? (typeof pk.text === 'string' ? { id: pk.id, text: pk.text.slice(0, 500) } : pk.id)
                : null)))
        : null;
    return {
        gameId: typeof p.gameId === 'string' && GAME_ID.test(p.gameId) ? p.gameId : null,
        displayName: str(p.displayName, 64),
        password: str(p.password, 64),
        submissionId: int(p.submissionId),
        emoji: str(p.emoji, 16),
        targetUserId: str(p.targetUserId, 64),
        text: str(p.text, 2000),
        picks: picks && picks.every(x => x !== null) ? picks : null,
    };
}

export function cahHandler(io, socket) {
    const userId = webUserId(socket);
    if (userId) socket.join(`cah:user:${userId}`);

    const on = (event, fn) => socket.on(event, async (payload) => {
        try {
            await fn(cleanPayload(payload));
        } catch (err) {
            logger.error(`[cah-web] ${event} from ${userId || 'anonymous'} failed: ${err.message}\n${err.stack}`);
        }
    });

    on('cah:joinGame', async ({ gameId }) => {
        if (!gameId) return;
        let game = getGame(gameId);
        if (!game) {
            try { game = await rehydrateOneGame(gameId); }
            catch (err) { logger.warn(`[cah-web] rehydrate ${gameId} failed: ${err.message}`); }
        }
        if (!game) return emitError(socket, 'no_such_game');
        if (!game.visibleTo(userId)) return socket.emit('cah:locked', { gameId, state: game.state });
        socket.join(`cah:game:${gameId}`);
        socket.emit('cah:state', game.serialize());
        // Late-joining clients (page reload, socket reconnect, post-restart
        // rehydrate) need their per-player state pushed too — otherwise the
        // game looks frozen because handDealt fired before they were listening.
        if (userId && game.players.has(userId)) {
            const player = game.players.get(userId);
            socket.emit('cah:hand', { gameId, hand: game._handPayload(player) });
            // If we're mid-judging, push the current submissions so the czar
            // sees them immediately instead of waiting for the next round.
            if (game.state === 'JUDGING' && game._judgingOrder?.length && game.currentBlack) {
                socket.emit('cah:judgingStarted', {
                    gameId,
                    czarUserId: game.czarUserId,
                    blackCard: { id: game.currentBlack.id, text: game.currentBlack.text, pick: game.currentBlack.pick },
                    submissions: game._judgingOrder.map(s => ({ submissionId: s.submissionId, cards: s.cards }))
                });
            } else if (game.state === 'SUBMITTING' && game.currentBlack) {
                // Make sure the round embed shows up
                socket.emit('cah:roundStarted', {
                    gameId,
                    round: game.round,
                    blackCard: { id: game.currentBlack.id, text: game.currentBlack.text, pick: game.currentBlack.pick },
                    czarUserId: game.czarUserId,
                    players: game._playerSummaries()
                });
            }
        }
    });

    on('cah:leaveRoom', ({ gameId }) => {
        if (gameId) socket.leave(`cah:game:${gameId}`);
    });

    on('cah:joinPlayer', ({ gameId, displayName, password }) => {
        if (!userId) return emitError(socket, 'auth_required');
        const game = gameId ? getGame(gameId) : null;
        if (!game) return emitError(socket, 'no_such_game');
        const name = (displayName || socket.user?.username || 'Player').slice(0, 64);
        const r = game.addPlayer({ userId, platform: 'web', displayName: name, password: password ?? null });
        if (!r.ok) return emitError(socket, r.reason, { needsPassword: r.needsPassword });
        socket.emit('cah:joined', { gameId });
    });

    on('cah:leavePlayer', async ({ gameId }) => {
        if (!userId) return;
        const game = gameId ? getGame(gameId) : null;
        if (!game) return;
        await game.removePlayer(userId);
    });

    on('cah:start', async ({ gameId }) => {
        if (!userId) return emitError(socket, 'auth_required');
        const game = gameId ? getGame(gameId) : null;
        if (!game) return emitError(socket, 'no_such_game');
        if (game.hostUserId !== userId) return emitError(socket, 'not_host');
        try {
            const r = await game.startGame();
            if (!r.ok) {
                // Propagate to client so user sees WHY start failed instead of "nothing happened"
                emitError(socket, r.reason, { neededMore: r.neededMore, current: r.current, randos: r.randos });
            }
        } catch (err) {
            logger.error(`[cah-web] startGame threw: ${err.message}`);
            emitError(socket, 'start_threw');
        }
    });

    on('cah:submit', ({ gameId, picks }) => {
        if (!userId) return;
        const game = gameId ? getGame(gameId) : null;
        if (!game) return;
        if (!picks) return emitError(socket, 'wrong_pick_count');
        const r = game.submitCards(userId, picks);
        if (!r.ok) emitError(socket, r.reason);
        else socket.emit('cah:submitAck');
    });

    on('cah:burn', ({ gameId }) => {
        if (!userId) return;
        const game = gameId ? getGame(gameId) : null;
        if (!game) return;
        const r = game.burnHand(userId);
        if (!r.ok) emitError(socket, r.reason);
    });

    on('cah:react', ({ gameId, submissionId, emoji }) => {
        if (!userId) return;
        const game = gameId ? getGame(gameId) : null;
        if (!game) return;
        if (submissionId === undefined || !emoji) return emitError(socket, 'bad_reaction');
        const r = game.addReaction(userId, submissionId, emoji);
        if (!r.ok) emitError(socket, r.reason);
    });

    on('cah:judge', async ({ gameId, submissionId }) => {
        if (!userId) return;
        const game = gameId ? getGame(gameId) : null;
        if (!game) return;
        if (submissionId === undefined) return emitError(socket, 'bad_submission');
        const r = await game.pickWinner(userId, submissionId);
        if (!r.ok) emitError(socket, r.reason);
    });

    // Host-only: end the game early
    on('cah:hostEnd', ({ gameId }) => {
        if (!userId) return;
        const game = gameId ? getGame(gameId) : null;
        if (!game) return;
        if (game.hostUserId !== userId) return emitError(socket, 'not_host');
        game.endGame('ended_by_host');
    });

    // Host-only: kick a player. Same path as removePlayer so all the host-
    // transfer / round-restart logic kicks in correctly.
    on('cah:hostKick', async ({ gameId, targetUserId }) => {
        if (!userId) return;
        const game = gameId ? getGame(gameId) : null;
        if (!game) return;
        if (game.hostUserId !== userId) return emitError(socket, 'not_host');
        if (!targetUserId) return emitError(socket, 'not_in_game');
        if (targetUserId === userId) return emitError(socket, 'cant_kick_self');
        const r = await game.removePlayer(targetUserId);
        if (!r.ok) return emitError(socket, r.reason);
        if (!game.visibleTo(targetUserId)) io.in(`cah:user:${targetUserId}`).socketsLeave(`cah:game:${gameId}`);
    });

    // In-game chat — ephemeral, broadcast to the room. No persistence; if a
    // spectator joins late they don't see history. Matches PYX's chat shape.
    on('cah:chat:send', ({ gameId, text }) => {
        if (!userId) return;
        const game = gameId ? getGame(gameId) : null;
        if (!game) return;
        const clean = String(text || '').trim().slice(0, 500);
        if (!clean || !game.visibleTo(userId)) return;
        const player = game.players.get(userId);
        const displayName = player?.displayName || socket.user?.username || 'Spectator';
        const isPlayer = !!player;
        io.to(`cah:game:${gameId}`).emit('cah:chat', {
            from: displayName,
            userId,
            isPlayer,
            text: clean,
            ts: Date.now()
        });
    });
}
