import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelFlags, ChannelType } from 'discord.js';
import pool from '../utils/db.js';
import { embedsOf, messagesOf, pieces } from './long-text.js';
import logger from '../utils/logger.js';
import { getTagsForSuggestion } from './suggestion-tags.js';
import { formatTagList, shownStatus } from './suggestion-tag-helpers.js';
import { nextSuggestionNumber, retitled, suggestionLabel } from './suggestion-number.js';
import { getCorrelationId, getRequester, runWithCorrelation } from './correlation.js';

/**
 * Suggestion Manager
 * Handles suggestion creation, voting, and status updates
 */
class SuggestionManager {
    constructor(client) {
        this.client = client;
    }

    /**
     * Create a new suggestion
     * @returns {Promise<{ id: number, suggestion_number: number|null }>}
     */
    async createSuggestion(guildId, userId, suggestionText, isAnonymous = false, config) {
        try {
            const status = config.require_approval ? 'pending' : 'approved';

            // Insert suggestion into database (without a number of the server before migration 740)
            const number = await nextSuggestionNumber(guildId);
            const [result] = await pool.execute(
                `INSERT INTO suggestions (guild_id, user_id, suggestion_text, is_anonymous, status${number ? ', suggestion_number' : ''})
                 VALUES (?, ?, ?, ?, ?${number ? ', ?' : ''})`,
                [guildId, userId, suggestionText, isAnonymous, status, ...(number ? [number] : [])]
            );

            // Update user stats
            await pool.execute(
                `INSERT INTO user_suggestion_stats (guild_id, user_id, total_suggestions)
                 VALUES (?, ?, 1)
                 ON DUPLICATE KEY UPDATE total_suggestions = total_suggestions + 1`,
                [guildId, userId]
            );

            return { id: result.insertId, suggestion_number: number };
        } catch (error) {
            logger.error('[SuggestionManager] Error creating suggestion:', error);
            throw error;
        }
    }

