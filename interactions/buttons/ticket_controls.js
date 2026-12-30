/**
 * The ticket buttons added for Ticket Tool parity (migration 514). Ids are tkt_<action>:<ticket id>
 * (core/ticket-rules.js ticketButtonId), routed here by the 'tkt_' prefix in interactions/handlerRegistry.js.
 *
 *   claim  Claim on the ticket's first message (panel claim_button): staff only
 *   cfm    "Close" on the "Are you sure?" prompt (panel confirm_close): same people as the Close button
 *   cxl    "Cancel" on that prompt
 *   tr     Transcript on the staff controls of a closed ticket: the transcript, privately
 *   reo    Reopen on the staff controls
 *   del    Delete on the staff controls (transcript saved again first, then the channel goes)
 *   ask    Ask to close on the ticket's first message (panel ask_close_button): staff only (core/ticket-ask-close.js)
 *   acy    "Yes, close it" on that question, for the member the ticket belongs to
 *   acn    "No, keep it open"
 * Staff = any of the ticket's staff roles (core/ticket-rules.js staffRoleIdsFor) or an Administrator.
 */
import { EmbedBuilder } from 'discord.js';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { guildChannel } from '../../utils/guild-channel.js';
import { themeColor } from '../../core/guild-theme.js';
import { ticketLabel } from '../../core/ticket-number.js';
import { logFeatureEvent, userLabel } from '../../core/feature-log.js';
import {
    ticketStaffContext, claimTicket, reopenTicket, deleteClosedTicket, buildTicketTranscript, transcriptAttachment,
} from '../../core/ticket-manager.js';
import { isTicketStaff, parseTicketButtonId } from '../../core/ticket-rules.js';
import { askToClose, askedText, keepTicketOpen } from '../../core/ticket-ask-close.js';
import { canCloseTicket, runTicketClose, reportTicketButtonError } from './ticket_close.js';

const ephemeral = (content) => ({ content, ephemeral: true });

