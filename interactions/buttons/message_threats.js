/*
 * Message threats — the Ban / Dismiss buttons on flagged-message and review-alert cards
 * (core/message-threats.js postCard). The member waits in name_filter_reviews (kind 'message'); the same
 * decision is on the dashboard's Message Threats page.
 *
 *   mthreat_ban:<userId>   ban (deletes their last 14 days of messages, H-879) — needs Ban Members and a higher rank; not for
 *                          somebody the server has marked (core/alert-removal.js)
 *   mthreat_ok:<userId>    dismiss — needs a moderation permission or a bot-manager role
 *   mthreat_undo:<detectionId>  undo an automatic action (core/auto-escalation.js): unban (Ban Members) or lift the
 *                          timeout (Moderate Members); labels the detections behind it as fine; takes back the ban's
 *                          signal to the global ban network (and an automatic network entry that needed it)
 *   mthreat_wundo:<waveId> undo a whole raid wave: the same for every member, and the channels' slow mode / lock
 *                          put back
 */
import { EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import { decideReviews } from '../../core/message-threats.js';
import { isManager } from '../../core/protection-exempt.js';
import { actorIn, refuseAction } from '../../core/staff-rights.js';
import { whyNotRemove } from '../../core/alert-removal.js';

const EPHEMERAL = { flags: 64 };
const MOD_PERMS = [
    PermissionFlagsBits.Administrator, PermissionFlagsBits.ManageGuild, PermissionFlagsBits.BanMembers,
    PermissionFlagsBits.ModerateMembers, PermissionFlagsBits.ManageMessages,
];

/** Staff: a moderation permission or a bot-manager role. */
export async function isStaff(interaction) {
    return interaction.guild.ownerId === interaction.user.id || MOD_PERMS.some(p => interaction.member?.permissions?.has(p)) || await isManager(interaction.member);
}

const presser = (interaction) => actorIn(interaction.guild, interaction.user.id, { member: interaction.member, permissions: interaction.memberPermissions });

async function canUndo(interaction) {
    const member = interaction.member;
    const owner = interaction.guild.ownerId === interaction.user.id;
    return owner || [PermissionFlagsBits.Administrator, PermissionFlagsBits.BanMembers, PermissionFlagsBits.ModerateMembers].some(p => member?.permissions?.has(p))
        || (await isManager(member));
}

async function handleUndo(interaction, detectionId) {
    if (!(await canUndo(interaction))) return interaction.reply({ content: 'You need Ban Members or Moderate Members (or a bot-manager role) to undo this.', ...EPHEMERAL });
    await interaction.deferReply(EPHEMERAL);
    const { undoAutoAction } = await import('../../core/auto-escalation.js');
    const out = await undoAutoAction(interaction.guild, Number(detectionId), interaction.user.id, { mayUnban: !refuseAction(await presser(interaction), 'unban') });
    if (!out.ok) return interaction.editReply(out.error);
    const original = interaction.message?.embeds?.[0];
    if (original) {
        const embed = EmbedBuilder.from(original)
            .setColor(0x57F287)
            .setFooter({ text: `Undone by ${interaction.user.tag} (${out.done})${original.footer?.text ? ` | ${original.footer.text}` : ''}`.slice(0, 2048) });
        // On the card: what Undo did, the global ban network included.
        if (out.network) embed.addFields({ name: 'Undone', value: `${out.done}. ${out.network.charAt(0).toUpperCase()}${out.network.slice(1)}.`.slice(0, 1024), inline: false });
        await interaction.message.edit({ embeds: [embed], components: [] }).catch(() => {});
    }
    return interaction.editReply(`Undone: <@${out.userId}> ${out.done}.${out.network ? ` ${out.network.charAt(0).toUpperCase()}${out.network.slice(1)}.` : ''} The detections behind it are marked as fine, so similar messages count for less.`);
}

async function handleWaveUndo(interaction, waveId) {
    if (!(await canUndo(interaction))) return interaction.reply({ content: 'You need Ban Members or Moderate Members (or a bot-manager role) to undo this.', ...EPHEMERAL });
    await interaction.deferReply(EPHEMERAL);
    const { undoWave } = await import('../../core/auto-escalation.js');
    const out = await undoWave(interaction.guild, Number(waveId), interaction.user.id, { mayUnban: !refuseAction(await presser(interaction), 'unban') });
    if (!out.ok) return interaction.editReply(out.error);
    const lines = out.results.map(r => `<@${r.user}> ${r.done}`);
    const nets = [...new Set(out.results.map(r => r.network).filter(Boolean))];
    const summary = [
        lines.length ? lines.join('\n') : 'No member actions to reverse.',
        out.guard?.released ? `Channels put back: ${(out.guard.channels || []).map(id => `<#${id}>`).join(', ') || 'nothing had been changed'}.` : null,
        ...nets.map(n => `${n.charAt(0).toUpperCase()}${n.slice(1)}.`),
    ].filter(Boolean).join('\n');
    const original = interaction.message?.embeds?.[0];
    if (original) {
        const embed = EmbedBuilder.from(original)
            .setColor(0x57F287)
            .addFields({ name: 'Undone', value: summary.slice(0, 1024), inline: false })
            .setFooter({ text: `Undone by ${interaction.user.tag}${original.footer?.text ? ` | ${original.footer.text}` : ''}`.slice(0, 2048) });
        await interaction.message.edit({ embeds: [embed], components: [] }).catch(() => {});
    }
    return interaction.editReply(`Raid wave #${waveId} undone.\n${summary}`.slice(0, 1900));
}

export async function handleMessageThreatButton(interaction) {
    const [prefix, userId] = interaction.customId.split(':');
    if (prefix === 'mthreat_undo') {
        if (!interaction.guild || !/^\d{1,12}$/.test(userId || '')) return interaction.reply({ content: 'This card is no longer valid.', ...EPHEMERAL });
        return handleUndo(interaction, userId);
    }
    if (prefix === 'mthreat_wundo') {
        if (!interaction.guild || !/^\d{1,12}$/.test(userId || '')) return interaction.reply({ content: 'This card is no longer valid.', ...EPHEMERAL });
        return handleWaveUndo(interaction, userId);
    }
    if (!interaction.guild || !/^\d{15,25}$/.test(userId || '')) {
        return interaction.reply({ content: 'This card is no longer valid.', ...EPHEMERAL });
    }
    const member = interaction.member;
    const ban = prefix === 'mthreat_ban';
    const owner = interaction.guild.ownerId === interaction.user.id;
    if (ban && !owner && !member?.permissions?.has(PermissionFlagsBits.BanMembers)) {
        return interaction.reply({ content: 'You need the Ban Members permission to ban from this card.', ...EPHEMERAL });
    }
    if (!ban && !await isStaff(interaction)) {
        return interaction.reply({ content: 'You need a moderation permission (or a bot-manager role) to dismiss this.', ...EPHEMERAL });
    }
    await interaction.deferReply(EPHEMERAL);
    if (ban) {
        const target = await interaction.guild.members.fetch(userId).catch(() => null) ?? { id: userId, guild: interaction.guild };
        const why = await whyNotRemove(await presser(interaction), 'ban', target);
        if (why && why.kind !== 'bot') return interaction.editReply(why.text);   // what only the bot cannot do is said, and logged, below
    }
    const out = await decideReviews(interaction.guild, [userId], ban ? 'ban' : 'dismiss', interaction.user.id);
    if (out.failed.length) return interaction.editReply(`Could not ban <@${userId}>: ${out.failed[0].why}`);

    const original = interaction.message?.embeds?.[0];
    if (original) {
        const embed = EmbedBuilder.from(original)
            .setColor(ban ? 0xC0392B : 0x57F287)
            .setFooter({ text: `${ban ? 'Banned' : 'Dismissed'} by ${interaction.user.tag}${original.footer?.text ? ` | ${original.footer.text}` : ''}`.slice(0, 2048) });
        await interaction.message.edit({ embeds: [embed], components: [] }).catch(() => {});
    }
    return interaction.editReply(ban ? `Banned <@${userId}>. Their messages from the last 14 days are being removed.` : 'Dismissed. No action was taken against them.');
}

export default { handleMessageThreatButton };
