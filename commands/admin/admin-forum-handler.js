/*
 * /utilities forum — per-forum-channel rules.
 *
 * Writes the rows that core/forum-manager.js applies on thread creation, as the Forum channels page does (core/page-lists/forums.js).
 *
 * One row per forum channel, so different forums in the same server can have different rules.
 */

import { EmbedBuilder, ChannelType } from 'discord.js';
import logger from '../../utils/logger.js';
import { ARCHIVE_LABELS, forumRules, removeForumRules, saveForumRules } from '../../core/forum-manager.js';

export async function handleForum(interaction, subcommand) {
    await interaction.deferReply({ ephemeral: true });

    switch (subcommand) {
        case 'setup':   return setup(interaction);
        case 'disable': return disable(interaction);
        case 'list':    return list(interaction);
        default:
            return interaction.editReply(`Unknown subcommand \`${subcommand}\``);
    }
}

async function setup(interaction) {
    const forum = interaction.options.getChannel('forum');
    if (forum.type !== ChannelType.GuildForum) {
        return interaction.editReply(`${forum} is not a forum channel.`);
    }

    const o = interaction.options;
    // An option that was not given is null and leaves its rule as it is; an empty reaction takes it away.
    const given = {
        require_tag: o.getBoolean('require-tag'), default_slowmode: o.getInteger('slowmode'), default_auto_archive: o.getInteger('auto-archive'),
        auto_lock_on_archive: o.getBoolean('lock-on-archive'), default_reaction_emoji: o.get('reaction') === null ? null : o.getString('reaction') || '',
    };
    let saved;
    try {
        saved = await saveForumRules(forum, Object.fromEntries(Object.entries(given).filter(([, value]) => value !== null)));
    } catch (err) {
        logger.error('[Forum] Could not save config', { error: err.message, forumId: forum.id });
        return interaction.editReply(`Could not save those rules: ${err.message}`);
    }
    if (saved.error) return interaction.editReply(saved.error);
    const { row } = saved;

    const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle(`Forum rules set for #${forum.name}`)
        .setDescription('These apply to every new post from now on. Existing posts are untouched.')
        .addFields(
            { name: 'Tag required', value: row.require_tag ? 'Yes — untagged posts are removed' : 'No', inline: true },
            { name: 'Slowmode', value: row.default_slowmode ? `${row.default_slowmode}s` : 'None', inline: true },
            { name: 'Auto-archive', value: ARCHIVE_LABELS[row.default_auto_archive] || 'Discord default', inline: true },
            { name: 'Lock on archive', value: row.auto_lock_on_archive ? 'Yes' : 'No', inline: true },
            { name: 'Default reaction', value: row.default_reaction_emoji || 'None', inline: true },
        )
        .setFooter({ text: 'Manage every forum on the dashboard: Forum Channels' });

    return interaction.editReply({ embeds: [embed] });
}

async function disable(interaction) {
    const forum = interaction.options.getChannel('forum');
    return interaction.editReply(
        await removeForumRules(interaction.guild.id, forum.id)
            ? `Rules removed for ${forum}. New posts there are no longer touched.`
            : `${forum} had no rules configured.`
    );
}

async function list(interaction) {
    const rows = await forumRules(interaction.guild.id);
    if (!rows.length) {
        return interaction.editReply(
            'No forum rules configured. Set some with `/utilities forum setup forum:#your-forum`.'
        );
    }

    const lines = rows.map(r => {
        const bits = [];
        if (r.require_tag) bits.push('tag required');
        if (r.default_slowmode) bits.push(`${r.default_slowmode}s slowmode`);
        if (r.default_auto_archive) bits.push(`archive after ${ARCHIVE_LABELS[r.default_auto_archive] || r.default_auto_archive + 'm'}`);
        if (r.auto_lock_on_archive) bits.push('lock on archive');
        if (r.default_reaction_emoji) bits.push(`reacts ${r.default_reaction_emoji}`);
        return `<#${r.forum_channel_id}> — ${bits.length ? bits.join(', ') : 'no rules set'}`;
    });

    const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle(`Forum rules — ${rows.length}`)
        .setDescription(lines.join('\n').slice(0, 4000));

    return interaction.editReply({ embeds: [embed] });
}

export default { handleForum };
