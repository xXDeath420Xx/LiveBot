/* /timeout: /admin mod mute for every moderator, and with "off" /admin mod unmute. See warn.js next to this file. */
import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { handleMute } from './admin-mod-handler.js';

const data = new SlashCommandBuilder()
    .setName('timeout')
    .setDescription('Stop a member from writing and talking for a while, or end that early.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .setDMPermission(false)
    .addUserOption((o) => o.setName('user').setDescription('Who to time out').setRequired(true))
    .addStringOption((o) => o.setName('reason').setDescription('Why. It is kept with the timeout.').setRequired(true).setMaxLength(900))
    .addStringOption((o) => o.setName('duration').setDescription('10m, 2h or 7d (at most 28d), or off to end it. Empty = server default.').setMaxLength(40));

export default { category: 'admin', ownPermission: true, data, execute: handleMute };
