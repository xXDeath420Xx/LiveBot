import { registerInvalidator, publishInvalidate } from './cache-bus.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import { BoundedMap } from '../utils/bounded-map.js';
import { batchWithRateLimit } from '../utils/rate-limiter.js';
import { MutexManager } from '../utils/mutex.js';
import { isProtectedFromBanCommands, getProtectedOwnerId } from '../utils/owner-protection.js';
import { themeColor } from './guild-theme.js';
import { protectionHold } from './protection-exempt.js';
import { normaliseNukeAction } from './anti-nuke-action.js';
import { logFeatureEvent, userLabel } from './feature-log.js';
import {
    thresholdsFrom, forCreations, effectiveConfig, exemptReason, planStrip, withoutDangerous, dangerousIn, ACTION_TEXT, WINDOW_MS, CREATE_LIMITS,
} from './anti-nuke-logic.js';

/**
 * Anti-Nuke Manager - Tracks and stops mass destructive actions by one actor (a member or a bot).
 *
 * Watched, per actor, within 5 minutes (limits per server in anti_nuke_config, rules in core/anti-nuke-logic.js):
 *   channel deletions   events/channelDelete.js       max_channel_deletes (default 3)
 *   role deletions      events/guildRoleDelete.js     max_role_deletes (default 3)
 *   bans and kicks      events/guildBanAdd.js, events/guildAuditLogEntryCreate.js (MemberKick)   max_kick_bans (3)
 *   webhook creations   events/guildAuditLogEntryCreate.js (WebhookCreate)   max_webhook_creates (default 5)
 *   message deletions   events/guildAuditLogEntryCreate.js (MessageBulkDelete, MessageDelete)   max_message_deletes
 *                       (anti-purge, default 100, counted in messages: one bulk delete of 100 counts 100; our own
 *                       bots' purge commands are never counted, like everything else our bots do)
 *   channels and roles created   events/guildAuditLogEntryCreate.js (ChannelCreate, RoleCreate)   max_channel_creates and
 *                       max_role_creates (default 50 each). With create_action 'alert' (every server that had anti-nuke
 *                       before migration 651) that only alerts, once in 5 minutes
 *
 * Never counted: the server owner, the bot owner, our own bots, and the server's anti-nuke trusted list
 * (anti_nuke_whitelist). The general protection allowlist does not apply (trust to delete channels and ban people is
 * this list's job); the global protection pause does.
 *
 * On a trigger, in this order (acting first: a nuke runs in seconds):
 *   1. the response (action_on_trigger): 'strip' removes the actor's roles that carry dangerous permissions; for a
 *      bot, whose own managed role cannot be removed, it takes those permissions off that role instead; 'kick' /
 *      'ban' remove the actor; 'alert' does nothing more
 *   2. optional server lockdown (lockdown_on_trigger): the raid lockdown with the server's own lockdown settings
 *   3. an alert card in the server log (automod.antiNuke) and the anti-nuke alert channel, and a DM to the server
 *      owner (notify_owner, on by default), each saying what happened and exactly what was done or could not be
 *
 * Default OFF (no row), except servers owned by BOT_OWNER_ID, which act as if enabled with the default limits.
 */
