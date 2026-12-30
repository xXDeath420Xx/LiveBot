import { EmbedBuilder, escapeMarkdown } from 'discord.js';
import { QueueRepeatMode } from 'discord-player';
import { checkMusicPermissions, useMainPlayer, getPlayOptions, typedSong } from '../../utils/music_helpers.js';
import { voiceToolHolding, scheduleLeave, cancelLeave, QUEUE_END_GRACE_MS } from '../../core/music-leave-policy.js';
import { isPinnedError, pinnedElsewhere } from '../../core/voice-pin.js';
import db from '../../utils/db.js';
import {
  getSessionForUser, acquire, release, streamTrack, uriFromUrl, heldByStream, TAKEN_BY_STREAM,
} from '../../core/spotify-connect-manager.js';
import logger from '../../utils/logger.js';
import { guildChannel } from '../../utils/guild-channel.js';
import { notePlayback } from '../../core/music-play-log.js';
import { filterDuplicates } from '../../core/same-song.js';
import { searchSpotifyTrack } from '../../core/spotify-resolver.js';
import { takeExtractionFailure, prefetchStream } from '../../core/ytdlp-extractor.js';

/**
 * discord-player onBeforeCreateStream hook: a Spotify TRACK somebody with their own Spotify account linked asked for
 * plays from that account through go-librespot (real Spotify audio). Returns a stream to use it, or null to fall through
 * to the normal YouTube/SoundCloud extraction — so everything else still plays: other sources, the songs of everybody
 * without a linked account, and those whose account is busy. Nobody plays from somebody else's account.
 */
/**
 * The audio path must NEVER block on Spotify.
 *
 * getSessionForUser() can spawn a per-user go-librespot process, and its readiness loop is
 * `24 × (sleep 500ms + isAlive())` where isAlive has its own 10s timeout — up to ~4 MINUTES of
 * blocking. Because discord-player awaits this hook before it can build a stream, a slow or dead
 * go-librespot meant the track sat queued, the bot sat in the voice channel, and NOTHING ever
 * played, with no error emitted anywhere. Since a plain `/music play` search is rewritten to a
 * Spotify track upstream, that stalled every search.
 *
 * So: race the whole hook. If Spotify cannot hand us a stream promptly, return null and let
 * discord-player bridge to YouTube/SoundCloud exactly as it does for non-Spotify tracks.
 */
// Must comfortably exceed streamTrack's own stream-start check (5s) so that check can finish and
// fall back on its own; this is the outer backstop for the paths it cannot cover (above all
// spawnUserSession, whose readiness loop can block for minutes for a non-owner user).
const SPOTIFY_HOOK_TIMEOUT_MS = Number(process.env.SPOTIFY_HOOK_TIMEOUT_MS) || 15000;

