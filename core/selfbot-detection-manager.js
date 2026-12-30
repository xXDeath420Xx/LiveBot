import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { BAN_DELETE_SECONDS, purgeAfterBanInBackground } from './ban-purge.js';
import { insertInfraction } from './infraction-cases.js';
import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits } from 'discord.js';
import { isProtectedFromBanCommands } from '../utils/owner-protection.js';
import { themeColor } from './guild-theme.js';
import { protectionHold, isIgnoredChannel } from './protection-exempt.js';
import { alertChannel } from './protection-alert.js';
import { whyCannot, reportManualAction } from './manual-action.js';
import { actorIn, refuseAction } from './staff-rights.js';
import { whyNotRemove } from './alert-removal.js';

/**
 * Timeout length for the 'mute' action when selfbot_detection_config.mute_duration_minutes is
 * missing/NULL. That column (and purge_messages) only arrive with migration 271; until then the
 * value was `undefined`, so `timeout(NaN)` threw and neither the mute nor the alert ever happened.
 */
const DEFAULT_SELFBOT_MUTE_MINUTES = 60;

/** Discord refuses timeouts longer than 28 days. */
const MAX_TIMEOUT_MINUTES = 28 * 24 * 60;

/** Most messages purged per detection when purge_messages is on (there is no purge_limit column). */
const SELFBOT_PURGE_LIMIT = 100;

/** The configured self-bot timeout, in minutes — always a usable positive number. */
function selfbotMuteMinutes(config) {
    const minutes = Number(config.mute_duration_minutes);
    if (!Number.isFinite(minutes) || minutes <= 0) return DEFAULT_SELFBOT_MUTE_MINUTES;
    return Math.min(Math.round(minutes), MAX_TIMEOUT_MINUTES);
}

/**
 * Self-Bot Detection Manager - Detects users running unauthorized automation
 * Inspired by Sery Bot's follow bot detection
 */
class SelfbotDetectionManager {
    constructor(client) {
        this.client = client;

        // Track user behavior per guild
        // Format: Map<`${guildId}_${userId}`, {
        //   messages: [{ timestamp, responseTime, channelId }],
        //   suspicionScore: number,
        //   lastChecked: timestamp,
        //   patterns: string[]
        // }>
        this.userBehavior = new Map();

        // Track recent messages for response time calculation
        // Format: Map<channelId, { authorId, timestamp }>
        this.lastMessages = new Map();

        // Store interval references for cleanup
        this.intervals = [];

        // Clean up old behavior data every 5 minutes
        this.intervals.push(setInterval(() => this.cleanupOldData(), 300000));

        // Decay suspicion scores every minute
        this.intervals.push(setInterval(() => this.decaySuspicionScores(), 60000));

        logger.info('[SelfbotDetection] Manager initialized');
    }

