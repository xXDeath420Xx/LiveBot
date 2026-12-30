import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType } from 'discord.js';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { getBugReportSettings, triagePing, BUG_REPORTS_OFF } from '../../core/bug-report-settings.js';
import { holdsForReview, postReviewCard } from '../../core/suggestion-review.js';
import SuggestionManager from '../../core/suggestion-manager.js';
import { suggestionLabel } from '../../core/suggestion-number.js';
import { fieldText } from '../../core/modal-form.js';
import { giveBack, typedIn } from '../../core/long-text.js';

export async function handleForumSuggestionSubmit(interaction) {
    try {
        await interaction.deferReply({ ephemeral: true });

        const category = fieldText(interaction, 'suggestion_category');
        const title = interaction.fields.getTextInputValue('suggestion_title');
        const description = interaction.fields.getTextInputValue('suggestion_description');
        const benefit = interaction.fields.getTextInputValue('suggestion_benefit');

        const suggestionText = `${description}\n\n**Why this benefits the community:**\n${benefit}`;

        // Get suggestion config
        const [configs] = await pool.execute(
            'SELECT * FROM suggestion_config WHERE guild_id = ?',
            [interaction.guildId]
        );
        const config = configs[0];
        if (!config?.enabled || !config.suggestions_channel_id) {
            return interaction.editReply(giveBack('Suggestions are not configured for this server.', typedIn(interaction)));
        }

        const held = holdsForReview(config);

        // A held suggestion is posted later from its stored text (core/suggestion-review.js), so the
        // title and category go into that text.
        const storedText = held ? `**${title}**\nCategory: ${category}\n\n${suggestionText}` : suggestionText;

        const manager = new SuggestionManager(interaction.client);
        const saved = await manager.createSuggestion(interaction.guildId, interaction.user.id, storedText, false, config);
        const suggestionId = saved.id, label = suggestionLabel(saved);

        // Approval required: staff see it first; it is posted for voting once approved.
        if (held) {
            await postReviewCard({
                guild: interaction.guild, config, suggestion: saved, text: storedText, userId: interaction.user.id, anonymous: false,
            });
            await interaction.editReply({
                content: `Your suggestion (${label}) was sent to staff. It will be posted for voting once they approve it.`
            });
            logger.info('[ForumSuggestion] Suggestion held for approval', { suggestionId, userId: interaction.user.id, guildId: interaction.guildId });
            return;
        }

        // Posted at once: open for votes until staff decide on it.
        const embed = new EmbedBuilder()
            .setColor(manager.getStatusColor('open'))
            .setTitle(`Suggestion ${label}: ${title}`)
            .setDescription(description)
            .addFields(
                { name: 'Category', value: category, inline: true },
                { name: 'Submitted By', value: `${interaction.user}`, inline: true },
                { name: 'Status', value: manager.getStatusDisplay('open'), inline: true },
                { name: 'Community Benefit', value: benefit, inline: false }
            )
            .setTimestamp();

        const buttons = new ActionRowBuilder()
            .addComponents(
                new ButtonBuilder()
                    .setCustomId(`suggestion_upvote_${suggestionId}`)
                    .setLabel('0')
                    .setStyle(ButtonStyle.Success)
                    .setEmoji('👍'),
                new ButtonBuilder()
                    .setCustomId(`suggestion_downvote_${suggestionId}`)
                    .setLabel('0')
                    .setStyle(ButtonStyle.Danger)
                    .setEmoji('👎')
            );

        // Post to forum
        const channel = await interaction.guild.channels.fetch(config.suggestions_channel_id);
        let storedChannelId, storedMessageId;

        if (channel.type === ChannelType.GuildForum) {
            const statusTag = manager.getForumTagByStatus(channel, 'open');
            const thread = await channel.threads.create({
                name: `${label}: ${title.substring(0, 90)}`,
                message: { embeds: [embed], components: [buttons] },
                appliedTags: statusTag ? [statusTag.id] : []
            });
            storedChannelId = thread.id;
            storedMessageId = thread.id;
        } else {
            const message = await channel.send({ embeds: [embed], components: [buttons] });
            storedChannelId = channel.id;
            storedMessageId = message.id;
        }

        await pool.execute(
            'UPDATE suggestions SET message_id = ?, channel_id = ? WHERE id = ?',
            [storedMessageId, storedChannelId, suggestionId]
        );

        await interaction.editReply({
            content: `Your suggestion (${label}) has been posted for voting.`
        });

        logger.info('[ForumSuggestion] Suggestion submitted via form', {
            suggestionId,
            userId: interaction.user.id,
            guildId: interaction.guildId
        });
    } catch (error) {
        logger.error('[ForumSuggestion] Error submitting suggestion', { error: error.message, stack: error.stack });
        const reply = interaction.deferred ? 'editReply' : 'reply';
        await interaction[reply]({ ...giveBack('Failed to submit your suggestion. Please try again.', typedIn(interaction)), ephemeral: true }).catch(() => {});
    }
}