class AntiNukeManager {
    constructor(client) {
        this.client = client;

        // Time window for tracking (5 minutes)
        this.timeWindow = WINDOW_MS;

        // Bounded action tracker: Map<`${guildId}:${userId}:${actionType}`, timestamp[]>
        this.actionTracker = new BoundedMap({
            maxSize: 10000,
            ttl: this.timeWindow,
            name: 'AntiNuke:Actions',
            cleanupInterval: 60000
        });

        // Config cache: Map<guildId, config|null>
        this.configCache = new BoundedMap({
            maxSize: 1000,
            ttl: 30000, // 30 second cache
            name: 'AntiNuke:Config'
        });

        // Whitelist cache: Map<`${guildId}:${userId}`, boolean>
        this.whitelistCache = new BoundedMap({
            maxSize: 5000,
            ttl: 60000, // 1 minute cache
            name: 'AntiNuke:Whitelist'
        });

        // Mutex manager for per-guild locking with timeout protection
        this.guildMutexes = new MutexManager({
            maxSize: 1000,
            timeoutMs: 10000, // 10 second timeout to prevent deadlocks
            name: 'AntiNuke:GuildMutex'
        });

        // Track users already being punished to prevent duplicate actions
        this.punishmentInProgress = new Set();

        // Who made channels or roles in bulk where that only alerts: Map<`${guildId}:${userId}:${actionType}`, told when>
        this.creationsTold = new Map();

        // custom_bots ids (our bots whose sessions may run in another process), refreshed every 10 minutes
        this._customBotIds = { at: 0, ids: new Set() };

        // Tests replace the global protection pause check with this (tests/anti-nuke-guard.test.js)
        this._holdForTest = null;

        this.cleanupInterval = setInterval(() => this._periodicCleanup(), 60000);
        this.cleanupInterval.unref?.();
    }

    async _runExclusiveForGuild(guildId, fn) {
        return this.guildMutexes.runExclusive(guildId, fn);
    }

    _getActionKey(guildId, userId, actionType) {
        return `${guildId}:${userId}:${actionType}`;
    }

    /** Track a channel deletion */
    async trackChannelDelete(guild, channel, executor) {
        await this._trackAction(guild, executor, 'channelDeletes', 'channelDeletes', 'channel deletion');
    }

    /** Track a role deletion */
    async trackRoleDelete(guild, role, executor) {
        await this._trackAction(guild, executor, 'roleDeletes', 'roleDeletes', 'role deletion');
    }

    /** Track a ban (bans and kicks share one counter: "removed members") */
    async trackBan(guild, user, executor) {
        await this._trackAction(guild, executor, 'bans', 'bans', 'ban');
    }

    /** Track a kick (the MemberKick audit-log entry) */
    async trackKick(guild, user, executor) {
        await this._trackAction(guild, executor, 'bans', 'bans', 'kick');
    }

    /** Track a webhook creation (the WebhookCreate audit-log entry) */
    async trackWebhookCreate(guild, webhook, executor) {
        await this._trackAction(guild, executor, 'webhookCreates', 'webhookCreates', 'webhook creation');
    }

    /** Track a channel creation (the ChannelCreate audit-log entry) */
    async trackChannelCreate(guild, executor) {
        await this._trackAction(guild, executor, 'channelCreates', 'channelCreates', 'channel creation');
    }

    /** Track a role creation (the RoleCreate audit-log entry) */
    async trackRoleCreate(guild, executor) {
        await this._trackAction(guild, executor, 'roleCreates', 'roleCreates', 'role creation');
    }

    /**
     * Track deleted messages (anti-purge): `count` messages at once for a bulk delete (MessageBulkDelete), 1 for a
     * single message someone deleted for another member (MessageDelete).
     */
    async trackMessageDeletes(guild, executor, count = 1) {
        const n = Math.max(1, Math.floor(Number(count) || 1));
        await this._trackAction(guild, executor, 'messageDeletes', 'messageDeletes', 'message deletion', n);
    }

    /** Our own bots' user ids: every client this process knows, plus custom_bots (sessions in other processes). */
    async _ourBotIds() {
        const ids = new Set();
        if (this.client?.user?.id) ids.add(this.client.user.id);
        const bm = global.botManager;
        const all = bm?.allClientValues?.() || (bm?.clients?.values ? [...bm.clients.values()] : []);
        for (const c of all) if (c?.user?.id) ids.add(c.user.id);
        for (const k of ['CLIENT_ID', 'DISCORD_CLIENT_ID']) if (/^\d{15,25}$/.test(process.env[k] || '')) ids.add(process.env[k]);
        if (Date.now() - this._customBotIds.at > 10 * 60_000) {
            try {
                const [rows] = await pool.execute('SELECT bot_id, client_id FROM custom_bots');
                const set = new Set();
                for (const r of rows) for (const v of [r.bot_id, r.client_id]) if (/^\d{15,25}$/.test(String(v || ''))) set.add(String(v));
                this._customBotIds = { at: Date.now(), ids: set };
            } catch {
                this._customBotIds.at = Date.now();
            }
        }
        for (const id of this._customBotIds.ids) ids.add(id);
        return ids;
    }

