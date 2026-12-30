/*
 * /warn, /timeout, /kick and /history: what /admin mod warn, mute, kick and history do, for every moderator. /admin opens with
 * Manage Server, so somebody who may only time out or kick never saw them. One handler for both ways in, typed ones included
 * (commands/admin/admin-mod-handler.js): the rank, the protected roles and the bot's own rank are checked there.
 *
 * `ownPermission`: the Discord permission below decides who may use it, not the Manage Server rule of the admin category
 * (core/command-restrictions.js needsManageServer).
 */
import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { handleWarn } from './admin-mod-handler.js';

const data = new SlashCommandBuilder()
    .setName('warn')
    .setDescription('Warn a member. The warning is kept in their history.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .setDMPermission(false)
    .addUserOption((o) => o.setName('user').setDescription('Who to warn').setRequired(true))
    .addStringOption((o) => o.setName('reason').setDescription('Why. It is kept with the warning.').setRequired(true).setMaxLength(900));

export default { category: 'admin', ownPermission: true, data, execute: handleWarn };
