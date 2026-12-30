/*
 * /soundboard-play (typed; as a slash command it would be /soundboard native, core/command-mounts.js): play one of the
 * server's own Discord sounds in the voice channel you are in. The bot does it (core/server-sound.js), for members who could do it themselves: Discord's Use
 * Soundboard and Speak, not muted by the server, and one of the roles that may play clips (Soundboard page).
 */
import { ChannelType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import logger from '../../utils/logger.js';
import { playServerSound } from '../../core/server-sound.js';
import { soundboardRefusal } from '../../core/soundboard-manager.js';

/** Why this member may not, or null. */
async function refusal(member, channel) {
    if (!channel) return 'Join a voice channel first.';
    if (channel.type !== ChannelType.GuildVoice) return 'Discord plays these sounds in voice channels only, not on a stage.';
    if (!channel.permissionsFor(member)?.has([PermissionFlagsBits.UseSoundboard, PermissionFlagsBits.Speak])) return 'You don\'t have permission to use the soundboard here.';
    const { serverMute, serverDeaf } = member.voice;
    if (serverMute || serverDeaf) return 'You are muted or deafened in this server, so you cannot play sounds.';
    return soundboardRefusal(member, 'play');
}

export default {
    category: 'discord',
    data: new SlashCommandBuilder()
        .setName('soundboard-play')
        .setDescription('Play a Discord-native soundboard sound in the voice channel you\'re in.')
        .addStringOption(o => o
            .setName('sound')
            .setDescription('The sound\'s name or id')
            .setRequired(true)
            .setAutocomplete(true)),

    async autocomplete(interaction) {
        if (!interaction.inGuild()) return interaction.respond([]);
        try {
            const sounds = await interaction.guild.soundboardSounds.fetch();
            const term = (interaction.options.getFocused() || '').toLowerCase();
            const matches = [...sounds.values()]
                .filter(s => !term || s.name?.toLowerCase().includes(term))
                .slice(0, 25)
                .map(s => ({ name: s.name, value: s.soundId }));
            return interaction.respond(matches);
        } catch { return interaction.respond([]); }
    },

    async execute(interaction) {
        const { guild, member } = interaction;
        if (!guild) return interaction.reply({ content: 'Server-only.', flags: MessageFlags.Ephemeral });
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });   // coming into the channel can take a few seconds
        const say = (content) => interaction.editReply({ content, allowedMentions: { parse: [] } });
        const channel = member?.voice?.channel;
        const no = await refusal(member, channel);
        if (no) return say(no);

        // The picker sends an id; what somebody types is usually the name.
        const wanted = interaction.options.getString('sound', true).trim();
        const sounds = await guild.soundboardSounds.fetch().catch(() => null);
        if (!sounds) return say('Discord did not say which sounds this server has. Try again in a moment.');
        const sound = sounds.get(wanted) ?? [...sounds.values()].find((s) => s.name.toLowerCase() === wanted.toLowerCase());
        if (!sound) return say(sounds.size ? `This server has no Discord sound called "${wanted.slice(0, 50)}". It has: ${[...sounds.values()].slice(0, 25).map((s) => s.name).join(', ')}.` : 'This server has no Discord sounds of its own. `/soundboard list` shows the clips of the bot.');
        if (sound.available === false) return say(`Discord does not play **${sound.name}** at the moment: the server has fewer boosts than it needs for that many sounds.`);

        const problem = await playServerSound(interaction.client, channel, sound);
        if (problem) return say(problem);
        logger.info('[soundboard-play] played', { guildId: guild.id, soundId: sound.soundId, channelId: channel.id, by: interaction.user.id });
        return say(`🔊 Played **${sound.name}** in ${channel}.`);
    },
};
