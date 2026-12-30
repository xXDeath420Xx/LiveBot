import { Events, EmbedBuilder } from 'discord.js';
import logger from '../utils/logger.js';
import { sendLogEmbed, saveAuditLog } from '../core/log-manager.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';
import { themeColor } from '../core/guild-theme.js';
import { asks, whoDid, whoText } from '../core/log-who.js';

export default {
    name: Events.GuildSoundboardSoundCreate,
    async execute(sound) {
        try {
            const guild = sound.guild;
            if (!guild) return;

            if (sound.client.isDefaultBot && await shouldIgnoreGuild(guild.id)) return;

            logger.info(`[Soundboard] Sound created: ${sound.name}`, {
                guildId: guild.id,
                soundId: sound.soundId,
                category: 'soundboard'
            });

            const by = await whoDid(guild, asks.thing(guild, 'sound', 'Create', sound.soundId, { name: sound.name, personId: sound.user?.id }));
            const embed = new EmbedBuilder()
                .setColor(themeColor(guild?.id, 'success'))
                .setTitle('🔊 Soundboard Sound Added')
                .setDescription(`New soundboard sound: **${sound.name}**`)
                .addFields(
                    { name: 'Name', value: sound.name, inline: true },
                    { name: 'Sound ID', value: sound.soundId, inline: true },
                    { name: 'Added By', value: whoText(by) || 'Unknown', inline: true }
                )
                .setTimestamp(by.at);

            await sendLogEmbed(guild, 'soundboardSoundCreate', embed);

            await saveAuditLog(guild.id, 'SOUNDBOARD_SOUND_CREATE', sound.user?.id, sound.soundId, null, null, 'Soundboard sound created', null, null, sound.name, {}, by);
        } catch (error) {
            logger.error('[Soundboard] Error logging sound create:', { error: error.message });
        }
    }
};
