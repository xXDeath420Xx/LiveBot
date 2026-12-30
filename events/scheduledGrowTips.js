/**
 * Scheduled Grow Tips
 * Posts daily grow tips to designated channels
 */

import { EmbedBuilder, ChannelType, PermissionFlagsBits } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { mayPostHere } from '../core/adult-channels.js';
import { getConfig, listGuildsWithFeatureOn } from '../core/feature-config.js';

// Track last tip posted per guild to avoid duplicates
const lastTipPosted = new Map();

// Category emojis
const categoryEmojis = {
    watering: '💧',
    nutrients: '🧪',
    environment: '🌡️',
    lighting: '💡',
    training: '✂️',
    harvest: '🌿',
    drying: '🍂',
    curing: '🫙',
    ph: '📊',
    genetics: '🧬'
};

// Category colors
const categoryColors = {
    watering: 0x3498DB,
    nutrients: 0x9B59B6,
    environment: 0xE74C3C,
    lighting: 0xF1C40F,
    training: 0x2ECC71,
    harvest: 0x1ABC9C,
    drying: 0xE67E22,
    curing: 0x95A5A6,
    ph: 0x34495E,
    genetics: 0xE91E63
};

export default {
    name: 'ready',
    once: true,
    async execute(client) {
        // Check every hour if it's time to post
        setInterval(() => checkAndPostTips(client), 60 * 60 * 1000);

        // Initial check after 5 minutes (let bot fully load)
        setTimeout(() => checkAndPostTips(client), 5 * 60 * 1000);

        logger.info('[GrowTips] Scheduled tips system initialized');
    }
};

async function checkAndPostTips(client) {
    const now = new Date();
    const hour = now.getUTCHours();

    // Post tips at 2PM UTC (adjust as needed)
    if (hour !== 14) return;

    // Check if we already posted today
    const today = now.toISOString().split('T')[0];

    // Only servers that switched Grow on in the dashboard
    const growOn = await listGuildsWithFeatureOn('grow');
    for (const guildId of growOn) {
        const guild = client.guilds.cache.get(guildId);
        if (!guild) continue;
        const lastPosted = lastTipPosted.get(guild.id);
        if (lastPosted === today) continue;

        try {
            await postDailyTip(guild);
            lastTipPosted.set(guild.id, today);
        } catch (error) {
            logger.error(`[GrowTips] Failed to post tip in ${guild.name}:`, error);
        }
    }
}

/**
 * The channel chosen as "Daily grow tips channel" in the dashboard, or null. Never found by name.
 * @param {import('discord.js').Guild} guild
 * @param {{ tips_channel_id?: string }|null} cfg The server's grow config
 */
export function tipChannelFor(guild, cfg) {
    const id = cfg?.tips_channel_id;
    if (!id) return null;
    const channel = guild.channels.cache.get(String(id));
    const ok = channel && (channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement);
    return ok ? channel : null;
}

/** Can the bot see, send and embed in the channel? A misconfigured channel is skipped quietly. */
export function botCanPostIn(channel, guild) {
    const perms = channel.permissionsFor?.(guild.members?.me);
    return !!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks]);
}

/** One tip in the server's tips channel, if there is one that may have it. Exported for tests. */
export async function postDailyTip(guild) {
    const tipChannel = tipChannelFor(guild, await getConfig('grow', guild.id));
    if (!tipChannel || !mayPostHere(tipChannel)) return;
    if (!botCanPostIn(tipChannel, guild)) {
        logger.debug(`[GrowTips] Missing permissions in the tips channel of ${guild.name}, skipping`);
        return;
    }

    // Get random tip from database
    const [tips] = await pool.execute(
        'SELECT * FROM grow_tips ORDER BY RAND() LIMIT 1'
    );

    if (tips.length === 0) return;

    const tip = tips[0];
    const emoji = categoryEmojis[tip.category] || '🌱';
    const color = categoryColors[tip.category] || 0x2ECC71;

    const embed = new EmbedBuilder()
        .setColor(color)
        .setTitle(`${emoji} Daily Grow Tip: ${tip.title}`)
        .setDescription(tip.content)
        .addFields({
            name: 'Category',
            value: tip.category.charAt(0).toUpperCase() + tip.category.slice(1),
            inline: true
        })
        .setFooter({ text: 'Use /grow tools tip to get a random tip anytime.' })
        .setTimestamp();

    await tipChannel.send({ embeds: [embed] });

    logger.info(`[GrowTips] Posted tip "${tip.title}" in ${guild.name}`);
}

// Export function to manually trigger a tip
export async function postTipNow(channel) {
    const [tips] = await pool.execute(
        'SELECT * FROM grow_tips ORDER BY RAND() LIMIT 1'
    );

    if (tips.length === 0) {
        return null;
    }

    const tip = tips[0];
    const emoji = categoryEmojis[tip.category] || '🌱';
    const color = categoryColors[tip.category] || 0x2ECC71;

    const embed = new EmbedBuilder()
        .setColor(color)
        .setTitle(`${emoji} Grow Tip: ${tip.title}`)
        .setDescription(tip.content)
        .addFields({
            name: 'Category',
            value: tip.category.charAt(0).toUpperCase() + tip.category.slice(1),
            inline: true
        })
        .setTimestamp();

    return embed;
}
