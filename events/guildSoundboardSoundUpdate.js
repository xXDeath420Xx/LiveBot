import { Events, EmbedBuilder } from 'discord.js';
import logger from '../utils/logger.js';
import { sendLogEmbed, saveAuditLog } from '../core/log-manager.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';
import { themeColor } from '../core/guild-theme.js';
import { asks, whoDid, whoFields } from '../core/log-who.js';

export default {
    name: Events.GuildSoundboardSoundUpdate,
    async execute(oldSound, newSound) {
        try {
            const guild = newSound.guild;
            if (!guild) return;

            if (newSound.client.isDefaultBot && await shouldIgnoreGuild(guild.id)) return;

            const changes = [];
            if (oldSound?.name !== newSound.name) changes.push(`Name: ${oldSound?.name} → ${newSound.name}`);
            if (oldSound?.volume !== newSound.volume) changes.push(`Volume: ${oldSound?.volume} → ${newSound.volume}`);
            if (oldSound?.emojiName !== newSound.emojiName) changes.push(`Emoji changed`);

            if (changes.length === 0) return;

            logger.info(`[Soundboard] Sound updated: ${newSound.name}`, {
                guildId: guild.id,
                soundId: newSound.soundId,
                changes,
                category: 'soundboard'
            });

            const by = await whoDid(guild, asks.thing(guild, 'sound', 'Update', newSound.soundId));
            const embed = new EmbedBuilder()
                .setColor(themeColor(guild?.id, 'primary'))
                .setTitle('🔊 Soundboard Sound Updated')
                .setDescription(`Soundboard sound modified: **${newSound.name}**`)
                .addFields(
                    { name: 'Sound', value: newSound.name, inline: true },
                    { name: 'Changes', value: changes.join('\n'), inline: false },
                    ...whoFields(by)
                )
                .setTimestamp(by.at);

            await sendLogEmbed(guild, 'soundboardSoundUpdate', embed);

            await saveAuditLog(guild.id, 'SOUNDBOARD_SOUND_UPDATE', null, newSound.soundId, null, null, 'Soundboard sound updated', null, oldSound?.name, newSound.name, { changes }, by);
        } catch (error) {
            logger.error('[Soundboard] Error logging sound update:', { error: error.message });
        }
    }
};