export async function handleForumBugReportSubmit(interaction) {
    try {
        await interaction.deferReply({ ephemeral: true });

        // Bug reports page: accepting, where to post, who to ping. Re-checked here because the
        // setting can change while the form is open.
        const bugSettings = await getBugReportSettings(interaction.guildId);
        if (!bugSettings.accepting) {
            return interaction.editReply(giveBack(BUG_REPORTS_OFF, typedIn(interaction)));
        }

        const title = interaction.fields.getTextInputValue('bug_title');
        const trying = interaction.fields.getTextInputValue('bug_trying');
        const happened = interaction.fields.getTextInputValue('bug_happened');
        const steps = interaction.fields.getTextInputValue('bug_steps') || null;
        const severityRaw = fieldText(interaction, 'bug_severity').toLowerCase().trim();

        // Normalize severity
        const severityMap = { low: 'low', medium: 'medium', med: 'medium', high: 'high', critical: 'critical', crit: 'critical' };
        const priority = severityMap[severityRaw] || 'medium';

        // Insert into DB
        const [result] = await pool.execute(
            `INSERT INTO bug_reports (user_id, guild_id, username, title, trying_to_do, what_happened, steps_to_reproduce, status, priority)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
            [interaction.user.id, interaction.guildId, interaction.user.tag, title, trying, happened, steps, priority]
        );
        const bugId = result.insertId;

        // Build embed
        const priorityColors = { low: 0x2ECC71, medium: 0xF1C40F, high: 0xE67E22, critical: 0xE74C3C };
        const priorityEmoji = { low: '🟢', medium: '🟡', high: '🟠', critical: '🔴' };

        const embed = new EmbedBuilder()
            .setColor(priorityColors[priority] || 0xE74C3C)
            .setTitle(`Bug #${bugId}: ${title}`)
            .addFields(
                { name: 'Reported By', value: `${interaction.user}`, inline: true },
                { name: 'Status', value: '🟢 Open', inline: true },
                { name: 'Priority', value: `${priorityEmoji[priority]} ${priority.charAt(0).toUpperCase() + priority.slice(1)}`, inline: true },
                { name: 'What I Was Trying To Do', value: trying, inline: false },
                { name: 'What Happened Instead', value: happened, inline: false }
            )
            .setFooter({ text: `Bug Report ID: ${bugId}` })
            .setTimestamp();

        if (steps) {
            embed.addFields({ name: 'Steps to Reproduce', value: steps, inline: false });
        }

        // Post to forum
        const bugChannelId = bugSettings.channelId;
        const ping = triagePing(interaction.guild, bugSettings.triageRoleId);

        if (bugChannelId) {
            const channel = await interaction.guild.channels.fetch(bugChannelId).catch(() => null);
            if (channel?.type === ChannelType.GuildForum) {
                const openTag = channel.availableTags?.find(t => t.name === 'Open');
                const priorityTagName = { low: 'Low Priority', medium: 'Medium Priority', high: 'High Priority', critical: 'Critical' };
                const prioTag = channel.availableTags?.find(t => t.name === priorityTagName[priority]);
                const tags = [openTag?.id, prioTag?.id].filter(Boolean);

                const thread = await channel.threads.create({
                    name: `Bug #${bugId}: ${title.substring(0, 90)}`,
                    message: { embeds: [embed], ...ping },
                    appliedTags: tags
                });

                await pool.execute(
                    'UPDATE bug_reports SET screenshot_urls = ? WHERE id = ?',
                    [JSON.stringify({ thread_id: thread.id, channel_id: bugChannelId }), bugId]
                );
            } else if (channel) {
                await channel.send({ embeds: [embed], ...ping });
            }
        }

        await interaction.editReply({
            content: `Your bug report has been submitted! (ID: #${bugId}) Our team will investigate.`
        });

        logger.info('[ForumBugReport] Bug report submitted via form', {
            bugId,
            userId: interaction.user.id,
            priority,
            guildId: interaction.guildId
        });
    } catch (error) {
        logger.error('[ForumBugReport] Error submitting bug report', { error: error.message, stack: error.stack });
        const reply = interaction.deferred ? 'editReply' : 'reply';
        await interaction[reply]({ ...giveBack('Failed to submit your bug report. Please try again.', typedIn(interaction)), ephemeral: true }).catch(() => {});
    }
}
