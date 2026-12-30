/**
 * Suggestion approval (register H-662).
 *
 * With "Require staff approval" on (suggestion_config.require_approval), a new suggestion is not
 * posted where members vote. It is saved as 'pending' and a review card with Approve and Reject
 * buttons goes to the staff review channel (staff_review_channel_id) when one is set. Approving it,
 * from that card, /engage suggest approve or the dashboard, posts it to the suggestions channel for
 * voting; rejecting it never posts it. Votes are refused while a suggestion is pending (older
 * suggestions posted while pending may still carry vote buttons).
 *
 * With it off, a suggestion is posted at once and shown as "Open for votes" until staff decide on it
 * (shownStatus in core/suggestion-tag-helpers.js); they can approve, reject or implement it all the same.
 *
 * Staff are members with Manage Server or the suggestions staff role (approved_role_id).
 *
 * suggestions.review_channel_id / review_message_id (migrations/448_suggestion_review_card.js) point
 * at the review card so it can be closed whichever way the decision is made.
 */
import {
    EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits,
} from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import SuggestionManager from './suggestion-manager.js';
import { suggestionLabel } from './suggestion-number.js';

const on = (v) => v === true || v === 1 || v === '1';

/** Approval is required: new suggestions wait for staff before they are posted. */
export function holdsForReview(config) {
    return on(config?.require_approval);
}

/** Members can vote once a suggestion is out of the approval queue. */
export function votingOpen(status) {
    return status !== 'pending';
}

/** Manage Server, or the suggestions staff role. */
export function isSuggestionStaff(member, config) {
    if (member?.permissions?.has?.(PermissionFlagsBits.ManageGuild)) return true;
    const roleId = config?.approved_role_id;
    return Boolean(roleId && member?.roles?.cache?.has?.(roleId));
}

export async function getSuggestionConfig(guildId) {
    const [rows] = await pool.execute('SELECT * FROM suggestion_config WHERE guild_id = ?', [guildId]);
    return rows[0] || null;
}

/** The row by its database id, which buttons and the dashboard's forms carry. Numbers people type: findSuggestion (core/suggestion-number.js). */
export async function getSuggestion(guildId, suggestionId) {
    const [rows] = await pool.execute('SELECT * FROM suggestions WHERE id = ? AND guild_id = ?', [suggestionId, guildId]);
    return rows[0] || null;
}

/** The Approve / Reject buttons on a review card. */
export function reviewButtons(suggestionId) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`sgr:approve:${suggestionId}`).setLabel('Approve').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`sgr:reject:${suggestionId}`).setLabel('Reject').setStyle(ButtonStyle.Danger),
    );
}

/** Post the review card for a held suggestion (`suggestion`: its row); returns true when it was posted. */
export async function postReviewCard({ guild, config, suggestion, text, userId, anonymous }) {
    if (!config?.staff_review_channel_id) return false;
    const channel = guild.channels.cache.get(config.staff_review_channel_id)
        || await guild.channels.fetch(config.staff_review_channel_id).catch(() => null);
    if (!channel?.isTextBased?.()) return false;

    const base = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/$/, '');
    const embed = new EmbedBuilder()
        .setColor(0xFFA500)
        .setTitle(`Suggestion ${suggestionLabel(suggestion)} is waiting for approval`)
        .setURL(`${base}/manage/${guild.id}?page=suggestions`)
        .setDescription(String(text).slice(0, 4000))
        .addFields({ name: 'From', value: anonymous ? 'Sent anonymously' : `<@${userId}>`, inline: true })
        .setFooter({ text: 'Approve posts it for voting. Reject keeps it private.' });
    const message = await channel.send({ embeds: [embed], components: [reviewButtons(suggestion.id)], allowedMentions: { parse: [] } })
        .catch((err) => { logger.warn('[Suggestions] Review card not posted', { guildId: guild.id, error: err.message }); return null; });
    if (!message) return false;
    await pool.execute('UPDATE suggestions SET review_channel_id = ?, review_message_id = ? WHERE id = ?',
        [channel.id, message.id, suggestion.id]).catch(() => {});
    return true;
}

