/**
 * A channel, thread or forum post is only looked up in its own server.
 *
 * client.channels.fetch(id) and client.channels.cache.get(id) also find the channels of the other servers a bot is in, archived threads
 * included. With an id out of a request or a saved row, the bot would then post, edit, delete or read in a server the person has nothing
 * to do with. Here the server is asked instead, and a channel of another server is treated like one that is gone. Threads and forum
 * posts belong to their parent's server.
 *
 * Only two things work without a server, on purpose: direct messages (user.send) and the owner's own console.
 * tests/own-server-lookups.test.js names those places and fails for a new lookup that does not go through a server.
 */
import { DiscordAPIError } from 'discord.js';
import logger from './logger.js';

const ID = /^\d{17,20}$/;
const UNKNOWN_CHANNEL = 10003;
const MISSING_ACCESS = 50001;

const guildOf = (client, guildId) => client?.guilds?.cache?.get(String(guildId)) ?? null;
/** What Discord itself would answer, as the same kind of error: some places tell a no from being away by it (utils/announcer.js). */
const answer = (code, status, message, id) => new DiscordAPIError({ code, message }, code, status, 'GET', `https://discord.com/api/v10/channels/${id}`, {});

/** The channel or thread with this id on this server, or null: deleted, hidden from the bot, or of another server. */
export async function guildChannel(guild, id) {
    if (!guild?.channels || !ID.test(String(id ?? ''))) return null;
    return (await guild.channels.fetch(String(id)).catch(() => null)) ?? null;
}

/** The same, where only the bot and the server's id are at hand. */
export async function channelIn(client, guildId, id) {
    return guildChannel(guildOf(client, guildId), id);
}

/**
 * The same, for places that look at why it did not work: Discord's answer is thrown. A channel of another server answers like a deleted
 * one (10003), a server the bot is not in like Discord does (50001). Null only while the bot has not heard of its servers yet.
 */
export async function fetchChannelIn(client, guildId, id) {
    const guild = guildOf(client, guildId);
    if (!guild) {
        if (client?.isReady?.()) throw answer(MISSING_ACCESS, 403, 'Missing Access', id);
        return null;
    }
    if (!ID.test(String(id ?? ''))) throw answer(UNKNOWN_CHANNEL, 404, 'Unknown Channel', id);
    try {
        return await guild.channels.fetch(String(id));
    } catch (err) {
        throw err?.code === 'GuildChannelUnowned' ? answer(UNKNOWN_CHANNEL, 404, 'Unknown Channel', id) : err;
    }
}

const said = new Map();   // server and channel -> when it was last in the log
/**
 * Something was not posted because its channel is gone or could not be reached: one line in the log per channel and hour, however often it is tried.
 * INFO, like every other note about a server's own settings (tests/wave-g-log-noise.test.js). */
export function noteNoChannel(guildId, id, what, now = Date.now()) {
    const key = `${guildId}:${id}:${what}`;
    if (now - (said.get(key) ?? 0) < 3600_000) return;
    if (said.size > 5000) said.clear();
    said.set(key, now);
    logger.info(`[Channel] ${what}: channel ${id} of server ${guildId} is gone or could not be reached`, { guildId, channelId: id });
}

/** Does this error of a lookup say that the server has no such channel? Discord not answering does not. */
export const isChannelGone = (err) => Number(err?.code) === UNKNOWN_CHANNEL || err?.code === 'GuildChannelUnowned';

export default { guildChannel, channelIn, fetchChannelIn, isChannelGone, noteNoChannel };
