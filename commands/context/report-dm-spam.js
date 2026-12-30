/*
 * Right-click a user → Apps → Report DM spam.
 *
 * USER context menu — a separate type from chat-input slash commands. User context menus have a
 * 5-slot quota per application (0/5 used before this), so this deploys independently of the
 * ~113-command chat-input cap we're currently sitting at.
 *
 * The flow is: pick the user → modal asks for the DM content → submit routes to createReport in
 * core/dm-spam-reports.js, same pipeline as the slash command sibling.
 */
import {
  ContextMenuCommandBuilder, ApplicationCommandType,
  EmbedBuilder,
} from 'discord.js';

import { themeColor } from '../../core/guild-theme.js';
import { modalForm } from '../../core/modal-form.js';

const EPHEMERAL = { flags: 64 };

const data = new ContextMenuCommandBuilder()
    .setName('Report DM spam')
    .setType(ApplicationCommandType.User)
    .setDMPermission(false);

async function execute(interaction) {
    if (!interaction.guild) {
        return interaction.reply({ content: 'Use this inside the server where you received the DM.', ...EPHEMERAL });
    }
    const target = interaction.targetUser;
    if (target.id === interaction.user.id) {
        return interaction.reply({ content: "You can't report yourself.", ...EPHEMERAL });
    }
    if (target.bot) {
        return interaction.reply({ content: "That account is a bot — bots don't DM users unprompted the way commission spammers do.", ...EPHEMERAL });
    }

    const modal = modalForm(`dmreport:${target.id}`, 'Report DM spam', [
        { id: 'content', label: 'What did they DM you?', help: 'Paste the text. If it was mostly pictures, say briefly what they showed.',
            type: 'paragraph', min: 5, max: 2000 },
    ]);
    await interaction.showModal(modal);
}

/** Modal submit handler. Registered under the `dmreport:` prefix in interactions/handlerRegistry.js. */
export async function handleDmReportModal(interaction) {
    const [prefix, targetId] = (interaction.customId || '').split(':');
    if (prefix !== 'dmreport') return;
    if (!interaction.guild) {
        return interaction.reply({ content: 'Server only.', ...EPHEMERAL });
    }
    const target = await interaction.client.users.fetch(targetId).catch(() => null);
    if (!target) {
        return interaction.reply({ content: 'Could not find that user to attach to the report.', ...EPHEMERAL });
    }
    const content = interaction.fields.getTextInputValue('content') || '';

    const { createReport } = await import('../../core/dm-spam-reports.js');
    const res = await createReport({
        reporter: interaction.user,
        reported: target,
        guildId: interaction.guild.id,
        content,
        attachments: null,
        client: interaction.client,
    });

    if (!res.ok) {
        const msg = {
            self_report: "You can't report yourself.",
            bot_target: "That account is a bot.",
            missing_fields: "Missing information in the report.",
            switched_off: 'This server does not take reports of scam DMs. Tell a moderator instead.',
            db_error: "Something went wrong recording the report. Please tell staff.",
        }[res.reason] || 'Could not file the report.';
        return interaction.reply({ content: msg, ...EPHEMERAL });
    }

    const embed = new EmbedBuilder()
        .setTitle('Report filed')
        .setColor(themeColor(interaction.guildId, 'primary'))
        .setDescription([
            `Report #${res.reportId} filed against <@${target.id}>.`,
            '',
            'Staff of this server will look at it. Once they confirm it, it counts towards the list that servers with this bot share.',
        ].join('\n'));

    return interaction.reply({ embeds: [embed], ...EPHEMERAL });
}

export { data, execute };
export default { category: 'context', data, execute };
