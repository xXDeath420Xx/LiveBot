import cron from '../core/schedule.js';
import { EmbedBuilder } from 'discord.js';
import logger from '../utils/logger.js';
import pool from '../utils/db.js';
import platformCache from '../utils/platformCache.js';
import * as twitchApi from '../utils/platforms/twitch.js';
import * as kickApi from '../utils/platforms/kick.js';
import * as youtubeApi from '../utils/platforms/youtube.js';
import { cardSlot, cardFacts, refreshDue, isUnknownMessage, REFRESH_SLOTS } from '../core/cross-network-cards.js';
import { blockedLiveRows } from '../core/streamer-blocklist.js';
import { channelUrl } from '../utils/channel-url.js';
import { rowsFor } from '../core/shared-live.js';
import { isForeignChannel } from '../core/feed-target.js';
import { firstTodayFor } from '../utils/announce-template.js';

const apiModules = { twitch: twitchApi, kick: kickApi, youtube: youtubeApi };

/**
 * Cross-Network Live Notification Scheduler
 *
 * Mirrors live announcements of the chosen servers (core/shared-live.js; one old row: of all servers) into a target channel.
 * Reads from live_announcements (source of truth) — no subscriptions needed in target guild.
 * Set up on the Live alert style page, "One live channel for several servers" (cross_network_notifications).
 *
 * Each cycle:
 *   1. Load configs from cross_network_notifications: the ones that are on, and stopped ones whose cards are still up
 *   2. Query live_announcements for all currently-live streamers across all guilds
 *   3. For each config, post/update/delete messages in the target channel
 *   4. Track messages in cross_network_messages table for cleanup
 *
 * Card refreshes are spread out and skipped when nothing visible changed (core/cross-network-cards.js): every card
 * fetched and re-edited at once every 5 minutes was ~170 requests to one channel in a minute and a 429 each time.
 * Edits and deletes go to the message id directly, without fetching the message first.
 */

let schedulerTask = null;
let syncRunning = false;
let cycleCount = 0;
// messageId -> { text, viewers, at }: what we last put on each card. Lost on restart, which just means one refresh.
const lastCard = new Map();

const platformColors = { twitch: 0x9146FF, kick: 0x52E252, youtube: 0xFF0000, tiktok: 0x000000, facebook: 0x1877F2, instagram: 0xE4405F };
/** Discord rejects the whole embed when a URL is empty or not http(s); only use real links. */
const validUrl = (u) => (typeof u === 'string' && /^https?:\/\/\S+$/i.test(u) ? u : null);

/**
 * Build an embed for a live streamer.
 */
async function buildStreamEmbed(streamer) {
    const platformName = streamer.platform.charAt(0).toUpperCase() + streamer.platform.slice(1);
    const url = channelUrl(streamer.platform, streamer.username) || '';

    const api = apiModules[streamer.platform];
    let streamData = null;
    if (api?.getStreamDetails) {
        try {
            streamData = await platformCache.get(streamer.platform, 'getDetails', streamer.username, () => api.getStreamDetails(streamer.username));
        } catch { /* use minimal embed */ }
    }

    const link = validUrl(url);
    const embed = new EmbedBuilder()
        .setColor(platformColors[streamer.platform] || 0xa78bfa)
        .setAuthor(link ? { name: `${streamer.username} is LIVE on ${platformName}!`, url: link } : { name: `${streamer.username} is LIVE on ${platformName}!` })
        .setTimestamp();
    if (link) embed.setURL(link);

    if (streamData?.title) embed.setTitle(streamData.title);
    else embed.setTitle('Live Stream');

    if (streamData?.game_name) embed.addFields({ name: 'Playing', value: streamData.game_name, inline: true });
    if (streamData?.viewer_count) embed.addFields({ name: 'Viewers', value: streamData.viewer_count.toLocaleString(), inline: true });
    if (streamData?.thumbnail_url) {
        { const img = validUrl(streamData.thumbnail_url.replace('{width}', '440').replace('{height}', '248')); if (img) embed.setImage(img); }
    }
    if (validUrl(streamer.profile_image_url)) embed.setThumbnail(streamer.profile_image_url);
    embed.setFooter({ text: 'CertiFried Network' });

    return embed;
}

