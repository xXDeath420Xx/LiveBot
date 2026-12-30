/**
 * Cross-pollinate streamers across all servers.
 *
 * When a streamer is registered in any server, check all other servers
 * (across all bot instances) where that Discord user is a member.
 * If the other server has stream announcements configured (announcement_channel_id
 * in the guilds table), auto-create a subscription for that server using
 * the server's default announcement channel.
 *
 * Only for a streamer who signed in to the account themselves (core/streamer-links.js): a link
 * somebody claimed or typed in one server says nothing about another one.
 */

import pool from './db.js';
import logger from './logger.js';
import { getStreamEndDefaults } from '../core/stream-end-defaults.js';
import { isStreamerIdBlocked } from '../core/streamer-blocklist.js';
import { teamChannelMap, isTeamChannel } from './team-channel-guard.js';
import { memberHasHandAddedSubscription } from './hand-added-subscription.js';
import { isSignedIn, signedInAccounts } from '../core/streamer-links.js';

/** Team announcement channels of these guilds (utils/team-channel-guard.js). */
async function teamChannelsFor(guildIds) {
    if (!guildIds.length) return new Map();
    const [rows] = await pool.execute(
        `SELECT guild_id, announcement_channel_id, members_announcement_channel_id, subscribers_announcement_channel_id
         FROM twitch_teams WHERE guild_id IN (${guildIds.map(() => '?').join(',')})`,
        guildIds.map(String)
    );
    return teamChannelMap(rows);
}

/**
 * Whether a server takes cross-pollinated streamers (guilds.cross_pollinate_enabled, migration 557). Off unless the
 * server turned it on on the Streams page: a default stream channel is not consent. Any error reads as off.
 */
export async function isCrossPollinateEnabled(guildId) {
    try {
        const [rows] = await pool.execute('SELECT cross_pollinate_enabled FROM guilds WHERE guild_id = ?', [guildId]);
        return Number(rows[0]?.cross_pollinate_enabled) === 1;
    } catch (error) {
        logger.warn('[CrossPollinate] Could not read the opt-in, treating it as off', { error: error.message, guildId, category: 'streams' });
        return false;
    }
}

/**
 * Cross-pollinate a streamer to all guilds they're a member of — only those that turned cross-pollination on.
 *
 * @param {number|string} streamerId - The streamer's DB ID
 * @param {string} discordUserId - The streamer's Discord user ID
 * @param {string} originGuildId - The guild that originally registered the streamer (skip this one)
 * @returns {Array} List of guilds that were auto-subscribed
 */
