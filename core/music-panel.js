import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    StringSelectMenuBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle
} from 'discord.js';
import logger from '../utils/logger.js';
import pool from '../utils/db.js';
import { getLeaveOptions } from '../utils/music_helpers.js';
import { voiceToolHolding } from './music-leave-policy.js';
import { pinnedRefusalForMember } from './voice-pin.js';

class MusicPanel {
    constructor(client, guildId) {
        this.client = client;
        this.guildId = guildId;
        this.message = null;
        this.lastUpdate = 0;
        this.updateThrottle = 1000; // Minimum 1 second between updates
    }

    async createPanel(channel) {
        const queue = (this.client.player || global.player).nodes.get(this.guildId);
        const embed = await this.buildEmbed(queue);
        const components = this.buildComponents(queue);
        this.message = await channel.send({ embeds: [embed], components });
        return this.message;
    }

    // This is the single entry point for updating the panel, called by player events.
    async updatePanel(queue) {
        // If message ref is null, try to recover from DB
        if (!this.message) {
            try {
                const [rows] = await pool.execute('SELECT channel_id, message_id FROM music_panels WHERE guild_id = ?', [this.guildId]);
                if (rows.length > 0 && rows[0].message_id) {
                    // Resolve the client that actually serves this guild (custom bots come up after
                    // the main client loads panels, and only they can see their guild's channels).
                    const owner = global.botManager?.getClientForGuild?.(this.guildId);
                    if (owner) this.client = owner;
                    const channel = await this.client.channels.fetch(rows[0].channel_id).catch(() => null);
                    if (channel) {
                        this.message = await channel.messages.fetch(rows[0].message_id).catch(() => null);
                        if (this.message) {
                            logger.info(`[Music Panel] Recovered panel message for guild ${this.guildId}`);
                        }
                    }
                }
            } catch { /* recovery failed */ }
            if (!this.message) return;
        }

        // Throttle updates — but queue a deferred update so we don't drop the last state
        const now = Date.now();
        if (now - this.lastUpdate < this.updateThrottle) {
            // Schedule a deferred update if one isn't already pending
            if (!this._pendingUpdate) {
                this._pendingUpdate = setTimeout(() => {
                    this._pendingUpdate = null;
                    const currentQueue = (this.client.player || global.player)?.nodes?.get(this.guildId);
                    this.updatePanel(currentQueue);
                }, this.updateThrottle);
            }
            return;
        }
        this.lastUpdate = now;

        // If no discord-player track is active, check for a /spotify-direct session so
        // the panel can display AND control it (play/pause · skip · stop) too.
        let spotify = null;
        if (!queue || !queue.currentTrack) {
            try {
                const mod = await import('../commands/music/spotify.js');
                if (mod.hasSpotifyDirect?.(this.guildId)) spotify = await mod.getSpotifyDirectState(this.guildId);
            } catch { /* spotify module unavailable */ }
        }

        try {
            // Fetch the message if the channel is not cached
            if (!this.message.channel) {
                const channel = await this.client.channels.fetch(this.message.channelId);
                this.message = await channel.messages.fetch(this.message.id);
            }

            const embed = await this.buildEmbed(queue, spotify);
            const components = this.buildComponents(queue, spotify);
            await this.message.edit({ embeds: [embed], components });
        } catch (error) {
            if (error.code === 10008) { // Unknown Message
                logger.warn(`[Music Panel] Message ${this.message.id} not found in guild ${this.guildId}, clearing ref`);
                this.message = null;
            } else if (error.code === 'ChannelNotCached') {
                try {
                    const channel = await this.client.channels.fetch(this.message.channelId);
                    this.message = await channel.messages.fetch(this.message.id);
                    const embed = await this.buildEmbed(queue, spotify);
                    const components = this.buildComponents(queue, spotify);
                    await this.message.edit({ embeds: [embed], components });
                } catch (retryError) {
                    logger.error(`[Music Panel] Failed to update panel after fetch retry:`, { error: retryError.message });
                }
            } else {
                logger.error(`[Music Panel] Failed to update panel for guild ${this.guildId}:`, { error: error.message });
            }
        }
    }

