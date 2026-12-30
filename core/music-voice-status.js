/*
 * The song under the voice channel while music plays. core/voice-status.js writes it and keeps its hands off whatever a person
 * wrote there. Switch: "Show the song under the voice channel" on the Music page (music_config.song_status): on, off, or not
 * chosen, which means on where the bot has the permission Set Voice Channel Status. Without it nothing happens.
 *
 *   attachSongStatus(player)           index.js, once per player: a song starts, the queue runs out or goes away
 *   botChangedChannel(oldState, newState)     events/voiceStateUpdate.js: moved or thrown out, the line goes with the bot
 *   clearSongsNow(maxMs)               before the process ends, while the bot is still in the channels
 *   clearOldSongs(client, { skip })    at the start of a bot: what a crash left (events/ready.js)
 *   songStatusChosen(config, hasPermission) → is the switch on
 * Clips, spoken text and the AI DJ's talking are no songs. Tested in tests/voice-status.test.js.
 */
import { PermissionFlagsBits } from 'discord.js';
import logger from '../utils/logger.js';
import { getMusicConfig } from '../utils/music_helpers.js';
import { hasForeignInvite } from './invite-links.js';
import { seedOf } from './music-autoplay.js';
import { isClip } from './voice-clips.js';
import { clearVoiceStatus, forgetVoiceStatus, ourLines, setVoiceStatus } from './voice-status.js';
import { blockedWordIn } from './word-filter.js';

const SETTLE_MS = 1_500;         // several songs skipped in a row are one change
const shown = new Map();         // guild id -> the channel our song is under
const timers = new Map();        // guild id -> the next look

export const songStatusChosen = (config, hasPermission) =>
    (config?.song_status === null || config?.song_status === undefined ? hasPermission : Number(config.song_status) === 1);

const isSong = (track) => !!track && !isClip(track) && !track.metadata?.isDJCommentary && !track.metadata?.isSkipBanter;

/** The title is somebody else's text: what the server's word list or an invite would forbid in chat is not shown either. */
async function lineFor(guild, track) {
    const { title, artist } = seedOf(track);
    const line = `Playing: ${title}${artist ? ` by ${artist}` : ''}`;
    return await blockedWordIn(guild.id, line) || await hasForeignInvite(guild, line) ? 'Playing music' : line;
}

function look(queue, ms) {
    const guildId = queue.guild.id;
    clearTimeout(timers.get(guildId));
    const timer = setTimeout(() => {
        timers.delete(guildId);
        follow(queue).catch((err) => logger.debug(`[SongStatus] ${guildId}: ${err.message}`));
    }, ms);
    timer.unref?.();
    timers.set(guildId, timer);
}

/** Bring the line in step with what plays now. */
async function follow(queue) {
    const { guild, channel } = queue;
    const track = queue.deleted || !channel ? null : queue.currentTrack;
    if (track && !isSong(track)) return;                                      // the song before it stays, the next one replaces it
    const may = channel?.permissionsFor?.(guild.members.me)?.has(PermissionFlagsBits.SetVoiceChannelStatus) ?? false;
    const on = track && songStatusChosen(await getMusicConfig(guild.id), may);
    const before = shown.get(guild.id);
    if (before && (!on || before.id !== channel.id)) await wipe(before);
    if (!on) return;
    const result = await setVoiceStatus(channel, await lineFor(guild, track), 'song');
    if (result.done) shown.set(guild.id, channel);
    if (result.waitMs) look(queue, result.waitMs + 500);
}

async function wipe(channel, tries = 3) {
    if (shown.get(channel.guild.id) === channel) shown.delete(channel.guild.id);
    const result = await clearVoiceStatus(channel, 'song').catch((err) => { logger.debug(`[SongStatus] not cleared under ${channel.id}: ${err.message}`); return {}; });
    if (result.waitMs && tries > 1) setTimeout(() => { if (shown.get(channel.guild.id) !== channel) wipe(channel, tries - 1); }, result.waitMs + 500).unref?.();
}

function ended(guildId) {
    clearTimeout(timers.get(guildId));
    timers.delete(guildId);
    const channel = shown.get(guildId);
    return channel ? wipe(channel) : null;
}

export function attachSongStatus(player) {
    player.events.on('playerStart', (queue) => look(queue, SETTLE_MS));
    // The queue ran out: wiped at once, while the bot is still in the channel. A song autoplay adds comes with a playerStart.
    player.events.on('emptyQueue', (queue) => { void ended(queue.guild.id); });
    player.events.on('queueDelete', (queue) => { void ended(queue.guild.id); });
}

export async function botChangedChannel(oldState, newState) {
    if (oldState.channelId === newState.channelId) return;
    const channel = shown.get(newState.guild.id);
    if (channel && channel.id !== newState.channelId) await wipe(channel);
    const queue = newState.channelId ? globalThis.player?.nodes?.get(newState.guild.id) : null;
    if (queue?.currentTrack) look(queue, SETTLE_MS);
}

export async function clearSongsNow(maxMs = 1_500) {
    const jobs = [...shown.values()].map((channel) => wipe(channel, 1));
    if (jobs.length) await Promise.race([Promise.allSettled(jobs), new Promise((r) => { setTimeout(r, maxMs).unref?.(); })]);
}

/** `skip(guildId)`: another bot looks after that server. */
export async function clearOldSongs(client, { skip = null } = {}) {
    for (const row of await ourLines('song')) {
        const guild = client.guilds.cache.get(String(row.guild_id));
        if (!guild?.available || (skip && await skip(guild.id))) continue;
        if (shown.get(guild.id)?.id === String(row.channel_id)) continue;      // the music has gone on already
        const channel = guild.channels.cache.get(String(row.channel_id));
        if (channel) await clearVoiceStatus(channel, 'song').catch((err) => logger.debug(`[SongStatus] ${channel.id}: ${err.message}`));
        else await forgetVoiceStatus(String(row.channel_id));
    }
}

export default { attachSongStatus, botChangedChannel, clearSongsNow, clearOldSongs, songStatusChosen };