export async function crossPollinateStreamer(streamerId, discordUserId, originGuildId) {
    if (!discordUserId) return [];

    const added = [];

    try {
        if (!(await isSignedIn(streamerId, discordUserId))) return added;

        // Collect all guild IDs where this user is a member (across all bot instances)
        // botManager.clients includes both the default bot ('default' key) and all custom bots
        const memberGuildIds = new Set();
        const botManager = global.botManager;

        if (botManager?.clients) {
            for (const [, botClient] of (botManager.allClientEntries?.() || botManager.clients)) {
                if (!botClient.isReady() || !botClient.guilds?.cache) continue;
                for (const [guildId, guild] of botClient.guilds.cache) {
                    if (guildId === originGuildId) continue;
                    if (guild.members.cache.has(discordUserId)) {
                        memberGuildIds.add(guildId);
                    }
                }
            }
        }

        if (memberGuildIds.size === 0) return [];

        // Check which of these guilds have stream announcements configured
        const placeholders = Array.from(memberGuildIds).map(() => '?').join(',');
        const [guildsWithAnnouncements] = await pool.execute(
            `SELECT guild_id, announcement_channel_id FROM guilds
             WHERE guild_id IN (${placeholders})
             AND cross_pollinate_enabled = 1
             AND announcement_channel_id IS NOT NULL
             AND announcement_channel_id != ''`,
            Array.from(memberGuildIds)
        );

        if (guildsWithAnnouncements.length === 0) return [];

        // A server whose default channel is one of its Twitch team channels only announces that team there.
        const teamChannels = await teamChannelsFor(guildsWithAnnouncements.map(g => g.guild_id));

        // Pull each target guild's auto-track role requirement so we don't bypass
        // role/level gates that would otherwise block this user from the opt-in.
        // A target guild with `guild_streamer_auto_track.role_id` set means
        // "only members holding that role get auto-subscribed" — and since that
        // role is itself the post-button-click product of the per-button level
        // check (reaction_role_manager.js), respecting role_id transitively
        // respects the target guild's level gate.
        const [autoTrackRows] = await pool.execute(
            `SELECT guild_id, role_id FROM guild_streamer_auto_track
             WHERE guild_id IN (${placeholders}) AND enabled = 1 AND role_id IS NOT NULL`,
            Array.from(memberGuildIds)
        );
        const roleGateByGuild = new Map(autoTrackRows.map(r => [r.guild_id, r.role_id]));

        // Create subscriptions where they don't exist
        for (const guildConfig of guildsWithAnnouncements) {
            if (isTeamChannel(teamChannels, guildConfig.guild_id, guildConfig.announcement_channel_id)) {
                logger.debug(`[CrossPollinate] Skipping ${guildConfig.guild_id}: its default channel is a Twitch team channel`, { category: 'streams' });
                continue;
            }
            // If the target guild has a role gate, skip unless the user holds it.
            const requiredRoleId = roleGateByGuild.get(guildConfig.guild_id);
            if (requiredRoleId) {
                let userHasRole = false;
                if (botManager?.clients) {
                    for (const [, botClient] of (botManager.allClientEntries?.() || botManager.clients)) {
                        if (!botClient.isReady()) continue;
                        const targetGuild = botClient.guilds.cache.get(guildConfig.guild_id);
                        if (!targetGuild) continue;
                        const member = targetGuild.members.cache.get(discordUserId)
                            || await targetGuild.members.fetch(discordUserId).catch(() => null);
                        if (member?.roles.cache.has(requiredRoleId)) {
                            userHasRole = true;
                        }
                        break; // found the bot serving this guild; don't re-check elsewhere
                    }
                }
                if (!userHasRole) {
                    logger.debug(`[CrossPollinate] Skipping ${guildConfig.guild_id} — user ${discordUserId} lacks required role ${requiredRoleId}`, { category: 'streams' });
                    continue;
                }
            }

            const [existingSub] = await pool.execute(
                'SELECT subscription_id FROM subscriptions WHERE guild_id = ? AND streamer_id = ?',
                [guildConfig.guild_id, streamerId]
            );

            if (existingSub.length === 0) {
                // That server's blocked streamers list (core/streamer-blocklist.js).
                if (await isStreamerIdBlocked(guildConfig.guild_id, streamerId)) {
                    logger.debug(`[CrossPollinate] Skipping ${guildConfig.guild_id}: streamer ${streamerId} is on its blocked streamers list`, { category: 'streams' });
                    continue;
                }
                // Set up there by hand already: another account of theirs would be a second announcement.
                if (await memberHasHandAddedSubscription(guildConfig.guild_id, discordUserId)) {
                    logger.debug(`[CrossPollinate] Skipping ${guildConfig.guild_id}: ${discordUserId} already has a subscription set up by hand there`, { category: 'streams' });
                    continue;
                }
                const streamEnd = await getStreamEndDefaults(guildConfig.guild_id);
                await pool.execute(
                    // 'member': made because the member is in that server, so it is automatic tracking, not a hand-routed setup.
                    "INSERT INTO subscriptions (guild_id, streamer_id, announcement_channel_id, delete_on_end, edit_on_end, tracking_origin) VALUES (?, ?, ?, ?, ?, 'member')",
                    [guildConfig.guild_id, streamerId, guildConfig.announcement_channel_id, streamEnd.delete_on_end, streamEnd.edit_on_end]
                );

                added.push({
                    guildId: guildConfig.guild_id,
                    channelId: guildConfig.announcement_channel_id
                });

                logger.info(`[CrossPollinate] Auto-subscribed streamer ${streamerId} to guild ${guildConfig.guild_id} -> ${guildConfig.announcement_channel_id}`, {
                    streamerId, guildId: guildConfig.guild_id, category: 'streams'
                });
            }
        }
    } catch (error) {
        logger.error('[CrossPollinate] Error cross-pollinating streamer:', {
            error: error.message, streamerId, discordUserId, category: 'streams'
        });
    }

    return added;
}

