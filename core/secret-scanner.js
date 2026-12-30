/*
 * Leaked-secret scanner, the live side (2026-11-22). Detection rules: core/secret-scan-logic.js.
 *
 * A member's message (new or edited) that contains a Discord bot token, a Discord webhook URL or a common API key is
 * deleted, and the author is told in a DM what was removed and that they should reset it in that service. When their
 * DMs are closed, a short notice that mentions them goes in the channel instead (no secret in it; removed after a
 * minute). The server log gets one "Leaked secret removed" entry (automod.secretRemoved) with the kind of secret and
 * its last 4 characters only.
 *
 * A forwarded message is checked the same way. The secret in it may be somebody else's, so whoever forwarded it is told
 * that it was removed and to pass that on, not to reset something that is not theirs.
 *
 * The secret itself is never kept or sent anywhere:
 *   - utils/message-cache.js messageRow() redacts it before message_logs / message_revisions are written (always,
 *     whether or not the scanner is on in that server)
 *   - core/log-manager.js and events/messageDeleteBulk.js redact it in delete / edit logs and the bot's log lines
 *   - events/messageCreate.js runs this before every other handler and stops when it returns true, so the message
 *     never reaches AI moderation, link checks, the voice reader (events/voiceReaderMessage.js skips it too) or any
 *     other service; events/messageUpdate.js does the same for edits
 *
 * Setting: guild_feature_config security_guard.secret_scan, ON by default (core/security-guard-settings.js), on the
 * dashboard's Security page. Turned off, the message is left alone but still not passed on to the rest of the
 * pipeline, and still redacted in storage.
 */
import { PermissionFlagsBits } from 'discord.js';
import logger from '../utils/logger.js';
import { logFeatureEvent, userLabel } from './feature-log.js';
import { findSecrets, resetAdvice, describeFound } from './secret-scan-logic.js';
import { getGuardSettings } from './security-guard-settings.js';
import { effectiveContent, isForwarded } from '../utils/message-effective-content.js';

// Replaceable in tests (tests/secret-scan.test.js): settings, the server-log entry and the log line.
const deps = { getGuardSettings, logFeatureEvent, logger };
export function _setDepsForTest(over = {}) { Object.assign(deps, over); }

const NOTICE_TTL_MS = 60_000;
const handled = new Map();   // messageId -> ms; several of our bots in one guild see the same message
const HANDLED_TTL_MS = 10 * 60_000;

function firstTime(messageId) {
    const now = Date.now();
    if (handled.has(messageId)) return false;
    handled.set(messageId, now);
    if (handled.size > 2000) for (const [id, at] of handled) if (now - at > HANDLED_TTL_MS) handled.delete(id);
    return true;
}

