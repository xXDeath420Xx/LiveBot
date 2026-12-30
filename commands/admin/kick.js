/* /kick: /admin mod kick for everybody who may kick in Discord. See warn.js next to this file. */
import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { handleKick } from './admin-mod-handler.js';

const data = new SlashCommandBuilder()
    .setName('kick')
    .setDescription('Remove a member from the server. They can come back with a new invite.')
    .setDefaultMemberPermissions(PermissionFlagsBits.KickMembers)
    .setDMPermission(false)
    .addUserOption((o) => o.setName('user').setDescription('Who to kick').setRequired(true))
    .addStringOption((o) => o.setName('reason').setDescription('Why. It is kept with the kick.').setRequired(true).setMaxLength(900));

export default { category: 'admin', ownPermission: true, data, execute: handleKick };
