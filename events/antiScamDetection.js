/**
 * Scam wording alert
 * Tells the moderators about a message that reads like a scam. Never removes anything.
 * On until a server switches it off on the Message threats page. Skips members with a staff or trader role.
 */

import { EmbedBuilder } from 'discord.js';
import logger from '../utils/logger.js';
import { isIgnoredChannel } from '../core/protection-exempt.js';
import { getSettings } from '../core/message-threats.js';
import { alertChannel, namedLogChannel } from '../core/protection-alert.js';
import { themeColor } from '../core/guild-theme.js';
import { effectiveContent } from '../utils/message-effective-content.js';

// Scam patterns - these are flagged for review
const SCAM_PATTERNS = [
    // Crypto wallet addresses
    /\b[13][a-km-zA-HJ-NP-Z1-9]{25,34}\b/,  // Bitcoin
    /\b0x[a-fA-F0-9]{40}\b/,                 // Ethereum
    /\b[LM][a-km-zA-HJ-NP-Z1-9]{26,33}\b/,  // Litecoin

    // Suspicious shortened links
    /\b(bit\.ly|tinyurl|goo\.gl|t\.co|is\.gd|buff\.ly|ow\.ly|shorte\.st|adf\.ly)\b/i,

    // Payment scam phrases
    /send\s+(payment|money|funds|btc|eth|crypto)\s+to/i,
    /pay(ment)?\s+first\s+(then|and)/i,
    /western\s+union/i,
    /moneygram/i,
    /gift\s+card\s+(code|payment)/i,
    /cashapp.*\$[a-zA-Z]/i,
    /venmo.*@/i,
    /zelle.*@/i,

    // Impersonation attempts
    /i('m|am)\s+(a\s+)?(admin|moderator|mod|staff|owner)\b/i,

    // Urgency scams
    /(act|order|buy)\s+(now|fast|quick|today).*(limited|only|last|few)/i,
    /won\s+(a|the)\s+(prize|giveaway|lottery)/i,

    // Sus DM requests (only when combined with deals/money)
    /dm\s+(me|for).*(deal|price|payment|ship|order)/i,
    /message\s+(me|privately).*(deal|price|payment)/i
];

// Phrases that are suspicious but context-dependent
const SOFT_PATTERNS = [
    /free\s+.{0,20}(just|only)\s+pay\s+(ship|s&h|postage)/i,  // "Free X just pay shipping"
    /\d+%\s+off.*(limited|today|now)/i,                        // Urgency discounts
];

// Roles that bypass the filter
const BYPASS_ROLES = ['trader', 'trusted', 'veteran', 'elite', 'moderator', 'admin', 'staff'];

export default {
    name: 'messageCreate',
    async execute(message) {
        // Ignore bots, DMs, and system messages
        if (message.author.bot || !message.guild || message.system) return;

        // Check message content
        const content = effectiveContent(message);
        if (!content || content.length < 10) return;

        // Channels and categories on the protection ignore list (core/protection-exempt.js): a scam report quoting
        // the scam is not flagged.
        if (await isIgnoredChannel(message.channel)) return;

        // Check for bypass roles
        const member = message.member || await message.guild.members.fetch(message.author.id).catch(() => null);
        if (member) {
            const hasBypassRole = member.roles.cache.some(r =>
                BYPASS_ROLES.some(bypass => r.name.toLowerCase().includes(bypass))
            );
            if (hasBypassRole) return;
        }

        // Check for scam patterns
        const matchedPattern = [...SCAM_PATTERNS, ...SOFT_PATTERNS].find((pattern) => pattern.test(content));
        if (!matchedPattern) return;

        const { settings } = await getSettings(message.guild.id);
        if (!settings.scamWords.enabled) return;

        // Log the detection
        logger.warn(`[AntiScam] Suspicious message detected`, {
            guildId: message.guild.id,
            userId: message.author.id,
            channelId: message.channel.id,
            pattern: matchedPattern.toString()
        });

        const channel = await alertChannel(message.guild, settings.threatChannelId, settings.alertChannelId)
            ?? namedLogChannel(message.guild);
        if (!channel) return;

        const embed = new EmbedBuilder()
            .setColor(themeColor(message.guild.id, 'warning'))
            .setTitle('This may be a scam')
            .setDescription(`A message in ${message.channel} reads like a scam. It was not removed: [look at it](${message.url}) and decide.`)
            .addFields(
                { name: 'User', value: `${message.author} (${message.author.tag})`, inline: true },
                { name: 'Account age', value: `<t:${Math.floor(message.author.createdTimestamp / 1000)}:R>`, inline: true },
                { name: 'Message', value: content.length > 1000 ? content.substring(0, 1000) + '...' : content, inline: false }
            )
            .setFooter({ text: 'Switch this alert off on the dashboard: Message threats, Scam wording alert.' })
            .setTimestamp();

        await channel.send({ embeds: [embed] }).catch(() => {});
    }
};
