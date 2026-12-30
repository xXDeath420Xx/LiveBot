/* /history: /admin mod history for every moderator. See warn.js next to this file. */
import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { handleHistory } from './admin-mod-handler.js';

const data = new SlashCommandBuilder()
    .setName('history')
    .setDescription('See the last warnings, timeouts, kicks and bans of a member.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .setDMPermission(false)
    .addUserOption((o) => o.setName('user').setDescription('Whose history').setRequired(true));

export default { category: 'admin', ownPermission: true, data, execute: handleHistory };
