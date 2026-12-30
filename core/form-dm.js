/**
 * Deliver a form response to people by DM.
 *
 * A DM is the only form destination that can fail permanently and invisibly — closed DMs, a
 * blocked bot, a member who left the server — and it is sent from a background handler with nobody
 * to report the failure to. So every attempt is recorded in form_dm_deliveries, and the dashboard
 * reads that back. "I never got a DM" has to be an answerable question.
 *
 * Sending is always best-effort with respect to the submission itself: the answers are stored
 * BEFORE this runs, and nothing in here may throw far enough to make a member think their
 * submission failed.
 */
import { EmbedBuilder } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { themeColor } from './guild-theme.js';
import { cutText, embedsOf, messagesOf } from './long-text.js';

/** Parse the stored dm_user_ids blob into an array of snowflakes. */
export function parseRecipients(raw) {
    if (!raw) return [];
    let list = raw;
    if (typeof raw === 'string') {
        try { list = JSON.parse(raw); } catch { list = raw.split(/[\s,]+/); }
    }
    if (!Array.isArray(list)) return [];
    return [...new Set(list.map(v => String(v).trim()).filter(v => /^\d{17,20}$/.test(v)))].slice(0, 10);
}

/** Serialise a recipient list for storage. Returns null for an empty list. */
export function serialiseRecipients(list) {
    const ids = parseRecipients(list);
    return ids.length ? JSON.stringify(ids) : null;
}

/**
 * Discord's own words for why a DM bounced. The raw codes mean nothing to a server owner, and
 * "Cannot send messages to this user" is the single most common one by a wide margin — it means
 * the recipient has DMs from server members switched off, which only they can change.
 */
export function describeDmError(error) {
    switch (error?.code) {
        case 50007: return "Their DMs are closed — they need to allow direct messages from server members.";
        case 50001: return 'The bot cannot access that user.';
        case 10013: return 'That user no longer exists.';
        default: return error?.message || 'Unknown error';
    }
}

/**
 * One submission with every answer in full, as embeds: long answers need more than one (core/long-text.js messagesOf() for posting them).
 * Says which server and which form up front — a recipient may own several, and a DM carries no
 * channel context of its own to infer it from. `note`: { name, value } for whoever reads it, under the answers.
 */
export function buildResponseEmbeds({ guild, formName, answers, submitter, guildId, note = null }) {
    const embed = new EmbedBuilder()
        .setColor(themeColor(guildId, 'primary'))
        .setTitle(cutText(`New response: ${formName}`, 256))
        .setTimestamp();

    if (guild?.name) {
        embed.setAuthor({
            name: cutText(guild.name, 256),
            iconURL: guild.iconURL?.({ size: 64 }) || undefined
        });
    }

    if (submitter) {
        const who = submitter.displayName && submitter.displayName !== submitter.username
            ? `${submitter.displayName} (@${submitter.username})`
            : `@${submitter.username}`;
        embed.setDescription(`Submitted by **${who}** — <@${submitter.id}>`);
        if (submitter.avatarUrl) embed.setThumbnail(submitter.avatarUrl);
        embed.setFooter({ text: `User ID: ${submitter.id}` });
    }

    const rows = Object.entries(answers || {}).map(([name, answer]) => ({ name, value: String(answer || '').trim() || '*No answer*' }));
    return embedsOf(embed, note ? [...rows, note] : rows, () => new EmbedBuilder().setColor(themeColor(guildId, 'primary')));
}

/**
 * DM every recipient, recording each outcome. `after(user)`: something to send once theirs has arrived.
 * @returns {Promise<{sent: string[], failed: {userId: string, reason: string}[]}>}
 */
export async function deliverToRecipients(client, { recipients, embeds, components = [], after = null, formId, guildId, submissionId = null }) {
    const sent = [];
    const failed = [];
    const messages = messagesOf(embeds);

    for (const userId of recipients) {
        let status = 'sent';
        let reason = null;
        try {
            const user = await client.users.fetch(userId);
            // `components` carries the reply controls. They are attached to the notification
            // itself so answering somebody never requires going and finding them first.
            for (const [n, part] of messages.entries()) await user.send({ embeds: part, components: n === messages.length - 1 ? components : [] });
            sent.push(userId);
            if (after) await after(user).catch(error => logger.warn('[Form DM] The files did not follow', { formId, userId, error: error.message }));
        } catch (error) {
            status = 'failed';
            reason = describeDmError(error);
            failed.push({ userId, reason });
            logger.warn('[Form DM] Could not deliver', { formId, guildId, userId, code: error?.code, reason });
        }

        await pool.execute(
            `INSERT INTO form_dm_deliveries (submission_id, form_id, guild_id, user_id, status, error)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [submissionId, formId, guildId, userId, status, reason ? String(reason).slice(0, 255) : null]
        ).catch(() => { /* the log is a convenience; never let it sink a delivery */ });
    }

    return { sent, failed };
}