export async function runCrossNetworkSync(client) {
    if (syncRunning) return;
    syncRunning = true;
    try {
        cycleCount++;
        const slot = cycleCount % REFRESH_SLOTS;   // this minute's share of the cards

        // 1. Load configs
        const [configs] = await pool.execute('SELECT * FROM cross_network_notifications WHERE enabled = 1 OR id IN (SELECT config_id FROM cross_network_messages)');
        if (!configs.length) return;

        // 2. Everybody who is live now, in any server
        const [liveRows] = await pool.execute(`
            SELECT la.platform, la.username, la.guild_id, la.streamer_id, la.discord_user_id,
                   s.profile_image_url, s.platform_user_id
            FROM live_announcements la
            JOIN streamers s ON la.streamer_id = s.streamer_id
            WHERE la.offline_check_count < 6
        `);

        for (const config of configs) {
            try {
                await syncConfig(client, config, slot, liveRows);
            } catch (err) {
                logger.error(`[Cross-Network] Error syncing config ${config.id}: ${err.message}`, { category: 'streams' });
            }
        }
    } catch (err) {
        if (err.code !== 'ER_NO_SUCH_TABLE') {
            logger.error('[Cross-Network] Scheduler error:', { error: err.message, category: 'streams' });
        }
    } finally {
        syncRunning = false;
    }
}

