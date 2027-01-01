/**
 * Twitch IRC Client for CertiFriedUtility Bot
 * Uses tmi.js for Twitch chat integration
 */

import tmi from 'tmi.js';
import logger from '../../utils/logger.js';
import pool from '../../utils/db.js';
import { handleMessage } from './command-handler.js';
import { checkAutomod } from './automod.js';

// How often the bot re-reads tokes_channels to join newly enabled channels and leave disabled ones. The dashboard process
// has no chat bot, so a streamer who connects or unlinks Twitch there only reaches this process through that table.
export const CHANNEL_SYNC_INTERVAL_MS = 60_000;
// Twitch allows 20 JOINs per 10 s for a normal account; one every 600 ms stays well under it.
export const CHANNEL_SYNC_JOIN_DELAY_MS = 600;
// A channel whose join failed (banned, suspended, renamed...) is not retried by the sync for this long.
export const CHANNEL_SYNC_RETRY_BACKOFF_MS = 10 * 60_000;

/**
 * A chat line that is sent as a message, never as a command. tmi.js sends a line that starts with "/", "\\" or one "."
 * to Twitch as a chat command, and a reply can start with what a viewer typed ("{args}"). "/me" stays, it only changes
 * how the line looks. Anything else gets a space in front, which chat does not show.
 */
export function plainChatLine(message) {
    const text = String(message ?? '');
    const command = text.startsWith('/') || text.startsWith('\\') || (text.startsWith('.') && !text.startsWith('..'));
    if (!command || /^[/.]me /.test(text)) return text;
    return ` ${text}`;
}

export class TwitchBot {
    /**
     * @param {{ query?: (sql: string) => Promise<[any[], any]>, syncIntervalMs?: number, joinDelayMs?: number, now?: () => number }} [deps]
     *   Optional overrides (tests): the query function (default: the shared pool's execute), the sync timings and the clock.
     */
    constructor(deps = {}) {
        this.client = null;
        this.isConnected = false;
        this.channels = new Set();
        this._query = deps.query || ((sql) => pool.execute(sql));
        this._syncIntervalMs = deps.syncIntervalMs ?? CHANNEL_SYNC_INTERVAL_MS;
        this._joinDelayMs = deps.joinDelayMs ?? CHANNEL_SYNC_JOIN_DELAY_MS;
        this._now = deps.now || Date.now;
        this._syncTimer = null;
        this._syncing = false;
        this._joinRetryAfter = new Map(); // channel -> timestamp before which the sync does not retry a failed join
    }

    /**
     * Connect to Twitch IRC
     */
    async connect() {
        logger.info('[TwitchBot] Initializing Twitch connection...');

        // Get bot credentials from environment
        const username = process.env.TWITCH_BOT_USERNAME || process.env.TWITCH_USERNAME;
        const oauthToken = process.env.TWITCH_BOT_OAUTH || process.env.TWITCH_OAUTH_TOKEN;

        if (!username || !oauthToken) {
            logger.warn('[TwitchBot] Missing Twitch credentials, running in read-only mode');
        }

        // Get enabled channels from database
        const channelsToJoin = await this.getEnabledChannels();

        // Create client
        this.client = new tmi.Client({
            options: {
                debug: process.env.NODE_ENV === 'development'
            },
            connection: {
                reconnect: true,
                secure: true
            },
            identity: username && oauthToken ? {
                username: username,
                password: oauthToken.startsWith('oauth:') ? oauthToken : `oauth:${oauthToken}`
            } : undefined,
            channels: channelsToJoin
        });

        // Set up event handlers
        this.setupEventHandlers();

        // Connect
        try {
            await this.client.connect();
            this.isConnected = true;
            channelsToJoin.forEach(ch => this.channels.add(ch.toLowerCase()));
            logger.info(`[TwitchBot] Connected to ${channelsToJoin.length} channels`);
            this.startChannelSync();
        } catch (error) {
            logger.error('[TwitchBot] Failed to connect', { error: error.message });
            throw error;
        }
    }

    /**
     * Disconnect from Twitch IRC
     */
    async disconnect() {
        this.stopChannelSync();
        if (this.client) {
            await this.client.disconnect();
            this.isConnected = false;
            this.channels.clear();
            logger.info('[TwitchBot] Disconnected from Twitch');
        }
    }

    /**
     * Reconnect to Twitch IRC
     */
    async reconnect() {
        logger.info('[TwitchBot] Reconnect requested...');
        try {
            // Disconnect if currently connected
            if (this.client && this.isConnected) {
                await this.disconnect();
            }
            // Establish fresh connection
            await this.connect();
            logger.info('[TwitchBot] Reconnect successful');
        } catch (error) {
            logger.error('[TwitchBot] Reconnect failed', { error: error.message });
            throw error;
        }
    }