    /** Why this actor is not counted in this guild, or null. */
    async exemptionFor(guild, executor) {
        if (!executor?.id) return 'unknown actor';
        const fleetIds = await this._ourBotIds();
        const quick = exemptReason({ actorId: executor.id, ownerId: guild.ownerId, botOwnerId: getProtectedOwnerId(), fleetIds });
        if (quick) return quick;
        if (isProtectedFromBanCommands(executor.id)) return 'bot owner';
        return (await this.isWhitelisted(guild.id, executor.id)) ? 'anti-nuke trusted list' : null;
    }

    /**
     * Generic action tracking with mutex protection
     */
    async _trackAction(guild, executor, actionType, limitKey, actionDescription, weight = 1) {
        if (!executor || !guild) return;

        // Never trigger on ourselves
        if (this.client?.user?.id && executor.id === this.client.user.id) return;

        await this._runExclusiveForGuild(guild.id, async () => {
            const config = await this.getConfig(guild.id, guild);
            if (!config || !config.enabled) return;

            const exempt = await this.exemptionFor(guild, executor);
            if (exempt) {
                logger.debug('[AntiNuke] Not counted', { guildId: guild.id, userId: executor.id, actionType, exempt });
                return;
            }

            const count = this._addAction(guild.id, executor.id, actionType, weight);
            const threshold = thresholdsFrom(config)[limitKey];
            if (threshold && count >= threshold) {
                const creating = actionType === 'channelCreates' || actionType === 'roleCreates';
                const respond = creating ? forCreations(config) : config;
                if (creating && respond.action_on_trigger === 'alert' && !Number(respond.lockdown_on_trigger)) {
                    return this._alertCreations(guild, executor, actionType, actionDescription, count, respond);
                }
                await this._triggerAction(guild, executor, actionDescription, count, respond);
            }
        });
    }

    /**
     * Channels or roles created in bulk where that only alerts. Once per person and window: nobody is stopped, so every further
     * one would alert again. Apart from punishmentInProgress, which must not hide what the same person deletes meanwhile.
     */
    async _alertCreations(guild, executor, actionType, actionDescription, count, config) {
        const key = this._getActionKey(guild.id, executor.id, actionType);
        const now = Date.now();
        if (now - (this.creationsTold.get(key) ?? 0) < this.timeWindow) return;
        for (const [k, at] of this.creationsTold) if (now - at >= this.timeWindow) this.creationsTold.delete(k);
        this.creationsTold.set(key, now);
        logger.warn(`[AntiNuke] ${count} ${actionDescription}s by ${executor.id} in ${guild.id} within 5 minutes (only alerted)`, { guildId: guild.id, userId: executor.id, category: 'antiNuke' });
        await this._sendAlert(guild, executor, actionDescription, count, config, {
            done: ['Nothing: channels and roles created in bulk only alert here.'],
            problems: ['If this was not planned, take their roles away or ban them. Anti-nuke can do that by itself: choose it on the dashboard, under "When channels or roles are created in bulk".'],
            lockdown: null,
        });
    }

    // Each entry is { t, n }: when, and how many (1 for most actions; a bulk delete's message count). The total within
    // the window is what is compared with the limit. No limit for what is counted one by one is above the 500 channels a server
    // can have, so more entries than that are never needed.
    _addAction(guildId, userId, actionType, weight = 1) {
        const key = this._getActionKey(guildId, userId, actionType);
        const now = Date.now();
        let entries = (this.actionTracker.get(key) || []).filter(e => now - e.t < this.timeWindow);
        entries.push({ t: now, n: weight });
        if (entries.length > CREATE_LIMITS.channels) entries = entries.slice(-CREATE_LIMITS.channels);
        this.actionTracker.set(key, entries);
        return entries.reduce((sum, e) => sum + e.n, 0);
    }

