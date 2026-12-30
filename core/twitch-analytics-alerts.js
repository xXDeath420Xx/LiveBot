/**
 * Twitch analytics alert dispatcher.
 *
 * Reads twitch_analytics_alerts_config and posts a Discord embed to the configured channel
 * for the matching trigger. Called from inside the EventSub notification handler (and from
 * cron for record-peak detection). Fire-and-forget — never blocks the caller.
 *
 * Trigger→config mapping:
 *   channel.hype_train.begin       → notify_hype_train
 *   channel.goal.end (achieved)    → notify_goal_reached
 *   channel.raid (incoming)        → notify_raid_in
 *   a watched person writes        → notify_chatter_watch (core/twitch-eventsub-manager.js checkChatterWatch)
 *   a stream ended with a record   → notify_record_peak (jobs/twitch-analytics-aggregator.js closeSession)
 *
 * Not possible: Twitch sends no notice for somebody's first message, and its donation event carries no running total, so
 * notify_first_time_chatter and notify_charity_milestone (still columns) could never fire. Suspicious activity is posted
 * by the aggregator to its own channel (twitch_analytics_config).
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { EmbedBuilder } from 'discord.js';
import { resolveFeedTarget } from './feed-target.js';

const LOG = '[TwitchAnalyticsAlerts]';

async function configsForBroadcaster(broadcasterId) {
    const [rows] = await pool.execute(
        `SELECT c.*, r.broadcaster_twitch_username AS broadcaster_login
           FROM twitch_analytics_alerts_config c
           LEFT JOIN twitch_role_sync_config r
                 ON r.guild_id = c.guild_id COLLATE utf8mb4_unicode_ci
          WHERE c.broadcaster_id = ? AND c.alert_channel_id IS NOT NULL`,
        [String(broadcasterId)],
    );
    return rows;
}

/**
 * Resolve the right Discord client for a guild. The main-bot entrypoint registers a
 * global botManager that routes to the main bot or a custom branded bot — this is the same
 * pattern core/schedule-manager.js uses for guild-scoped sends.
 */
function clientForGuild(guildId) {
    try { return globalThis.botManager?.getClientForGuild?.(guildId) || null; }
    catch { return null; }
}

async function sendEmbed(guildId, channelId, embed) {
    if (!channelId) return;
    const client = clientForGuild(guildId);
    if (!client) { logger.warn(`${LOG} no client for guild ${guildId} — skipping alert`); return; }
    try {
        const { channel: ch, problem } = await resolveFeedTarget(client, channelId, { guildId });
        if (!ch) {
            logger.warn(`${LOG} alert for ${guildId} not posted: ${problem}`);
            return;
        }
        await ch.send({ embeds: [embed] });
    } catch (e) {
        logger.warn(`${LOG} send failed to ${channelId}: ${e.message}`);
    }
}

/** Dispatcher called from inside eventsub-manager handleNotification. */
export async function dispatch(_ignoredClient, subType, event) {
    const bid = event?.broadcaster_user_id || event?.to_broadcaster_user_id;
    if (!bid) return;
    try {
        const cfgs = await configsForBroadcaster(bid);
        if (!cfgs.length) return;

        for (const cfg of cfgs) {
            // Hype train
            if (subType === 'channel.hype_train.begin' && cfg.notify_hype_train) {
                const e = new EmbedBuilder()
                    .setTitle('🚂 Hype train started')
                    .setColor(0x9146ff)
                    .setDescription(`A hype train just started on **${cfg.broadcaster_login}**'s channel.`)
                    .addFields({ name: 'Goal', value: String(event.goal || '?'), inline: true },
                               { name: 'Started by', value: event.last_contribution?.user_name || 'unknown', inline: true })
                    .setTimestamp();
                await sendEmbed(cfg.guild_id, cfg.alert_channel_id, e);
            }
            // Goal reached
            else if (subType === 'channel.goal.end' && cfg.notify_goal_reached && event.is_achieved) {
                const e = new EmbedBuilder()
                    .setTitle('🎯 Goal reached')
                    .setColor(0x4ade80)
                    .setDescription(`**${cfg.broadcaster_login}** hit their goal: *${event.description || event.type}*`)
                    .addFields({ name: 'Current', value: String(event.current_amount), inline: true },
                               { name: 'Target', value: String(event.target_amount), inline: true })
                    .setTimestamp();
                await sendEmbed(cfg.guild_id, cfg.alert_channel_id, e);
            }
            // Incoming raid
            else if (subType === 'channel.raid' && cfg.notify_raid_in && event.to_broadcaster_user_id === String(bid)) {
                const e = new EmbedBuilder()
                    .setTitle('⚔️ Incoming raid')
                    .setColor(0xf97316)
                    .setDescription(`**${event.from_broadcaster_user_name}** is raiding **${cfg.broadcaster_login}** with ${event.viewers} viewers.`)
                    .setTimestamp();
                await sendEmbed(cfg.guild_id, cfg.alert_channel_id, e);
            }
        }
    } catch (e) {
        logger.warn(`${LOG} dispatch error for ${subType}: ${e.message}`);
    }
}

