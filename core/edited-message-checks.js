/*
 * The message checks on an edited message.
 *
 * A member could post something harmless and edit in an invite, a blocked link or a banned word: only filtered words,
 * leaked secrets and AI moderation looked at edits. These are the checks events/messageCreate.js runs on a new message
 * (events/messageUpdate.js runs the invite filter too), each with the text from before the edit: what was there already
 * was judged when it was posted, so nothing is acted on, warned about or queued twice. An edit is never counted towards
 * spam (no repeat counting, no spam limits, no adaptive spam, no self-bot timing), and its pictures are not read again:
 * an edit cannot add one.
 */
import { PermissionFlagsBits } from 'discord.js';
import logger from '../utils/logger.js';
import { isWhitelisted } from '../utils/automod-whitelist.js';
import { checkMessage as checkCommissionSpam } from './commission-spam-filter.js';
import { checkMessage as checkLinkPolicy } from './link-filter.js';
import { processMessage as checkAutomodRules } from './automod.js';
import AdvancedAutomodManager from './advanced-automod-manager.js';

let patterns = null;

const CHECKS = [
    ['Phishing detection', (message, opts) => message.client.phishingDetectionManager?.checkMessage(message, opts)],
    ['Commission filter', checkCommissionSpam],
    ['Link filter', checkLinkPolicy],
    ['AutoMod rules', checkAutomodRules],
    ['AutoMod patterns', (message, opts) => (patterns ??= new AdvancedAutomodManager(message.client)).checkMessage(message, opts)],
];

/** Is this channel left alone by all the message checks (the adaptive spam settings' exempt channels)? */
export async function isModerationExemptChannel(message) {
    try {
        const config = await message.client.adaptiveSpamManager?.getConfig(message.guild.id);
        const exempt = typeof config?.exempt_channels === 'string' ? JSON.parse(config.exempt_channels) : config?.exempt_channels;
        return Array.isArray(exempt) && exempt.includes(message.channel.id);
    } catch (err) {
        logger.warn('[MessageChecks] Failed to check exempt channels', { error: err.message, guildId: message.guild?.id });
        return false;
    }
}

/**
 * @param {import('discord.js').Message} message  after the edit
 * @param {string} before  its text before the edit
 * @returns {Promise<boolean>} true when one of the checks removed the message
 */
export async function checkEditedMessage(message, before) {
    const { guild, author } = message;
    if (!guild || !author || author.bot || message.webhookId || !message.content) return false;
    // Members are cached up to a limit; fetching puts this one there, which is where message.member looks.
    const member = message.member ?? await guild.members.fetch(author.id).catch(() => null);
    if (!member || member.id === guild.ownerId || member.permissions.has(PermissionFlagsBits.Administrator)) return false;
    if (await isWhitelisted(guild.id, author.id) || await isModerationExemptChannel(message)) return false;
    for (const [name, check] of CHECKS) {
        try {
            if (await check(message, { before })) return true;
        } catch (error) {
            logger.error(`[MessageChecks] ${name} failed on an edit`, { error: error.message, guildId: guild.id, userId: author.id });
        }
    }
    return false;
}