    getActionCount(guildId, userId, actionType) {
        const key = this._getActionKey(guildId, userId, actionType);
        const entries = this.actionTracker.get(key);
        if (!entries) return 0;
        const now = Date.now();
        return entries.filter(e => now - e.t < this.timeWindow).reduce((sum, e) => sum + e.n, 0);
    }

    /**
     * Anti-nuke configuration with caching. A server with no row is off, unless the bot owner owns it
     * (core/anti-nuke-logic.js effectiveConfig).
     */
    async getConfig(guildId, guild = null) {
        const cached = this.configCache.get(guildId);
        if (cached !== undefined) return cached;

        try {
            const [rows] = await pool.execute(`SELECT * FROM anti_nuke_config WHERE guild_id = ?`, [guildId]);
            const ownerId = guild?.ownerId ?? this.client?.guilds?.cache?.get?.(guildId)?.ownerId ?? null;
            const config = effectiveConfig(rows[0] || null, { ownerId, botOwnerId: getProtectedOwnerId() });
            if (config) {
                // Older rows hold 'strip_roles' and similar, which the action switch below never matched.
                config.action_on_trigger = normaliseNukeAction(config.action_on_trigger);
            }
            this.configCache.set(guildId, config);
            return config;
        } catch (error) {
            logger.logError('[AntiNuke] Error fetching config', error, { guildId });
            return null;
        }
    }

    async isWhitelisted(guildId, userId) {
        const cacheKey = `${guildId}:${userId}`;
        const cached = this.whitelistCache.get(cacheKey);
        if (cached !== undefined) return cached;
        try {
            const [rows] = await pool.execute(
                `SELECT 1 FROM anti_nuke_whitelist WHERE guild_id = ? AND user_id = ?`,
                [guildId, userId]
            );
            const isWhitelisted = rows.length > 0;
            this.whitelistCache.set(cacheKey, isWhitelisted);
            return isWhitelisted;
        } catch (error) {
            logger.logError('[AntiNuke] Error checking whitelist', error, { guildId, userId });
            return false; // Fail-safe: treat as not whitelisted
        }
    }

    invalidateWhitelistCache(guildId, userId) {
        this.invalidateWhitelistCacheInProcess(guildId, userId);
        publishInvalidate('core/anti-nuke-manager.js#invalidateWhitelistCache', [guildId, userId]);
    }

    invalidateWhitelistCacheInProcess(guildId, userId) {
        this.whitelistCache.delete(`${guildId}:${userId}`);
    }

    invalidateConfigCache(guildId) {
        this.invalidateConfigCacheInProcess(guildId);
        publishInvalidate('core/anti-nuke-manager.js#invalidateConfigCache', [guildId]);
    }

    invalidateConfigCacheInProcess(guildId) {
        this.configCache.delete(guildId);
    }

