/*
 * The song request channel (Music page, /music settings requestchannel): every message in it is a song request. It is added
 * the way /music play adds it (handlers/music/player.js addSongs), so the same names and links work, whole playlists
 * included, and the same rules apply: Music is on, the DJ role, a voice channel, /voice join. "Only in these channels" does
 * not: the server has chosen this channel itself. With Music off it is an ordinary channel.
 * Tested in tests/music-request-channel.test.js.
 */
import { EmbedBuilder } from 'discord.js';
import logger from '../../utils/logger.js';
import { checkMusicPermissions, getRequestChannel } from '../../utils/music_helpers.js';
import { pinnedRefusalForMember } from '../../core/voice-pin.js';
import { themeColor } from '../../core/guild-theme.js';
import { addSongs } from './player.js';

const ANSWER_MS = 10_000, ADDED_MS = 30_000;
const isLink = url => /^https?:\/\//.test(url || '');

/** Tidy up: the channel only keeps what is new. The bot may lack Manage Messages, then the request stays. */
const removeLater = (message, ms) => setTimeout(() => message?.delete?.().catch(() => {}), ms).unref?.();

/** @returns {Promise<boolean>} true: the message was a song request and is dealt with */
export async function handleSongRequest(message, { add = addSongs } = {}) {
    const { guild, member, author, channel, client } = message;
    if (channel.id !== await getRequestChannel(guild.id)) return false;
    const query = message.content.trim();
    if (!query || !client.player) return false;
    const may = await checkMusicPermissions(message, { anyChannel: true });
    if (may.off) return false;

    const answer = async (text) => {
        const sent = await channel.send({ content: `${author} ${text}`, allowedMentions: { users: [author.id] } });
        removeLater(message, ANSWER_MS);
        removeLater(sent, ANSWER_MS);
        return true;
    };
    if (!may.permitted) return answer(may.message);
    // Pinned (/voice join): only requests from someone in the pinned channel are taken; anyone else is told where the bot is
    // pinned and how to unpin it (the same reply /music play gives).
    const pinned = pinnedRefusalForMember(guild.id, member, 'music');
    if (pinned) return answer(pinned);
    if (!member?.voice?.channel) return answer('Join a voice channel first, then post your request again.');

    logger.info(`[Request Channel] Song request in ${guild.id}`);
    channel.sendTyping?.().catch(() => {});   // it is being looked up
    const added = await add({ client, guild, member, textChannelId: channel.id, query });
    if (!added.tracks.length) return answer(added.message);

    const embed = new EmbedBuilder().setColor(themeColor(guild.id, 'success')).setFooter({ text: `Requested by ${author.tag}` }).setTimestamp();
    if (added.playlist) {
        embed.setAuthor({ name: 'Songs added to the queue' }).setDescription(added.message);
    } else {
        const [track] = added.tracks;
        const queue = client.player.nodes.get(guild.id);
        embed.setAuthor({ name: 'Song added to the queue', iconURL: author.displayAvatarURL() })
            .setTitle(track.title).setURL(isLink(track.url) ? track.url : null).setThumbnail(isLink(track.thumbnail) ? track.thumbnail : null)
            .addFields(
                // a link that waits behind other songs: its length comes with its sound, a moment later
                ...(track.duration && track.duration !== '0:00' ? [{ name: 'Duration', value: track.duration, inline: true }] : []),
                { name: 'Position', value: queue?.tracks?.size ? `#${queue.tracks.size}` : 'Playing now', inline: true });
    }
    const sent = await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
    removeLater(message, 1000);
    removeLater(sent, ADDED_MS);
    return true;
}

export default handleSongRequest;
