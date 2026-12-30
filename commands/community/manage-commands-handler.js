/**
 * /manage commands: create, edit, delete and list custom commands. The checks and the writes are
 * core/custom-commands.js, which the dashboard's Custom Commands page and /cc use too.
 */
import { EmbedBuilder } from 'discord.js';
import logger from '../../utils/logger.js';
import * as cc from '../../core/custom-commands.js';
import { themeColor } from '../../core/guild-theme.js';

/** The ids typed in an option ("id, id" or mentions); undefined when the option was left out. */
function idsIn(text) {
    return text == null ? undefined : [...new Set(String(text).match(/\d{17,20}/g) ?? [])];
}

/** What the options say, or { error } when a role or channel in them is not in this server. */
function readOptions({ guild, options }) {
    const action_type = options.getString('action-type');
    const content = options.getString('response-or-role-id');
    const required_roles = idsIn(options.getString('required-roles'));
    const allowed_channels = idsIn(options.getString('allowed-channels'));
    // Dropping an id we do not know would leave the command open to more people than asked for.
    if (required_roles && (!required_roles.length || required_roles.some(id => !guild.roles.cache.has(id)))) {
        return { error: 'Nothing was saved: `required-roles` needs the IDs of roles in this server, separated by commas.' };
    }
    if (allowed_channels && (!allowed_channels.length || allowed_channels.some(id => !guild.channels.cache.has(id)))) {
        return { error: 'Nothing was saved: `allowed-channels` needs the IDs of channels in this server, separated by commas.' };
    }
    return {
        action_type, required_roles, allowed_channels,
        ...(action_type === 'reply' ? { response: content } : { action_content: idsIn(content)?.[0] }),
    };
}

async function saveFrom(interaction, name, current) {
    const input = readOptions(interaction);
    const result = input.error ? input
        : await cc.save(interaction.guild.id, { ...input, command_name: name }, { guild: interaction.guild, current, by: interaction.user.id });
    if (result.error) return interaction.editReply({ content: result.error, allowedMentions: { parse: [] } });

    logger.info(`[CustomCommands] ${result.created ? 'Created' : 'Edited'} custom command "${result.name}"`, {
        guildId: interaction.guild.id, commandName: result.name, actionType: input.action_type, userId: interaction.user.id,
    });
    const lines = [result.created
        ? `Created \`${result.name}\`. Members run it by typing it after the server prefix, or with \`/cc run name:${result.name}\`.`
        : `Updated \`${result.name}\`. The change applies at once.`];
    if (result.warnings.length) lines.push('', 'Saved, but check these:', ...result.warnings.slice(0, 5).map(w => `• ${w}`));
    return interaction.editReply({ content: lines.join('\n').slice(0, 2000), allowedMentions: { parse: [] } });
}

/** Run one subcommand with the shared logging and answer for an error. */
async function guarded(interaction, doing, run) {
    await interaction.deferReply({ ephemeral: true });
    try {
        return await run();
    } catch (error) {
        logger.error(`[CustomCommands] Error ${doing}`, { error: error.message, stack: error.stack, guildId: interaction.guild.id });
        return interaction.editReply(`Something went wrong while ${doing}. Please try again in a moment.`);
    }
}

export async function handleCreate(interaction) {
    return guarded(interaction, 'creating the custom command', async () => {
        const name = cc.normaliseName(interaction.options.getString('name'));
        if (await cc.get(interaction.guild.id, name)) {
            return interaction.editReply(`\`${name}\` already exists. Use \`/manage commands edit\` to change it.`);
        }
        return saveFrom(interaction, name, null);
    });
}

export async function handleEdit(interaction) {
    return guarded(interaction, 'editing the custom command', async () => {
        const name = cc.normaliseName(interaction.options.getString('name'));
        const current = await cc.get(interaction.guild.id, name);
        if (!current) return interaction.editReply(`There is no custom command named \`${name}\`. Use \`/manage commands create\` to make it.`);
        return saveFrom(interaction, name, current);
    });
}

export async function handleDelete(interaction) {
    return guarded(interaction, 'deleting the custom command', async () => {
        const name = cc.normaliseName(interaction.options.getString('name'));
        const removed = await cc.remove(interaction.guild.id, name);
        if (removed) logger.info(`[CustomCommands] Deleted custom command "${name}"`, { guildId: interaction.guild.id, commandName: name, userId: interaction.user.id });
        return interaction.editReply(removed ? `Deleted \`${name}\`.` : `There is no custom command named \`${name}\`.`);
    });
}

export async function handleListCommands(interaction) {
    return guarded(interaction, 'listing the custom commands', async () => {
        const commands = await cc.list(interaction.guild.id);
        if (commands.length === 0) {
            return interaction.editReply('This server has no custom commands yet. `/manage commands create` or the dashboard\'s Custom commands page makes one.');
        }
        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'primary'))
            .setTitle(`Custom commands (${commands.length})`)
            .setDescription(commands.map(cmd => `\`${cmd.command_name}\` - *${cmd.action_type}*`).join('\n').slice(0, 4096))
            .setTimestamp();
        return interaction.editReply({ embeds: [embed] });
    });
}