/** Every streamer whose person signed in to the account: [{ streamer_id, username, platform, discord_user_id }]. */
async function signedInStreamers() {
    const accounts = [...(await signedInAccounts()).values()];
    if (!accounts.length) return [];
    const [rows] = await pool.query('SELECT streamer_id, username, platform, platform_user_id FROM streamers WHERE platform_user_id IN (?)', [accounts.map(a => a.accountId)]);
    return rows.map(s => ({ ...s, discord_user_id: accounts.find(a => a.platform === s.platform && a.accountId === String(s.platform_user_id))?.userId })).filter(s => s.discord_user_id);
}

/**
 * Backfill: cross-pollinate ALL existing streamers whose person signed in to the account.
 * Runs within the bot context so it can check guild membership via bot clients.
 *
 * @returns {{ total: number, created: number, details: Array }}
 */
export async function backfillCrossPollinate() {
    const streamers = await signedInStreamers();

    logger.info(`[CrossPollinate:Backfill] Starting backfill for ${streamers.length} streamers`, { category: 'streams' });

    let created = 0;
    const details = [];

    for (const { streamer_id, username, discord_user_id } of streamers) {
        // Pass null as originGuildId so no guild is skipped
        const added = await crossPollinateStreamer(streamer_id, discord_user_id, null);
        if (added.length > 0) {
            created += added.length;
            details.push({ username, streamer_id, guildsAdded: added });
        }
    }

    logger.info(`[CrossPollinate:Backfill] Complete: ${created} new subscriptions across ${details.length} streamers`, { category: 'streams' });

    return { total: streamers.length, created, details };
}

/**
 * Cross-pollinate all existing tracked streamers INTO a specific guild.
 * Called when a guild turns cross-pollination on (Streams page); does nothing while it is off.
 *
 * Uses REST API guild.members.fetch() for accurate membership checks.
 * Runs asynchronously — fire-and-forget from the caller.
 *
 * @param {string} guildId - The guild that just enabled notifications
 * @param {string} channelId - The guild's default announcement channel
 * @returns {{ checked: number, created: number, details: Array }}
 */
