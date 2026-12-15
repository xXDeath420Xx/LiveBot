/**
 * Button handlers for CAH. Custom-id format: `cah_<action>:<gameId>[:<arg>]`.
 *
 *   cah_join         — join lobby
 *   cah_leave        — leave game
 *   cah_startgame    — host starts the game
 *   cah_hand         — player requests their ephemeral hand
 *   cah_status       — refresh main embed
 *   cah_judge:N      — czar picks winning submission N
 *
 * The game work goes through core/cah-actions.js: here when this process holds the game, else in the bot process
 * over the bot bridge (a custom bot's clicks arrive in its cf-bots worker, which does not hold website-made games).
 * Error codes are turned into player text by core/cah-text.js.
 */
import {
    ActionRowBuilder, PermissionFlagsBits,
    ModalBuilder, TextInputBuilder, TextInputStyle
} from 'discord.js';
import { cahAction } from '../../core/cah-actions.js';
import { cahErrorText, stateLabel } from '../../core/cah-text.js';
import { buildHandSelectMenu, buildHandEmbed } from '../../core/cah-discord-adapter.js';
import logger from '../../utils/logger.js';
import { displayNameFor } from '../../utils/display-name.js';

function gameFromId(customId) {
    const parts = customId.split(':');
    return { action: parts[0], gameId: parts[1], arg: parts[2] };
}

const fail = (interaction, r) => `❌ ${cahErrorText(r.reason, { ...r, guildId: interaction.guildId })}`;

export function buildPasswordModal(gameId) {
    return new ModalBuilder()
        .setCustomId(`cah_pwjoin:${gameId}`)
        .setTitle('🔒 Password required')
        .addComponents(new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('password')
                .setLabel('Lobby password')
                .setStyle(TextInputStyle.Short)
                .setRequired(true)
                .setMinLength(1)
                .setMaxLength(64)
        ));
}

export async function handleCahJoin(interaction) {
    const { gameId } = gameFromId(interaction.customId);
    const r = await cahAction('join', {
        gameId, userId: interaction.user.id,
        displayName: displayNameFor(interaction.user, interaction.guild)
    });
    // Password-protected: pop a modal; the modal handler (cah_pwjoin) retries the join with the password.
    if (r.needsPassword) return interaction.showModal(buildPasswordModal(gameId));
    if (!r.ok) return interaction.reply({ content: fail(interaction, r), ephemeral: true });
    return interaction.reply({ content: `✅ Joined.`, ephemeral: true });
}

export async function handleCahLeave(interaction) {
    const { gameId } = gameFromId(interaction.customId);
    const r = await cahAction('leave', { gameId, userId: interaction.user.id });
    if (!r.ok) return interaction.reply({ content: fail(interaction, r), ephemeral: true });
    return interaction.reply({ content: '👋 Left.', ephemeral: true });
}

export async function handleCahStart(interaction) {
    const { gameId } = gameFromId(interaction.customId);
    await interaction.deferUpdate();
    const r = await cahAction('start', {
        gameId, userId: interaction.user.id,
        isAdmin: !!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)
    });
    if (!r.ok) {
        return interaction.followUp({ content: r.reason === 'not_host' ? '❌ Only the host can start.' : `❌ Couldn't start: ${cahErrorText(r.reason, { ...r, guildId: interaction.guildId })}`, ephemeral: true });
    }
}

export async function handleCahHand(interaction) {
    const { gameId } = gameFromId(interaction.customId);
    const r = await cahAction('hand', { gameId, userId: interaction.user.id });
    if (!r.ok) return interaction.reply({ content: fail(interaction, r), ephemeral: true });
    const embed = buildHandEmbed(gameId, r.hand, r.blackCard, r.blackCard.pick);
    const select = buildHandSelectMenu(gameId, r.hand, r.blackCard.pick);
    const row = new ActionRowBuilder().addComponents(select);
    return interaction.reply({ embeds: [embed], components: [row], ephemeral: true });
}

export async function handleCahStatus(interaction) {
    const { gameId } = gameFromId(interaction.customId);
    const r = await cahAction('status', { gameId });
    if (!r.ok) return interaction.reply({ content: fail(interaction, r), ephemeral: true });
    return interaction.reply({
        content: `**Now:** ${stateLabel(r.state)} • **Round:** ${r.round}\n**Players:** ${r.players} • **Submitted:** ${r.submitted}/${r.expected}`,
        ephemeral: true
    });
}

export async function handleCahJudge(interaction) {
    const { gameId, arg } = gameFromId(interaction.customId);
    const submissionId = parseInt(arg, 10);
    if (!Number.isInteger(submissionId)) return interaction.reply({ content: `❌ ${cahErrorText('bad_submission')}`, ephemeral: true });
    // ── [cah-trace] Button → engine boundary. Engine throws are caught and logged with the game id in cah-actions.
    logger.info(`[cah-trace ${gameId}] handleCahJudge CLICK czar=${interaction.user.id} submissionId=${submissionId}`);
    await interaction.deferUpdate();
    const r = await cahAction('judge', { gameId, userId: interaction.user.id, submissionId });
    logger.info(`[cah-trace ${gameId}] handleCahJudge result=${JSON.stringify(r)}`);
    if (!r.ok) return interaction.followUp({ content: fail(interaction, r), ephemeral: true });
}