async function syncConfig(client, config, slot, liveRows) {
    const on = Number(config.enabled) === 1;
    const excludeGuilds = new Set(JSON.parse(config.exclude_guild_ids || '[]'));
    const excludeUsernames = new Set((JSON.parse(config.exclude_streamer_usernames || '[]')).map(u => u.toLowerCase()));

    // The live streamers of the servers this channel is for; of a stopped one nobody, so its cards are taken down below.
    // Grouped by discord_user_id to deduplicate cross-platform (same person on Twitch + Kick = 1 entry)
    const liveStreamers = on ? rowsFor(config, liveRows) : [];

    // Blocked streamers (core/streamer-blocklist.js): left out when blocked network-wide, in the server
    // the post is from, or in the server these cards go to.
    const hidden = new Set([
        ...await blockedLiveRows(liveStreamers),
        ...await blockedLiveRows(liveStreamers, () => config.target_guild_id),
    ]);

    // Deduplicate by PERSON — use discord_user_id when available, else streamer_id
    // Same person on Twitch + Kick = 1 message (prefer Twitch for display)
    const uniqueLive = new Map();
    for (const row of liveStreamers) {
        if (hidden.has(row)) continue;
        if (excludeUsernames.has(row.username.toLowerCase())) continue;
        if (excludeGuilds.has(row.guild_id)) {
            // Check if they appear in ANY non-excluded guild
            const inOtherGuild = liveStreamers.some(lr =>
                lr.streamer_id === row.streamer_id && !excludeGuilds.has(lr.guild_id) && !hidden.has(lr)
            );
            if (!inOtherGuild) continue;
        }

        // Person key: discord_user_id > username (handles c00perlane vs cooperlane)
        const personKey = row.discord_user_id || row.username.toLowerCase();
        if (!uniqueLive.has(personKey)) {
            uniqueLive.set(personKey, row);
        } else if (row.platform === 'twitch' && uniqueLive.get(personKey).platform !== 'twitch') {
            uniqueLive.set(personKey, row);
        }
    }

    // 3. Get currently tracked cross-network messages for this config
    const [tracked] = await pool.execute(
        'SELECT id, platform, username, person_key, message_id FROM cross_network_messages WHERE config_id = ?',
        [config.id]
    );
    const trackedMap = new Map(tracked.map(t => [t.person_key || t.username.toLowerCase(), t]));

    // Get the bot client for the target guild
    const guildClient = global.botManager
        ? (global.botManager.getClientForGuild(config.target_guild_id) || client)
        : client;

    let channelError = null;
    const channel = await guildClient.channels.fetch(config.target_channel_id).catch((e) => { channelError = e; return null; });
    if (!channel?.isTextBased() || isForeignChannel(channel, config.target_guild_id)) {
        // Stopped, and the channel is gone or closed to the bot: there are no cards left to take down.
        if (!on && [10003, 50001].includes(channelError?.code)) await pool.execute('DELETE FROM cross_network_messages WHERE config_id = ?', [config.id]);
        else if (firstTodayFor(`cross-network:${config.id}`)) logger.warn(`[Cross-Network] Target channel ${config.target_channel_id} not accessible`, { category: 'streams', guildId: config.target_guild_id });
        return;
    }

    // 4a. POST new messages for streamers that went live since last sync
    let posted = 0;
    for (const [personKey, streamer] of uniqueLive) {
        if (trackedMap.has(personKey)) continue; // Already have a message for this person

        try {
            const embed = await buildStreamEmbed(streamer);
            const msg = await channel.send({ embeds: [embed] });
            lastCard.set(msg.id, { ...cardFacts(embed), at: Date.now() });

            await pool.execute(
                'INSERT INTO cross_network_messages (config_id, platform, username, person_key, message_id, source_guild_id) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE message_id = VALUES(message_id)',
                [config.id, streamer.platform, streamer.username, personKey, msg.id, streamer.guild_id]
            );
            posted++;
            await new Promise(r => setTimeout(r, 300)); // Rate limit safety
        } catch (err) {
            logger.warn(`[Cross-Network] Failed to post ${personKey}: ${err.message}`, { category: 'streams' });
        }
    }

    // 4b. DELETE messages for streamers that went offline
    let deleted = 0;
    for (const [personKey, tracked_msg] of trackedMap) {
        if (uniqueLive.has(personKey)) continue; // Still live — keep the message

        try {
            let discordDeleted = true;
            if (config.delete_on_end || !on) {
                // Straight to the delete: a fetch first was one more request per ended stream.
                try {
                    await channel.messages.delete(tracked_msg.message_id);
                } catch (delErr) {
                    if (!isUnknownMessage(delErr)) {   // already gone counts as deleted
                        logger.warn(`[Cross-Network] Failed to delete Discord message ${tracked_msg.message_id}: ${delErr.message}`, { category: 'streams' });
                        discordDeleted = false;
                    }
                }
            }
            if (discordDeleted) lastCard.delete(tracked_msg.message_id);

            if (discordDeleted) {
                await pool.execute('DELETE FROM cross_network_messages WHERE id = ?', [tracked_msg.id]);
                deleted++;
            } else {
                // Keep DB row so we can retry next cycle
                logger.warn(`[Cross-Network] Keeping tracking row for ${tracked_msg.username} — Discord delete failed, will retry`, { category: 'streams' });
            }
        } catch (err) {
            logger.error(`[Cross-Network] Error cleaning up ${tracked_msg.username}: ${err.message}`, { category: 'streams' });
        }
    }

    // 4c. UPDATE still-live cards: this minute's share of them (cardSlot), and only those whose title, game or
    //     viewers visibly changed or that haven't been refreshed in 30 minutes (refreshDue).
    let updated = 0;
    for (const [personKey, streamer] of uniqueLive) {
        const trackedMsg = trackedMap.get(personKey);
        if (!trackedMsg) continue; // New — already posted above
        if (cardSlot(personKey) !== slot) continue;

        try {
            const embed = await buildStreamEmbed(streamer);
            const facts = cardFacts(embed);
            if (!refreshDue(lastCard.get(trackedMsg.message_id), facts)) continue;
            await channel.messages.edit(trackedMsg.message_id, { embeds: [embed] });
            lastCard.set(trackedMsg.message_id, { ...facts, at: Date.now() });
            updated++;
            await new Promise(r => setTimeout(r, 300)); // Rate limit safety
        } catch (err) {
            if (isUnknownMessage(err)) {
                // Message was deleted externally — clean up DB row
                await pool.execute('DELETE FROM cross_network_messages WHERE id = ?', [trackedMsg.id]);
                lastCard.delete(trackedMsg.message_id);
                logger.warn(`[Cross-Network] Message ${trackedMsg.message_id} for ${streamer.username} missing — removed tracking`, { category: 'streams' });
                continue;
            }
            logger.warn(`[Cross-Network] Failed to update embed for ${streamer.username}: ${err.message}`, { category: 'streams' });
        }
    }

    if (posted > 0 || deleted > 0 || updated > 0) {
        logger.info(`[Cross-Network] Config ${config.id}: posted ${posted}, deleted ${deleted}, updated ${updated} (${uniqueLive.size} live)`, { category: 'streams' });
    }
}

/**
 * Start the cross-network scheduler.
 * Runs every 60 seconds alongside the stream checker.
 */
export function startCrossNetworkScheduler(client) {
    if (schedulerTask) return;

    schedulerTask = cron.schedule('* * * * *', async () => {
        const defaultClient = global.botManager?.getDefaultClient() || client;
        if (defaultClient) {
            await runCrossNetworkSync(defaultClient).catch(err => {
                logger.error('[Cross-Network] Scheduler error:', { error: err.message, category: 'streams' });
            });
        }
    }, { name: 'cross-network-posts' });

    logger.info('[Cross-Network] Scheduler started (every 60 seconds)', { category: 'streams' });
}

export function stopCrossNetworkScheduler() {
    if (schedulerTask) {
        schedulerTask.stop();
        schedulerTask = null;
        logger.info('[Cross-Network] Scheduler stopped', { category: 'streams' });
    }
}
