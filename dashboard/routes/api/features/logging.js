/**
 * Logging API
 * Handles server logging configuration
 */

import express from 'express';
import pool from '../../../../utils/db.js';
import logger from '../../../../utils/logger.js';
import { PermissionFlagsBits } from 'discord.js';
import socketService from '../../../services/SocketService.js';
import { MAX_MINUTES, getSettings as getDeletedPings, saveSettings as saveDeletedPings } from '../../../../core/deleted-pings.js';

const router = express.Router({ mergeParams: true });

// Available log event types
const LOG_EVENTS = [
    'message_delete', 'message_edit', 'message_bulk_delete',
    'member_join', 'member_leave', 'member_update', 'member_ban', 'member_unban',
    'role_create', 'role_delete', 'role_update',
    'channel_create', 'channel_delete', 'channel_update',
    'voice_join', 'voice_leave', 'voice_move',
    'invite_create', 'invite_delete',
    'emoji_create', 'emoji_delete',
    'moderation_action'
];

/**
 * GET /api/guilds/:guildId/logging/config
 * Get logging configuration
 */
router.get('/config', async (req, res) => {
    try {
        const { guildId } = req.params;

        const [config] = await pool.execute(
            'SELECT * FROM logging_config WHERE guild_id = ?',
            [guildId]
        );

        const [eventConfigs] = await pool.execute(
            'SELECT * FROM log_event_config WHERE guild_id = ?',
            [guildId]
        );

        // Build event map
        const events = {};
        eventConfigs.forEach(e => {
            events[e.event_type] = {
                enabled: e.enabled === 1,
                channel_id: e.log_channel_id
            };
        });

        res.json({
            success: true,
            config: {
                enabled: config[0]?.enabled === 1,
                default_channel_id: config[0]?.log_channel_id,
                events,
                available_events: LOG_EVENTS
            }
        });
    } catch (error) {
        logger.error('[API Logging Config GET] Error:', error);
        res.status(500).json({ error: 'Failed to fetch logging config' });
    }
});

/**
 * PUT /api/guilds/:guildId/logging/config
 * Update logging configuration
 */
router.put('/config', async (req, res) => {
    try {
        const { guildId } = req.params;
        const { enabled, default_channel_id, events, enabled_logs, log_channel_id, log_categories, event_colors } = req.body;

        // Update main config (support both form formats)
        const channelId = log_channel_id || default_channel_id || null;
        const isEnabled = enabled !== undefined ? (enabled ? 1 : 0) : 1;

        await pool.execute(`
            INSERT INTO logging_config (guild_id, enabled, log_channel_id)
            VALUES (?, ?, ?)
            ON DUPLICATE KEY UPDATE
                enabled = VALUES(enabled),
                log_channel_id = VALUES(log_channel_id)
        `, [guildId, isEnabled, channelId]);

        // Handle dashboard form format: enabled_logs[] + log_categories{} + event_colors{}
        if (enabled_logs && Array.isArray(enabled_logs)) {
            // Update enabled_events in logging_config to match the toggled events
            await pool.execute(
                'UPDATE logging_config SET enabled_events = ? WHERE guild_id = ?',
                [JSON.stringify(enabled_logs), guildId]
            );

            // Collect all event types that exist in log_event_config
            const [existingEvents] = await pool.execute(
                'SELECT event_type FROM log_event_config WHERE guild_id = ?',
                [guildId]
            );
            const existingEventTypes = new Set(existingEvents.map(r => r.event_type));

            // Update/insert per-event configs
            const allEventKeys = new Set([
                ...enabled_logs,
                ...Object.keys(log_categories || {}),
                ...Object.keys(event_colors || {}),
                ...existingEventTypes,
            ]);

            for (const eventType of allEventKeys) {
                const eventEnabled = enabled_logs.includes(eventType) ? 1 : 0;
                const eventChannelId = (log_categories && log_categories[eventType]) || null;

                // Colours are per action now (core/log-actions.js, log_action_colors); embed_color was dropped.
                await pool.execute(`
                    INSERT INTO log_event_config
                        (guild_id, event_type, enabled, log_channel_id)
                    VALUES (?, ?, ?, ?)
                    ON DUPLICATE KEY UPDATE
                        enabled = VALUES(enabled),
                        log_channel_id = COALESCE(VALUES(log_channel_id), log_channel_id)
                `, [guildId, eventType, eventEnabled, eventChannelId]);
            }
        }

        // Handle programmatic API format: events{}
        if (events && typeof events === 'object') {
            for (const [eventType, eventConfig] of Object.entries(events)) {
                await pool.execute(`
                    INSERT INTO log_event_config
                        (guild_id, event_type, enabled, log_channel_id)
                    VALUES (?, ?, ?, ?)
                    ON DUPLICATE KEY UPDATE
                        enabled = VALUES(enabled),
                        log_channel_id = VALUES(log_channel_id)
                `, [
                    guildId,
                    eventType,
                    eventConfig.enabled ? 1 : 0,
                    eventConfig.channel_id || null
                ]);
            }
        }

        socketService.configSaved(guildId, 'logging', req.body);

        res.json({ success: true, message: 'Logging config updated' });
    } catch (error) {
        logger.error('[API Logging Config PUT] Error:', error);
        res.status(500).json({ error: 'Failed to update logging config' });
    }
});

