import { Events, EmbedBuilder } from 'discord.js';
import logger from '../utils/logger.js';
import { sendLogEmbed, saveAuditLog } from '../core/log-manager.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';
import { themeColor } from '../core/guild-theme.js';
import { isScheduleEvent } from '../core/twitch-schedule-events.js';
import { asks, whoDid, whoText } from '../core/log-who.js';
import { handleEventCreate } from '../core/event-reminder-manager.js';

export default {
    name: Events.GuildScheduledEventCreate,
    async execute(event) {
        try {
            const guild = event.guild;
            if (!guild) return;

            if (event.client.isDefaultBot && await shouldIgnoreGuild(guild.id)) return;

            // Reminder / recurring-event bookkeeping (core/event-reminder-manager.js). Kept apart
            // from the log embed below so a failure in one never suppresses the other.
            try {
                await handleEventCreate(event);
            } catch (trackError) {
                logger.error('[ScheduledEvent] Event tracking failed', { error: trackError.message, guildId: guild.id, eventId: event.id });
            }

            logger.info(`[ScheduledEvent] Event created: ${event.name}`, {
                guildId: guild.id,
                eventId: event.id,
                category: 'scheduledEvent'
            });

            const by = await whoDid(guild, asks.thing(guild, 'event', 'Create', event.id, { name: event.name, personId: event.creatorId }));
            const embed = new EmbedBuilder()
                .setColor(themeColor(guild?.id, 'success'))
                .setTitle('📅 Scheduled Event Created')
                .setDescription(`New event: **${event.name}**`)
                .addFields(
                    { name: 'Event', value: event.name, inline: true },
                    { name: 'Created By', value: whoText(by) || 'Unknown', inline: true },
                    { name: 'Start Time', value: event.scheduledStartAt ? `<t:${Math.floor(event.scheduledStartAt.getTime() / 1000)}:F>` : 'Unknown', inline: true }
                )
                .setTimestamp(by.at);

            if (event.description) {
                embed.addFields({ name: 'Description', value: event.description.substring(0, 1024), inline: false });
            }

            if (event.channel) {
                embed.addFields({ name: 'Location', value: `${event.channel}`, inline: true });
            } else if (event.entityMetadata?.location) {
                embed.addFields({ name: 'Location', value: event.entityMetadata.location, inline: true });
            }

            if (event.image) {
                embed.setImage(event.coverImageURL({ size: 512 }));
            }

            // The events of a Twitch schedule come and go together; their log line is one for all (core/twitch-schedule-events.js).
            if (!isScheduleEvent(event)) await sendLogEmbed(guild, 'scheduledEventCreate', embed);

            await saveAuditLog(
                guild.id,
                'SCHEDULED_EVENT_CREATE',
                event.creatorId,
                event.id,
                event.creatorId,
                event.channelId,
                'Scheduled event created',
                null,
                null,
                event.name,
                { startTime: event.scheduledStartAt?.toISOString(), description: event.description },
                by
            );
        } catch (error) {
            logger.error('[ScheduledEvent] Error logging event create:', { error: error.message });
        }
    }
};
