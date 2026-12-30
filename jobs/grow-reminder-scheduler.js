import logger from '../utils/logger.js';
import pool from '../utils/db.js';
import { EmbedBuilder } from 'discord.js';
import { mayPostHere } from '../core/adult-channels.js';
import { getConfig } from '../core/feature-config.js';
import { keepRowsWithFeatureOn } from '../core/opt-in-features.js';
import { channelIn } from '../utils/guild-channel.js';

const REMINDER_TYPES = {
    water: { emoji: '', name: 'Water Your Plants', color: '#3498DB' },
    feed: { emoji: '', name: 'Feed Your Plants', color: '#27AE60' },
    check: { emoji: '', name: 'Check Your Plants', color: '#9B59B6' },
    defoliate: { emoji: '', name: 'Time to Defoliate', color: '#2ECC71' },
    train: { emoji: '', name: 'Training Time', color: '#E67E22' },
    flip: { emoji: '', name: 'Consider Flipping to Flower', color: '#FF69B4' },
    harvest: { emoji: '', name: 'Check Harvest Readiness', color: '#F1C40F' },
    custom: { emoji: '', name: 'Grow Reminder', color: '#95A5A6' }
};

const waiting = new Set();   // ids of reminders that wait for their channel to be marked, so that the log says it once

/** May this server's reminders go by DM (Grow Toolkit page, "Send reminders by DM")? Yes, unless it is switched off. */
async function dmAllowed(guildId) {
    const { reminder_dm: dm } = await getConfig('grow', guildId);
    return dm === undefined || dm === null || dm === true || dm === 1 || dm === '1';
}

/**
 * Check and process due grow reminders. Exported for tests.
 */
export async function checkGrowReminders(client) {
    try {
        // Build guild filter for multi-bot support
        let guildFilter = '';
        const params = [];

        if (client.isDefaultBot) {
            guildFilter = `AND gr.guild_id NOT IN (SELECT gbm.guild_id FROM guild_bot_mapping gbm)`;
        } else if (client.botId) {
            guildFilter = `AND gr.guild_id IN (SELECT gbm.guild_id FROM guild_bot_mapping gbm WHERE gbm.bot_id = ?)`;
            params.push(client.botId);
        }

        // message = custom text, frequency_hours = repeat interval (NULL = one-time),
        // channel_id NULL = deliver by DM.
        const [dueReminders] = await pool.execute(
            `SELECT gr.*, gr.message AS custom_message, gr.frequency_hours AS repeat_interval_hours,
                    gj.title as journal_title, gj.strain_name
             FROM grow_reminders gr
             LEFT JOIN grow_journals gj ON gr.journal_id = gj.id
             WHERE gr.is_active = TRUE AND gr.next_reminder <= NOW() ${guildFilter}`,
            params
        );

        // Servers with Grow off: reminders stay due and go out once it is switched back on.
        const { on: reminders } = await keepRowsWithFeatureOn('grow', dueReminders);
        if (reminders.length === 0) return;

        const botInfo = client.isDefaultBot ? 'default bot' : `custom bot ${client.botId}`;
        const fresh = reminders.filter((r) => !waiting.has(r.id)).length;
        if (fresh) logger.info(`[GrowReminder] Processing ${fresh} due grow reminders for ${botInfo}`);

        for (const reminder of reminders) {
            try {
                const guildClient = global.botManager?.getClientForGuild(reminder.guild_id) || client;
                // It has to wait: it stays due, and goes out once its channel is marked 18+.
                if (await sendGrowReminder(reminder, guildClient) === 'waits') {
                    if (!waiting.has(reminder.id)) logger.info(`[GrowReminder] Reminder ${reminder.id} waits: channel ${reminder.channel_id} is not marked 18+ and reminder DMs are off in ${reminder.guild_id}`);
                    waiting.add(reminder.id);
                    continue;
                }
                waiting.delete(reminder.id);

                // Update the reminder
                if (reminder.repeat_interval_hours && reminder.repeat_interval_hours > 0) {
                    // Schedule next occurrence
                    const nextReminder = new Date(Date.now() + reminder.repeat_interval_hours * 60 * 60 * 1000);
                    await pool.execute(
                        'UPDATE grow_reminders SET next_reminder = ?, last_sent = NOW() WHERE id = ?',
                        [nextReminder, reminder.id]
                    );
                    logger.info(`[GrowReminder] Scheduled next reminder ${reminder.id} for ${nextReminder.toISOString()}`);
                } else {
                    // Delete one-time reminder
                    await pool.execute('DELETE FROM grow_reminders WHERE id = ?', [reminder.id]);
                    logger.info(`[GrowReminder] Deleted one-time reminder ${reminder.id}`);
                }
            } catch (error) {
                logger.error(`[GrowReminder] Failed to process reminder ${reminder.id}: ${error.message}`);
            }
        }
    } catch (error) {
        logger.error(`[GrowReminder] Error checking grow reminders: ${error.message}`);
    }
}