    /**
     * Analyze a message for self-bot indicators
     * @param {Message} message - The message to analyze
     * @returns {boolean} - Whether the message was blocked
     */
    async analyzeMessage(message) {
        const { guild, author, channel, member } = message;

        // Skip detection for users with Administrator permission or guild owners
        if (member) {
            const isAdmin = member.permissions.has(PermissionFlagsBits.Administrator);
            const isOwner = member.id === guild.ownerId;
            if (isAdmin || isOwner) return false;
        }

        // The server's protection ignore list (channels and categories, core/protection-exempt.js): nothing is
        // tracked or scored for a message there.
        if (await isIgnoredChannel(channel)) return false;

        try {
            // Get config
            const config = await this.getConfig(guild.id);
            if (!config || !config.enabled) return false;

            // Check for exempt roles
            if (config.exempt_roles) {
                const exemptRoles = JSON.parse(config.exempt_roles || '[]');
                if (message.member?.roles.cache.some(role => exemptRoles.includes(role.id))) {
                    return false;
                }
            }

            const key = `${guild.id}_${author.id}`;

            // Initialize behavior tracking
            if (!this.userBehavior.has(key)) {
                this.userBehavior.set(key, {
                    messages: [],
                    suspicionScore: 0,
                    lastChecked: Date.now(),
                    patterns: []
                });
            }

            const behavior = this.userBehavior.get(key);
            const now = Date.now();

            // Calculate response time if this is a reply to another message
            let responseTime = null;
            const lastMsg = this.lastMessages.get(channel.id);
            if (lastMsg && lastMsg.authorId !== author.id) {
                responseTime = now - lastMsg.timestamp;
            }

            // Track this message
            behavior.messages.push({
                timestamp: now,
                responseTime,
                channelId: channel.id,
                contentLength: message.content.length
            });

            // Keep only recent messages (last 60 seconds)
            behavior.messages = behavior.messages.filter(m => now - m.timestamp < 60000);

            // Update last message in channel
            this.lastMessages.set(channel.id, { authorId: author.id, timestamp: now });

            // Run detection checks
            const detections = [];

            // Check 1: Fast response times
            if (responseTime !== null && responseTime < config.min_response_time_ms) {
                const fastResponses = behavior.messages.filter(
                    m => m.responseTime !== null && m.responseTime < config.min_response_time_ms
                );
                if (fastResponses.length >= 3) {
                    detections.push({
                        type: 'fast_response',
                        confidence: Math.min(100, fastResponses.length * 20),
                        evidence: {
                            avgResponseTime: Math.round(
                                fastResponses.reduce((a, b) => a + b.responseTime, 0) / fastResponses.length
                            ),
                            count: fastResponses.length
                        }
                    });
                }
            }

            // Check 2: Message bursts
            const recentMessages = behavior.messages.filter(
                m => now - m.timestamp < config.message_burst_window_ms
            );
            if (recentMessages.length >= config.message_burst_threshold) {
                detections.push({
                    type: 'message_burst',
                    confidence: Math.min(100, (recentMessages.length / config.message_burst_threshold) * 50),
                    evidence: {
                        messageCount: recentMessages.length,
                        windowMs: config.message_burst_window_ms
                    }
                });
            }

            // Check 3: Pattern regularity (messages at exact intervals)
            if (behavior.messages.length >= 5) {
                const intervals = [];
                for (let i = 1; i < behavior.messages.length; i++) {
                    intervals.push(behavior.messages[i].timestamp - behavior.messages[i - 1].timestamp);
                }

                // Check for suspiciously regular intervals
                const avgInterval = intervals.reduce((a, b) => a + b, 0) / intervals.length;
                const variance = intervals.reduce((a, b) => a + Math.pow(b - avgInterval, 2), 0) / intervals.length;
                const stdDev = Math.sqrt(variance);

                // Very low variance (< 50ms) suggests automated posting
                if (stdDev < 50 && avgInterval < 1000) {
                    detections.push({
                        type: 'pattern_match',
                        confidence: Math.min(100, 100 - stdDev),
                        evidence: {
                            avgInterval: Math.round(avgInterval),
                            stdDev: Math.round(stdDev),
                            messageCount: behavior.messages.length
                        }
                    });
                }
            }

            // Check 4: API-like behavior (identical message lengths, no variation)
            if (behavior.messages.length >= 10) {
                const lengths = behavior.messages.map(m => m.contentLength);
                const uniqueLengths = new Set(lengths);
                const uniformityRatio = uniqueLengths.size / lengths.length;

                // Very low variation in message lengths
                if (uniformityRatio < 0.3 && lengths.every(l => l > 0)) {
                    detections.push({
                        type: 'api_behavior',
                        confidence: Math.min(100, (1 - uniformityRatio) * 80),
                        evidence: {
                            uniqueLengths: uniqueLengths.size,
                            totalMessages: lengths.length,
                            uniformityRatio
                        }
                    });
                }
            }

            // Calculate total suspicion increase
            if (detections.length > 0) {
                const maxConfidence = Math.max(...detections.map(d => d.confidence));
                behavior.suspicionScore += maxConfidence / 10;
                behavior.patterns = [...new Set([...behavior.patterns, ...detections.map(d => d.type)])];

                // Check if threshold exceeded
                if (behavior.suspicionScore >= config.pattern_threshold * 10) {
                    await this.triggerDetection(message, config, detections, behavior);
                    behavior.suspicionScore = 0; // Reset after action
                    behavior.patterns = [];
                    return true; // Message was handled
                }
            }

            return false;

        } catch (error) {
            logger.error('[SelfbotDetection] Error analyzing message', {
                error: error.message,
                guildId: guild.id,
                userId: author.id
            });
            return false;
        }
    }