    async buildEmbed(queue, spotify = null) {
        const isDJMode = queue && queue.metadata && queue.metadata.djMode;
        const embed = new EmbedBuilder()
            .setColor(isDJMode ? "#9B59B6" : "#2B2D31")
            .setAuthor({ name: isDJMode ? "AI DJ Mode - Live Music Player" : "Live Music Player" });

        if (queue && queue.currentTrack) {
            const track = queue.currentTrack;
            const isDJCommentary = track.metadata && track.metadata.isDJCommentary;
            const isSkipBanter = track.metadata && track.metadata.isSkipBanter;
            const requester = track.requestedBy ? track.requestedBy.tag : 'Unknown User';

            let progressDisplay = '';

            // Special handling for DJ commentary
            if (isDJCommentary) {
                if (isSkipBanter) {
                    embed.setTitle("DJ Skip Commentary");
                    embed.setDescription("The AI DJ is commenting on the track that was just skipped...");
                } else {
                    embed.setTitle("DJ Introduction");
                    embed.setDescription("The AI DJ is introducing the upcoming playlist...");
                }
                embed.setColor("#E74C3C");
                progressDisplay = 'Live DJ Commentary';
            } else {
                embed.setTitle(track.title);
                if (track.url && track.url.startsWith('http')) {
                    embed.setURL(track.url);
                }
            }

            const timestamp = queue.node.getTimestamp();
            if (!isDJCommentary) {
                if (!timestamp || !timestamp.total || !timestamp.current || track.duration === '0:00') {
                    progressDisplay = 'Playing a live stream.';
                } else {
                    // Calculate remaining time in milliseconds
                    const remainingMs = timestamp.total.value - timestamp.current.value;

                    // Validate remaining time is reasonable (not negative, not too large)
                    if (remainingMs > 0 && remainingMs < 24 * 60 * 60 * 1000) { // Less than 24 hours
                        // Calculate the exact UNIX timestamp for when the song will end
                        const songEndTime = Math.floor((Date.now() + remainingMs) / 1000);
                        // Use Discord's relative timestamp feature for a live-updating countdown
                        progressDisplay = `Duration: ${track.duration} | Ends <t:${songEndTime}:R> (<t:${songEndTime}:T>)`;
                    } else {
                        // Fallback if timestamp math doesn't make sense
                        progressDisplay = `Duration: ${track.duration}`;
                    }
                }
            }

            // Validate thumbnail is a proper URL before setting it
            const isValidUrl = (str) => {
                if (!str) return false;
                try {
                    const url = new URL(str);
                    return url.protocol === 'http:' || url.protocol === 'https:';
                } catch {
                    return false;
                }
            };

            const thumbnailUrl = (track.thumbnail && isValidUrl(track.thumbnail)) ? track.thumbnail : null;

            if (!isDJCommentary) {
                if (thumbnailUrl) {
                    embed.setThumbnail(thumbnailUrl);
                }
                embed.setDescription(`**Artist:** ${track.author}\n**Requested by:** ${requester}`);
            }

            embed.addFields({ name: 'Progress', value: progressDisplay, inline: false });

            const nextTrack = queue.tracks.at(0);
            if (nextTrack) {
                embed.addFields({ name: "Up Next", value: `[${nextTrack.title}](${nextTrack.url}) - ${nextTrack.author}` });
            } else {
                embed.addFields({ name: "Up Next", value: "Nothing else in the queue." });
            }

            embed.setFooter({ text: `Queue: ${queue.tracks.size} song(s) | Use the controls below.` });
        } else if (spotify && spotify.track) {
            const t = spotify.track;
            embed.setTitle(t.name || 'Spotify')
                .setDescription(
                    `**Artist:** ${(t.artist_names || []).join(', ') || '—'}\n` +
                    `${spotify.paused ? '⏸️ Paused' : '▶️ Playing'} · **Spotify-direct** (real Spotify audio)`
                )
                .setFooter({ text: 'Controls: play/pause · skip · stop' });
            const cover = t.album_cover_url || t.image_url || t.cover_url;
            if (cover && /^https?:\/\//.test(cover)) embed.setThumbnail(cover);
        } else {
            embed.setTitle("The queue is empty")
                .setDescription("Add a song using the dropdown menu below to get started.")
                .setThumbnail(this.client.user.displayAvatarURL())
                .setFooter({ text: "Use the controls below to manage the music." });
        }

        return embed;
    }

    buildComponents(queue, spotify = null) {
        const spDirect = !!(spotify && spotify.track);
        const queuePlaying = !!(queue && queue.currentTrack);
        const isPlaying = queuePlaying || spDirect;             // play/pause · skip · stop apply to both
        const isPaused = spDirect ? !!spotify.paused : (queuePlaying && queue.node.isPaused());
        const isLooping = queue && queue.repeatMode !== 0;
        const hasQueue = queue && queue.tracks.size > 0;

        const playbackRow = new ActionRowBuilder()
            .addComponents(
                new ButtonBuilder().setCustomId('music-play-pause').setLabel(isPaused ? '▶️' : '⏸️').setStyle(ButtonStyle.Primary).setDisabled(!isPlaying),
                new ButtonBuilder().setCustomId('music-skip').setLabel('⏭️').setStyle(ButtonStyle.Secondary).setDisabled(!isPlaying),
                new ButtonBuilder().setCustomId('music-stop').setLabel('⏹️').setStyle(ButtonStyle.Danger).setDisabled(!isPlaying),
                new ButtonBuilder().setCustomId('music-shuffle').setLabel('🔀').setStyle(ButtonStyle.Secondary).setDisabled(!hasQueue),
                // loop/volume are discord-player queue features — not wired for spotify-direct
                new ButtonBuilder().setCustomId('music-loop').setLabel(isLooping ? '🔁 On' : '🔁').setStyle(isLooping ? ButtonStyle.Success : ButtonStyle.Secondary).setDisabled(!queuePlaying),
            );

        const extrasRow = new ActionRowBuilder()
            .addComponents(
                new ButtonBuilder().setCustomId('music-vol-down').setLabel('🔉').setStyle(ButtonStyle.Secondary).setDisabled(!queuePlaying),
                new ButtonBuilder().setCustomId('music-vol-up').setLabel('🔊').setStyle(ButtonStyle.Secondary).setDisabled(!queuePlaying),
                new ButtonBuilder().setCustomId('music-queue').setLabel('📋 Queue').setStyle(ButtonStyle.Primary).setDisabled(!hasQueue),
                new ButtonBuilder().setCustomId('music-clear').setLabel('🗑️').setStyle(ButtonStyle.Secondary).setDisabled(!hasQueue),
            );

        const songRequestRow = new ActionRowBuilder()
            .addComponents(
                new StringSelectMenuBuilder()
                    .setCustomId('music-add-song')
                    .setPlaceholder('Add a song or start a DJ')
                    .addOptions([
                        { label: 'Add song/playlist by name or URL', description: 'Add a song, YouTube playlist, or Spotify playlist', value: 'add_song_modal' },
                        { label: 'Start an AI DJ session', description: 'AI-generated playlist or play from a playlist link', value: 'start_dj_modal' }
                    ]),
            );

        return [playbackRow, extrasRow, songRequestRow];
    }

    async handleInteraction(interaction) {
        if (!interaction.guildId) return;

        if (interaction.isButton()) {
            // Pinned (/voice join): only someone in the pinned channel may use the controls; everyone else is told
            // where the bot is pinned and how to unpin it (the same reply /music gives).
            const pinned = pinnedRefusalForMember(interaction.guildId, interaction.member, 'the music controls');
            if (pinned) {
                try { await interaction.reply({ content: pinned, ephemeral: true, allowedMentions: { parse: [] } }); } catch { /* already handled */ }
                return;
            }
            // Check that user is in a voice channel before allowing control
            if (!interaction.member?.voice?.channel) {
                try {
                    await interaction.reply({ content: 'You must be in a voice channel to use music controls.', ephemeral: true });
                } catch (e) {
                    // Ignore if interaction already handled
                }
                return;
            }

            // More robust interaction deferral check
            try {
                if (!interaction.replied && !interaction.deferred) {
                    await interaction.deferUpdate();
                }
            } catch (error) {
                // Silently handle interaction already acknowledged (40060) or expired (10062) errors
                if (error.code !== 40060 && error.code !== 10062) {
                    console.error('[Music Panel] Unexpected interaction error:', error);
                }
            }
            const player = this.client.player || global.player;
            const queue = player?.nodes?.get(interaction.guildId);

            if (!queue || !queue.node) {
                // No discord-player queue — fall back to a /spotify-direct session if one is live.
                try {
                    const mod = await import('../commands/music/spotify.js');
                    if (mod.hasSpotifyDirect?.(interaction.guildId)) {
                        switch (interaction.customId) {
                            case 'music-play-pause': await mod.spotifyDirectToggle(interaction.guildId); break;
                            case 'music-skip':       await mod.spotifyDirectSkip(interaction.guildId); break;
                            case 'music-stop':       await mod.spotifyDirectStop(interaction.guildId); break;
                            default: break; // shuffle/loop/vol/queue/clear don't apply to spotify-direct
                        }
                        return this.updatePanel(undefined);
                    }
                } catch (e) {
                    logger.error(`[Music Panel] spotify-direct control error: ${e.message}`);
                }
                if (interaction.customId !== 'music-add-song' && interaction.customId !== 'music-ai-dj') {
                    try { await interaction.followUp({ content: 'Nothing is playing right now.', ephemeral: true }); } catch {}
                }
                return this.updatePanel(undefined);
            }

            switch (interaction.customId) {
                case 'music-play-pause':
                    if (queue && queue.currentTrack) queue.node.setPaused(!queue.node.isPaused());
                    break;
                case 'music-skip':
                    logger.info(`[Music Panel] Skip button pressed in guild ${interaction.guildId}`);
                    if (queue && queue.currentTrack) {
                        const skippedTrack = queue.currentTrack;
                        const isLastTrack = queue.tracks.size === 0;
                        logger.info(`[Music Panel] Skipping track: ${skippedTrack.title}, isLastTrack: ${isLastTrack}, djMode: ${queue.metadata?.djMode}`);

                        // Always skip immediately — don't let DJ banter block the skip
                        try {
                            queue.node.skip();
                            logger.info(`[Music Panel] queue.node.skip() called successfully`);
                        } catch (skipError) {
                            logger.error(`[Music Panel] Error calling queue.node.skip():`, { error: skipError.message, stack: skipError.stack });
                            try {
                                queue.node.stop();
                                logger.warn(`[Music Panel] Used node.stop() as fallback after skip failed`);
                            } catch (stopError) {
                                logger.error(`[Music Panel] Fallback stop also failed:`, { error: stopError.message });
                            }
                        }

                        // If DJ mode, fire off banter generation in background (non-blocking)
                        if (queue.metadata?.djMode && (this.client.djManager || global.djManager)) {
                            if (isLastTrack) {
                                setTimeout(() => {
                                    (this.client.djManager || global.djManager).onQueueEnd(queue)
                                        .catch(err => logger.error(`[Music Panel] onQueueEnd error:`, { error: err.message }));
                                }, 500);
                            }
                        }
                    } else {
                        logger.warn(`[Music Panel] Skip pressed but no queue or currentTrack`, {
                            hasQueue: !!queue,
                            hasCurrentTrack: queue?.currentTrack ? true : false
                        });
                    }
                    break;
                case 'music-stop': {
                    // Same as /music stop: a recording, transcription or the chat reader still needs the
                    // connection, so end the music only (no DJ refill, no repeat) instead of leaving.
                    const tool = await voiceToolHolding(interaction.guildId);
                    if (!tool) { queue.delete(); break; }
                    if (queue.metadata?.djMode) queue.setMetadata({ ...queue.metadata, djMode: false, favoritesSeed: false });
                    queue.setRepeatMode(0);
                    queue.node.stop();
                    try {
                        await interaction.followUp({ content: `Music stopped. I'm staying in the voice channel (${tool}).`, ephemeral: true });
                    } catch {}
                    break;
                }
                case 'music-clear':
                    if (queue && queue.tracks.size > 0) queue.tracks.clear();
                    break;
                case 'music-shuffle':
                    if (queue && queue.tracks.size > 0) queue.tracks.shuffle();
                    break;
                case 'music-loop': {
                    if (queue) {
                        // Cycle: 0 (off) → 1 (track) → 2 (queue) → 0
                        const nextMode = queue.repeatMode === 0 ? 2 : 0;
                        queue.setRepeatMode(nextMode);
                    }
                    break;
                }
                case 'music-vol-down':
                    if (queue) queue.node.setVolume(Math.max(0, queue.node.volume - 10));
                    break;
                case 'music-vol-up':
                    if (queue) queue.node.setVolume(Math.min(100, queue.node.volume + 10));
                    break;
                case 'music-queue': {
                    if (queue && queue.tracks.size > 0) {
                        const tracks = queue.tracks.data.slice(0, 10);
                        const list = tracks.map((t, i) => `**${i + 1}.** ${t.title} — ${t.author}`).join('\n');
                        const total = queue.tracks.size;
                        try {
                            await interaction.followUp({
                                content: `**Queue** (${total} song${total !== 1 ? 's' : ''}):\n${list}${total > 10 ? `\n... and ${total - 10} more` : ''}`,
                                ephemeral: true
                            });
                        } catch {}
                        return; // Don't update panel for ephemeral queue view
                    }
                    break;
                }
            }
            await this.updatePanel((this.client.player || global.player).nodes.get(interaction.guildId));

        } else if (interaction.isStringSelectMenu() && interaction.customId === 'music-add-song') {
            // Pinned elsewhere: say so now instead of after the form (the form's submit refuses too).
            const pinned = pinnedRefusalForMember(interaction.guildId, interaction.member, 'music');
            if (pinned) {
                try { await interaction.reply({ content: pinned, ephemeral: true, allowedMentions: { parse: [] } }); } catch { /* already handled */ }
                return;
            }
            if (interaction.values[0] === 'add_song_modal') {
                try {
                    const modal = new ModalBuilder().setCustomId('add-song-modal').setTitle('Add Song or Playlist');
                    const songInput = new TextInputBuilder()
                        .setCustomId('song-input')
                        .setLabel("Song/Playlist name or URL")
                        .setPlaceholder("e.g., Never Gonna Give You Up, or a Spotify/YouTube link")
                        .setStyle(TextInputStyle.Short)
                        .setRequired(true);
                    modal.addComponents(new ActionRowBuilder().addComponents(songInput));
                    await interaction.showModal(modal);
                } catch (error) {
                    if (error.code !== 10062) {
                        console.error('[Music Panel Modal Error]', error);
                    }
                }
            } else if (interaction.values[0] === 'start_dj_modal') {
                // DIAGNOSTICS - understand why showModal might fail
                console.log('[Music Panel] === SELECT MENU DIAGNOSTIC ===');
                console.log(`[Music Panel] Interaction ID: ${interaction.id}`);
                console.log(`[Music Panel] Already replied: ${interaction.replied}`);
                console.log(`[Music Panel] Already deferred: ${interaction.deferred}`);
                console.log(`[Music Panel] Age (ms): ${Date.now() - interaction.createdTimestamp}`);
                console.log('[Music Panel] Start DJ selected, attempting to show modal...');
                try {
                    const modal = new ModalBuilder().setCustomId('ai-dj-modal').setTitle('Start an AI DJ Session');
                    const playlistInput = new TextInputBuilder()
                        .setCustomId('dj-playlist-input')
                        .setLabel("Playlist URL (Spotify/YouTube)")
                        .setPlaceholder("Paste a playlist link to play directly with DJ mode")
                        .setStyle(TextInputStyle.Short)
                        .setRequired(false);
                    const promptInput = new TextInputBuilder()
                        .setCustomId('dj-prompt-input')
                        .setLabel("Or describe what you want to hear")
                        .setPlaceholder("e.g., '90s rock party' or 'chill lofi beats'")
                        .setStyle(TextInputStyle.Short)
                        .setRequired(false);
                    const songInput = new TextInputBuilder()
                        .setCustomId('dj-song-input')
                        .setLabel("Song to base playlist on")
                        .setStyle(TextInputStyle.Short)
                        .setRequired(false);
                    const artistInput = new TextInputBuilder()
                        .setCustomId('dj-artist-input')
                        .setLabel("Artist to base playlist on")
                        .setStyle(TextInputStyle.Short)
                        .setRequired(false);
                    const genreInput = new TextInputBuilder()
                        .setCustomId('dj-genre-input')
                        .setLabel("Genre preference")
                        .setStyle(TextInputStyle.Short)
                        .setRequired(false);
                    modal.addComponents(
                        new ActionRowBuilder().addComponents(playlistInput),
                        new ActionRowBuilder().addComponents(promptInput),
                        new ActionRowBuilder().addComponents(songInput),
                        new ActionRowBuilder().addComponents(artistInput),
                        new ActionRowBuilder().addComponents(genreInput)
                    );
                    await interaction.showModal(modal);
                    console.log('[Music Panel] Modal shown successfully, waiting for user input...');
                } catch (error) {
                    // Modal failed - just log it and ignore (user will see nothing happen)
                    // Don't try to defer or start DJ directly as the interaction may already be acknowledged
                    console.log('[Music Panel] Modal failed with code:', error.code, 'message:', error.message);
                    // Only try fallback if modal truly failed (not rate limited or already acknowledged)
                    if (error.code === 10062) {
                        // Unknown interaction - too slow, can't recover
                        console.log('[Music Panel] Interaction expired, cannot recover');
                    }
                }
            }
        }
    }

    async startDJDirectly(interaction) {
        // Start DJ session directly without modal
        const { spawn } = await import('child_process');
        const fs = await import('fs');
        const path = await import('path');

        console.log('[DJ Direct] Starting DJ session for guild:', interaction.guildId);

        try {
            if (!interaction.member.voice.channel) {
                await interaction.editReply({
                    content: 'You must be in a voice channel to start a DJ session!'
                });
                return;
            }

            await interaction.editReply({
                content: '🎧 **Starting AI DJ session...** Generating playlist with Gemini...'
            });

            // Load Gemini API
            const geminiApi = (await import('../utils/gemini-api.cjs')).default;
            console.log('[DJ Direct] Gemini API loaded');

            // Get recommendations from Gemini, honouring the server's AI DJ blocklist (prompt + filter)
            const djm = interaction.client.djManager || global.djManager;
            const blocked = djm ? await djm.getBlocklist(interaction.guildId) : [];
            const exclusion = (await import('./dj-blocklist.cjs')).default.exclusionText(blocked);
            const rawRecommendations = await geminiApi.generatePlaylistRecommendations(
                null, // song
                null, // artist
                null, // genre
                [],   // played tracks
                ['A mix of popular songs from various genres', exclusion].filter(Boolean).join(' ') // prompt
            );
            const recommendations = djm ? djm.filterBlocked(rawRecommendations, blocked, interaction.guildId, 'recommendations') : rawRecommendations;

            console.log('[DJ Direct] Gemini returned:', recommendations ? recommendations.length : 0, 'recommendations');

            if (!recommendations || recommendations.length === 0) {
                await interaction.editReply({
                    content: '❌ Failed to get recommendations from AI. Please try again.'
                });
                return;
            }

            await interaction.editReply({
                content: `🎧 **Got ${recommendations.length} recommendations!** Searching YouTube...`
            });

            // Search for tracks using yt-dlp directly
            const tracks = [];
            for (const rec of recommendations.slice(0, 8)) {
                const query = `${rec.title} ${rec.artist}`;
                console.log('[DJ Direct] Searching:', query);

                try {
                    // Use yt-dlp to search YouTube
                    const searchResult = await new Promise((resolve, reject) => {
                        const ytdlp = spawn('yt-dlp', [
                            '--flat-playlist',
                            '--dump-json',
                            '--no-warnings',
                            `ytsearch1:${query}`
                        ]);

                        let stdout = '';
                        let stderr = '';

                        ytdlp.stdout.on('data', (data) => { stdout += data; });
                        ytdlp.stderr.on('data', (data) => { stderr += data; });

                        ytdlp.on('close', (code) => {
                            if (code === 0 && stdout.trim()) {
                                try {
                                    resolve(JSON.parse(stdout.trim()));
                                } catch (e) {
                                    reject(new Error('Failed to parse yt-dlp output'));
                                }
                            } else {
                                reject(new Error(stderr || 'yt-dlp failed'));
                            }
                        });

                        setTimeout(() => {
                            ytdlp.kill();
                            reject(new Error('yt-dlp timeout'));
                        }, 15000);
                    });

                    if (searchResult && searchResult.url) {
                        tracks.push({
                            title: searchResult.title || rec.title,
                            url: searchResult.url.startsWith('http') ? searchResult.url : `https://www.youtube.com/watch?v=${searchResult.id}`,
                            artist: rec.artist,
                            duration: searchResult.duration
                        });
                        console.log('[DJ Direct] Found:', searchResult.title);
                    }
                } catch (searchError) {
                    console.error('[DJ Direct] Search failed for:', query, searchError.message);
                }
            }

            console.log('[DJ Direct] Found', tracks.length, 'tracks total');

            if (tracks.length === 0) {
                await interaction.editReply({
                    content: '❌ Could not find any tracks on YouTube. Please try again.'
                });
                return;
            }

            await interaction.editReply({
                content: `🎧 **Found ${tracks.length} tracks!** Starting playback...`
            });

            // Play the tracks
            const player = (this.client.player || global.player);
            let queue = player.nodes.get(interaction.guildId);

            // Load DJ voice setting (must be before TTS generation)
            let djVoice = 'alan';
            try {
                const pool = (await import('../utils/db.js')).default;
                const [rows] = await pool.query(
                    'SELECT dj_voice FROM music_config WHERE guild_id = ?',
                    [interaction.guildId]
                );
                if (rows && rows.length > 0) {
                    djVoice = rows[0].dj_voice || 'alan';
                }
            } catch (e) {
                console.error('[DJ Direct] Error loading DJ voice:', e);
            }

            // Generate DJ commentary using Piper TTS
            let commentaryPath = null;
            try {
                const djText = `Welcome to the AI DJ session! I've got ${tracks.length} awesome tracks lined up for you. Let's start with ${tracks[0].title} by ${tracks[0].artist}. Enjoy the music!`;
                const tempDir = '/tmp';
                commentaryPath = path.join(tempDir, `dj_intro_${Date.now()}.wav`);

                console.log('[DJ Direct] Generating TTS commentary...');

                // A Kokoro voice (kokoro_*, utils/kokoro-tts.js) writes the WAV itself; if it can't,
                // the Piper voice below speaks instead.
                let spoken = false;
                if (String(djVoice).startsWith('kokoro_')) {
                    try {
                        const { kokoroToFile } = await import('../utils/kokoro-tts.js');
                        await kokoroToFile(djText, djVoice, commentaryPath);
                        spoken = true;
                    } catch (kokoroError) {
                        logger.warn(`[DJ Direct] Kokoro voice ${djVoice} unavailable (${kokoroError.message}); using the default Piper voice`);
                    }
                }

                // Map voice name to model path
                const piperModelsDir = process.env.PIPER_MODEL_DIR || '/home/death/CertiFriedUtility/piper_models';
                const voiceModels = {
                    'alan': `${piperModelsDir}/en_GB/alan/medium/en_GB-alan-medium.onnx`,
                    'ryan': `${piperModelsDir}/en_US/ryan/high/en_US-ryan-high.onnx`,
                    'jenny': `${piperModelsDir}/en_GB/jenny/medium/en_GB-jenny-medium.onnx`,
                    'cori': `${piperModelsDir}/en_GB/cori/high/en_GB-cori-high.onnx`
                };
                const modelPath = voiceModels[djVoice] || voiceModels['alan'];
                if (!spoken) console.log(`[DJ Direct] Using TTS voice: ${djVoice} (${modelPath})`);

                if (!spoken) await new Promise((resolve, reject) => {
                    const piper = spawn('piper', [
                        '--model', modelPath,
                        '--output_file', commentaryPath
                    ]);

                    piper.stdin.write(djText);
                    piper.stdin.end();

                    piper.on('close', (code) => {
                        if (code === 0) {
                            console.log('[DJ Direct] TTS generated successfully');
                            resolve();
                        } else {
                            reject(new Error(`Piper exited with code ${code}`));
                        }
                    });

                    piper.on('error', reject);

                    setTimeout(() => {
                        piper.kill();
                        reject(new Error('Piper timeout'));
                    }, 30000);
                });
            } catch (ttsError) {
                console.error('[DJ Direct] TTS generation failed:', ttsError.message);
                // Continue without commentary
            }

            // Play commentary first if available
            if (commentaryPath && fs.existsSync(commentaryPath)) {
                console.log('[DJ Direct] Playing commentary...');
                try {
                    const { queue: newQueue } = await player.play(interaction.member.voice.channel, commentaryPath, {
                        nodeOptions: {
                            metadata: {
                                channelId: interaction.channelId,
                                djMode: true,
                                djVoice: djVoice,
                                djInitiatorId: interaction.user.id,
                                voiceChannelId: interaction.member.voice.channel.id,
                                playedTracks: [],
                                isDJCommentary: true
                            },
                            selfDeaf: true,
                            volume: 80,
                            ...(await getLeaveOptions(interaction.guildId))
                        }
                    });
                    queue = newQueue;
                    // Mark first track as commentary
                    if (queue.currentTrack) {
                        queue.currentTrack.metadata = { isDJCommentary: true };
                    }
                } catch (commentaryError) {
                    console.error('[DJ Direct] Failed to play commentary:', commentaryError);
                }
            }

            // Add all tracks to queue
            for (const track of tracks) {
                try {
                    console.log('[DJ Direct] Adding track:', track.title);
                    await player.play(interaction.member.voice.channel, track.url, {
                        nodeOptions: {
                            metadata: {
                                channelId: interaction.channelId,
                                djMode: true,
                                djVoice: djVoice,
                                djInitiatorId: interaction.user.id,
                                voiceChannelId: interaction.member.voice.channel.id,
                                playedTracks: []
                            },
                            selfDeaf: true,
                            volume: 80,
                            ...(await getLeaveOptions(interaction.guildId))
                        }
                    });
                } catch (addError) {
                    console.error('[DJ Direct] Failed to add track:', track.title, addError.message);
                }
            }

            // Get final queue state
            queue = player.nodes.get(interaction.guildId);
            const queueSize = queue ? queue.tracks.size : 0;
            const currentTrack = queue?.currentTrack;

            await interaction.editReply({
                content: `🎧 **AI DJ Session Started!**\n` +
                    `Now playing: ${currentTrack?.title || 'Starting...'}\n` +
                    `Queue: ${queueSize} tracks`
            });

            // Update the music panel
            await this.updatePanel(queue);

        } catch (error) {
            console.error('[DJ Direct] Error:', error);
            try {
                await interaction.editReply({
                    content: `❌ Failed to start DJ session: ${error.message}`
                });
            } catch (e) {
                // Ignore
            }
        }
    }
}

export default MusicPanel;
