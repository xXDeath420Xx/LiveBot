/**
 * Config Socket Handler
 *
 * config:get reads one feature's config row for a guild. It used to answer anyone, including anonymous sockets,
 * for any guild id (audit 2026-11-22 H5); now only for a guild this socket was authorised for by join:guild
 * (socket/index.js socketCanManageGuild: signed-in, live Manage Server or bot-manager, or super-admin).
 * config:update was removed: it saved nothing and only rebroadcast what the client sent to the guild's room,
 * and no page listens for it.
 */

import pool from '../../../utils/db.js';
import logger from '../../../utils/logger.js';

// Map feature to table
const TABLE_MAP = Object.freeze({
    moderation: 'moderation_config',
    automod: 'automod_config',
    leveling: 'level_config',
    economy: 'economy_config',
    welcome: 'welcome_settings',
    starboard: 'starboard_config',
    suggestions: 'suggestion_config',
    tickets: 'ticket_config',
});

const mayRead = (socket, guildId) => !!guildId && socket.authorizedGuilds instanceof Set && socket.authorizedGuilds.has(String(guildId));

export function configHandler(io, socket) {
    socket.on('config:get', async (data) => {
        try {
            const { guildId, feature } = data || {};
            if (!guildId || !feature) return;
            if (!mayRead(socket, guildId)) {
                socket.emit('config:error', { feature, error: 'Not authorized for this guild' });
                return;
            }

            const table = TABLE_MAP[feature];
            if (!table) {
                socket.emit('config:data', { feature, config: null });
                return;
            }

            const [rows] = await pool.execute(
                `SELECT * FROM ${table} WHERE guild_id = ?`,
                [String(guildId)]
            );

            socket.emit('config:data', {
                feature,
                config: rows[0] || null
            });

        } catch (error) {
            logger.error('[Socket Config Get] Error:', error);
        }
    });

    /**
     * Subscribe to config changes for specific features
     */
    socket.on('config:subscribe', (features) => {
        if (!Array.isArray(features)) return;
        socket.subscribedFeatures = features.slice(0, 20).map(String);
    });
}

export default configHandler;