    /**
     * Trigger detection response
     */
    async triggerDetection(message, config, detections, behavior) {
        const { guild, author, member } = message;

        logger.warn('[SelfbotDetection] Self-bot behavior detected!', {
            guildId: guild.id,
            userId: author.id,
            detections: detections.map(d => d.type),
            suspicionScore: behavior.suspicionScore
        });

        // Calculate overall confidence
        const overallConfidence = Math.round(
            detections.reduce((sum, d) => sum + d.confidence, 0) / detections.length
        );

        // Log detection to database
        const detectionId = await this.logDetection(
            guild.id,
            author.id,
            detections[0].type, // Primary detection type
            overallConfidence,
            { detections, patterns: behavior.patterns },
            config.action
        );

        // Execute actions
        const results = { muted: false, muteMinutes: null, purged: 0, held: null };

        // Unified allowlist / global pause: detected and alerted, but no purge and no action.
        if (member && (config.purge_messages || ['mute', 'kick', 'ban'].includes(config.action))) {
            const doing = ['mute', 'timeout'].includes(config.action) ? 'timeout' : ['kick', 'ban'].includes(config.action) ? config.action : 'purge';
            results.held = await protectionHold(member, doing, 'Self-bot detection');
        }

        // Purge messages if enabled
        if (config.purge_messages && !results.held) {
            results.purged = await this.purgeUserMessages(guild, author.id, SELFBOT_PURGE_LIMIT);
        }

        // Execute configured action
        if (member && !results.held && member.id !== guild.ownerId && !isProtectedFromBanCommands(member.id)) {
            // The bot cannot do it: say exactly why (core/manual-action.js) rather than skip silently.
            const verb = { mute: 'timeout', kick: 'kick', ban: 'ban' }[config.action];
            const cannot = verb ? whyCannot(guild, verb, { member }) : null;
            if (cannot) await reportManualAction(guild, { action: verb, member, source: 'Self-bot detection', problem: cannot });
            else switch (config.action) {
                case 'timeout': // older value; same as mute (H-676)
                case 'mute':
                    if (member.moderatable) {
                        const muteMinutes = selfbotMuteMinutes(config);
                        await member.timeout(
                            muteMinutes * 60 * 1000,
                            'Self-bot Detection: Automated behavior detected'
                        );
                        results.muted = true;
                        results.muteMinutes = muteMinutes;
                        await this.logInfractionForSelfbot(guild, author, 'mute', muteMinutes);
                    }
                    break;

                case 'kick':
                    if (member.kickable) {
                        await member.kick('Self-bot Detection: Automated behavior detected');
                        await this.logInfractionForSelfbot(guild, author, 'kick');
                    }
                    break;

                case 'ban':
                    if (member.bannable) {
                        await member.ban({
                            reason: 'Self-bot Detection: Automated behavior detected',
                            deleteMessageSeconds: 86400
                        });
                        await this.logInfractionForSelfbot(guild, author, 'ban');
                    }
                    break;
            }
        }

        // Send alert
        await this.sendAlert(guild, config, author, detections, overallConfidence, detectionId, results);
    }

