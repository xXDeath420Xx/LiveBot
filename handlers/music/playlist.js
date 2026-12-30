import { EmbedBuilder, escapeMarkdown } from 'discord.js';
import logger from '../../utils/logger.js';
import { checkMusicPermissions, useMainPlayer } from '../../utils/music_helpers.js';
import { themeColor } from '../../core/guild-theme.js';
import { plainTitle } from '../../core/music-queue-snapshot.js';
import { PlaylistError, listPlaylists, getPlaylist, createPlaylist, deletePlaylist, addToPlaylist, removeFromPlaylist } from '../../core/music-playlists.js';
import { addSongs, lookingUp } from './player.js';

/* /music playlist: a member's own playlists. They are kept by core/music-playlists.js, for the web player too. */

const say = (interaction, content) => interaction.reply({ content, ephemeral: true, allowedMentions: { parse: [] } });

/** Run one of them; what the member did wrong is the reply, anything else is logged. */
const handler = (what, fn) => async (interaction) => {
    try {
        return await fn(interaction, interaction.guild.id, interaction.user.id);
    } catch (error) {
        if (!(error instanceof PlaylistError)) logger.error(`[Playlist] ${what} failed: ${error.message}`);
        const content = error instanceof PlaylistError ? error.message : `An error occurred while ${what} the playlist.`;
        return interaction.deferred || interaction.replied ? interaction.editReply({ content }) : say(interaction, content);
    }
};

export const handleCreate = handler('creating', async (interaction, guildId, userId) => {
    const list = await createPlaylist(guildId, userId, interaction.options.getString('name'));
    return say(interaction, `Playlist **${list.name}** created.`);
});

export const handleDelete = handler('deleting', async (interaction, guildId, userId) => {
    const name = interaction.options.getString('name');
    return say(interaction, (await deletePlaylist(guildId, userId, name)) ? `Playlist **${name}** deleted.` : `You don't have a playlist named **${name}**.`);
});

/** Adds the song that plays. */
export const handleAdd = handler('adding to', async (interaction, guildId, userId) => {
    const queue = interaction.client.player.nodes.get(guildId);
    if (!queue || !queue.isPlaying()) return say(interaction, 'There is nothing playing to add!');
    const track = queue.currentTrack;
    const { list } = await addToPlaylist(guildId, userId, interaction.options.getString('name'), songFrom(track));
    return say(interaction, `Added **${track.title}** to the **${list.name}** playlist.`);
});

export const handleRemove = handler('removing from', async (interaction, guildId, userId) => {
    const { list, song } = await removeFromPlaylist(guildId, userId, interaction.options.getString('name'), interaction.options.getInteger('position') - 1);
    return say(interaction, `Removed **${escapeMarkdown(song.title)}** from the **${list.name}** playlist.`);
});

export const handleList = handler('listing', async (interaction, guildId, userId) => {
    const lists = await listPlaylists(guildId, userId);
    if (!lists.length) return say(interaction, "You don't have any playlists yet.");
    const embed = new EmbedBuilder().setColor(themeColor(guildId)).setAuthor({ name: 'Your playlists' })
        .setDescription(fitted(lists.map((l) => `${escapeMarkdown(l.name)} (${l.songs.length})`)));
    return interaction.reply({ embeds: [embed], ephemeral: true });
});

export const handleShow = handler('showing', async (interaction, guildId, userId) => {
    const { name, songs } = await getPlaylist(guildId, userId, interaction.options.getString('name'));
    const embed = new EmbedBuilder().setColor(themeColor(guildId)).setAuthor({ name: `Playlist: ${name}` })
        .setDescription(songs.length ? fitted(songs.map((s, i) => `**${i + 1}.** ${escapeMarkdown(s.title)}`)) : 'This playlist is empty.');
    return interaction.reply({ embeds: [embed], ephemeral: true });
});

export const handlePlay = handler('playing', async (interaction, guildId, userId) => {
    const permissionCheck = await checkMusicPermissions(interaction);
    if (!permissionCheck.permitted) return say(interaction, permissionCheck.message);
    if (!interaction.member.voice.channel) return say(interaction, 'You must be in a voice channel to play music!');

    const list = await getPlaylist(guildId, userId, interaction.options.getString('name'));
    if (!list.songs.length) return say(interaction, `The **${list.name}** playlist is empty.`);
    await interaction.reply({ content: lookingUp(list.name), allowedMentions: { parse: [] } });
    const { message, rest } = await playSaved({
        client: interaction.client, guild: interaction.guild, member: interaction.member, textChannelId: interaction.channel.id, list,
    });
    await interaction.editReply({ content: message, allowedMentions: { parse: [] } });
    const added = await rest;
    if (added !== null) await interaction.editReply({ content: `Playing the **${list.name}** playlist (${counted(added, list.songs.length)}).`, allowedMentions: { parse: [] } });
});

/** A track of the player as a song to keep. */
export function songFrom(track) {
    return { title: plainTitle(track), url: track.url, author: track.author, seconds: Math.round((track.durationMS || 0) / 1000), thumbnail: track.thumbnail };
}

const counted = (found, total) => `${found} song${found === 1 ? '' : 's'}${total > found ? `, ${total - found} unavailable` : ''}`;

/** As many lines as fit into one message. */
function fitted(lines) {
    const shown = [];
    let size = 0;
    for (const line of lines) {
        size += line.length + 1;
        if (size > 3900) return `${shown.join('\n')}\n... and ${lines.length - shown.length} more`;
        shown.push(line);
    }
    return shown.join('\n');
}

const AT_ONCE = 5;
/**
 * Play a saved playlist: its first song as /music play would, the others are looked up meanwhile and added in their order.
 * The caller has checked that the member may, and that they are in a voice channel.
 * @returns {Promise<{ message: string, rest: Promise<number|null> }>} rest: how many of its songs were found; null when the
 *          first answer says it all (nothing was found, or it has one song)
 */
export async function playSaved({ client, guild, member, textChannelId, list, add = addSongs }) {
    const player = useMainPlayer(client);
    let first = null, at = 0;
    for (; at < list.songs.length && !first?.tracks.length; at++) {
        first = await add({ client, guild, member, textChannelId, query: list.songs[at].url });
    }
    if (!first?.tracks.length) return { message: list.songs.length === 1 ? first.message : `None of the songs in **${list.name}** could be added.`, rest: Promise.resolve(null) };
    const others = list.songs.slice(at);
    if (!others.length) return { message: first.message, rest: Promise.resolve(null) };

    const rest = (async () => {
        let found = 1;
        for (let i = 0; i < others.length; i += AT_ONCE) {
            const results = await Promise.all(others.slice(i, i + AT_ONCE).map((s) => player.search(s.url, { requestedBy: member.user }).catch(() => null)));
            const queue = player.nodes.get(guild.id);
            if (!queue?.channel) break;   // stopped meanwhile
            const tracks = results.map((r) => r?.tracks?.[0]).filter(Boolean);
            if (tracks.length) queue.addTrack(tracks);
            found += tracks.length;
        }
        return found;
    })().catch((err) => { logger.warn(`[Playlist] Adding the rest of a playlist stopped: ${err.message}`); return null; });
    return { message: `Playing the **${list.name}** playlist. ${others.length === 1 ? 'One more song is' : `${others.length} more songs are`} being added.`, rest };
}