async function spotifyConnectStream(track, _queryType, queue) {
  let timer;
  try {
    return await Promise.race([
      spotifyConnectStreamInner(track, _queryType, queue),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          logger.warn(`[SpotifyConnect] no stream from go-librespot within ${SPOTIFY_HOOK_TIMEOUT_MS}ms for `
            + `"${track.title}" — bridging to YouTube/SoundCloud instead`);
          resolve(null);
        }, SPOTIFY_HOOK_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// One "Spotify is busy" notice per guild per 30 min — the hook runs for EVERY track, and a
// notice per song would bury the channel.
const BUSY_NOTICE_COOLDOWN_MS = 30 * 60 * 1000;
const lastBusyNotice = new Map(); // guildId -> timestamp

async function noticeSpotifyBusy(queue, session) {
  const now = Date.now();
  if (now - (lastBusyNotice.get(queue.guild.id) || 0) < BUSY_NOTICE_COOLDOWN_MS) return;
  lastBusyNotice.set(queue.guild.id, now);
  try {
    const ch = queue.guild.channels.cache.get(queue.metadata?.channelId);
    if (!ch?.isTextBased?.()) return;
    const content = heldByStream(session)
      ? 'Your Spotify account is playing on your stream right now, so this is playing from **YouTube** instead.'
      : '🎧 Your linked Spotify account is streaming in another server right now, so this is playing from **YouTube** instead. Stop it there (`/spotify stop` or `/music stop`) to get Spotify audio here.';
    await ch.send({ content, allowedMentions: { parse: [] } });
  } catch (e) {
    logger.debug(`[SpotifyConnect] busy notice failed in ${queue.guild.id}: ${e.message}`);
  }
}

/**
 * The stopHolder this queue hands to acquire(): it runs when a stream takes its streamer's own account (2026-12-02).
 * It tells THIS queue's channel and ends THIS queue (core/spotify-connect-manager.js calls the bumped holder's own
 * stop, H-760). The session already belongs to the stream, so nothing here touches it: the queueDelete tidy-up's
 * releaseGuild() only frees a session this guild still holds.
 */
export function spotifyBumpedStop(queue) {
  return async () => {
    try {
      const ch = await guildChannel(queue.guild, queue.metadata?.channelId);
      ch?.send?.(TAKEN_BY_STREAM).catch(() => {});
    } catch {}
    try { queue.delete(); } catch {}
  };
}

async function spotifyConnectStreamInner(track, _queryType, queue) {
  try {
    const uri = track.metadata?.spotifyUri || uriFromUrl(track.url);
    if (!uri || !uri.startsWith('spotify:track:')) return null; // only single tracks
    const session = await getSessionForUser(track.requestedBy?.id);   // the account of whoever asked for the song, or none
    if (!session) return null;
    if (!acquire(session, queue.guild.id, { stopHolder: spotifyBumpedStop(queue) })) {
      logger.info(`[SpotifyConnect] account busy in ${session.busyGuildId} — "${track.title}" bridges to YouTube in ${queue.guild.id}`);
      noticeSpotifyBusy(queue, session).catch(() => {});
      return null;
    }
    logger.info(`[SpotifyConnect] /music routing "${track.title}" through go-librespot (${uri})`);
    const stream = await streamTrack(session, uri);
    if (!stream) {
      // go-librespot accepted the request but never produced audio. Hand the session back, then
      // return null so discord-player bridges this track to YouTube/SoundCloud — otherwise the
      // queue would sit on a silent stream forever.
      try { release(session, queue.guild.id); } catch { /* best effort */ }
      logger.warn(`[SpotifyConnect] falling back to the YouTube/SoundCloud bridge for "${track.title}"`);
      return null;
    }
    notePlayback(track, { path: 'spotify', account: session.id === 'owner' ? 'owner' : 'linked' }); // play log
    return stream;
  } catch (e) {
    logger.error(`[SpotifyConnect] onBeforeCreateStream failed: ${e.message}`);
    return null; // fall back to YouTube bridge
  }
}

/**
 * Get all tracks currently in queue (including the playing track)
 */
function getQueuedTracks(queue) {
    const tracks = [];

    // Add currently playing track
    if (queue?.currentTrack) {
        tracks.push(queue.currentTrack);
    }

    // Add all queued tracks
    if (queue?.tracks?.data) {
        tracks.push(...queue.tracks.data);
    } else if (queue?.tracks) {
        // Handle if tracks is iterable
        for (const track of queue.tracks) {
            tracks.push(track);
        }
    }

    return tracks;
}

// ============================================================================
// SOURCE DETECTION
// ============================================================================

/**
 * Detect the source platform from a URL or query
 * @param {string} query - The user's input
 * @returns {{ platform: string, type: string, displayName: string }}
 */
function detectQuerySource(query) {
    // Spotify patterns
    const spotifyMatch = query.match(/spotify\.com\/(track|playlist|album|artist)\/([a-zA-Z0-9]+)/);
    if (spotifyMatch) {
        const typeNames = { track: 'track', playlist: 'playlist', album: 'album', artist: 'artist' };
        return { platform: 'spotify', type: spotifyMatch[1], displayName: `Spotify ${typeNames[spotifyMatch[1]]}` };
    }

    // YouTube patterns
    if (query.includes('youtube.com') || query.includes('youtu.be')) {
        if (query.includes('/playlist') || query.match(/[?&]list=PL/)) {
            return { platform: 'youtube', type: 'playlist', displayName: 'YouTube playlist' };
        }
        if (query.match(/[?&]list=RD/)) {
            return { platform: 'youtube', type: 'mix', displayName: 'YouTube Mix' };
        }
        if (query.includes('/shorts/')) {
            return { platform: 'youtube', type: 'video', displayName: 'YouTube' };
        }
        return { platform: 'youtube', type: 'video', displayName: 'YouTube' };
    }

    // SoundCloud patterns
    if (query.includes('soundcloud.com')) {
        if (query.includes('/sets/')) {
            return { platform: 'soundcloud', type: 'playlist', displayName: 'SoundCloud playlist' };
        }
        return { platform: 'soundcloud', type: 'track', displayName: 'SoundCloud' };
    }

    // Not a URL - it's a search query
    return { platform: 'search', type: 'query', displayName: 'search' };
}

/**
 * Join the member's voice channel now, while the song is still being looked up. A bot that is in a voice channel already
 * stays where it is, and so does a pinned one (/voice join): player.play() says that.
 * @returns {Promise<{ joined?: true, error?: Error }>} error: it tried and could not
 */
async function joinWhileLooking(player, guild, voiceChannel, nodeOptions) {
    let queue;
    try {
        if (guild.members.me?.voice?.channelId || player.nodes.get(guild.id)?.channel || pinnedElsewhere(guild.id, voiceChannel.id)) return {};
        queue = player.nodes.create(guild, await nodeOptions());
        // Its turn in the queue's task line, like every player.play(): two people asking at once is one connection.
        await queue.tasksQueue.acquire().getTask();
    } catch (e) {
        logger.debug(`[Music] No early join in guild ${guild.id}: ${e.message}`);
        return {};
    }
    try {
        if (queue.channel) return {};
        await queue.connect(voiceChannel);
        return { joined: true };
    } catch (error) {
        return { error };
    } finally { queue.tasksQueue.release(); }
}

/** The first answer to a song request, before anything is looked up. */
export function lookingUp(query) {
    const text = String(query ?? '').trim();
    return `Looking up ${/^https?:\/\//i.test(text) ? 'your link' : `**${escapeMarkdown(text.slice(0, 100))}**`}...`;
}

/**
 * Look up what a person typed (a name, or a link to a song or a whole playlist) and add it to the queue: /music play, the
 * panel's form and the song request channel. The caller has checked that they may, and that they are in a voice channel.
 * `metadata` is for a queue this starts (the panel's AI DJ settings).
 * @returns {Promise<{ tracks: Track[], playlist: boolean, message: string }>} no tracks: nothing was added, message says why
 */
export async function addSongs({ client, guild, member, textChannelId, query, metadata = {} }) {
    const player = useMainPlayer(client);
    const voiceChannel = member.voice.channel;
    if (voiceChannel.joinable === false && !guild.members.me?.voice?.channelId) {
        return { tracks: [], playlist: false, message: `I can't join <#${voiceChannel.id}>: it is full, or I am missing the View Channel or Connect permission there.` };
    }
    const nodeOptions = async (source) => ({
        metadata: { channelId: textChannelId, djMode: false, voiceChannelId: voiceChannel.id, playedTracks: [], ...(source ? { source } : {}), ...metadata },
        selfDeaf: true,
        // Spotify tracks play from the linked account of whoever asked (real Spotify audio); the
        // hook returns null for everything else → normal YouTube/SoundCloud bridge.
        onBeforeCreateStream: spotifyConnectStream,
        ...(await getPlayOptions(player, guild.id)),
    });
    const wasLeaving = cancelLeave(guild.id);   // the last song has just ended: stay while the next one is looked up
    const joining = joinWhileLooking(player, guild, voiceChannel, nodeOptions);
    const added = await lookUpAndAdd({ player, guild, member, textChannelId, query, nodeOptions, joining });
    // In the channel for a song that is not there: leave, unless something plays or needs the channel by then.
    if (!added.tracks.length) joining.then(({ joined }) => {
        const queue = joined || wasLeaving ? player.nodes.get(guild.id) : null;
        if (queue) scheduleLeave(queue, QUEUE_END_GRACE_MS, { reason: 'the song was not found', player });
    });
    return added;
}

async function lookUpAndAdd({ player, guild, member, textChannelId, query, nodeOptions, joining }) {
    const user = member.user;
    const voiceChannel = member.voice.channel;
    const none = (message) => ({ tracks: [], playlist: false, message });
    query = typedSong(query);

    // Convert YouTube Shorts URLs to regular watch URLs
    const shortsMatch = query.match(/youtube\.com\/shorts\/([a-zA-Z0-9_-]+)/);
    if (shortsMatch) {
        query = `https://www.youtube.com/watch?v=${shortsMatch[1]}`;
    }

    // Strip tracking params
    if (query.includes('youtube.com') || query.includes('youtu.be')) {
        try {
            const url = new URL(query);
            url.searchParams.delete('si');
            query = url.toString();
        } catch {}
    }
    // What the share button adds to a Spotify link (`si`, `flow_ctx`) keeps discord-player from recognising it.
    if (/^https?:\/\/open\.spotify\.com\//i.test(query)) query = query.split(/[?#]/)[0];

    // Detect source for better feedback
    let source = detectQuerySource(query);

    // Spotify is the default source for a free-text search. Resolving the query to a real
    // Spotify track up front means `onBeforeCreateStream` can stream it through go-librespot
    // (actual Spotify audio) for somebody who linked their account. For everybody else, and while that
    // account is busy, discord-player bridges the track out to yt-dlp, and then to SoundCloud — so this
    // only ever adds a source, never removes one. An explicit URL is always honoured as typed.
    if (source.platform === 'search' && !/^https?:\/\//i.test(query)) {
        const hit = await searchSpotifyTrack(query);
        if (hit?.url) {
            logger.info(`[Music] search "${query}" resolved to Spotify: ${hit.artist} - ${hit.title}`);
            query = hit.url;
            source = detectQuerySource(query);
        }
    }

    // It plays right away: look up its sound now, while the search below finds the title.
    if (source.type === 'video' && !player?.nodes?.get(guild.id)?.currentTrack) prefetchStream({ url: query }).catch(() => {});

    // YouTube Mix/Radio URLs are personalized - inform user we'll play the single video
    const isMixUrl = source.type === 'mix';
    const asked = query.length > 200 ? `${query.slice(0, 200)}…` : query;   // a whole message may have been typed

    try {
        const searchResult = await player.search(query, { requestedBy: user });

        // Spotify: resolve via OUR Spotify Web API so the FULL list comes back complete
        // and explicit-aware. The bundled SpotifyExtractor caps playlists at 100, strips
        // the `explicit` flag (→ radio edits), and can return nothing if its token flow
        // hiccups. So:
        //   • if it returned tracks → enrich (recover 101..N, tag explicit) in place;
        //   • if it returned NOTHING → build the whole list directly from our API.
        // Audio is then bridged (YouTube → SoundCloud fallback), independent of Spotify.
        if (source.platform === 'spotify') {
            try {
                const { enrichSpotifySearchResult, buildSpotifyEntity } = await import('../../core/spotify-resolver.js');
                if (searchResult.hasTracks()) {
                    const r = await enrichSpotifySearchResult(player, searchResult, query, user);
                    if (r.ok) console.log(`[Spotify] full list: ${r.total} tracks (+${r.added} recovered, ${r.explicit} explicit)`);
                } else {
                    const built = await buildSpotifyEntity(player, query, user);
                    if (built) {
                        searchResult.setTracks(built.tracks);
                        if (built.playlist) searchResult.setPlaylist(built.playlist);
                        console.log(`[Spotify] built ${built.tracks.length} tracks directly from Spotify API (extractor returned none)`);
                    }
                }
            } catch (e) {
                console.warn(`[Spotify] resolve failed, falling back to extractor result: ${e.message}`);
            }
        }

        if (!searchResult.hasTracks()) {
            if (source.platform === 'spotify') {
                return none(`Could not fetch the ${source.displayName}. Make sure the link is public and that the Spotify API keys are valid, then try again.`);
            }
            // An empty result is not the same thing as "nothing matched". A YouTube block, an expired
            // cookie jar and a genuinely empty search all reach here identically, and reporting all
            // three as "no results" hides the real cause — so say it when the extractor knows it.
            const why = takeExtractionFailure(query);
            return none(why ? `Couldn't play that — ${why}` : `No results found for: ${asked}`);
        }

        // Convert YouTube Shorts URLs to regular watch URLs
        let validTracks = searchResult.tracks.map(t => {
            if (t.url?.includes('youtube.com/shorts/')) {
                const match = t.url.match(/youtube\.com\/shorts\/([a-zA-Z0-9_-]+)/);
                if (match) t.url = `https://www.youtube.com/watch?v=${match[1]}`;
            }
            return t;
        });
        // player.play() only queues tracks[0] of a non-playlist result. Trim to match, so the
        // reply doesn't claim N tracks and dedup can't silently swap in search result #2.
        if (!searchResult.playlist) validTracks = validTracks.slice(0, 1);

        if (validTracks.length === 0) {
            return none(searchResult.playlist
                ? 'All tracks in the playlist were YouTube Shorts, which are not supported.'
                : 'The requested track is a YouTube Short, which is not supported.');
        }

        // ====================================================================
        // DEDUPLICATION: Filter out tracks already in queue
        // ====================================================================
        const existingQueue = player.nodes.get(guild.id);
        const queuedTracks = getQueuedTracks(existingQueue);

        const { accepted: uniqueTracks, rejected: duplicates } = filterDuplicates(validTracks, queuedTracks);
        const playing = duplicates[0]?.of && duplicates[0].of === existingQueue?.currentTrack;

        // If all tracks were duplicates, inform the user
        if (uniqueTracks.length === 0) {
            return none(searchResult.playlist || validTracks.length > 1
                ? `All ${validTracks.length} tracks from this playlist are already in the queue or are duplicates.`
                : `**${validTracks[0].title}** by ${validTracks[0].author || 'Unknown'} is ${playing ? 'playing right now. To hear it again, use Repeat' : 'already in the queue'}.`);
        }

        // Update the search result's tracks with only unique ones
        // We need to modify the searchResult to only contain unique tracks
        searchResult.tracks.length = 0;
        searchResult.tracks.push(...uniqueTracks);

        // If it's a playlist, update the playlist's track list too
        if (searchResult.playlist) {
            searchResult.playlist.tracks.length = 0;
            searchResult.playlist.tracks.push(...uniqueTracks);
        }

        // nodes.create() returns an EXISTING queue (voice camp, voice tools) as-is and ignores
        // the nodeOptions below — so the Spotify hook and the reply channel never applied.
        if (existingQueue) {
            existingQueue.onBeforeCreateStream = spotifyConnectStream;
            existingQueue.setMetadata({
                ...(existingQueue.metadata || {}),
                channelId: textChannelId,
                voiceChannelId: voiceChannel.id,
                playedTracks: existingQueue.metadata?.playedTracks || [],
                source
            });
        }

        const { error } = await joining;
        if (error) throw error;   // a second try would only wait as long again
        const { track, queue } = await player.play(voiceChannel, searchResult, { nodeOptions: await nodeOptions(source) });

        // Build informative response message with duplicate info
        let replyMessage;
        const skippedCount = duplicates.length;
        const skippedInfo = skippedCount > 0 ? `\n*(Skipped ${skippedCount} duplicate${skippedCount > 1 ? 's' : ''})*` : '';
        const isList = !!(track.playlist || uniqueTracks.length > 1);
        // A link behind other songs: its sound is looked up now and kept for its turn, which also says how long it is.
        if (!isList && queue && track !== queue.currentTrack && !(track.durationMS > 0)) prefetchStream(track).catch(() => {});

        if (isList) {
            const trackCount = uniqueTracks.length;
            const playlistTitle = track.playlist?.title || 'playlist';
            if (isMixUrl) {
                replyMessage = `Added **${trackCount}** tracks from YouTube Mix **${playlistTitle}** to the queue.${skippedInfo}`;
            } else if (source.platform === 'spotify') {
                replyMessage = `Added **${trackCount}** tracks from Spotify ${source.type} **${playlistTitle}** to the queue.${skippedInfo}`;
            } else if (source.platform === 'youtube') {
                replyMessage = `Added **${trackCount}** tracks from YouTube playlist **${playlistTitle}** to the queue.${skippedInfo}`;
            } else if (source.platform === 'soundcloud') {
                replyMessage = `Added **${trackCount}** tracks from SoundCloud set **${playlistTitle}** to the queue.${skippedInfo}`;
            } else {
                replyMessage = `Added **${trackCount}** tracks from **${playlistTitle}** to the queue.${skippedInfo}`;
            }
        } else {
            // Single track
            const sourceInfo = source.platform !== 'search' ? ` (from ${source.displayName})` : '';
            replyMessage = `Added **${track.title}** by ${track.author || 'Unknown'}${sourceInfo} to the queue.`;
            // SoundCloud only serves some tracks with DRM or as a 30-second preview; those play from YouTube (H-666).
            if (track.raw?.scBridge) {
                replyMessage += `\n*SoundCloud only offers ${track.raw.scBridge === 'drm' ? 'a DRM-protected version' : 'a 30-second preview'} of this track, so the same song plays from YouTube.*`;
            }
            if (isMixUrl) {
                replyMessage += `\n*(Could not load full YouTube Mix — playing the single video instead. Mix playlists are personalized and may require authentication.)*`;
            }
        }

        return { tracks: [...uniqueTracks], playlist: isList, message: replyMessage };
    } catch (e) {
        if (isPinnedError(e)) return none(e.message);   // the pin changed while searching: that message is the whole reply
        if (e.message.includes("No results found")) {
            const why = takeExtractionFailure(query);
            return none(why ? `Couldn't play that — ${why}` : `No results found for: ${asked}`);
        }
        console.error("[Play Command Error]", e.message);
        return none(`An error occurred: ${e.message}`);
    }
}

/**
 * Handles playing a song or playlist
 */
export async function handlePlay(interaction) {
    const permissionCheck = await checkMusicPermissions(interaction);
    if (!permissionCheck.permitted) {
        return interaction.reply({ content: permissionCheck.message, ephemeral: true });
    }

    if (!interaction.member.voice.channel) {
        return interaction.reply({ content: "You must be in a voice channel to play music!", ephemeral: true });
    }

    // Finding a song takes seconds: say at once that it is being looked up, and put the result in that same message.
    const query = interaction.options.getString("query");
    const started = interaction.createdTimestamp ?? Date.now();
    await interaction.reply({ content: lookingUp(query), allowedMentions: { parse: [] } });
    const answered = Date.now() - started;
    const { message } = await addSongs({
        client: interaction.client, guild: interaction.guild, member: interaction.member, textChannelId: interaction.channel.id, query,
    });
    logger.info(`[Music] /music play answered after ${answered} ms, done after ${Date.now() - started} ms`);
    return interaction.editReply({ content: message, allowedMentions: { parse: [] } });
}

/**
 * Handles pausing the music
 */
export async function handlePause(interaction) {
    const permissionCheck = await checkMusicPermissions(interaction);
    if (!permissionCheck.permitted) {
        return interaction.reply({ content: permissionCheck.message, ephemeral: true });
    }

    const queue = interaction.client.player.nodes.get(interaction.guildId);
    if (!queue || !queue.isPlaying()) {
        return interaction.reply({ content: "There is nothing playing right now!", ephemeral: true });
    }

    if (queue.node.isPaused()) {
        return interaction.reply({ content: "The music is already paused!", ephemeral: true });
    }

    try {
        queue.node.setPaused(true);
        await interaction.reply({ content: "Paused the music." });
    } catch (e) {
        await interaction.reply({ content: `Error: ${e.message}` });
    }
}

/**
 * Handles resuming the music
 */
export async function handleResume(interaction) {
    const permissionCheck = await checkMusicPermissions(interaction);
    if (!permissionCheck.permitted) {
        return interaction.reply({ content: permissionCheck.message, ephemeral: true });
    }

    const queue = interaction.client.player.nodes.get(interaction.guildId);
    if (!queue || !queue.isPlaying()) {
        return interaction.reply({ content: "There is nothing playing right now!", ephemeral: true });
    }

    if (!queue.node.isPaused()) {
        return interaction.reply({ content: "The music is not paused!", ephemeral: true });
    }

    try {
        queue.node.setPaused(false);
        await interaction.reply({ content: "Resumed the music." });
    } catch (e) {
        await interaction.reply({ content: `Error: ${e.message}` });
    }
}

/**
 * Handles skipping the current song
 */
export async function handleSkip(interaction) {
    const permissionCheck = await checkMusicPermissions(interaction);
    if (!permissionCheck.permitted) {
        return interaction.reply({ content: permissionCheck.message, ephemeral: true });
    }

    const queue = interaction.client.player.nodes.get(interaction.guildId);
    if (!queue || !queue.isPlaying()) {
        return interaction.reply({ content: "There is nothing playing to skip!", ephemeral: true });
    }

    const skippedTrack = queue.currentTrack;
    const isLastTrack = queue.tracks.size === 0;

    await interaction.deferReply();

    // Always skip immediately — don't let DJ banter block the skip
    const success = queue.node.skip();
    if (!success) {
        return interaction.editReply({ content: "Something went wrong while skipping." });
    }

    // If DJ mode, fire off banter generation in background (non-blocking)
    if (queue.metadata?.djMode && (interaction.client.djManager || global.djManager)) {
        if (isLastTrack) {
            setTimeout(() => {
                (interaction.client.djManager || global.djManager).onQueueEnd(queue)
                    .catch(err => console.error('[DJ] onQueueEnd error:', err.message));
            }, 500);
        }
        return interaction.editReply({ content: "Skipped! DJ banter incoming..." });
    }

    return interaction.editReply({ content: "Skipped! Now playing the next song." });
}

/**
 * Handles stopping the music and clearing the queue
 */
export async function handleStop(interaction) {
    const permissionCheck = await checkMusicPermissions(interaction);
    if (!permissionCheck.permitted) {
        return interaction.reply({ content: permissionCheck.message, ephemeral: true });
    }

    // Any queue counts, playing or not: after a queue ends the bot may still be connected, and /music stop
    // is how people get it out of the channel.
    const queue = interaction.client.player.nodes.get(interaction.guildId);
    if (!queue) {
        return interaction.reply({ content: "Nothing is playing and I'm not in a voice channel.", ephemeral: true });
    }

    try {
        const tool = await voiceToolHolding(interaction.guildId);
        if (tool) {
            // A transcription, the chat reader or a recording still needs the connection: end the music
            // only. No DJ refill, no repeat/autoplay restarting it — node.stop() clears tracks and history.
            if (queue.metadata?.djMode) queue.setMetadata({ ...queue.metadata, djMode: false, favoritesSeed: false });
            queue.setRepeatMode(QueueRepeatMode.OFF);
            queue.node.stop();
            return interaction.reply({ content: `Music stopped and the queue cleared. I'm staying in the voice channel because ${describeVoiceTool(tool)}.` });
        }
        queue.delete();
        return interaction.reply({ content: "Stopped and left the voice channel." });
    } catch (e) {
        logger.error(`[Music] /music stop failed in guild ${interaction.guildId}: ${e.message}`);
        return interaction.reply({ content: `Error: ${e.message}` });
    }
}

/** music-leave-policy's reason ("held by recording", "transcription running", …) as a sentence. */
function describeVoiceTool(reason) {
    const text = String(reason || '');
    if (text.startsWith('held by ')) {
        const keys = text.slice(8).split(', ');
        if (keys.includes('recording')) return 'a voice recording is in progress (`/music record action:Stop` ends it)';
        if (keys.includes('pin')) return 'it is pinned to this channel with `/voice join` (`/voice leave` unpins it)';
        return `it is still in use (${keys.join(', ')})`;
    }
    if (text === 'transcription running') return 'live transcription is running in this server';
    if (text === 'chat reader active') return 'the chat reader is active';
    return `it is still in use (${text})`;
}

/**
 * Handles displaying information about the currently playing song
 */
export async function handleNowPlaying(interaction) {
    const permissionCheck = await checkMusicPermissions(interaction);
    if (!permissionCheck.permitted) {
        return interaction.reply({ content: permissionCheck.message, ephemeral: true });
    }

    const queue = interaction.client.player.nodes.get(interaction.guildId);
    if (!queue || !queue.isPlaying()) {
        return interaction.reply({ content: "There is nothing playing right now!", ephemeral: true });
    }

    const track = queue.currentTrack;
    if (!track) {
        return interaction.reply({ content: "There is nothing playing right now!", ephemeral: true });
    }

    const progress = queue.node.createProgressBar();

    let requesterTag = 'Unknown User';
    if (track.requestedBy && track.requestedBy.id !== interaction.client.user.id) {
        requesterTag = track.requestedBy.tag;
    } else if (queue.metadata?.djMode && queue.metadata?.djInitiatorId) {
        try {
            const djUser = await interaction.client.users.fetch(queue.metadata.djInitiatorId);
            requesterTag = djUser.tag;
        } catch (error) {
            // Ignore if user fetch fails
        }
    }

    const embed = new EmbedBuilder()
        .setColor("#57F287")
        .setAuthor({ name: "Now Playing" })
        .setTitle(track.title || "Unknown Title")
        .setURL(track.url || null)
        .setThumbnail(track.thumbnail || null)
        .addFields(
            { name: "Artist", value: track.author || "N/A", inline: true },
            { name: "Duration", value: track.duration || "0:00", inline: true },
            { name: "Requested by", value: requesterTag, inline: true },
            { name: "Progress", value: progress, inline: false }
        );

    await interaction.reply({ embeds: [embed] });
}

export { getQueuedTracks, spotifyConnectStream };