/** The DM text. Pure (exported for tests). No part of the secret except its last 4 characters. */
export function dmText({ guildName, channelName, found, edited = false, deleted = true, forwarded = false }) {
    const what = describeFound(found);
    const where = `**${guildName}**${channelName ? ` (#${channelName})` : ''}`;
    if (forwarded) return [
        deleted ? `I removed the message you forwarded to ${where} because it contained ${what}.`
            : `The message you forwarded to ${where} contains ${what}. I could not remove it, so please delete it yourself.`,
        'It may not be yours. If you know whose it is, tell them that others could see it. If it is yours, reset it in the service it belongs to.',
        '',
        'I did not save the secret anywhere. Only its type and last 4 characters were noted for the server\'s staff.',
    ].join('\n').slice(0, 1990);
    const head = deleted
        ? `I removed your ${edited ? 'edited ' : ''}message in ${where} because it contained ${what}.`
        : `Your ${edited ? 'edited ' : ''}message in ${where} contains ${what}. I could not remove it, so please delete it yourself.`;
    return [
        head,
        'Anyone who saw it could use it, so treat it as leaked even though the message is gone:',
        '',
        ...resetAdvice(found).map((l) => `- ${l}`),
        '',
        'I did not save the secret anywhere. Only its type and last 4 characters were noted for the server\'s staff.',
    ].join('\n').slice(0, 1990);
}

/** The channel notice when DMs are closed. Pure. Mentions the author, names the kind of secret only. */
export function noticeText({ userId, found, deleted = true, forwarded = false }) {
    const what = describeFound(found);
    if (forwarded) return deleted
        ? `<@${userId}>, I removed the message you forwarded because it contained ${what}. If you know whose it is, tell them that others could see it. (Your DMs are closed, so I am telling you here.)`
        : `<@${userId}>, the message you forwarded contains ${what}. Please delete it. If you know whose it is, tell them that others can see it.`;
    return deleted
        ? `<@${userId}>, I removed your message because it contained ${what}. Reset it in the service it belongs to; anyone who saw it could use it. (Your DMs are closed, so I am telling you here.)`
        : `<@${userId}>, your message contains ${what}. Delete it and reset it in the service it belongs to; anyone who sees it can use it.`;
}

async function removeMessage(message) {
    const me = message.guild.members.me;
    const perms = me ? message.channel.permissionsFor?.(me) : null;
    if (perms && !perms.has(PermissionFlagsBits.ManageMessages) && message.author?.id !== me?.id) {
        return { outcome: 'no_permission', why: 'missing Manage Messages in this channel' };
    }
    try {
        await message.delete();
        return { outcome: 'deleted' };
    } catch (err) {
        if (err?.code === 10008) return { outcome: 'gone' };              // another of our bots removed it first
        if (err?.code === 50013) return { outcome: 'no_permission', why: 'missing Manage Messages in this channel' };
        return { outcome: 'failed', why: String(err?.message || 'delete failed').slice(0, 120) };
    }
}

async function tellAuthor(message, found, { edited, deleted, forwarded }) {
    const user = message.author;
    try {
        await user.send({ content: dmText({ guildName: message.guild.name, channelName: message.channel?.name, found, edited, deleted, forwarded }), allowedMentions: { parse: [] } });
        return 'dm';
    } catch (err) {
        // 50007: cannot send messages to this user (DMs closed or no shared server)
        deps.logger.debug(`[SecretScanner] DM to ${user.id} failed (${err?.code ?? err?.message}); posting a channel notice`);
    }
    try {
        const me = message.guild.members.me;
        const perms = me ? message.channel.permissionsFor?.(me) : null;
        if (perms && !perms.has(PermissionFlagsBits.SendMessages)) return 'none';
        const sent = await message.channel.send({ content: noticeText({ userId: user.id, found, deleted, forwarded }), allowedMentions: { users: [user.id] } });
        const t = setTimeout(() => { sent.delete().catch(() => {}); }, NOTICE_TTL_MS);
        t.unref?.();
        return 'channel';
    } catch {
        return 'none';
    }
}

/**
 * Check one message. True when it contains a secret (the caller must then stop: nothing else may see the message),
 * false otherwise. Never throws.
 * @param {import('discord.js').Message} message
 * @param {{ edited?: boolean }} [opts]
 */
export async function scanMessage(message, { edited = false } = {}) {
    let found;
    try {
        if (!message?.guild || !message.author || message.author.bot || message.webhookId) return false;
        found = findSecrets(effectiveContent(message));   // a forwarded message carries its text apart from its own
        if (!found.length) return false;
    } catch {
        return false;
    }
    try {
        const settings = await deps.getGuardSettings(message.guild.id);
        if (!settings.secret_scan) return true;
        if (!firstTime(message.id)) return true;

        const removal = await removeMessage(message);
        if (removal.outcome === 'gone') return true;
        const deleted = removal.outcome === 'deleted';
        const forwarded = isForwarded(message) && !message.content;
        const told = await tellAuthor(message, found, { edited, deleted, forwarded });

        const types = [...new Set(found.map((f) => f.type))];
        deps.logger.warn(`[SecretScanner] ${deleted ? 'Removed' : 'Could not remove'} a message with ${types.join(', ')} in ${message.guild.id} (author told: ${told})`, {
            category: 'secretScan', guildId: message.guild.id, channelId: message.channel?.id, userId: message.author.id,
            messageId: message.id, types, count: found.length, outcome: removal.outcome, told, edited, forwarded,
            botId: message.client?.botId || 'default',
        });
        void deps.logFeatureEvent(() => message.guild, 'automod.secretRemoved', () => ({
            title: deleted ? '🔐 Leaked Secret Removed' : '🔐 Leaked Secret Found (not removed)',
            description: deleted
                ? `A ${forwarded ? 'forwarded ' : edited ? 'edited ' : ''}message contained ${describeFound(found)}. It was deleted${forwarded ? '. The secret may belong to somebody else.' : ' and the author was asked to reset it.'}`
                : `A ${forwarded ? 'forwarded ' : edited ? 'edited ' : ''}message contains ${describeFound(found)} and could not be deleted: ${removal.why}. Delete it by hand.`,
            fields: [
                ['Member', userLabel(message.author)],
                ['Channel', `${message.channel}`],
                ['Found', found.map((f) => `${f.label} ending \`${f.last4}\``).join('\n'), false],
                ['Author told', told === 'dm' ? 'By DM' : told === 'channel' ? 'Notice in the channel (DMs closed)' : 'Could not reach them'],
                ['Message', deleted ? null : message.url],
            ],
            footer: `User ID: ${message.author.id}`,
        }));
        return true;
    } catch (err) {
        deps.logger.warn(`[SecretScanner] handling failed in ${message.guild?.id}: ${err.message}`, { category: 'secretScan' });
        return true;
    }
}

export default { scanMessage, dmText, noticeText };