/**
 * Send a grow reminder to the user. 'waits' when it may not be posted in its channel (not marked 18+, core/adult-channels.js) and the
 * server has reminder DMs off.
 */
async function sendGrowReminder(reminder, client) {
    try {
        const channel = reminder.channel_id ? await channelIn(client, reminder.guild_id, reminder.channel_id) : null;
        const unmarked = !!channel && !mayPostHere(channel);
        if (unmarked && !(await dmAllowed(reminder.guild_id))) return 'waits';

        const user = await client.users.fetch(reminder.user_id).catch(() => null);
        if (!user) {
            logger.warn(`[GrowReminder] Could not find user ${reminder.user_id}`);
            return;
        }

        const typeInfo = REMINDER_TYPES[reminder.reminder_type] || REMINDER_TYPES.custom;

        const embed = new EmbedBuilder()
            .setColor(typeInfo.color)
            .setTitle(`${typeInfo.emoji} ${typeInfo.name}`)
            .setTimestamp();

        if (reminder.custom_message) {
            embed.setDescription(reminder.custom_message);
        }

        if (reminder.journal_title) {
            embed.addFields({
                name: 'Linked Journal',
                value: `${reminder.journal_title}${reminder.strain_name ? ` (${reminder.strain_name})` : ''}`,
                inline: false
            });
        }

        if (reminder.repeat_interval_hours) {
            const repeatText = reminder.repeat_interval_hours === 24 ? 'daily' :
                              reminder.repeat_interval_hours === 168 ? 'weekly' :
                              `every ${reminder.repeat_interval_hours} hours`;
            embed.setFooter({ text: `Repeats ${repeatText} | Use /grow reminder to manage` });
        } else {
            embed.setFooter({ text: 'One-time reminder | Use /grow reminder set to set more' });
        }

        if (reminder.channel_id) {
            if (unmarked) {
                await user.send({ content: `This comes by DM because <#${reminder.channel_id}> is not marked 18+.`, embeds: [embed] });
                logger.info(`[GrowReminder] Channel ${channel.id} is not marked 18+, sent DM to ${user.id}`);
            } else if (channel && channel.isTextBased()) {
                await channel.send({ content: `<@${reminder.user_id}>`, embeds: [embed] });
                logger.info(`[GrowReminder] Sent channel reminder to ${channel.id}`);
            } else {
                // The channel is gone. Fall back to a DM only if the server allows reminder DMs
                // (Grow Toolkit page, "Send reminders by DM").
                if (await dmAllowed(reminder.guild_id)) {
                    await user.send({ embeds: [embed] });
                    logger.info(`[GrowReminder] Channel not found, sent DM to ${user.id}`);
                } else {
                    logger.warn(`[GrowReminder] Channel ${reminder.channel_id} not found and reminder DMs are off in ${reminder.guild_id}; reminder ${reminder.id} not delivered`);
                }
            }
        } else {
            await user.send({ embeds: [embed] });
            logger.info(`[GrowReminder] Sent DM reminder to user ${user.id}`);
        }
    } catch (error) {
        logger.error(`[GrowReminder] Failed to send reminder ${reminder.id}: ${error.message}`);
    }
}

/**
 * Initialize the grow reminder scheduler
 */
export function initGrowReminderScheduler(client) {
    logger.info('[GrowReminder] Initializing grow reminder scheduler');

    // Check every 60 seconds
    const intervalMs = 60 * 1000;

    // Check immediately
    checkGrowReminders(client);

    // Then every minute for the main bot and every custom bot, found each tick: bots that load later, and bots that
    // run in a custom-bot worker (reliability phase 3; their REST clients here post the reminders), are included.
    setInterval(() => {
        checkGrowReminders(client);
        for (const [botId, botClient] of global.botManager?.allClientEntries?.() || []) {
            if (botId === 'default' || botClient === client || botClient.isDefaultBot) continue;
            checkGrowReminders(botClient);
        }
    }, intervalMs);

    logger.info('[GrowReminder] Grow reminder scheduler initialized');
}

export default initGrowReminderScheduler;