/**
 * Ignore lists (logging_config.ignored_channels / ignored_roles / ignore_bots, migration 420), applied by
 * core/log-manager.js isLogSubjectIgnored to message, reaction, poll, pin, voice, member-update and
 * command-usage logs. Moderation and server logs are never hidden by them.
 * With them two switches: "Also log counter channels" (log_counter_channels, migration 785; core/counter-channels.js) and "Also log
 * temporary voice channels" (log_voice_rooms, migration 788; core/log-manager.js isRoomNoise).
 *
 * GET /api/guilds/:guildId/logging/ignores  → { channels: [id], roles: [id], ignoreBots: bool, counterChannels: bool, voiceRooms: bool }
 * PUT /api/guilds/:guildId/logging/ignores  { channels, roles, ignoreBots, counterChannels, voiceRooms } → the saved values
 */
const MAX_IGNORED_CHANNELS = 200;
const MAX_IGNORED_ROLES = 100;

function liveGuild(guildId) {
    return global.botManager?.getClientForGuild?.(guildId)?.guilds.cache.get(guildId) || null;
}

function idList(value) {
    const list = Array.isArray(value) ? value : (value == null || value === '' ? [] : [value]);
    return [...new Set(list.map(v => String(v).trim()).filter(v => /^\d{17,20}$/.test(v)))];
}

function parseIdArray(raw) {
    if (!raw) return [];
    try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
        return [];
    }
}

router.get('/ignores', async (req, res) => {
    try {
        const { guildId } = req.params;
        const [rows] = await pool.execute('SELECT * FROM logging_config WHERE guild_id = ?', [guildId]);
        const row = rows[0] || {};
        res.json({
            channels: parseIdArray(row.ignored_channels),
            roles: parseIdArray(row.ignored_roles),
            ignoreBots: !!row.ignore_bots,
            counterChannels: !!row.log_counter_channels,
            voiceRooms: !!row.log_voice_rooms,
        });
    } catch (error) {
        logger.error('[API Logging Ignores GET] Error:', error);
        res.status(500).json({ error: 'Could not load the ignore lists.' });
    }
});

