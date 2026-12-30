/*
 * The web player (dashboard/routes/music-player.js): what plays in a server, as one of its members may see it, and what that
 * member does with it. The answers come from the process where the server's bot has its session and its music, so every page
 * shows the same: askMusic() runs them here when this is that process, else over the bot bridge ('music.*' in
 * core/bot-bridge/server.js). The rules are those of the commands and the panel (core/music-controls.js).
 *
 * Off until an admin switches it on: Music page, "Web player" (music_config.web_player, migration 671).
 * Tested in tests/music-web.test.js.
 */
import { PermissionFlagsBits } from 'discord.js';
import logger from '../utils/logger.js';
import { getMusicConfig, isVoteSkipEnabled, typedSong, webPlayerOn } from '../utils/music_helpers.js';
import { askOwner } from './bot-bridge/owner.js';
import { channelTag, isHiddenChannel } from './hidden-channels.js';
import { musicRefusal, skipNow, stopMusic } from './music-controls.js';
import { musicChanged, noteWatching } from './music-live.js';
import { actorContext } from './music-play-log.js';
import { getPlaylist, PlaylistError } from './music-playlists.js';
import { plainTitle, unescapeMarkdown } from './music-queue-snapshot.js';
import { currentVote, voteToSkip } from './music-vote.js';
import { lyricsFor, LyricsBusy, parseSynced, songOf } from './music-lyrics.js';
import { isPinned } from './voice-pin.js';