    /**
     * Respond to a trigger: act, optionally lock down, then alert with what was done.
     * @returns {Promise<object|null>} the outcome (for tests and the alert), or null when skipped
     */
    async _triggerAction(guild, executor, actionType, count, config) {
        const punishmentKey = `${guild.id}:${executor.id}`;
        if (this.punishmentInProgress.has(punishmentKey)) {
            logger.debug('[AntiNuke] Punishment already in progress, skipping', { punishmentKey });
            return null;
        }
        this.punishmentInProgress.add(punishmentKey);

        const outcome = { action: config.action_on_trigger, done: [], problems: [], lockdown: null };
        try {
            logger.warn(`[AntiNuke] Threshold exceeded in ${guild.id}: ${count} ${actionType}s by ${executor.id} within 5 minutes (response: ${config.action_on_trigger})`, {
                guildId: guild.id, userId: executor.id, actorBot: !!executor.bot, actionType, count, action: config.action_on_trigger, category: 'antiNuke',
            });

            const member = await guild.members.fetch(executor.id).catch(() => null);
            if (!member) outcome.problems.push('Could not fetch the actor as a member (they may have left).');
            else if (member.id === guild.ownerId) outcome.problems.push('The actor is the server owner; nothing was done.');
            else await this._executePunishment(member, guild, config, actionType, count, outcome);

            if (Number(config.lockdown_on_trigger)) outcome.lockdown = await this._lockdown(guild, executor, actionType, count);
        } catch (error) {
            outcome.problems.push(`Error: ${error.message}`);
            logger.error('[AntiNuke] Error in triggerAction', { error: error.message, userId: executor.id, guildId: guild.id });
        } finally {
            setTimeout(() => { this.punishmentInProgress.delete(punishmentKey); }, 10000).unref?.();
        }
        await this._sendAlert(guild, executor, actionType, count, config, outcome);
        return outcome;
    }

    async _lockdown(guild, executor, actionType, count) {
        try {
            const { startLockdown } = await import('./raid-lockdown.js');
            const r = await startLockdown(guild, {
                trigger: 'manual', by: null,
                reason: `Anti-nuke: ${count} ${actionType}s by ${executor.tag || executor.username || executor.id}`,
                triggerDetail: `anti-nuke ${actionType} x${count} by ${executor.id}`,
            });
            return r.ok ? `Lockdown #${r.row.id} started` : `Lockdown not started: ${r.error}`;
        } catch (err) {
            return `Lockdown not started: ${err.message}`;
        }
    }

    /**
     * Execute the response. Records what was done and what could not be in `outcome`.
     */
    async _executePunishment(member, guild, config, actionType, count, outcome = { done: [], problems: [] }) {
        const reason = `Anti-Nuke: ${count} ${actionType}s detected`;

        if (isProtectedFromBanCommands(member?.id)) {
            logger.warn('[AntiNuke] Refusing to punish protected bot owner', { userId: member.id, guildId: guild.id, actionType });
            outcome.problems.push('The actor is the bot owner; nothing was done.');
            return outcome;
        }

        // Global pause only (core/protection-exempt.js logs the skip). The general allowlist does NOT apply here.
        if (['kick', 'ban', 'strip'].includes(config.action_on_trigger)
            && (this._holdForTest
                ? await this._holdForTest(member, config.action_on_trigger)
                : await protectionHold(member, config.action_on_trigger, 'Anti-nuke', { pauseOnly: true }))) {
            outcome.problems.push('Protections are paused in this server, so nothing was done.');
            return outcome;
        }

        const me = guild.members.me || await guild.members.fetchMe().catch(() => null);
        const has = (p) => !!me?.permissions?.has?.(p);
        const above = () => (me?.roles?.highest?.position ?? 0) > (member.roles?.highest?.position ?? 0);
        try {
            switch (config.action_on_trigger) {
                case 'kick':
                    if (!has(PermissionFlagsBits.KickMembers)) { outcome.problems.push('Could not kick: the bot lacks Kick Members.'); break; }
                    if (!above()) { outcome.problems.push('Could not kick: their highest role is at or above the bot\'s.'); break; }
                    await member.kick(reason);
                    outcome.done.push('Kicked from the server');
                    break;
                case 'ban':
                    if (!has(PermissionFlagsBits.BanMembers)) { outcome.problems.push('Could not ban: the bot lacks Ban Members.'); break; }
                    if (!above()) { outcome.problems.push('Could not ban: their highest role is at or above the bot\'s.'); break; }
                    await member.ban({ reason });
                    outcome.done.push('Banned from the server');
                    break;
                case 'strip':
                    await this._stripDangerous(member, guild, me, outcome);
                    break;
                case 'alert':
                default:
                    outcome.done.push('Alert only (no action set)');
                    break;
            }
        } catch (error) {
            outcome.problems.push(`Discord refused: ${error.message}`);
            logger.error('[AntiNuke] Error executing punishment', { error: error.message, userId: member.id, guildId: guild.id, action: config.action_on_trigger });
        }
        logger.info(`[AntiNuke] Response in ${guild.id} to ${member.id}: ${outcome.done.join('; ') || 'nothing done'}${outcome.problems.length ? ` | problems: ${outcome.problems.join('; ')}` : ''}`, { category: 'antiNuke' });
        return outcome;
    }