/** Mark the review card as decided and take its buttons off. Best effort. */
async function closeReviewCard(guild, suggestion, status, reviewerId, note = null) {
    if (!suggestion?.review_channel_id || !suggestion.review_message_id) return;
    try {
        const channel = guild.channels.cache.get(suggestion.review_channel_id)
            || await guild.channels.fetch(suggestion.review_channel_id).catch(() => null);
        const message = await channel?.messages?.fetch(suggestion.review_message_id).catch(() => null);
        if (!message?.embeds?.[0]) return;
        const manager = new SuggestionManager(guild.client);
        const verb = status === 'approved' ? 'Approved and posted for voting' : 'Rejected';
        const embed = EmbedBuilder.from(message.embeds[0])
            .setColor(manager.getStatusColor(status))
            .setTitle(`Suggestion ${suggestionLabel(suggestion)}: ${manager.getStatusDisplay(status)}`)
            .setFooter({ text: verb });
        if (reviewerId) embed.addFields({ name: 'By', value: `<@${reviewerId}>`, inline: true });
        if (note) embed.addFields({ name: status === 'rejected' ? 'Reason' : 'Response', value: String(note).slice(0, 1024), inline: false });
        await message.edit({ embeds: [embed], components: [], allowedMentions: { parse: [] } });
    } catch (err) {
        logger.warn('[Suggestions] Could not close the review card', { guildId: guild.id, suggestionId: suggestion.id, error: err.message });
    }
}

/**
 * Save a new suggestion and either post it for voting or hold it for staff.
 * @returns {Promise<{ id: number, label: string, held: boolean, reviewCard: boolean }>}  label: '#3', what people see
 */
export async function submitSuggestion({ client, guild, user, text, anonymous = false, config }) {
    const manager = new SuggestionManager(client);
    const held = holdsForReview(config);
    const suggestion = await manager.createSuggestion(guild.id, user.id, text, anonymous, config);
    const made = { id: suggestion.id, label: suggestionLabel(suggestion), held };
    if (held) return { ...made, reviewCard: await postReviewCard({ guild, config, suggestion, text, userId: user.id, anonymous }) };
    await manager.postSuggestion(guild, config.suggestions_channel_id, suggestion, text, user, anonymous, 'open');
    return { ...made, reviewCard: false };
}

/**
 * Approve a suggestion. One that was held (never posted) is posted to the suggestions channel now.
 * @returns {Promise<{ ok: boolean, error?: string, posted?: boolean }>}
 */
export async function approveSuggestion({ client, guild, suggestionId, reviewerId, response = null }) {
    const suggestion = await getSuggestion(guild.id, suggestionId);
    if (!suggestion) return { ok: false, error: 'Suggestion not found.' };
    const manager = new SuggestionManager(client);
    await manager.updateStatus(suggestionId, 'approved', reviewerId, response);

    let posted = false;
    if (!suggestion.message_id) {
        const config = await getSuggestionConfig(guild.id);
        if (!config?.suggestions_channel_id) {
            return { ok: false, error: 'Approved, but there is no suggestions channel to post it in. Set one on the dashboard.' };
        }
        try {
            await manager.postSuggestion(guild, config.suggestions_channel_id, suggestion, suggestion.suggestion_text,
                `<@${suggestion.user_id}>`, Boolean(Number(suggestion.is_anonymous)), 'approved');
            posted = true;
        } catch (err) {
            logger.error('[Suggestions] Approved suggestion could not be posted', { guildId: guild.id, suggestionId, error: err.message });
            return { ok: false, error: 'Approved, but posting it to the suggestions channel failed. Check that I can send messages there.' };
        }
        if (response) {
            const fresh = await getSuggestion(guild.id, suggestionId);
            await manager.updateSuggestionEmbed(guild, fresh, 'approved', response);
        }
    } else {
        await manager.updateSuggestionEmbed(guild, suggestion, 'approved', response);
    }

    await closeReviewCard(guild, suggestion, 'approved', reviewerId, response);
    if (!Number(suggestion.is_anonymous)) {
        await manager.notifyUser(client, guild.name, suggestion, 'approved', response);
    }
    return { ok: true, posted };
}

/**
 * The dashboard's Approve / Reject / Mark implemented: the same decision, through the bot that serves
 * the server. When that bot cannot see the server (still starting, say) an approval is refused, since it
 * could not be posted; a rejection or implemented mark only needs the status saved.
 */
