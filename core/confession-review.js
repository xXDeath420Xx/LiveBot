/**
 * Confessions that wait for staff ("Require approval" on the Confessions page): the card in the review channel with its
 * Approve and Reject buttons, and the decision itself, shared with the dashboard. Nothing here knows who sent one:
 * that stays in confession_senders, for server admins on the dashboard.
 *
 * confessions.approved: 0 waiting, 1 approved (message_id is the post), -1 rejected.
 */
import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { themeColor } from './guild-theme.js';

const STATE = { 1: 'approved', '-1': 'rejected' };

/** The anonymous post a confession becomes. */
export function confessionEmbed(guildId, number, text) {
    return new EmbedBuilder()
        .setColor(themeColor(guildId, 'primary'))
        .setTitle(`📝 Confession #${number}`)
        .setDescription(String(text || '').slice(0, 4096))
        .setFooter({ text: 'Anonymous' })
        .setTimestamp();
}

/** What staff see in the review channel for a waiting confession. */
export function reviewCard(guildId, { id, number, text }) {
    const base = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/$/, '');
    return {
        embeds: [new EmbedBuilder()
            .setColor(themeColor(guildId, 'warning'))
            .setTitle(`Confession #${number} is waiting for review`)
            .setURL(`${base}/manage/${guildId}?page=confessions`)
            .setDescription(String(text || '').slice(0, 4000))
            .setFooter({ text: 'Approve posts it without a name. Reject keeps it private.' })],
        components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`cfr:approve:${id}`).setLabel('Approve').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(`cfr:reject:${id}`).setLabel('Reject').setStyle(ButtonStyle.Danger),
        )],
        allowedMentions: { parse: [] },
    };
}

/**
 * Approve (post it in the confession channel) or reject a waiting confession. Only one of two decisions made in the
 * same moment, from the card and from the dashboard, goes through, so it is never posted twice.
 * @param {object} p guild (live, null while the bot is not connected), guildId, confessionId, decision 'approve' | 'reject'
 * @returns {Promise<{ ok: true, number } | { ok: false, status: number, error: string, decided?: 'approved'|'rejected', number? }>}
 */
export async function decideConfession({ guild, guildId, confessionId, decision }) {
    const [[row]] = await pool.execute('SELECT * FROM confessions WHERE id = ? AND guild_id = ?', [confessionId, guildId]);
    if (!row) return { ok: false, status: 404, error: 'That confession no longer exists.' };
    const number = row.confession_number;
    const claim = async (to) => {
        const [res] = await pool.execute('UPDATE confessions SET approved = ? WHERE id = ? AND guild_id = ? AND approved = 0', [to, confessionId, guildId]);
        return res.affectedRows > 0;
    };
    const taken = async () => {
        const [[now]] = await pool.execute('SELECT approved FROM confessions WHERE id = ? AND guild_id = ?', [confessionId, guildId]);
        const decided = STATE[now?.approved] ?? 'approved';
        return { ok: false, status: 409, error: `Confession #${number} was already ${decided}.`, decided, number };
    };

    if (decision === 'reject') return (await claim(-1)) ? { ok: true, number } : taken();

    const [[config]] = await pool.execute('SELECT channel_id FROM confession_config WHERE guild_id = ?', [guildId]);
    if (!guild) return { ok: false, status: 503, error: 'The bot is not connected to this server right now.' };
    const channel = guild.channels.cache.get(config?.channel_id || row.channel_id);
    if (!channel?.isTextBased?.()) return { ok: false, status: 400, error: 'The confession channel is gone. Choose another one on the Confessions page first.' };
    if (!(await claim(1))) return taken();
    try {
        const message = await channel.send({ embeds: [confessionEmbed(guildId, number, row.content)] });
        await pool.execute('UPDATE confessions SET message_id = ? WHERE id = ? AND guild_id = ?', [message.id, confessionId, guildId]);
        return { ok: true, number };
    } catch (err) {
        logger.warn('[Confessions] An approved confession could not be posted', { guildId, confessionId, error: err.message });
        await pool.execute('UPDATE confessions SET approved = 0 WHERE id = ? AND guild_id = ? AND message_id IS NULL', [confessionId, guildId]);
        return { ok: false, status: 502, error: `The bot could not post in #${channel.name}. Check that it may send messages there; the confession is still waiting.` };
    }
}