    /**
     * Take away the actor's dangerous permissions: remove each role that carries one; for a managed role (a bot's own,
     * which cannot be removed) take the dangerous permissions off the role itself.
     */
    async _stripDangerous(member, guild, me, outcome) {
        const roles = [...member.roles.cache.values()].map(r => ({
            id: r.id, name: r.name, position: r.position, managed: !!r.managed, permissions: r.permissions?.bitfield ?? 0n, ref: r,
        }));
        const plan = planStrip({
            roles, botTop: me?.roles?.highest?.position ?? 0, everyoneId: guild.id,
            canManageRoles: !!me?.permissions?.has?.(PermissionFlagsBits.ManageRoles),
        });
        if (!plan.dangerous.length) {
            outcome.done.push('They hold no role with dangerous permissions');
            return;
        }
        for (const c of plan.cannot) outcome.problems.push(`Could not touch @${c.role.name}: ${c.why}.`);

        if (plan.remove.length) {
            const results = await batchWithRateLimit(
                plan.remove,
                async (role) => member.roles.remove(role.id, 'Anti-Nuke: removing roles with dangerous permissions'),
                { bucket: `antinuke:strip:${guild.id}`, delayBetween: 200, maxRetries: 3 }
            );
            const ok = plan.remove.filter((_, i) => results[i]?.success);
            const failed = plan.remove.filter((_, i) => !results[i]?.success);
            if (ok.length) outcome.done.push(`Removed ${ok.map(r => `@${r.name}`).join(', ')}`);
            if (failed.length) outcome.problems.push(`Could not remove ${failed.map(r => `@${r.name}`).join(', ')}.`);
        }
        for (const role of plan.neuter) {
            try {
                const lost = dangerousIn(role.permissions);
                await role.ref.setPermissions(withoutDangerous(role.permissions), 'Anti-Nuke: removing dangerous permissions from a bot role');
                outcome.done.push(`Took ${lost.join(', ')} off @${role.name} (their managed role)`);
            } catch (err) {
                outcome.problems.push(`Could not edit @${role.name}: ${err.message}.`);
            }
        }
    }

    /** Kept for callers of the old name: the strip now removes only roles with dangerous permissions. */
    async _stripRoles(member, guild) {
        const me = guild.members.me || await guild.members.fetchMe().catch(() => null);
        const outcome = { done: [], problems: [] };
        await this._stripDangerous(member, guild, me, outcome);
        return outcome;
    }

    _alertEmbed(guild, executor, actionType, count, config, outcome, test = null) {
        const response = ACTION_TEXT[config.action_on_trigger] || config.action_on_trigger;
        const embed = new EmbedBuilder()
            .setColor(themeColor(guild?.id, 'danger'))
            .setTitle('🚨 Anti-Nuke Triggered')
            .setDescription(`${test ? `${test}\n\n` : ''}${userLabel(executor)}${executor.bot ? ' (a bot)' : ''} made **${count} ${actionType}s** within 5 minutes in **${guild.name}**.`)
            .addFields(
                { name: 'Response', value: `The setting: ${response}.`, inline: false },
                { name: 'Done', value: (outcome.done.join('\n') || 'Nothing').slice(0, 1024), inline: false },
            )
            .setTimestamp()
            .setFooter({ text: `Anti-Nuke | Actor ID: ${executor.id}` });
        if (outcome.problems.length) embed.addFields({ name: 'Needs you', value: outcome.problems.join('\n').slice(0, 1024), inline: false });
        if (outcome.lockdown) embed.addFields({ name: 'Lockdown', value: outcome.lockdown, inline: false });
        const avatar = executor.displayAvatarURL?.();
        if (avatar) embed.setThumbnail(avatar);
        return embed;
    }

