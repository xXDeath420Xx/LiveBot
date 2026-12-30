/**
 * Invite Link Filter
 *
 * Blocks Discord invite links based on per-guild configuration stored in
 * `invite_filter_config`. When `use_whitelist` is enabled, consults the
 * unified user/role/channel whitelist in `automod_link_whitelist`.
 * What counts as an invite, and which lead to this server itself (let through): core/invite-links.js.
 *
 * Hard safety floor: members with ManageGuild or ManageMessages always bypass
 * (this is a Discord permission-based exemption, not a configurable whitelist,
 * to prevent admins from locking themselves out of their own settings channels).
 */

import { EmbedBuilder } from 'discord.js';
import logger from '../utils/logger.js';
import { getConfig, isAllowed } from '../utils/link-whitelist.js';
import { effectiveContent } from '../utils/message-effective-content.js';
import { inviteLinks, hasForeignInvite } from '../core/invite-links.js';
import { themeColor } from '../core/guild-theme.js';
import { protectionHold, isIgnoredChannel } from '../core/protection-exempt.js';

/** The card in the channel chosen for it (none chosen: nothing is posted). */
export async function postInviteCard(guild, config, { user, channel, text }) {
    const logChannel = config.log_channel_id ? guild.channels.cache.get(config.log_channel_id) : null;
    if (!logChannel) return;
    const embed = new EmbedBuilder()
        .setColor(themeColor(guild.id, 'accent'))
        .setTitle('🔗 Invite Link Blocked')
        .addFields(
            { name: 'User', value: `${user} (${user.tag})`, inline: true },
            { name: 'Channel', value: `${channel}`, inline: true },
            { name: 'Action', value: config.action, inline: true },
            { name: 'Message', value: text.substring(0, 500) || '*Empty*', inline: false }
        )
        .setTimestamp();
    await logChannel.send({ embeds: [embed] }).catch(() => {});
}

export default {
    name: 'messageCreate',
    /**
     * New messages; events/messageUpdate.js calls it for edited ones.
     * @param {{ before?: string }} [opts]  before: an edited message's text before the edit; only invites it added count;
     *        dry: look only, for a text whose author stays unnamed (core/own-words.js)
     * @returns {Promise<boolean>} true when the message was removed
     */
    async execute(message, { before = '', dry = false } = {}) {
        // Ignore bots, DMs, and system messages
        if (message.author.bot || !message.guild || message.system) return false;

        // Fast-path: no invite in the message or in what it forwards → nothing to do (skip DB lookup)
        const text = effectiveContent(message);
        if (!inviteLinks(text).length) return false;

        // Load guild config
        const config = await getConfig(message.guild.id);
        if (!config.enabled) return false;

        // Channels and categories on the message protections' ignore list (core/protection-exempt.js).
        if (await isIgnoredChannel(message.channel)) return false;

        // Hard permission floor — admins/mods always bypass
        const member = message.member || await message.guild.members.fetch(message.author.id).catch(() => null);
        if (member && (member.permissions.has('ManageGuild') || member.permissions.has('ManageMessages'))) {
            return false;
        }

        // Optional configurable whitelist
        if (config.use_whitelist && member) {
            const allowed = await isAllowed(message.guild.id, {
                userId: message.author.id,
                roleIds: [...member.roles.cache.keys()],
                channelId: message.channel.id
            });
            if (allowed) return false;
        }

        if (!await hasForeignInvite(message.guild, text, before)) return false;

        if (dry) return config.action === 'delete' || config.action === 'delete_warn';
        // Unified allowlist / global pause (core/protection-exempt.js logs the skip).
        if (member && await protectionHold(member, 'delete', 'Invite filter')) return false;

        // Apply configured action
        let removed = false;
        try {
            if (config.action === 'delete' || config.action === 'delete_warn') {
                await message.delete();
                removed = true;
            }

            if (config.action === 'delete_warn') {
                const warning = await message.channel.send({
                    content: `🚫 ${message.author}, posting Discord invite links is not allowed. If you'd like to share a server, please contact staff.`
                });
                setTimeout(() => warning.delete().catch(() => {}), 10000);
            }

            logger.info(`[InviteFilter] ${config.action} triggered`, {
                guildId: message.guild.id,
                channelId: message.channel.id,
                userId: message.author.id,
                action: config.action
            });

            await postInviteCard(message.guild, config, { user: message.author, channel: message.channel, text });
        } catch (error) {
            logger.debug(`[InviteFilter] Action failed: ${error.message}`);
        }
        return removed;
    }
};