    /**
     * Post suggestion to channel
     * @param {{ id: number, suggestion_number?: number }} suggestion  its row
     */
    async postSuggestion(guild, channelId, suggestion, suggestionText, user, isAnonymous, status) {
        const suggestionId = suggestion.id;
        try {
            const channel = await guild.channels.fetch(channelId);
            if (!channel) throw new Error('Suggestions channel not found');

            const embed = new EmbedBuilder()
                .setColor(this.getStatusColor(status))
                .setTitle(`Suggestion ${suggestionLabel(suggestion)}`)
                .setDescription(suggestionText)
                .addFields(
                    { name: 'Submitted By', value: isAnonymous ? 'Anonymous' : `${user}`, inline: true },
                    { name: 'Status', value: this.getStatusDisplay(status), inline: true }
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

            let storedChannelId, storedMessageId;

            if (channel.type === ChannelType.GuildForum) {
                // Forum channel: create a thread (post) with the embed as starter message
                const statusTag = this.getForumTagByStatus(channel, status);
                // The log says for whom the bot made a post (core/log-who.js). Not for whom it made this one, when they asked to stay
                // unnamed; whoever approved it is named as always.
                const unnamed = isAnonymous && getRequester()?.userId === user?.id;
                const make = unnamed ? (fn) => runWithCorrelation(getCorrelationId(), fn) : (fn) => fn();
                const thread = await make(() => channel.threads.create({
                    name: `Suggestion ${suggestionLabel(suggestion)}: ${suggestionText.substring(0, 80)}`,
                    message: { embeds: [embed], components: [buttons] },
                    appliedTags: statusTag ? [statusTag.id] : []
                }));
                // In forums, thread.id === starter message ID
                storedChannelId = thread.id;
                storedMessageId = thread.id;
            } else {
                // Regular text channel: send as message
                const message = await channel.send({ embeds: [embed], components: [buttons] });
                storedChannelId = channel.id;
                storedMessageId = message.id;
            }

            await pool.execute(
                'UPDATE suggestions SET message_id = ?, channel_id = ? WHERE id = ?',
                [storedMessageId, storedChannelId, suggestionId]
            );

            return { id: storedMessageId };
        } catch (error) {
            logger.error('[SuggestionManager] Error posting suggestion:', error);
            throw error;
        }
    }

    /**
     * Handle voting on a suggestion
     */
    async handleVote(suggestionId, userId, guildId, voteType) {
        try {
            // Get current vote
            const [existingVotes] = await pool.execute(
                'SELECT vote_type FROM suggestion_votes WHERE suggestion_id = ? AND user_id = ?',
                [suggestionId, userId]
            );

            const existingVote = existingVotes[0];

            if (existingVote && existingVote.vote_type === voteType) {
                // Remove vote
                await pool.execute(
                    'DELETE FROM suggestion_votes WHERE suggestion_id = ? AND user_id = ?',
                    [suggestionId, userId]
                );
                return { action: 'removed', voteType };
            } else {
                // Add or update vote
                await pool.execute(
                    `INSERT INTO suggestion_votes (suggestion_id, user_id, vote_type)
                     VALUES (?, ?, ?)
                     ON DUPLICATE KEY UPDATE vote_type = ?`,
                    [suggestionId, userId, voteType, voteType]
                );
                return { action: existingVote ? 'changed' : 'added', voteType };
            }
        } catch (error) {
            logger.error('[SuggestionManager] Error handling vote:', error);
            throw error;
        }
    }

    /**
     * Update vote counts on suggestion message
     */
    async updateVoteCounts(suggestionId) {
        try {
            // Get vote counts
            const [voteCounts] = await pool.execute(
                `SELECT
                    SUM(CASE WHEN vote_type = 'upvote' THEN 1 ELSE 0 END) as upvotes,
                    SUM(CASE WHEN vote_type = 'downvote' THEN 1 ELSE 0 END) as downvotes
                 FROM suggestion_votes
                 WHERE suggestion_id = ?`,
                [suggestionId]
            );

            const upvotes = voteCounts[0]?.upvotes || 0;
            const downvotes = voteCounts[0]?.downvotes || 0;

            // Update suggestion record
            await pool.execute(
                'UPDATE suggestions SET upvotes = ?, downvotes = ? WHERE id = ?',
                [upvotes, downvotes, suggestionId]
            );

            // Update user stats
            const [suggestions] = await pool.execute(
                'SELECT guild_id, user_id FROM suggestions WHERE id = ?',
                [suggestionId]
            );

            if (suggestions[0]) await this.recountAuthor(suggestions[0].guild_id, suggestions[0].user_id);

            return { upvotes, downvotes };
        } catch (error) {
            logger.error('[SuggestionManager] Error updating vote counts:', error);
            throw error;
        }
    }

    /** The votes a member received, over all of their suggestions in this server (/engage suggest stats). */
    async recountAuthor(guildId, userId) {
        const [[votes]] = await pool.execute(
            'SELECT COALESCE(SUM(upvotes), 0) AS up, COALESCE(SUM(downvotes), 0) AS down FROM suggestions WHERE guild_id = ? AND user_id = ?',
            [guildId, userId]
        );
        await pool.execute(
            `INSERT INTO user_suggestion_stats (guild_id, user_id, total_upvotes_received, total_downvotes_received)
             VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                 total_upvotes_received = VALUES(total_upvotes_received),
                 total_downvotes_received = VALUES(total_downvotes_received)`,
            [guildId, userId, votes.up, votes.down]
        );
    }

    /**
     * Update suggestion message
     */
    async updateSuggestionMessage(guild, channelId, messageId, suggestionId, upvotes, downvotes) {
        try {
            const channel = await guild.channels.fetch(channelId);
            if (!channel) return;

            const message = await channel.messages.fetch(messageId);
            if (!message) return;

            const buttons = new ActionRowBuilder()
                .addComponents(
                    new ButtonBuilder()
                        .setCustomId(`suggestion_upvote_${suggestionId}`)
                        .setLabel(`${upvotes}`)
                        .setStyle(ButtonStyle.Success)
                        .setEmoji('👍'),
                    new ButtonBuilder()
                        .setCustomId(`suggestion_downvote_${suggestionId}`)
                        .setLabel(`${downvotes}`)
                        .setStyle(ButtonStyle.Danger)
                        .setEmoji('👎')
                );

            await message.edit({ components: [buttons] });
        } catch (error) {
            logger.error('[SuggestionManager] Error updating message:', error);
        }
    }

    /**
     * Update suggestion status
     */
    async updateStatus(suggestionId, status, reviewerId, staffResponse = null) {
        try {
            await pool.execute(
                `UPDATE suggestions
                 SET status = ?, staff_response = ?, reviewed_by = ?, reviewed_at = NOW()
                 WHERE id = ?`,
                [status, staffResponse, reviewerId, suggestionId]
            );

            // Get suggestion details
            const [suggestions] = await pool.execute(
                'SELECT * FROM suggestions WHERE id = ?',
                [suggestionId]
            );

            const suggestion = suggestions[0];
            if (!suggestion) return null;

            // Update user reputation based on status
            let reputationChange = 0;
            let statField = null;

            switch (status) {
                case 'approved':
                    reputationChange = 5;
                    statField = 'approved_suggestions';
                    break;
                case 'rejected':
                    statField = 'rejected_suggestions';
                    break;
                case 'implemented':
                    reputationChange = 10;
                    statField = 'implemented_suggestions';
                    break;
            }

            if (statField) {
                await pool.execute(
                    `UPDATE user_suggestion_stats
                     SET ${statField} = ${statField} + 1,
                         reputation_score = reputation_score + ?
                     WHERE guild_id = ? AND user_id = ?`,
                    [reputationChange, suggestion.guild_id, suggestion.user_id]
                );
            }

            return suggestion;
        } catch (error) {
            logger.error('[SuggestionManager] Error updating status:', error);
            throw error;
        }
    }

    /**
     * Update suggestion message embed with new status
     */
    async updateSuggestionEmbed(guild, suggestion, newStatus, staffResponse = null) {
        try {
            if (!suggestion.message_id || !suggestion.channel_id) return;

            const channel = await guild.channels.fetch(suggestion.channel_id);
            if (!channel) return;

            const message = await channel.messages.fetch(suggestion.message_id);
            if (!message || !message.embeds[0]) return;

            const embed = EmbedBuilder.from(message.embeds[0]).setColor(this.getStatusColor(newStatus));
            if (embed.data.title) embed.setTitle(retitled(embed.data.title, suggestion));
            const at = (embed.data.fields || []).findIndex(f => f.name === 'Status');   // a suggestion sent with the form has it third
            embed.spliceFields(at < 0 ? 1 : at, at < 0 ? 0 : 1, { name: 'Status', value: this.getStatusDisplay(newStatus), inline: true });

            if (staffResponse) {
                embed.addFields(...pieces(staffResponse).map((value, n) => ({ name: n ? 'Staff Response (continued)' : 'Staff Response', value, inline: false })));
            }

            await message.edit({ embeds: [embed] });

            // Update forum thread tags if this is a forum post (status tag + any suggestion tags
            // that have a forum tag of the same name)
            if (channel.isThread() && channel.parent?.type === ChannelType.GuildForum) {
                const tags = await getTagsForSuggestion(suggestion.id).catch(() => []);
                await this.applyForumTags(channel, newStatus, tags);
            }
        } catch (error) {
            logger.error('[SuggestionManager] Error updating embed:', error);
        }
    }

    /**
     * Rebuild the "Tags" field on a suggestion's message (and its forum tags) from the database.
     * Called after tags are added/removed/renamed from Discord or the dashboard.
     */
    async refreshTags(guild, suggestionId) {
        try {
            const [rows] = await pool.execute(
                'SELECT * FROM suggestions WHERE id = ? AND guild_id = ?',
                [suggestionId, guild.id]
            );
            const suggestion = rows[0];
            if (!suggestion?.message_id || !suggestion.channel_id) return false;

            const tags = await getTagsForSuggestion(suggestion.id);
            const channel = await guild.channels.fetch(suggestion.channel_id).catch(() => null);
            if (!channel?.messages) return false;
            const message = await channel.messages.fetch(suggestion.message_id).catch(() => null);
            if (!message?.embeds?.[0]) return false;

            const embed = this.withTagsField(EmbedBuilder.from(message.embeds[0]), tags);
            if (embed.data.title) embed.setTitle(retitled(embed.data.title, suggestion));
            await message.edit({ embeds: [embed] });

            if (channel.isThread() && channel.parent?.type === ChannelType.GuildForum) {
                await this.applyForumTags(channel, shownStatus(suggestion), tags);
            }
            return true;
        } catch (error) {
            logger.error('[SuggestionManager] Error refreshing tags on suggestion message', {
                guildId: guild?.id, suggestionId, error: error.message
            });
            return false;
        }
    }

    /** Replace (or drop) the embed's "Tags" field. */
    withTagsField(embed, tags) {
        const fields = (embed.data.fields || []).filter(f => f.name !== 'Tags');
        if (tags?.length) fields.push({ name: 'Tags', value: formatTagList(tags), inline: false });
        embed.setFields(fields);
        return embed;
    }

    /** Forum posts: the status tag plus forum tags whose names match the suggestion's tags (max 5). */
    async applyForumTags(thread, status, tags = []) {
        const forum = thread.parent;
        if (!forum?.availableTags) return;
        const ids = [];
        const statusTag = this.getForumTagByStatus(forum, status);
        if (statusTag) ids.push(statusTag.id);
        for (const tag of tags) {
            const match = forum.availableTags.find(a => a.name.toLowerCase() === String(tag.tag_name).toLowerCase());
            if (match && !ids.includes(match.id)) ids.push(match.id);
        }
        if (!ids.length) return;
        await thread.setAppliedTags(ids.slice(0, 5)).catch(err => {
            logger.warn('[SuggestionManager] Could not set forum tags', { threadId: thread.id, error: err.message });
        });
    }

    /**
     * Send notification to user
     */
    async notifyUser(client, guildName, suggestion, status, staffResponse = null) {
        try {
            const user = await client.users.fetch(suggestion.user_id);
            if (!user) return;

            const statusMessages = {
                approved: { title: 'Suggestion Approved!', color: '#00FF00', emoji: '✅' },
                rejected: { title: 'Suggestion Rejected', color: '#FF0000', emoji: '❌' },
                implemented: { title: 'Suggestion Implemented!', color: '#FFD700', emoji: '🚀' }
            };

            const statusInfo = statusMessages[status];
            if (!statusInfo) return;

            const embed = new EmbedBuilder()
                .setColor(statusInfo.color)
                .setTitle(`${statusInfo.emoji} ${statusInfo.title}`)
                .setDescription(`Your suggestion (${suggestionLabel(suggestion)}) in **${guildName}** has been ${status}!`);
            const rows = [{ name: 'Your Suggestion', value: suggestion.suggestion_text }];
            if (staffResponse) rows.push({ name: status === 'rejected' ? 'Reason' : 'Staff Response', value: staffResponse });

            for (const embeds of messagesOf(embedsOf(embed, rows, () => new EmbedBuilder().setColor(statusInfo.color)))) await user.send({ embeds });
        } catch (error) {
            // User has DMs disabled or other error
            logger.debug('[SuggestionManager] Could not send DM to user:', error.message);
        }
    }

    /**
     * Get suggestion config
     */
    async getConfig(guildId) {
        try {
            const [configs] = await pool.execute(
                'SELECT * FROM suggestion_config WHERE guild_id = ?',
                [guildId]
            );
            return configs[0] || null;
        } catch (error) {
            logger.error('[SuggestionManager] Error getting config:', error);
            throw error;
        }
    }

    /**
     * Get status display text
     */
    getStatusDisplay(status) {
        const statuses = {
            'pending': 'Pending',
            'open': 'Open for votes',
            'under_review': 'Under Review',
            'approved': 'Approved',
            'rejected': 'Rejected',
            'implemented': 'Implemented',
            'duplicate': 'Duplicate'
        };
        return statuses[status] || status;
    }

    /**
     * Get status color
     */
    getStatusColor(status) {
        const colors = {
            'pending': 0xFFA500,
            'open': 0x3498db,
            'under_review': 0x3498db,
            'approved': 0x00FF00,
            'rejected': 0xFF0000,
            'implemented': 0xFFD700,
            'duplicate': 0x95a5a6
        };
        return colors[status] || 0x3498db;
    }

    /**
     * Find a forum tag matching a suggestion status
     */
    getForumTagByStatus(forumChannel, status) {
        const named = (name) => forumChannel.availableTags?.find(t => t.name === name) || null;
        const tag = named(this.getStatusDisplay(status));
        // A forum that wants a tag on every post and has none for this gets the one new suggestions always had.
        if (!tag && status === 'open' && forumChannel.flags?.has?.(ChannelFlags.RequireTag)) return named('Approved') || named('Pending');
        return tag;
    }
}

export default SuggestionManager;
