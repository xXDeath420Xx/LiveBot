import { EmbedBuilder, PermissionsBitField, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { closeTicket, claimArchiveClose, releaseArchiveClose, ticketStaffContext } from '../../core/ticket-manager.js';
import { themeColor } from '../../core/guild-theme.js';
import { closePath, isTicketStaff, needsCloseConfirm, ticketButtonId } from '../../core/ticket-rules.js';

/**
 * Who may close: the member who opened it, any of the ticket's staff roles (the panel's support roles and
 * the default panel's), or an Administrator.
 */
export function canCloseTicket(member, ticket, staffRoleIds) {
    if (!member) return false;
    if (ticket.user_id === member.id) return true;
    if (isTicketStaff(member, staffRoleIds)) return true;
    return !!member.permissions?.has?.(PermissionsBitField.Flags.Administrator);
}

/**
 * Tell the person who pressed a ticket button that something went wrong, whatever state the interaction
 * is in: a deferred reply still "thinking…" is removed and the message sent privately instead; an
 * interaction already answered (or updated, like the "Are you sure?" prompt) gets a private follow-up;
 * only one not yet acknowledged gets a reply (which is what used to be tried, and failed silently, every time).
 */
export async function reportTicketButtonError(interaction, content) {
    const privately = { content, ephemeral: true };
    if (interaction.deferred && !interaction.replied) {
        await interaction.deleteReply().catch(() => {});
        return interaction.followUp(privately).catch(() => {});
    }
    if (interaction.replied || interaction.deferred) return interaction.followUp(privately).catch(() => {});
    return interaction.reply(privately).catch(() => {});
}

/**
 * Close the ticket from a button press: the Close button itself, or "Close" on the "Are you sure?"
 * prompt (`fromConfirm`, an ephemeral message, so the notice goes to the channel instead). `ack` is what the
 * pressed message becomes; the member's "Yes, close it" (core/ticket-ask-close.js) has its own.
 * The interaction is acknowledged first (Discord allows 3 seconds), and only then, on the archive path,
 * is the row closed: a second press is told it lost instead of announcing a second close, and a press
 * that could not be acknowledged leaves the ticket untouched. Anything that fails between closing the
 * row and closeTicket opens it again.
 * @param {{ fromConfirm?: boolean, ack?: object, db?: { execute: Function } }} [opts]  db: tests pass a fake
 */
export async function runTicketClose(interaction, ticket, config, { fromConfirm = false, ack = { content: 'Closing the ticket…', components: [] }, db = pool } = {}) {
    const archive = closePath(config) === 'archive';

    if (fromConfirm) await interaction.update(ack);
    else await interaction.deferReply();

    let claimed = false;
    try {
        if (archive) {
            claimed = await claimArchiveClose(ticket.id, interaction.user.id, db);
            if (!claimed) {
                const content = 'This ticket has already been closed.';
                if (fromConfirm) {
                    await interaction.editReply({ content, components: [] }).catch(() => {});
                } else {
                    // The public "thinking" reply goes; the loser is told privately.
                    await interaction.deleteReply().catch(() => {});
                    await interaction.followUp({ content, ephemeral: true }).catch(() => {});
                }
                return;
            }
        }

        const closingEmbed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'danger'))
            .setDescription(`🔒 Ticket closed by ${interaction.user}. Generating transcript and archiving...`);
        if (fromConfirm) await interaction.channel.send({ embeds: [closingEmbed], allowedMentions: { parse: [] } }).catch(() => {});
        else await interaction.editReply({ embeds: [closingEmbed] });
    } catch (error) {
        if (claimed) await releaseArchiveClose(ticket.id, interaction.user.id, db);
        throw error;
    }

    // Close the ticket using ticket-manager
    const result = await closeTicket(
        interaction.client,
        interaction.guild,
        interaction.channel,
        ticket,
        interaction.user,
        config,
        null,
        { preClaimed: archive, db }
    );

    if (result.success && result.warning) {
        // Closed, but part of the archive did not happen (the move to the closed category): say what to fix.
        await interaction.followUp({ content: result.warning, ephemeral: true }).catch(() => {});
    }

    if (!result.success) {
        if (result.alreadyClosed) {
            await interaction.followUp({ content: 'This ticket has already been closed.', ephemeral: true }).catch(() => {});
            return;
        }
        logger.error('[Close Ticket Error]', result.error);
        if (result.path === 'archive') {
            // The panel keeps closed tickets: never delete the channel to clean up a failed archive.
            await interaction.followUp({ content: 'Closing failed part-way. The channel was kept; check it and try again.', ephemeral: true }).catch(() => {});
            return;
        }
        await interaction.followUp({
            content: 'An error occurred while closing the ticket. The channel will be deleted in 10 seconds.',
            ephemeral: true
        });

        setTimeout(async () => {
            await interaction.channel.delete('Ticket close failed but channel cleanup needed.').catch(() => {});
        }, 10000);
    }
}

/**
 * Handle ticket close button clicks
 * @param {ButtonInteraction} interaction
 */
export async function handleTicketClose(interaction) {
    try {
        const guildId = interaction.guild.id;
        const channelId = interaction.channel.id;

        // Get ticket from database
        const [tickets] = await pool.execute(
            "SELECT * FROM tickets WHERE guild_id = ? AND channel_id = ?",
            [guildId, channelId]
        );

        if (tickets.length === 0) {
            await interaction.reply({
                content: 'This is not a valid ticket channel.',
                ephemeral: true
            });
            return;
        }

        const ticket = tickets[0];

        if (ticket.status === 'closed') {
            await interaction.reply({
                content: 'This ticket has already been closed.',
                ephemeral: true
            });
            return;
        }

        // Panel config (ticket_panels), else the one-panel setup (ticket_config), and the staff roles.
        const { panel, guildConfig, staffRoleIds } = await ticketStaffContext(ticket);
        const config = panel || guildConfig;

        if (!canCloseTicket(interaction.member, ticket, staffRoleIds)) {
            await interaction.reply({
                content: 'You do not have permission to close this ticket.',
                ephemeral: true
            });
            return;
        }

        // Two-step close (panel confirm_close): ask first, the answer comes back to ticket_controls.js.
        if (needsCloseConfirm(panel)) {
            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(ticketButtonId('cfm', ticket.id)).setLabel('Close').setStyle(ButtonStyle.Danger),
                new ButtonBuilder().setCustomId(ticketButtonId('cxl', ticket.id)).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
            );
            await interaction.reply({ content: 'Are you sure you want to close this ticket?', components: [row], ephemeral: true });
            return;
        }

        await runTicketClose(interaction, ticket, config);

    } catch (error) {
        logger.error('[Ticket Close Button Error]', error);
        await reportTicketButtonError(interaction, 'An error occurred while closing the ticket.');
    }
}

export default handleTicketClose;