    /**
     * Log detection to database
     */
    async logDetection(guildId, userId, detectionType, confidence, evidence, actionTaken) {
        try {
            const [result] = await pool.execute(
                `INSERT INTO selfbot_detections (guild_id, user_id, detection_type, confidence_score, evidence, action_taken)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [guildId, userId, detectionType, confidence, JSON.stringify(evidence), actionTaken]
            );
            return result.insertId;
        } catch (error) {
            logger.error('[SelfbotDetection] Error logging detection', { error: error.message });
            return null;
        }
    }

    /**
     * Purge recent messages from a user
     */
    async purgeUserMessages(guild, userId, limit) {
        let totalPurged = 0;

        try {
            const textChannels = guild.channels.cache.filter(
                ch => ch.isTextBased() && !ch.isThread() && ch.viewable
            );

            for (const [, channel] of textChannels) {
                try {
                    const messages = await channel.messages.fetch({ limit: 100 });
                    const userMessages = messages.filter(
                        m => m.author.id === userId &&
                        Date.now() - m.createdTimestamp < 86400000
                    );

                    if (userMessages.size > 0) {
                        const toDelete = userMessages.first(Math.min(userMessages.size, limit - totalPurged));
                        if (toDelete.length > 0) {
                            await channel.bulkDelete(toDelete, true).catch(() => {});
                            totalPurged += toDelete.length;
                        }
                    }

                    if (totalPurged >= limit) break;
                } catch {
                    // Skip channels we can't access
                }
            }
        } catch (error) {
            logger.error('[SelfbotDetection] Error purging messages', {
                error: error.message,
                userId,
                guildId: guild.id
            });
        }

        return totalPurged;
    }

    /**
     * Log an infraction for self-bot detection
     */
    async logInfractionForSelfbot(guild, user, actionType, durationMinutes = null) {
        try {
            const expiresAt = durationMinutes ? new Date(Date.now() + durationMinutes * 60000) : null;

            await insertInfraction({
                guildId: guild.id,
                userId: user.id,
                moderatorId: this.client.user.id,
                type: 'SelfbotDetection',
                reason: `Automatic self-bot detection: ${actionType}`,
                durationMinutes,
                expiresAt
            });

            // Trigger escalation check
            const { checkEscalations } = await import('./escalation-manager.js');
            await checkEscalations(guild, user);

        } catch (error) {
            logger.error('[SelfbotDetection] Error logging infraction', {
                error: error.message,
                userId: user.id
            });
        }
    }

    /**
     * Send alert with action buttons
     */
    async sendAlert(guild, config, user, detections, confidence, detectionId, results) {
        const channel = await alertChannel(guild, config.alert_channel_id);
        if (!channel) return;

        const detectionDescriptions = {
            'fast_response': '⚡ Inhuman Response Times',
            'message_burst': '💨 Message Burst',
            'pattern_match': '📊 Regular Pattern Intervals',
            'api_behavior': '🤖 API-like Behavior',
            'mass_operation': '📢 Mass Operations'
        };

        const evidenceLines = detections.map(d => {
            const desc = detectionDescriptions[d.type] || d.type;
            let details = '';

            switch (d.type) {
                case 'fast_response':
                    details = `Avg: ${d.evidence.avgResponseTime}ms (${d.evidence.count} occurrences)`;
                    break;
                case 'message_burst':
                    details = `${d.evidence.messageCount} messages in ${d.evidence.windowMs}ms`;
                    break;
                case 'pattern_match':
                    details = `Avg interval: ${d.evidence.avgInterval}ms, StdDev: ${d.evidence.stdDev}ms`;
                    break;
                case 'api_behavior':
                    details = `Only ${d.evidence.uniqueLengths} unique message lengths in ${d.evidence.totalMessages} messages`;
                    break;
            }

            return `${desc}\n└ ${details} (${d.confidence}% confidence)`;
        }).join('\n\n');

        const embed = new EmbedBuilder()
            .setColor(0xff6600)
            .setTitle('🤖 SELF-BOT BEHAVIOR DETECTED')
            .setDescription(`Automated/bot-like behavior detected from **${user.tag}**`)
            .setThumbnail(user.displayAvatarURL())
            .addFields(
                { name: 'User', value: `<@${user.id}> (${user.id})`, inline: true },
                { name: 'Overall Confidence', value: `${confidence}%`, inline: true },
                { name: 'Action Taken', value: config.action || 'alert', inline: true },
                { name: 'Detection Signals', value: evidenceLines || 'None', inline: false }
            )
            .setTimestamp()
            .setFooter({ text: `Detection ID: ${detectionId} | Self-Bot Detection System` });

        if (results.muted) {
            embed.addFields({ name: 'Muted', value: `${results.muteMinutes} minutes`, inline: true });
        }
        if (results.purged > 0) {
            embed.addFields({ name: 'Messages Purged', value: `${results.purged}`, inline: true });
        }
        if (results.held) {
            embed.addFields({ name: 'Held', value: results.held.text.slice(0, 1024), inline: false });
        }

        // Create action buttons
        const buttons = new ActionRowBuilder()
            .addComponents(
                new ButtonBuilder()
                    .setCustomId(`selfbot_kick_${user.id}_${detectionId}`)
                    .setLabel('Kick')
                    .setStyle(ButtonStyle.Danger)
                    .setEmoji('👢'),
                new ButtonBuilder()
                    .setCustomId(`selfbot_ban_${user.id}_${detectionId}`)
                    .setLabel('Ban')
                    .setStyle(ButtonStyle.Danger)
                    .setEmoji('🔨'),
                new ButtonBuilder()
                    .setCustomId(`selfbot_false_${user.id}_${detectionId}`)
                    .setLabel('False Positive')
                    .setStyle(ButtonStyle.Secondary)
                    .setEmoji('↩️'),
                new ButtonBuilder()
                    .setCustomId(`selfbot_history_${user.id}`)
                    .setLabel('View History')
                    .setStyle(ButtonStyle.Primary)
                    .setEmoji('📜')
            );

        await channel.send({ embeds: [embed], components: [buttons] }).catch(err =>
            logger.error('[SelfbotDetection] Error sending alert', { error: err.message })
        );
    }

    /**
     * Handle button interactions
     */
    async handleButtonInteraction(interaction) {
        const [, action, userId, detectionId] = interaction.customId.split('_');

        // Kick and Ban need the right to kick or ban; the rest is fine with Timeout Members.
        if (action === 'kick' || action === 'ban') return this.removeFromAlert(interaction, action, userId, detectionId);
        if (!interaction.member.permissions.has('ModerateMembers')) {
            return interaction.reply({
                content: 'You need the Moderate Members permission to use these controls.',
                ephemeral: true
            });
        }

        switch (action) {
            case 'false':
                await this.handleFalsePositive(interaction, userId, detectionId);
                break;

            case 'history':
                await this.showUserHistory(interaction, userId);
                break;
        }
    }

    /**
     * One decision per alert: { undo } for the press that gets it, { said } for everybody else. Two moderators can press within the
     * same second, and a card can be older than what was decided on it. The decision stands behind what the detection did by itself.
     */
    async claimAlert(guildId, userId, detectionId, decision) {
        const which = 'WHERE id = ? AND guild_id = ? AND user_id = ?';
        const ids = [/^\d+$/.test(detectionId ?? '') ? detectionId : 0, guildId, userId];
        const [[row]] = await pool.execute(`SELECT action_taken FROM selfbot_detections ${which}`, ids);
        if (!row) return { said: 'This alert is no longer valid.' };
        const before = row.action_taken ?? 'alert';
        const after = `${before}, then ${decision}`.slice(0, 50);
        const swap = async (from, to) => (await pool.execute(`UPDATE selfbot_detections SET action_taken = ? ${which} AND COALESCE(action_taken, 'alert') = ?`, [to, ...ids, from]))[0].affectedRows === 1;
        if (before.includes(', then ') || !(await swap(before, after))) return { said: 'Already done: this alert has been decided.' };
        return { undo: () => swap(after, before) };
    }

    /** What was decided, on the card; its buttons go. */
    async closeCard(interaction, field, change = (embed) => embed) {
        const { message } = interaction;
        const embed = change(EmbedBuilder.from(message.embeds[0] ?? {})).addFields(field);
        await message.edit({ embeds: [embed], components: [] }).catch(err => logger.warn('[SelfbotDetection] Could not update an alert', { error: err.message }));
    }

    /**
     * Kick or Ban under an alert: only what the person who presses could do in Discord too, and nobody the server has marked
     * (core/alert-removal.js).
     */
    async removeFromAlert(interaction, action, userId, detectionId) {
        await interaction.deferReply({ ephemeral: true });
        const { guild, user } = interaction;
        const done = action === 'ban' ? 'banned' : 'kicked';

        const actor = await actorIn(guild, user.id, { member: interaction.member, permissions: interaction.memberPermissions });
        const refused = refuseAction(actor, action);
        if (refused) return interaction.editReply(refused);
        const member = await guild.members.fetch(userId).catch(() => null);
        if (!member && action === 'kick') return interaction.editReply('They are not in this server any more.');
        const why = await whyNotRemove(actor, action, member ?? { id: userId, guild });
        if (why) return interaction.editReply(why.text);

        const claim = await this.claimAlert(guild.id, userId, detectionId, `${done} by staff`);
        if (claim.said) return interaction.editReply(claim.said);
        const reason = `Self-bot detection escalation by ${user.tag}`;
        try {
            if (action === 'kick') {
                await member.kick(reason);
            } else {
                // By id, so that somebody who has left cannot come back either.
                await guild.bans.create(userId, { reason, deleteMessageSeconds: BAN_DELETE_SECONDS });
                purgeAfterBanInBackground(guild, userId);   // H-879: the rest of the last 14 days
            }
        } catch (error) {
            await claim.undo();
            logger.error(`[SelfbotDetection] Could not ${action} from an alert`, { error: error.message, guildId: guild.id });
            return interaction.editReply(`Discord refused to ${action} them: ${error.message}`);
        }

        await this.closeCard(interaction, { name: 'Escalated', value: `${action === 'ban' ? 'Banned' : 'Kicked'} by ${user.tag}` },
            (embed) => embed.setColor(action === 'ban' ? 0x8b0000 : themeColor(guild.id, 'danger')));
        await interaction.editReply(`Successfully ${done} <@${userId}>.`);
    }

    /**
     * Handle false positive
     */
    async handleFalsePositive(interaction, userId, detectionId) {
        await interaction.deferReply({ ephemeral: true });
        const { guild, user } = interaction;
        const claim = await this.claimAlert(guild.id, userId, detectionId, 'marked as a mistake');
        if (claim.said) return interaction.editReply(claim.said);

        try {
            // Remove timeout if present
            const member = await guild.members.fetch(userId).catch(() => null);
            if (member?.communicationDisabledUntil) {
                await member.timeout(null, `False positive - cleared by ${user.tag}`);
            }
        } catch (error) {
            await claim.undo();
            logger.error('[SelfbotDetection] Error handling false positive', { error: error.message });
            return interaction.editReply(`Discord refused to lift the timeout: ${error.message}`);
        }

        // Clear behavior tracking
        this.userBehavior.delete(`${guild.id}_${userId}`);
        await this.closeCard(interaction, { name: 'Resolution', value: `Marked as false positive by ${user.tag}` },
            (embed) => embed.setColor(0xffff00).setTitle('⚠️ SELF-BOT DETECTION - FALSE POSITIVE'));
        await interaction.editReply('Marked as false positive. User unmuted and tracking cleared.');
    }

    /**
     * Show user's detection history
     */
    async showUserHistory(interaction, userId) {
        await interaction.deferReply({ ephemeral: true });

        try {
            const [detections] = await pool.execute(
                `SELECT * FROM selfbot_detections WHERE guild_id = ? AND user_id = ? ORDER BY detected_at DESC LIMIT 10`,
                [interaction.guild.id, userId]
            );

            if (detections.length === 0) {
                return interaction.editReply('No detection history found for this user.');
            }

            const historyLines = detections.map(d => {
                const date = new Date(d.detected_at).toLocaleString();
                return `**${d.detection_type}** - ${d.confidence_score}% confidence\n└ ${date} | Action: ${d.action_taken}`;
            }).join('\n\n');

            const embed = new EmbedBuilder()
                .setColor(themeColor(interaction.guildId, 'primary'))
                .setTitle(`Detection History for <@${userId}>`)
                .setDescription(historyLines)
                .setFooter({ text: `Showing last ${detections.length} detections` });

            await interaction.editReply({ embeds: [embed] });

        } catch (error) {
            logger.error('[SelfbotDetection] Error fetching history', { error: error.message });
            await interaction.editReply('Error fetching history.');
        }
    }

    /**
     * Clean up old behavior data
     */
    cleanupOldData() {
        const maxAge = 10 * 60 * 1000; // 10 minutes
        const now = Date.now();

        for (const [key, behavior] of this.userBehavior.entries()) {
            if (now - behavior.lastChecked > maxAge) {
                this.userBehavior.delete(key);
            }
        }

        // Clean up old last messages
        for (const [channelId, data] of this.lastMessages.entries()) {
            if (now - data.timestamp > 60000) {
                this.lastMessages.delete(channelId);
            }
        }
    }

    /**
     * Decay suspicion scores over time
     */
    decaySuspicionScores() {
        for (const [, behavior] of this.userBehavior.entries()) {
            if (behavior.suspicionScore > 0) {
                behavior.suspicionScore = Math.max(0, behavior.suspicionScore - 5);
            }
        }
    }

    /**
     * Get self-bot detection configuration
     */
    async getConfig(guildId) {
        try {
            const [rows] = await pool.execute(
                `SELECT * FROM selfbot_detection_config WHERE guild_id = ?`,
                [guildId]
            );
            return rows.length > 0 ? rows[0] : null;
        } catch (error) {
            logger.error('[SelfbotDetection] Error fetching config', { error: error.message, guildId });
            return null;
        }
    }

    /**
     * Manually check a user for self-bot behavior
     */
    async manualCheck(guildId, userId) {
        const key = `${guildId}_${userId}`;
        const behavior = this.userBehavior.get(key);

        if (!behavior || behavior.messages.length < 5) {
            return {
                suspicious: false,
                reason: 'Insufficient data for analysis',
                messageCount: behavior?.messages.length || 0
            };
        }

        return {
            suspicious: behavior.suspicionScore > 10,
            suspicionScore: behavior.suspicionScore,
            patterns: behavior.patterns,
            messageCount: behavior.messages.length
        };
    }

    /**
     * Stop the manager and clean up intervals
     */
    stop() {
        for (const interval of this.intervals) {
            clearInterval(interval);
        }
        this.intervals = [];
        this.userBehavior.clear();
        this.lastMessages.clear();
        logger.info('[SelfbotDetection] Manager stopped');
    }
}

export default SelfbotDetectionManager;
