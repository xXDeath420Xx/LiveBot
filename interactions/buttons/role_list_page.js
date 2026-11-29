import { MessageFlags } from 'discord.js';
import logger from '../../utils/logger.js';
import { parsePageButtonId, buildMemberPage } from '../../core/role-tools.js';
import { themeColor } from '../../core/guild-theme.js';

// customId: rlist:<invoker>:<role ids>:<targetPage> (core/role-tools.js). Previous/Next on a
// /server role members list. Every page is read fresh, so the buttons survive a restart.
export async function handleRoleListPage(interaction) {
    const state = parsePageButtonId(interaction.customId);
    if (!state || !interaction.guild) {
        return interaction.reply({ content: 'This list has expired. Run `/server role members` again.', flags: MessageFlags.Ephemeral });
    }
    if (interaction.user.id !== state.invokerId) {
        return interaction.reply({
            content: 'Only the person who asked for this list can turn its pages. Run `/server role members` for your own.',
            flags: MessageFlags.Ephemeral,
        });
    }
    const roles = state.roleIds.map(id => interaction.guild.roles.cache.get(id)).filter(Boolean);
    if (!roles.length) {
        return interaction.update({ content: 'Those roles no longer exist.', embeds: [], components: [] });
    }

    await interaction.deferUpdate();
    try {
        const view = await buildMemberPage(interaction.guild, roles, {
            page: state.page,
            invokerId: state.invokerId,
            color: themeColor(interaction.guildId, 'primary'),
        });
        await interaction.editReply(view);
    } catch (err) {
        logger.error('[RoleList] page failed', { err: err.message, guildId: interaction.guildId });
        await interaction.followUp({ content: 'Could not load that page. Try again in a moment.', flags: MessageFlags.Ephemeral }).catch(() => {});
    }
}
