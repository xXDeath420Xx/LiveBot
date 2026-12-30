/**
 * Socket.io Server Setup
 * Main entry point for WebSocket functionality
 */

import { Server } from 'socket.io';
import logger from '../../utils/logger.js';

// Import handlers
import { configHandler } from './handlers/config.js';
import { statsHandler } from './handlers/stats.js';
import { moderationHandler } from './handlers/moderation.js';
import { streamHandler } from './handlers/stream.js';
import { cahHandler } from './handlers/cah.js';
import { musicHandler, tellMusicPages } from './handlers/music.js';
import { initWebAdapter } from '../../core/cah-web-adapter.js';
import { isSuperAdmin } from '../../utils/constants.js';
import { liveGuildAccess } from '../services/guild-access.js';
import { addLiveSource } from '../config/live-connections.js';

function botGuild(guildId) {
    const client = global.botManager?.getClientForGuild?.(guildId);
    return client?.guilds?.cache?.get(guildId) || null;
}

/**
 * May this socket's user see guild-scoped data (audit 2026-11-22 H5)? Only a signed-in Discord user (not a CAH
 * guest, not anonymous) who is a super-admin, or passes the same live Manage Server / bot-manager check as the
 * dashboard pages (dashboard/services/guild-access.js). A Discord outage (ok: null) counts as no.
 */
export async function socketCanManageGuild(user, guildId, { resolveGuild = botGuild, access = liveGuildAccess } = {}) {
    if (!user?.id || user.kind === 'guest' || !/^\d{17,20}$/.test(String(guildId || ''))) return false;
    const guild = resolveGuild(guildId);
    if (!guild) return false;
    if (isSuperAdmin(user.id)) return true;
    const r = await access(guild, user.id).catch(() => ({ ok: false }));
    return r.ok === true;
}

/** The guild ids this socket was authorised for by join:guild. Handlers check this before reading or sending. */
export function socketMayRead(socket, guildId) {
    return !!guildId && socket.authorizedGuilds instanceof Set && socket.authorizedGuilds.has(String(guildId));
}

const RECHECK_MS = 5 * 60 * 1000;

/**
 * The rights are asked when a page joins its server's room, and a tab can stay open for days: somebody who lost them stops receiving that
 * server's updates here. When Discord does not answer nothing changes, as on the pages.
 */
export async function recheckSocket(socket, { resolveGuild = botGuild, access = liveGuildAccess } = {}) {
    if (!socket.user?.id || isSuperAdmin(socket.user.id)) return;
    for (const guildId of [...(socket.authorizedGuilds || [])]) {
        const guild = resolveGuild(guildId);
        const r = guild ? await access(guild, socket.user.id).catch(() => ({ ok: null })) : { ok: null };
        if (r.ok !== false) continue;
        socket.authorizedGuilds.delete(guildId);
        socket.leave(`guild:${guildId}`);
        socket.emit('guild:denied', { guildId });
    }
}

let io = null;

/**
 * Initialize Socket.io server
 * @param {Object} httpServer - HTTP server instance
 * @param {Object} sessionMiddleware - Express session middleware
 * @returns {Server} Socket.io server instance
 */
export function initializeSocket(httpServer, sessionMiddleware) {
    io = new Server(httpServer, {
        cors: {
            origin: process.env.DASHBOARD_URL || 'http://localhost:3001',
            methods: ['GET', 'POST'],
            credentials: true
        },
        pingTimeout: 60000,
        pingInterval: 25000,
        transports: ['websocket', 'polling']
    });

    // Share session with Socket.io
    io.use((socket, next) => {
        sessionMiddleware(socket.request, {}, next);
    });

    // Soft auth — set socket.user from a Discord passport session OR a CAH
    // guest identity (set via POST /cah/guest/identity). Anonymous users
    // without either get a connection but no userId, so they can only receive
    // events (spectator).
    io.use((socket, next) => {
        const session = socket.request.session;
        if (session && session.passport && session.passport.user) {
            socket.user = session.passport.user;
        } else if (session?.cahGuest?.id) {
            // Mirror the passport user shape so per-handler code can keep
            // doing `socket.user?.id` without knowing about guests.
            socket.user = { id: session.cahGuest.id, username: session.cahGuest.displayName, kind: 'guest' };
        }
        next();
    });

    // A socket goes with the sign-in it was opened with. Guests have no sign-in to lose.
    addLiveSource(() => [...io.sockets.sockets.values()].filter((s) => s.user?.id && s.user.kind !== 'guest')
        .map((s) => ({ sessionId: s.request.sessionID, end: () => s.disconnect(true) })));

    setInterval(() => {
        for (const s of io.sockets.sockets.values()) if (s.authorizedGuilds?.size) void recheckSocket(s).catch(() => {});
    }, RECHECK_MS).unref?.();

    // Connection handler
    io.on('connection', (socket) => {
        const user = socket.user;
        logger.info(`[Socket.io] User ${user?.username || 'Unknown'} connected (${socket.id})`);

        // Join user's personal room
        if (user?.id) {
            socket.join(`user:${user.id}`);
        }

        // Room management
        socket.authorizedGuilds = new Set();
        socket.on('join:guild', async (guildId) => {
            guildId = String(guildId || '');
            if (!/^\d{17,20}$/.test(guildId)) return;
            const ok = await socketCanManageGuild(socket.user, guildId).catch(() => false);
            if (!ok) {
                socket.emit('guild:denied', { guildId });
                logger.debug(`[Socket.io] join:guild ${guildId} refused for ${user?.id || 'anonymous'}`);
                return;
            }
            socket.authorizedGuilds.add(guildId);
            socket.join(`guild:${guildId}`);
            socket.currentGuildId = guildId;
            logger.debug(`[Socket.io] ${user?.username} joined guild:${guildId}`);
        });

        socket.on('leave:guild', (guildId) => {
            if (!guildId) return;
            socket.leave(`guild:${guildId}`);
            socket.authorizedGuilds?.delete(String(guildId));
            if (socket.currentGuildId === guildId) {
                socket.currentGuildId = null;
            }
            logger.debug(`[Socket.io] ${user?.username} left guild:${guildId}`);
        });

        // Register handlers
        configHandler(io, socket);
        statsHandler(io, socket);
        moderationHandler(io, socket);
        streamHandler(io, socket);
        cahHandler(io, socket);
        musicHandler(io, socket);

        // Disconnection
        socket.on('disconnect', (reason) => {
            logger.debug(`[Socket.io] ${user?.username || 'Unknown'} disconnected: ${reason}`);
        });

        // Error handling
        socket.on('error', (error) => {
            logger.error(`[Socket.io] Error for ${user?.username}:`, error);
        });
    });

    // Wire the CAH engine → Socket.io broadcast bridge (no-op until games exist)
    initWebAdapter(() => io);
    tellMusicPages(io);

    logger.info('[Socket.io] Server initialized');
    return io;
}

/**
 * Get Socket.io instance
 */
export function getIO() {
    return io;
}

/**
 * Emit to guild room
 */
export function emitToGuild(guildId, event, data) {
    if (io) {
        io.to(`guild:${guildId}`).emit(event, data);
    }
}

/**
 * Emit to user room
 */
export function emitToUser(userId, event, data) {
    if (io) {
        io.to(`user:${userId}`).emit(event, data);
    }
}

/**
 * Broadcast to all
 */
export function broadcast(event, data) {
    if (io) {
        io.emit(event, data);
    }
}

export default {
    initializeSocket,
    getIO,
    emitToGuild,
    emitToUser,
    broadcast
};