/** Called from eventsub-manager handleChatMessage when a chatter_watch user shows up. */
export async function dispatchChatterWatch(broadcasterId, login, displayName, label) {
    const cfgs = await configsForBroadcaster(broadcasterId).catch(() => []);
    for (const cfg of cfgs) {
        if (!cfg.notify_chatter_watch) continue;
        const e = new EmbedBuilder()
            .setTitle('👀 Watched chatter online')
            .setColor(0x22d3ee)
            .setDescription(`**${displayName || login}** just posted in **${cfg.broadcaster_login}**'s chat.`)
            .addFields(label ? [{ name: 'Label', value: label, inline: true }] : [])
            .setTimestamp();
        await sendEmbed(cfg.guild_id, cfg.alert_channel_id, e);
    }
}

/** A stream that just ended had more viewers at once than any before it (once per stream; not for a first stream). */
export async function dispatchRecordPeak(broadcasterId, newPeak, previousPeak) {
    if (!(previousPeak > 0) || newPeak <= previousPeak) return;
    const cfgs = await configsForBroadcaster(broadcasterId).catch(() => []);
    for (const cfg of cfgs) {
        if (!cfg.notify_record_peak) continue;
        const e = new EmbedBuilder()
            .setTitle('📈 New peak viewer record')
            .setColor(0x4ade80)
            .setDescription(`**${cfg.broadcaster_login}** had up to **${newPeak.toLocaleString('en-US')}** viewers in the stream that just ended. The most in the past year before that was ${previousPeak.toLocaleString('en-US')}.`)
            .setTimestamp();
        await sendEmbed(cfg.guild_id, cfg.alert_channel_id, e);
    }
}

/**
 * Unfollows from the hourly follower diff → the server's unfollow channel. Twitch gives no
 * unfollow time, so the embed states the window the change happened in.
 * list: [{ user_id, login, name, followed_at }]
 */
export async function dispatchUnfollows(broadcasterId, list, { since = null, until = new Date() } = {}) {
    if (!list?.length) return;
    const [cfgs] = await pool.query(
        `SELECT c.guild_id, c.unfollow_channel_id, r.broadcaster_twitch_username AS broadcaster_login
           FROM twitch_analytics_alerts_config c
           LEFT JOIN twitch_role_sync_config r ON r.guild_id = c.guild_id COLLATE utf8mb4_unicode_ci
          WHERE c.broadcaster_id = ? AND c.unfollow_channel_id IS NOT NULL`, [String(broadcasterId)]);
    if (!cfgs.length) return;

    const ts = (d) => `<t:${Math.floor(new Date(d).getTime() / 1000)}:f>`;
    const lines = list.map((u) => {
        const who = u.login
            ? `[${u.name || u.login}](https://twitch.tv/${u.login})${u.name && u.name.toLowerCase() !== u.login ? ` (${u.login})` : ''}`
            : `Account deleted or suspended (ID ${u.user_id})`;
        const since2 = u.followed_at ? ` · followed since <t:${Math.floor(new Date(u.followed_at).getTime() / 1000)}:D>` : '';
        return `• ${who}${since2}`;
    });
    let desc = '';
    let shown = 0;
    for (const l of lines) {
        if ((desc + l + '\n').length > 3800) break;
        desc += l + '\n'; shown++;
    }
    if (shown < lines.length) desc += `…and ${lines.length - shown} more (full list on the Twitch analytics page)`;

    for (const cfg of cfgs) {
        const e = new EmbedBuilder()
            .setTitle(list.length === 1 ? 'Twitch unfollow' : `${list.length} Twitch unfollows`)
            .setColor(0xf87171)
            .setDescription(desc.trim())
            .addFields({ name: 'Between', value: since ? `${ts(since)} and ${ts(until)}` : `before ${ts(until)}`, inline: false })
            .setFooter({ text: cfg.broadcaster_login ? `twitch.tv/${cfg.broadcaster_login} · checked hourly` : 'Checked hourly' })
            .setTimestamp(until);
        await sendEmbed(cfg.guild_id, cfg.unfollow_channel_id, e);
    }
}