export async function handleTicketControlButton(interaction) {
    const parsed = parseTicketButtonId(interaction.customId);
    if (!parsed || !interaction.guild) return;
    const { action, ticketId } = parsed;
    try {
        if (action === 'cxl') {
            await interaction.update({ content: 'The ticket stays open.', components: [] });
            return;
        }

        const [[ticket]] = await pool.execute('SELECT * FROM tickets WHERE id = ? AND guild_id = ?', [ticketId, interaction.guild.id]);
        if (!ticket) {
            await interaction.reply(ephemeral('This ticket no longer exists.'));
            return;
        }
        const { panel, guildConfig, staffRoleIds } = await ticketStaffContext(ticket);
        const member = interaction.member;
        const staff = isTicketStaff(member, staffRoleIds, { allowAdmin: true });
        const channel = interaction.channel?.id === ticket.channel_id
            ? interaction.channel
            : await guildChannel(interaction.guild, ticket.channel_id);

        if (action === 'cfm') {
            if (ticket.status === 'closed') {
                await interaction.update({ content: 'This ticket has already been closed.', components: [] });
                return;
            }
            if (!canCloseTicket(member, ticket, staffRoleIds)) {
                await interaction.update({ content: 'You do not have permission to close this ticket.', components: [] });
                return;
            }
            await runTicketClose(interaction, ticket, panel || guildConfig, { fromConfirm: true });
            return;
        }

        if (action === 'acy' || action === 'acn') {
            if (member.id !== ticket.user_id) {
                await interaction.reply(ephemeral(`Only <@${ticket.user_id}> can answer this.${staff ? ' To close the ticket yourself, use Close Ticket.' : ''}`));
                return;
            }
            if (ticket.status === 'closed') {
                await interaction.update({ content: 'This ticket has already been closed.', embeds: [], components: [] });
                return;
            }
            const answer = (text) => ({ content: '', embeds: [new EmbedBuilder().setColor(themeColor(interaction.guildId, 'primary')).setDescription(text)], components: [] });
            if (action === 'acy') {
                await runTicketClose(interaction, ticket, panel || guildConfig, { fromConfirm: true, ack: answer(`${member} is done here.`) });
                return;
            }
            await keepTicketOpen(ticket.id);
            await interaction.update(answer(`${member} still needs help, so this ticket stays open.`));
            return;
        }

        if (!staff) {
            await interaction.reply(ephemeral('Only the support team can use this button.'));
            return;
        }
        if (!channel) {
            await interaction.reply(ephemeral('The ticket channel is gone.'));
            return;
        }

        if (action === 'claim') {
            if (ticket.status !== 'open') {
                await interaction.reply(ephemeral('This ticket has already been closed.'));
                return;
            }
            if (ticket.claimed_by_id) {
                await interaction.reply(ephemeral(ticket.claimed_by_id === member.id
                    ? 'You have already claimed this ticket.'
                    : `This ticket has already been claimed by <@${ticket.claimed_by_id}>.`));
                return;
            }
            await interaction.deferReply({ ephemeral: true });
            const result = await claimTicket({ client: interaction.client, channel, ticket, panel, staffMember: member });
            if (!result.ok) {
                await interaction.editReply(result.error);
                return;
            }
            await channel.send({
                embeds: [new EmbedBuilder().setColor(themeColor(interaction.guildId, 'warning')).setDescription(`🎟️ This ticket has been claimed by ${member}.`)],
                allowedMentions: { parse: [] },
            }).catch(() => {});
            await interaction.editReply('You have claimed this ticket.');
            logger.info(`Ticket #${ticket.id} claimed by ${member.user?.tag ?? member.id} (button)`, { guildId: interaction.guildId, category: 'tickets' });
            void logFeatureEvent(() => interaction.guild, 'tickets.claimed', () => ({
                title: '🙋 Ticket Claimed',
                fields: [['Ticket', `<#${channel.id}> (${ticketLabel(ticket)})`], ['Claimed By', userLabel(member)],
                    ['Opened By', ticket.user_id && ticket.user_id !== '0' ? userLabel(ticket.user_id) : 'Website applicant']],
                url: `https://discord.com/channels/${interaction.guildId}/${channel.id}`,
            }));
            return;
        }

        if (action === 'ask') {
            await interaction.deferReply({ ephemeral: true });
            const asked = await askToClose({ guild: interaction.guild, channel, ticket, panel, actor: interaction.user });
            await interaction.editReply(asked.ok ? askedText(asked) : asked.error);
            return;
        }

        if (action === 'tr') {
            await interaction.deferReply({ ephemeral: true });
            const transcriptSetting = panel?.save_transcripts;
            const save = !(transcriptSetting === false || transcriptSetting === 0 || transcriptSetting === '0');
            const built = await buildTicketTranscript(interaction.client, interaction.guild, channel, ticket, { save });
            if (save && built.url) await pool.execute('UPDATE tickets SET transcript_url = ? WHERE id = ?', [built.url, ticket.id]).catch(() => {});
            const file = transcriptAttachment(ticket, built.html);
            const lines = [`Transcript of ticket ${ticketLabel(ticket)} (${built.messageCount} messages).`];
            if (built.url) lines.push(`Saved: ${built.url}`);
            if (!file && !built.url) lines.push('It is too large to attach here.');
            await interaction.editReply({ content: lines.join('\n'), ...(file ? { files: [file] } : {}) });
            return;
        }

        if (action === 'reo') {
            if (ticket.status !== 'closed') {
                await interaction.reply(ephemeral('This ticket is already open.'));
                return;
            }
            await interaction.deferReply({ ephemeral: true });
            const result = await reopenTicket({ client: interaction.client, guild: interaction.guild, channel, ticket, panel, actor: interaction.user });
            if (!result.ok) {
                await interaction.editReply(result.error);
                return;
            }
            // The controls belong to the closed ticket; Close is on the ticket's first message again.
            await interaction.message?.delete?.().catch(() => {});
            await interaction.editReply(result.warning ? `Ticket reopened.
${result.warning}` : 'Ticket reopened.');
            return;
        }

        if (action === 'del') {
            if (ticket.status !== 'closed') {
                await interaction.reply(ephemeral('Close the ticket before deleting it.'));
                return;
            }
            await interaction.deferReply({ ephemeral: true });
            const result = await deleteClosedTicket({ client: interaction.client, guild: interaction.guild, channel, ticket, panel, actor: interaction.user });
            if (!result.ok) {
                await interaction.editReply(result.error);
                return;
            }
            await channel.send({
                embeds: [new EmbedBuilder().setColor(themeColor(interaction.guildId, 'danger')).setDescription(`⛔ ${interaction.user} deleted this ticket. The channel goes in 5 seconds.`)],
                allowedMentions: { parse: [] },
            }).catch(() => {});
            await interaction.editReply('The ticket channel is deleted in 5 seconds.').catch(() => {});
        }
    } catch (error) {
        logger.error(`[Ticket control ${action}] failed`, error);
        await reportTicketButtonError(interaction, 'Something went wrong with this ticket button. Please try again.');
    }
}

export default handleTicketControlButton;