    /**
     * Get enabled Twitch channels from database
     */
    async getEnabledChannels() {
        try {
            const [rows] = await pool.execute(
                `SELECT channel_name FROM tokes_channels
                 WHERE platform = 'twitch' AND is_enabled = 1`
            );
            return rows.map(r => r.channel_name);
        } catch (error) {
            logger.error('[TwitchBot] Failed to get enabled channels', { error: error.message });
            return [];
        }
    }

    /** Start the periodic channel sync (idempotent). The timer is unref'd so it never keeps the process alive. */
    startChannelSync() {
        if (this._syncTimer) return;
        this._syncTimer = setInterval(() => {
            this.syncChannels().catch((error) => {
                logger.warn('[TwitchBot] Channel sync failed', { error: error.message });
            });
        }, this._syncIntervalMs);
        this._syncTimer.unref?.();
    }

    stopChannelSync() {
        if (this._syncTimer) {
            clearInterval(this._syncTimer);
            this._syncTimer = null;
        }
    }

    /**
     * Make the joined channels match tokes_channels: join every enabled Twitch row not yet joined, leave every joined channel
     * whose row is switched off. A joined channel with no row at all (the stream bot's on-demand joins for automation replies)
     * is left alone. A database error changes nothing. Overlapping runs are skipped. Joins are spaced for Twitch's rate limit.
     * @returns {Promise<{ joined: string[], left: string[], skipped?: boolean }>}
     */
    async syncChannels() {
        const result = { joined: [], left: [] };
        if (this._syncing) return { ...result, skipped: true };
        if (!this.client || !this.isConnected) return { ...result, skipped: true };
        this._syncing = true;
        try {
            let rows;
            try {
                [rows] = await this._query(
                    `SELECT channel_name, is_enabled FROM tokes_channels WHERE platform = 'twitch'`
                );
            } catch (error) {
                logger.warn('[TwitchBot] Channel sync: query failed, leaving channels as they are', { error: error.message });
                return result;
            }
            const norm = (n) => String(n || '').replace(/^#/, '').trim().toLowerCase();
            const enabled = new Set();
            const disabled = new Set();
            for (const r of rows || []) {
                const name = norm(r.channel_name);
                if (!name) continue;
                if (Number(r.is_enabled) === 1) enabled.add(name); else disabled.add(name);
            }
            // A channel with both an enabled and a disabled row stays joined.
            for (const name of enabled) disabled.delete(name);

            // Forget the backoff of channels whose row is gone or switched off.
            for (const name of this._joinRetryAfter.keys()) {
                if (!enabled.has(name)) this._joinRetryAfter.delete(name);
            }
            const now = this._now();
            const toJoin = [...enabled].filter((n) => !this.channels.has(n) && !((this._joinRetryAfter.get(n) || 0) > now));
            const toLeave = [...disabled].filter((n) => this.channels.has(n));

            for (const name of toLeave) {
                if (await this.leaveChannel(name)) result.left.push(name);
            }
            for (let i = 0; i < toJoin.length; i++) {
                if (!this.isConnected) break;
                if (i > 0 && this._joinDelayMs > 0) await new Promise((r) => setTimeout(r, this._joinDelayMs));
                if (await this.joinChannel(toJoin[i])) {
                    this._joinRetryAfter.delete(toJoin[i]);
                    result.joined.push(toJoin[i]);
                } else {
                    this._joinRetryAfter.set(toJoin[i], this._now() + CHANNEL_SYNC_RETRY_BACKOFF_MS);
                    logger.warn('[TwitchBot] Channel sync: join failed, not retrying for 10 minutes', { channel: toJoin[i] });
                }
            }
            if (result.joined.length || result.left.length) {
                logger.info('[TwitchBot] Channel sync', { joined: result.joined, left: result.left });
            }
            return result;
        } finally {
            this._syncing = false;
        }
    }

    /**
     * Set up event handlers
     */
    setupEventHandlers() {
        // Connected
        this.client.on('connected', (addr, port) => {
            // tmi.js reconnects on its own after a drop; without this the flag stayed false after the first
            // reconnect and every say() and stream-bot reply was silently refused (2026-11-24, 21:19 UTC drop).
            this.isConnected = true;
            logger.info(`[TwitchBot] Connected to ${addr}:${port}`);
        });

        // Disconnected
        this.client.on('disconnected', (reason) => {
            logger.warn('[TwitchBot] Disconnected', { reason });
            this.isConnected = false;
        });

        // Reconnecting
        this.client.on('reconnect', () => {
            logger.info('[TwitchBot] Reconnecting...');
        });

        // Joined channel
        this.client.on('join', (channel, username, self) => {
            if (self) {
                const cleanChannel = channel.replace('#', '').toLowerCase();
                this.channels.add(cleanChannel);
                logger.info(`[TwitchBot] Joined channel: ${cleanChannel}`);
            }
        });

        // Left channel
        this.client.on('part', (channel, username, self) => {
            if (self) {
                const cleanChannel = channel.replace('#', '').toLowerCase();
                this.channels.delete(cleanChannel);
                logger.info(`[TwitchBot] Left channel: ${cleanChannel}`);
            }
        });

        // Chat message
        this.client.on('message', async (channel, tags, message, self) => {
            // Ignore own messages
            if (self) return;

            const cleanChannel = channel.replace('#', '').toLowerCase();

            try {
                // Run automod checks before command handling
                const deleted = await checkAutomod({
                    channel,
                    tags,
                    message,
                    reply: (text) => this.say(channel, text)
                });
                if (deleted) return;

                await handleMessage({
                    platform: 'twitch',
                    channelId: tags['room-id'],
                    channelName: cleanChannel,
                    userId: tags['user-id'],
                    username: tags['display-name'] || tags.username,
                    message: message.trim(),
                    isBroadcaster: tags.badges?.broadcaster === '1',
                    isMod: tags.mod || tags.badges?.moderator === '1',
                    isVip: !!(tags.badges?.vip || tags.vip),
                    isSubscriber: !!(tags.subscriber || tags.badges?.subscriber || tags.badges?.founder),
                    messageId: tags.id || null,
                    // Shared chat: a copy of a line from another channel of the session (the own-bot echo guard checks both ids)
                    sourceMessageId: tags['source-id'] || null,
                    sourceChannelId: tags['source-room-id'] || null,
                    // Wave H (#45): a threaded reply when asked (reply-parent-msg-id), otherwise a plain line.
                    reply: (text, opts) => (opts?.replyTo ? this.replyTo(channel, text, opts.replyTo) : this.say(channel, text))
                });
            } catch (error) {
                logger.error('[TwitchBot] Error handling message', { error: error.message });
            }
        });

        // Notice (e.g., slow mode, sub mode)
        this.client.on('notice', (channel, msgid, message) => {
            logger.debug(`[TwitchBot] Notice in ${channel}: ${message}`);
        });
    }

    /** Wave H (#45): a threaded reply to one chat message (IRC tag reply-parent-msg-id). */
    async replyTo(channel, message, parentId) {
        if (!/^[A-Za-z0-9-]{1,64}$/.test(String(parentId || '')) || !this.client || !this.isConnected) return this.say(channel, message);
        const chan = String(channel).startsWith('#') ? String(channel) : `#${channel}`;
        const text = String(message).replace(/[\r\n]+/g, ' ').slice(0, 500);
        try { await this.client.raw(`@reply-parent-msg-id=${parentId} PRIVMSG ${chan} :${text}`); } catch (_) { return this.say(channel, message); }
        return undefined;
    }

    /**
     * Send a message to a channel
     */
    async say(channel, message) {
        if (!this.client || !this.isConnected) {
            logger.warn('[TwitchBot] Cannot send message, not connected');
            return;
        }

        try {
            // Ensure channel has # prefix
            const formattedChannel = channel.startsWith('#') ? channel : `#${channel}`;
            await this.client.say(formattedChannel, plainChatLine(message));
        } catch (error) {
            logger.error('[TwitchBot] Failed to send message', { error: error.message });
        }
    }

    /**
     * Join a channel
     */
    async joinChannel(channelName) {
        if (!this.client || !this.isConnected) {
            logger.warn('[TwitchBot] Cannot join channel, not connected');
            return false;
        }

        try {
            const cleanChannel = channelName.toLowerCase().replace('#', '');
            if (this.channels.has(cleanChannel)) {
                return true; // Already in channel
            }

            await this.client.join(cleanChannel);
            this.channels.add(cleanChannel);
            logger.info(`[TwitchBot] Joined channel: ${cleanChannel}`);
            return true;

        } catch (error) {
            logger.error('[TwitchBot] Failed to join channel', {
                channel: channelName,
                error: error.message
            });
            return false;
        }
    }

    /**
     * Leave a channel
     */
    async leaveChannel(channelName) {
        if (!this.client || !this.isConnected) {
            return false;
        }

        try {
            const cleanChannel = channelName.toLowerCase().replace('#', '');
            if (!this.channels.has(cleanChannel)) {
                return true; // Not in channel
            }

            await this.client.part(cleanChannel);
            this.channels.delete(cleanChannel);
            logger.info(`[TwitchBot] Left channel: ${cleanChannel}`);
            return true;

        } catch (error) {
            logger.error('[TwitchBot] Failed to leave channel', {
                channel: channelName,
                error: error.message
            });
            return false;
        }
    }

    /**
     * Get list of joined channels
     */
    getChannels() {
        return Array.from(this.channels);
    }
}