    /**
     * Alert card: the server log (automod.antiNuke), the anti-nuke alert channel, and the server owner by DM.
     * @param {string|null} [test]  the line that marks a sample (core/test-alerts.js); it is in the card itself, because the
     *        server log can post through a webhook
     * @returns {Promise<{ channelId:string }|undefined>} for a sample: where the server log has it
     */
    async _sendAlert(guild, executor, actionType, count, config, outcome = { done: [], problems: [], lockdown: null }, test = null) {
        const embed = this._alertEmbed(guild, executor, actionType, count, config, outcome, test);

        const logged = logFeatureEvent(() => guild, 'automod.antiNuke', () => ({
            title: '🚨 Anti-Nuke Triggered',
            description: embed.data.description,
            fields: [
                ['Response', ACTION_TEXT[config.action_on_trigger] || config.action_on_trigger],
                ['Done', outcome.done.join('\n') || 'Nothing', false],
                ['Needs you', outcome.problems.join('\n') || null, false],
                ['Lockdown', outcome.lockdown],
            ],
            footer: `Actor ID: ${executor.id}`,
            avoidChannelIds: [config.alert_channel_id],
        }));

        if (config.alert_channel_id) {
            const channel = await guild.channels.fetch(config.alert_channel_id).catch(() => null);
            if (channel?.send) {
                await channel.send({ embeds: [embed], allowedMentions: { parse: [] } }).catch(err =>
                    logger.error('[AntiNuke] Error sending alert', { error: err.message }));
            }
        }

        if (config.notify_owner === undefined || config.notify_owner === null || Number(config.notify_owner)) {
            const owner = await guild.fetchOwner().catch(() => null);
            if (owner && owner.id !== executor.id) {
                await owner.send({ content: `Anti-nuke alert from **${guild.name}**.`, embeds: [embed] })
                    .catch(err => logger.debug(`[AntiNuke] Could not DM the owner of ${guild.id}: ${err.message}`));
            }
        }
        return test ? logged : undefined;   // a real alert does not wait for the log
    }

    _periodicCleanup() {
        if (this.punishmentInProgress.size > 100) {
            logger.warn('[AntiNuke] Punishment in progress set is large, clearing', { size: this.punishmentInProgress.size });
            this.punishmentInProgress.clear();
        }
    }

    stop() {
        if (this.cleanupInterval) {
            clearInterval(this.cleanupInterval);
            this.cleanupInterval = null;
        }
        this.actionTracker.destroy();
        this.configCache.destroy();
        this.whitelistCache.destroy();
        this.guildMutexes.clear(); // MutexManager uses clear()
        this.punishmentInProgress.clear();
        logger.info('[AntiNuke] Manager stopped');
    }
}

export default AntiNukeManager;

// Every process drops its copy when any process invalidates (cache bus (reliability phase 2), core/cache-bus.js):
// one manager per bot client, so a message from another process clears it on every client this process runs.
const antiNukeManagers = () => [...(global.botManager?.clients?.values?.() || [])].map((c) => c.antiNukeManager).filter(Boolean);
registerInvalidator('core/anti-nuke-manager.js#invalidateWhitelistCache', (guildId, userId) => { for (const m of antiNukeManagers()) m.invalidateWhitelistCacheInProcess?.(guildId, userId); });
registerInvalidator('core/anti-nuke-manager.js#invalidateConfigCache', (guildId) => { for (const m of antiNukeManagers()) m.invalidateConfigCacheInProcess?.(guildId); });