router.put('/ignores', async (req, res) => {
    try {
        const { guildId } = req.params;
        const guild = liveGuild(guildId);
        if (!guild) return res.status(503).json({ error: 'The bot cannot see this server right now. Try again in a minute.' });

        const body = req.body || {};
        const channels = idList(body.channels);
        const roles = idList(body.roles);
        if (channels.length > MAX_IGNORED_CHANNELS) return res.status(400).json({ error: `Choose at most ${MAX_IGNORED_CHANNELS} channels.` });
        if (roles.length > MAX_IGNORED_ROLES) return res.status(400).json({ error: `Choose at most ${MAX_IGNORED_ROLES} roles.` });
        const badChannel = channels.find(id => !guild.channels.cache.has(id));
        if (badChannel) return res.status(400).json({ error: `Channel ${badChannel} is not in this server.` });
        const badRole = roles.find(id => !guild.roles.cache.has(id) || id === guild.id);
        if (badRole) return res.status(400).json({ error: `Role ${badRole} is not in this server.` });
        const isOn = (v) => v === true || v === 'true' || v === 1 || v === '1' || v === 'on';
        const ignoreBots = isOn(body.ignoreBots);

        await pool.execute(`
            INSERT INTO logging_config (guild_id, ignored_channels, ignored_roles, ignore_bots)
            VALUES (?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
                ignored_channels = VALUES(ignored_channels),
                ignored_roles = VALUES(ignored_roles),
                ignore_bots = VALUES(ignore_bots)
        `, [guildId, JSON.stringify(channels), JSON.stringify(roles), ignoreBots ? 1 : 0]);
        // A page that was open before a switch existed does not send it: then it stays as it is.
        const given = (v) => (v === undefined ? undefined : isOn(v));
        const [counterChannels, voiceRooms] = [given(body.counterChannels), given(body.voiceRooms)];
        if (counterChannels !== undefined) await pool.execute('UPDATE logging_config SET log_counter_channels = ? WHERE guild_id = ?', [counterChannels ? 1 : 0, guildId]);
        if (voiceRooms !== undefined) await pool.execute('UPDATE logging_config SET log_voice_rooms = ? WHERE guild_id = ?', [voiceRooms ? 1 : 0, guildId]);

        res.json({ channels, roles, ignoreBots, counterChannels, voiceRooms });
    } catch (error) {
        logger.error('[API Logging Ignores PUT] Error:', error);
        res.status(500).json({ error: 'Could not save the ignore lists.' });
    }
});

/**
 * "Who pinged me?" (core/deleted-pings.js).
 * GET /api/guilds/:guildId/logging/deleted-pings  → { enabled, minutes, showText, roleId, canTell }  canTell: the bot has View
 *     Audit Log, without which it cannot tell a moderator's delete from the author's and says nothing
 * PUT /api/guilds/:guildId/logging/deleted-pings  { enabled, minutes, showText, roleId } → the saved values
 */
const canTell = (guild) => !!guild?.members?.me?.permissions?.has?.(PermissionFlagsBits.ViewAuditLog);

router.get('/deleted-pings', async (req, res) => {
    try {
        res.json({ ...await getDeletedPings(req.params.guildId), canTell: canTell(liveGuild(req.params.guildId)) });
    } catch (error) {
        logger.error('[API Logging Deleted pings GET] Error:', error);
        res.status(500).json({ error: 'Could not load this setting.' });
    }
});

router.put('/deleted-pings', async (req, res) => {
    try {
        const { guildId } = req.params;
        const guild = liveGuild(guildId);
        if (!guild) return res.status(503).json({ error: 'The bot cannot see this server right now. Try again in a minute.' });
        const { enabled, minutes, showText, roleId } = req.body || {};
        const n = Number(minutes);
        if (!Number.isInteger(n) || n < 1 || n > MAX_MINUTES) return res.status(400).json({ error: `Enter a whole number of minutes from 1 to ${MAX_MINUTES}.` });
        if (roleId && !guild.roles.cache.has(String(roleId))) return res.status(400).json({ error: 'That role is not in this server any more.' });
        const saved = await saveDeletedPings(guildId, { enabled: enabled === true, minutes: n, showText: showText === true, roleId: roleId || null }, req.user?.id);
        res.json({ ...saved, canTell: canTell(guild) });
    } catch (error) {
        logger.error('[API Logging Deleted pings PUT] Error:', error);
        res.status(500).json({ error: 'Could not save this setting.' });
    }
});

/**
 * GET /api/guilds/:guildId/logging/events
 * Get available log event types
 */
router.get('/events', (req, res) => {
    res.json({
        success: true,
        events: LOG_EVENTS.map(e => ({
            type: e,
            label: e.split('_').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')
        }))
    });
});

export default router;