const link = (v) => (typeof v === 'string' && /^https?:\/\//i.test(v) ? v : null);
const LOOPS = ['off', 'track', 'queue', 'autoplay'];   // discord-player's QueueRepeatMode, by number
const SONGS = 100;

const mayView = (channel, member) => member?.voice?.channelId === channel.id || channel.permissionsFor?.(member)?.has(PermissionFlagsBits.ViewChannel) === true;

/** A reply written for Discord as plain text: mentions become names, as far as Discord would show them to this member; markdown goes. */
export function plainText(text, guild, member) {
    const nameOf = (id) => { const c = guild?.channels?.cache?.get(id); return c && mayView(c, member) ? channelTag(c) : 'a channel you cannot see'; };
    return unescapeMarkdown(String(text ?? '')
        .replace(/<#(\d+)>/g, (_, id) => nameOf(id))
        .replace(/<@&(\d+)>/g, (_, id) => `@${guild?.roles?.cache?.get(id)?.name ?? 'a role'}`)
        .replace(/<@!?(\d+)>/g, (_, id) => guild?.members?.cache?.get(id)?.displayName ?? 'somebody')
        .replace(/<(https?:\/\/[^>\s]+)>/g, '$1')
        .replace(/(?<!\\)\*\*(.+?)(?<!\\)\*\*/gs, '$1').replace(/(?<!\\)\*(\(.+?\))\*/gs, '$1').replace(/`([^`]+)`/g, '$1'));
}

/** Who asked for a song. */
function askedBy(track, queue) {
    const user = track.requestedBy;
    if (!user || user.bot) return queue.metadata?.djMode ? 'the AI DJ' : 'autoplay';
    return queue.guild.members?.cache?.get(user.id)?.displayName ?? user.globalName ?? user.username ?? null;
}
const songView = (track, queue) => ({
    id: track.id, title: plainTitle(track), author: track.author || '', url: link(track.url), thumbnail: link(track.thumbnail),
    seconds: Math.round((track.durationMS || 0) / 1000), by: askedBy(track, queue),
});

function nowPlaying(queue) {
    const track = queue?.currentTrack;
    if (!track) return null;
    if (track.metadata?.isDJCommentary) return { id: track.id, title: 'The AI DJ is talking', author: '', url: null, thumbnail: null, seconds: 0, by: null, position: 0, paused: queue.node.isPaused(), talk: true };
    let position = 0;
    try { position = Math.max(0, Math.round(queue.node.getTimestamp()?.current?.value ?? 0)); } catch { /* it is still being loaded */ }
    return { ...songView(track, queue), position, paused: queue.node.isPaused() };
}

/** A /spotify play session, which has no queue here: the panel shows and controls it too (core/music-panel.js). */
async function spotifySession(guildId) {
    try {
        const mod = await import('../commands/music/spotify.js');
        if (!mod.hasSpotifyDirect?.(guildId)) return null;
        const { track: t, paused } = (await mod.getSpotifyDirectState(guildId)) ?? {};
        if (!t) return null;
        return {
            mod, now: {
                id: `spotify:${t.uri ?? t.name}`, title: t.name || 'Spotify', author: (t.artist_names || []).join(', '), url: null, by: null, direct: true, paused: !!paused,
                thumbnail: link(t.album_cover_url || t.image_url || t.cover_url), seconds: Math.round((Number(t.duration) || 0) / 1000), position: Math.max(0, Number(t.position) || 0),
            },
        };
    } catch { return null; }
}

/** The server, its settings and the member; or why there is nothing to see. */
async function enter({ guildId, userId }, client) {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) return { closed: 'gone' };
    let member = null;
    try { member = await guild.members.fetch(String(userId)); } catch (err) {
        if (![10007, 10013].includes(Number(err?.code)) && err?.status !== 404) throw err;   // Discord does not answer: not "you are no member"
    }
    if (!member) return { closed: 'member' };
    const config = await getMusicConfig(guildId);
    if (!webPlayerOn(config)) return { closed: 'off', guild, member, config };
    const player = client.player || global.player;
    if (!player) return { closed: 'starting', guild, member, config };
    return { guild, member, config, player, client, queue: player.nodes.get(guildId) ?? null };
}

/** The voice channel the music is in, and whether this member may know what plays there. */
function room({ guild, member, queue }) {
    const channel = guild.members.me?.voice?.channel ?? queue?.channel ?? null;
    return { channel, seen: !channel || mayView(channel, member) };
}

async function stateOf(open, { songs = SONGS } = {}) {
    if (open.closed) return { closed: open.closed };
    const { guild, member, queue } = open;
    const { channel, seen } = room(open);
    const [add, control, vote, votes] = await Promise.all([...['add', 'control', 'vote'].map((kind) => musicRefusal({ guild, member }, kind)), isVoteSkipEnabled(guild.id)]);
    const inVoice = !!member.voice?.channel;
    const why = (text) => (!text ? null : inVoice || isPinned(guild.id) ? plainText(text, guild, member) : 'Join a voice channel in Discord first. This page notices it by itself.');
    const you = { inVoice, add: why(add), control: why(control), skip: !control ? 'now' : votes && !vote ? 'vote' : null };
    const base = { server: guild.name, channel: channel && seen && !isHiddenChannel(channel) ? channel.name : null, you };
    if (!seen) return { ...base, hidden: true, now: null, queue: [], total: 0, history: [] };

    const session = queue?.currentTrack ? null : await spotifySession(guild.id);
    const running = currentVote(guild.id);
    const waiting = queue?.tracks?.toArray?.() ?? [];
    return {
        ...base, now: session?.now ?? nowPlaying(queue),
        volume: queue?.currentTrack ? Math.round(queue.node.volume) : null, loop: LOOPS[queue?.repeatMode ?? 0] ?? 'off',
        queue: waiting.slice(0, songs).map((t) => songView(t, queue)), total: waiting.length,
        history: (queue?.history?.tracks?.toArray?.() ?? []).filter((t) => !t.metadata?.isDJCommentary).slice(0, 30).map((t) => songView(t, queue)),
        vote: running ? { votes: running.voters.size, needed: running.needed, voted: running.voters.has(member.id), endsAt: running.endsAt } : null,
    };
}

/** What a member sees. @returns {Promise<object>} { closed: 'gone' | 'member' | 'off' | 'starting' } or the state */
export async function musicState(args, client) {
    noteWatching(args.guildId);
    return stateOf(await enter(args, client), { songs: Math.max(1, Number(args.songs) || SONGS) });
}

class Refused extends Error {}
const refuse = (text) => { throw new Refused(text); };

/** Where notices about the songs go: where they went so far, else to the player panel. Null: nowhere. */
async function noticesTo(guildId, queue) {
    if (queue?.metadata?.channelId) return queue.metadata.channelId;
    const { getPanel } = await import('./music-panel.js');
    return (await getPanel(guildId).catch(() => null))?.channel_id ?? null;
}

const need = (kind, fn) => ({ kind, fn });
const playing = (o) => (o.queue?.currentTrack ? o.queue : refuse('Nothing is playing right now.'));
const inQueue = (o, id) => playing(o).tracks.toArray().find((t) => t.id === String(id)) ?? refuse('That song is not in the queue any more.');
/** With a /spotify play session the buttons are its buttons, as on the panel. */
const direct = async (o) => (o.queue?.currentTrack ? null : spotifySession(o.guild.id));

const ACTIONS = {
    pause: need('control', async (o, { paused }) => {
        const session = await direct(o);
        if (session) { if (session.now.paused !== !!paused) await session.mod.spotifyDirectToggle(o.guild.id); return; }
        playing(o).node.setPaused(!!paused);
    }),
    // The song the member saw: two people pressing at once skip one song. Without the right to skip it is a vote.
    skip: need('vote', async (o, { id }) => {
        const session = await direct(o);
        const may = await musicRefusal(o, 'control');
        if (session) { if (may) refuse(may); await session.mod.spotifyDirectSkip(o.guild.id); return undefined; }
        const queue = playing(o);
        if (id && queue.currentTrack.id !== String(id)) return undefined;
        if (!may) { skipNow(queue, o.client.djManager || global.djManager); return undefined; }
        if (!(await isVoteSkipEnabled(o.guild.id))) refuse(may);
        const to = o.guild.channels.cache.get(await noticesTo(o.guild.id, queue));
        const vote = await voteToSkip({ queue, member: o.member, post: to?.isTextBased?.() ? (message) => to.send(message) : null });
        return vote.passed ? undefined : vote.already ? `You have voted already (${vote.votes}/${vote.needed}).` : `Your vote counts (${vote.votes}/${vote.needed}).`;
    }),
    stop: need('control', async (o) => {
        const session = await direct(o);
        if (session) { await session.mod.spotifyDirectStop(o.guild.id); return undefined; }
        const tool = await stopMusic(o.queue ?? refuse('Nothing is playing right now.'), o.guild.id);
        return tool ? `The music stopped. The bot stays in the voice channel (${tool}).` : undefined;
    }),
    volume: need('control', (o, { level }) => {
        const wanted = Math.round(Number(level));
        if (!(wanted >= 0 && wanted <= 100)) refuse('The volume goes from 0 to 100.');
        playing(o).node.setVolume(wanted);
    }),
    loop: need('control', (o, { mode }) => {
        const n = LOOPS.indexOf(String(mode));
        if (n < 0) refuse('Choose what to repeat.');
        playing(o).setRepeatMode(n);
    }),
    shuffle: need('control', (o) => { playing(o).tracks.shuffle(); }),
    clear: need('control', (o) => { playing(o).tracks.clear(); }),
    move: need('control', (o, { id, to }) => {
        const track = inQueue(o, id);
        const place = Math.min(o.queue.tracks.size - 1, Math.max(0, Math.round(Number(to)) || 0));
        if (o.queue.tracks.toArray()[place] !== track) o.queue.node.move(track, place);
    }),
    remove: need('control', (o, { id }) => { o.queue.node.remove(inQueue(o, id)); }),
    add: need('add', async (o, { query }) => {
        const text = String(query ?? '').trim().slice(0, 1000);
        if (!text) refuse('Type the name of a song, or paste a link.');
        const { addSongs } = await import('../handlers/music/player.js');
        const added = await addSongs({ client: o.client, guild: o.guild, member: o.member, textChannelId: await noticesTo(o.guild.id, o.queue), query: text });
        if (!added.tracks.length) refuse(added.message);
        return added.message;
    }),
    playlist: need('add', async (o, { id }) => {
        const list = await getPlaylist(o.guild.id, o.member.id, Number(id));
        if (!list.songs.length) refuse(`${list.name} is empty.`);
        const { playSaved } = await import('../handlers/music/playlist.js');
        return (await playSaved({ client: o.client, guild: o.guild, member: o.member, textChannelId: await noticesTo(o.guild.id, o.queue), list })).message;
    }),
};

/**
 * A member presses a button on the page.
 * @returns {Promise<{ closed } | { refused: string, state } | { message: string|null, state }>}
 */
export async function musicDo(args, client) {
    noteWatching(args.guildId);
    const open = await enter(args, client);
    if (open.closed) return { closed: open.closed };
    const action = Object.hasOwn(ACTIONS, args.action) ? ACTIONS[args.action] : null;
    if (!action) return { refused: 'That is not something this page can do.', state: await stateOf(open, args) };
    const after = async (extra) => {
        musicChanged(open.guild.id);
        return { ...extra, state: await stateOf(await enter(args, client), args) };
    };
    try {
        const no = await musicRefusal(open, action.kind);
        if (no) refuse(no);
        // Who did it, for the play log: skips and stops are listed with a name there.
        const who = { userId: open.member.id, name: open.member.user?.globalName || open.member.user?.username || null };
        const said = await actorContext.run(who, () => action.fn(open, args));
        // The panel in Discord redraws by the player's events; loop, shuffle and clear have none.
        (client.musicPanelManager || global.musicPanelManager)?.get(open.guild.id)?.updatePanel(open.player.nodes.get(open.guild.id));
        return await after({ message: said ? plainText(said, open.guild, open.member) : null });
    } catch (err) {
        if (!(err instanceof Refused) && !(err instanceof PlaylistError)) {
            logger.error(`[WebPlayer] ${args.action} failed in ${open.guild.id}: ${err.message}`);
            return after({ refused: 'That did not work. Try again in a moment.' });
        }
        return after({ refused: plainText(err.message, open.guild, open.member) });
    }
}

const found = (tracks) => tracks.map((t) => ({ title: plainTitle(t), author: t.author || '', url: link(t.url), thumbnail: link(t.thumbnail), seconds: Math.round((t.durationMS || 0) / 1000) })).filter((t) => t.url);

/**
 * Look for a song, for the page's result list and for adding a link to a playlist. A name: Spotify's results, or YouTube's
 * with from: 'youtube' (and when Spotify has none). A link: what is behind it, a whole playlist too.
 */
export async function musicSearch(args, client) {
    const open = await enter(args, client);
    if (open.closed) return { closed: open.closed };
    const query = typedSong(args.query).slice(0, 1000);
    if (!query) return { songs: [] };
    const look = (text) => open.player.search(text, { requestedBy: open.member.user }).then((r) => r?.tracks ?? []).catch(() => []);
    if (/^https?:\/\//i.test(query)) return { songs: found(await look(query)), from: 'link' };
    // "spsearch:" asks the Spotify source by name; without it the YouTube source, which takes any text, would answer first.
    const spotify = [...(open.player.extractors?.store?.values() ?? [])].some((e) => e.protocols?.includes('spsearch'));
    if (spotify && args.from !== 'youtube') {
        const songs = found(await look(`spsearch:${query}`)).slice(0, 8);
        if (songs.length) return { songs, from: 'spotify' };
    }
    const { youtubeSearch } = await import('./ytdlp-extractor.js');
    return { songs: await youtubeSearch(query), from: 'youtube' };
}

/** The words of the song that plays, for somebody who may see it: lines with their times, or text that stands still. */
export async function musicLyrics(args, client, { find = lyricsFor } = {}) {
    const open = await enter(args, client);
    if (open.closed) return { closed: open.closed };
    if (!room(open).seen) return { id: null, note: 'No song is playing right now.' };
    const track = open.queue?.currentTrack, now = track ? nowPlaying(open.queue) : (await spotifySession(open.guild.id))?.now;
    if (!now || now.talk) return { id: null, note: 'No song is playing right now.' };
    try {
        // A /spotify play session names title and artist itself, as a Spotify track does.
        const words = await find(songOf(track ?? { title: now.title, author: now.author, url: 'https://open.spotify.com/', durationMS: now.seconds * 1000 }));
        if (!words) return { id: now.id, note: 'Nobody has the lyrics of this song.' };
        if (words.instrumental || !words.plain) return { id: now.id, note: 'This song has no words.' };
        const lines = parseSynced(words.synced);
        return { id: now.id, source: words.source, lines: lines.length ? lines : null, text: words.plain };
    } catch (err) {
        if (!(err instanceof LyricsBusy)) logger.error(`[WebPlayer] lyrics failed in ${open.guild.id}: ${err.message}`);
        return { id: now.id, note: 'The lyrics service does not answer right now. Try again in a minute.', busy: true };
    }
}

const METHODS = { state: musicState, do: musicDo, search: musicSearch, lyrics: musicLyrics };

/** For the bot bridge: answer when the bot of that server has its session in this process. */
export async function answerMusic(botManager, method, args = {}) {
    if (!/^\d{17,20}$/.test(String(args.guildId || ''))) return { ok: false, error: 'bad guild id' };
    const client = botManager.getLocalClientForGuild?.(args.guildId);
    if (!client) return { ok: false, error: 'no bot in this process serves that server' };
    return { ok: true, result: await METHODS[method](args, client) };
}

/** From any process. Throws when the bot's process does not answer (it is restarting). */
export async function askMusic(method, args, { botManager = globalThis.botManager } = {}) {
    const here = botManager?.getLocalClientForGuild?.(args.guildId);
    const r = here ? await answerMusic(botManager, method, args) : await askOwner(botManager, args.guildId, `music.${method}`, args);
    if (!r || r.ok === false) throw new Error(r?.error || 'the bot did not answer');
    return r.result;
}
