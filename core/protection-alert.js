/*
 * Where an automatic protection tells the moderators what it did.
 *
 * The channel chosen on that protection's page. When none is chosen, or the bot cannot post there: the server's mod
 * log (Moderation page), else the server log's channel for AutoMod or moderation events (Logging page). Many servers
 * switched a protection on without choosing a channel, and nothing was shown when it acted. A server with none of the
 * three sees it on the dashboard's setup banner and in /server check (core/settings-agreement.js).
 */
import { EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import pool from '../utils/db.js';
import { resolveLogTarget } from './log-manager.js';
import { themeColor } from './guild-theme.js';

/** The channels that stand in when no alert channel is chosen, best first (ids; [] = the server has none). */
export async function standInChannelIds(guildId) {
    const modLog = await pool.execute('SELECT mod_log_channel_id FROM moderation_config WHERE guild_id = ?', [guildId])
        .then(([rows]) => rows[0]?.mod_log_channel_id).catch(() => null);
    const log = [];
    // 'automodAction' is what the Logging page's AutoMod switch saves; older configs carry 'automod'.
    for (const category of ['automod', 'automodAction', 'moderation']) {
        log.push((await resolveLogTarget(guildId, category).catch(() => null))?.channelId);
    }
    return [...new Set([modLog, ...log].filter(Boolean).map(String))];
}

/**
 * Which of these protections act without telling anybody: on, no alert channel of their own, and nothing to stand in for it. For their
 * page; the overview says the same (core/settings-agreement.js).
 * @param {Record<string, object|null>} configs  name -> its settings row
 * @returns {Promise<string[]>} names; [] also when that cannot be read
 */
export async function silentAmong(guildId, configs) {
    const without = Object.entries(configs).filter(([, c]) => Number(c?.enabled) && !c.alert_channel_id && !c.threat_channel_id).map(([name]) => name);
    if (!without.length) return [];
    try { return (await standInChannelIds(guildId)).length ? [] : without; } catch { return []; }
}

/** Why an alert card cannot be posted in this channel, or null when it can. */
export function postProblem(guild, channel) {
    if (!channel?.isTextBased?.()) return 'that channel no longer exists';
    const perms = guild.members?.me ? channel.permissionsFor?.(guild.members.me) : null;
    if (!perms) return null;
    const [send, name] = channel.isThread?.() ? [PermissionFlagsBits.SendMessagesInThreads, 'Send Messages in Threads'] : [PermissionFlagsBits.SendMessages, 'Send Messages'];
    const missing = [[PermissionFlagsBits.ViewChannel, 'View Channel'], [send, name], [PermissionFlagsBits.EmbedLinks, 'Embed Links']].find(([flag]) => !perms.has(flag));
    return missing ? `the bot has no ${missing[1]} permission there` : null;
}

const canPost = (guild, channel) => !postProblem(guild, channel);

/**
 * The channel to post a protection's alert in, or null when the server has nowhere.
 * @param {import('discord.js').Guild} guild
 * @param {...(string|null|undefined)} chosen  the channels picked on the protection's page, best first
 */
export async function alertChannel(guild, ...chosen) {
    const first = async (ids) => {
        for (const id of ids) {
            const channel = guild.channels.cache.get(String(id)) ?? await guild.channels.fetch?.(String(id)).catch(() => null);
            if (canPost(guild, channel)) return channel;
        }
        return null;
    };
    return await first(chosen.filter(Boolean)) ?? await first(await standInChannelIds(guild.id));
}

/** A channel simply called mod-log or staff-log, for a server that chose none: where the oldest alerts have always gone. */
export function namedLogChannel(guild) {
    return guild.channels.cache.find((c) => /mod-?log|staff-log/.test(c.name || '') && canPost(guild, c)) ?? null;
}

/** The card a phishing link and a known scam picture share: who, where, what was found and what was done about it. */
export function detectionEmbed(guild, { title, description, user, channel, action, found }) {
    return new EmbedBuilder()
        .setColor(themeColor(guild.id, 'danger'))
        .setTitle(title)
        .setDescription(description)
        .addFields(
            { name: 'User', value: `${user} (${user.tag})`, inline: true },
            { name: 'Account Age', value: `<t:${Math.floor(user.createdTimestamp / 1000)}:R>`, inline: true },
            { name: 'Action Taken', value: action, inline: true },
            ...found,
            { name: 'Channel', value: `${channel}`, inline: true },
        )
        .setFooter({ text: `User ID: ${user.id}` })
        .setTimestamp();
}

export default { alertChannel, postProblem, standInChannelIds, silentAmong, namedLogChannel, detectionEmbed };