export async function crossPollinateGuild(guildId, channelId) {
    if (!guildId || !channelId) return { checked: 0, created: 0, details: [] };
    if (!(await isCrossPollinateEnabled(guildId))) {
        logger.info(`[CrossPollinate:Guild] Skipped guild ${guildId}: cross-pollination is off there`, { category: 'streams', guildId });
        return { checked: 0, created: 0, details: [] };
    }

    const botManager = global.botManager;
    if (!botManager?.clients) {
        logger.warn('[CrossPollinate:Guild] No bot manager available, skipping', { category: 'streams' });
        return { checked: 0, created: 0, details: [] };
    }

    // Find the bot client that serves this guild
    let guild = null;
    for (const [, botClient] of (botManager.allClientEntries?.() || botManager.clients)) {
        if (!botClient.isReady()) continue;
        const g = botClient.guilds.cache.get(guildId);
        if (g) { guild = g; break; }
    }

    if (!guild) {
        logger.warn(`[CrossPollinate:Guild] Guild ${guildId} not found in any bot client`, { category: 'streams' });
        return { checked: 0, created: 0, details: [] };
    }

    // The new default channel is a Twitch team channel: only the team sync puts streamers there.
    try {
        if (isTeamChannel(await teamChannelsFor([guildId]), guildId, channelId)) {
            logger.info(`[CrossPollinate:Guild] Skipped guild ${guildId}: its default channel is a Twitch team channel`, { category: 'streams', guildId });
            return { checked: 0, created: 0, details: [] };
        }
    } catch (error) {
        logger.error('[CrossPollinate:Guild] Could not read team channels, skipping', { error: error.message, guildId, category: 'streams' });
        return { checked: 0, created: 0, details: [] };
    }

    try {
        const streamers = await signedInStreamers();

        if (streamers.length === 0) return { checked: 0, created: 0, details: [] };

        // If THIS guild requires a role for auto-track, only cross-pollinate users
        // who hold that role — protects level-gated guilds from receiving
        // subscriptions for members who never passed the button click.
        const [autoTrackRow] = await pool.execute(
            'SELECT role_id FROM guild_streamer_auto_track WHERE guild_id = ? AND enabled = 1 AND role_id IS NOT NULL',
            [guildId]
        );
        const requiredRoleId = autoTrackRow[0]?.role_id || null;

        // Deduplicate by discord_user_id to minimize API calls
        const uniqueUsers = new Map();
        for (const s of streamers) {
            if (!uniqueUsers.has(s.discord_user_id)) {
                uniqueUsers.set(s.discord_user_id, []);
            }
            uniqueUsers.get(s.discord_user_id).push(s);
        }

        logger.info(`[CrossPollinate:Guild] Checking ${uniqueUsers.size} unique Discord users for guild ${guildId}${requiredRoleId ? ` (role gate: ${requiredRoleId})` : ''}`, { category: 'streams' });

        let checked = 0;
        let created = 0;
        const details = [];

        for (const [discordUserId, userStreamers] of uniqueUsers) {
            checked++;

            // REST API membership check
            const member = await guild.members.fetch(discordUserId).catch(() => null);
            if (!member) continue;

            // Role gate check (if configured)
            if (requiredRoleId && !member.roles.cache.has(requiredRoleId)) {
                logger.debug(`[CrossPollinate:Guild] Skipping ${discordUserId} — lacks required role ${requiredRoleId}`, { category: 'streams' });
                continue;
            }

            // Set up here by hand already (their own channel): none of their other accounts are added, or the same
            // person is announced twice, the second time in this server's default channel.
            if (await memberHasHandAddedSubscription(guildId, discordUserId)) {
                logger.debug(`[CrossPollinate:Guild] Skipping ${discordUserId} — already has a subscription set up by hand here`, { category: 'streams' });
                continue;
            }

            // Create subscriptions for each of this user's streamer entries
            for (const streamer of userStreamers) {
                const [existing] = await pool.execute(
                    'SELECT subscription_id FROM subscriptions WHERE guild_id = ? AND streamer_id = ?',
                    [guildId, streamer.streamer_id]
                );

                if (existing.length === 0) {
                    if (await isStreamerIdBlocked(guildId, streamer.streamer_id)) continue; // blocked streamers list
                    const streamEnd = await getStreamEndDefaults(guildId);
                    await pool.execute(
                        // 'member': added because they are in this server; a later pass must not read it as hand-routed.
                        "INSERT INTO subscriptions (guild_id, streamer_id, announcement_channel_id, delete_on_end, edit_on_end, tracking_origin) VALUES (?, ?, ?, ?, ?, 'member')",
                        [guildId, streamer.streamer_id, channelId, streamEnd.delete_on_end, streamEnd.edit_on_end]
                    );

                    created++;
                    details.push({ username: streamer.username, platform: streamer.platform, streamer_id: streamer.streamer_id });

                    logger.info(`[CrossPollinate:Guild] Auto-subscribed ${streamer.username} (${streamer.platform}) to guild ${guildId}`, {
                        category: 'streams', streamerId: streamer.streamer_id
                    });
                }
            }
        }

        logger.info(`[CrossPollinate:Guild] Complete for guild ${guildId}: checked ${checked} users, created ${created} subscriptions`, {
            category: 'streams', guildId, checked, created
        });

        return { checked, created, details };
    } catch (error) {
        logger.error('[CrossPollinate:Guild] Error:', {
            error: error.message, guildId, category: 'streams'
        });
        return { checked: 0, created: 0, details: [] };
    }
}