export async function decideFromDashboard({ guildId, suggestionId, reviewerId, decision }) {
    const client = global.botManager?.getClientForGuild?.(guildId) || global.botManager?.getDefaultClient?.() || null;
    const guild = client?.guilds?.cache?.get(guildId) || null;
    if (!guild) {
        if (decision === 'approved') return { ok: false, error: 'The bot cannot see this server right now, so the suggestion could not be posted. Try again in a minute.' };
        logger.warn('[Suggestions] Dashboard decision saved without the bot', { guildId, suggestionId, decision });
        await pool.execute('UPDATE suggestions SET status = ?, reviewed_by = ?, reviewed_at = NOW() WHERE guild_id = ? AND id = ?',
            [decision, reviewerId, guildId, suggestionId]);
        return { ok: true, posted: false };
    }
    if (decision === 'implemented') return implementSuggestion({ client, guild, suggestionId, reviewerId });
    return decision === 'approved'
        ? approveSuggestion({ client, guild, suggestionId, reviewerId })
        : rejectSuggestion({ client, guild, suggestionId, reviewerId });
}

/**
 * Mark a suggestion implemented: the status, the posted message and a DM to the author (/engage suggest implement and the
 * dashboard).
 */
export async function implementSuggestion({ client, guild, suggestionId, reviewerId }) {
    const suggestion = await getSuggestion(guild.id, suggestionId);
    if (!suggestion) return { ok: false, error: 'Suggestion not found.' };
    const manager = new SuggestionManager(client);
    await manager.updateStatus(suggestionId, 'implemented', reviewerId);
    if (suggestion.message_id) await manager.updateSuggestionEmbed(guild, suggestion, 'implemented');
    if (!Number(suggestion.is_anonymous)) {
        await manager.notifyUser(client, guild.name, suggestion, 'implemented');
    }
    return { ok: true };
}

/** Remove one post of a suggestion; in a forum that is the whole thread. False only when it is still there. */
async function removePost(guild, channelId, messageId) {
    if (!channelId || !messageId) return true;
    try {
        const channel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId);
        if (!channel) return true;
        if (channel.isThread?.() && channel.id === messageId) await channel.delete('Suggestion deleted on the dashboard');
        else await channel.messages.delete(messageId);
        return true;
    } catch (err) {
        if (err?.code === 10003 || err?.code === 10008) return true;   // the channel or the message is already gone
        logger.warn('[Suggestions] Could not remove a suggestion post', { guildId: guild.id, channelId, error: err.message });
        return false;
    }
}

/**
 * The dashboard's Delete: the post with its vote buttons, the staff review card and the entry (its votes go with it).
 * Refused while the bot cannot see the server, because the post would stay behind.
 * @returns {Promise<{ ok: boolean, error?: string, postLeft?: boolean }>}
 */
export async function deleteSuggestion({ guildId, suggestionId }) {
    const suggestion = await getSuggestion(guildId, suggestionId);
    if (!suggestion) return { ok: false, error: 'Suggestion not found.' };
    const client = global.botManager?.getClientForGuild?.(guildId) || global.botManager?.getDefaultClient?.() || null;
    const guild = client?.guilds?.cache?.get(guildId) || null;
    if (!guild) return { ok: false, error: 'The bot cannot see this server right now, so nothing was deleted. Try again in a minute.' };

    const removed = [
        await removePost(guild, suggestion.channel_id, suggestion.message_id),
        await removePost(guild, suggestion.review_channel_id, suggestion.review_message_id),
    ];
    await pool.execute('DELETE FROM suggestions WHERE id = ? AND guild_id = ?', [suggestionId, guildId]);
    await new SuggestionManager(client).recountAuthor(guildId, suggestion.user_id);
    return { ok: true, postLeft: removed.includes(false) };
}

/** Reject a suggestion. A held one stays private; a posted one shows the decision. */
export async function rejectSuggestion({ client, guild, suggestionId, reviewerId, reason = null }) {
    const suggestion = await getSuggestion(guild.id, suggestionId);
    if (!suggestion) return { ok: false, error: 'Suggestion not found.' };
    const manager = new SuggestionManager(client);
    await manager.updateStatus(suggestionId, 'rejected', reviewerId, reason);
    if (suggestion.message_id) await manager.updateSuggestionEmbed(guild, suggestion, 'rejected', reason);
    await closeReviewCard(guild, suggestion, 'rejected', reviewerId, reason);
    if (!Number(suggestion.is_anonymous)) {
        await manager.notifyUser(client, guild.name, suggestion, 'rejected', reason);
    }
    return { ok: true };
}
