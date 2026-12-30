import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    StringSelectMenuBuilder
} from 'discord.js';
import logger from '../utils/logger.js';
import { channelIn, fetchChannelIn } from '../utils/guild-channel.js';
import pool from '../utils/db.js';
import { checkAIDJAccess, getMusicConfig, webPlayerOn, webPlayerUrl } from '../utils/music_helpers.js';
import { registerInvalidator, publishInvalidate } from './cache-bus.js';
import { musicRefusal, skipNow, stopMusic } from './music-controls.js';
import { musicChanged } from './music-live.js';
import { lyricsButton } from './music-lyrics-live.js';
import { modalForm } from './modal-form.js';

class MusicPanel {
    constructor(client, guildId) {
        this.client = client;
        this.guildId = guildId;
        this.message = null;
        this.lastUpdate = 0;
        this.updateThrottle = 1000; // Minimum 1 second between updates
    }

    async createPanel(channel) {
        // Posted from the dashboard there is no player here; the bot's own process redraws it at once (postPanel).
        const queue = (this.client.player || global.player)?.nodes?.get(this.guildId);
        const embed = await this.buildEmbed(queue);
        const components = this.buildComponents(queue, null, await this.webPlayer());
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
                    const channel = await channelIn(this.client, this.guildId, rows[0].channel_id);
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
                const channel = await fetchChannelIn(this.client, this.guildId, this.message.channelId);
                this.message = await channel.messages.fetch(this.message.id);
            }

            const embed = await this.buildEmbed(queue, spotify);
            const components = this.buildComponents(queue, spotify, await this.webPlayer());
            await this.message.edit({ embeds: [embed], components });
        } catch (error) {
            if (error.code === 10008) { // Unknown Message
                logger.warn(`[Music Panel] Message ${this.message.id} not found in guild ${this.guildId}, clearing ref`);
                this.message = null;
            } else if (error.code === 'ChannelNotCached') {
                try {
                    const channel = await fetchChannelIn(this.client, this.guildId, this.message.channelId);
                    this.message = await channel.messages.fetch(this.message.id);
                    const embed = await this.buildEmbed(queue, spotify);
                    const components = this.buildComponents(queue, spotify, await this.webPlayer());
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
                .setThumbnail(this.client.user?.displayAvatarURL?.() ?? null)
                .setFooter({ text: "Use the controls below to manage the music." });
        }

        return embed;
    }

    /** The address of the web player while this server has it switched on, else null. */
    async webPlayer() {
        const config = await getMusicConfig(this.guildId).catch(() => null);
        return webPlayerOn(config) ? webPlayerUrl(this.guildId) : null;
    }

    buildComponents(queue, spotify = null, webPlayer = null) {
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
                lyricsButton().setDisabled(!queuePlaying),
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

        const web = webPlayer && new ActionRowBuilder().addComponents(new ButtonBuilder().setLabel('Open the web player').setURL(webPlayer).setStyle(ButtonStyle.Link));
        return [playbackRow, extrasRow, songRequestRow, ...(web ? [web] : [])];
    }

    /** Why this member may not use the panel, or null: core/music-controls.js. */
    refusal(interaction, kind) { return musicRefusal(interaction, kind); }

    async handleInteraction(interaction) {
        if (!interaction.guildId) return;
        const refuse = async (content) => {
            try { await interaction.reply({ content, ephemeral: true, allowedMentions: { parse: [] } }); } catch { /* already handled */ }
        };

        if (interaction.isButton()) {
            const no = await this.refusal(interaction, interaction.customId === 'music-queue' ? 'view' : 'control');
            if (no) return refuse(no);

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
                    skipNow(queue, this.client.djManager || global.djManager);
                    break;
                case 'music-stop': {
                    const tool = await stopMusic(queue, interaction.guildId);
                    if (!tool) break;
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
            musicChanged(interaction.guildId);   // loop, shuffle and clear have no event of their own
            await this.updatePanel((this.client.player || global.player).nodes.get(interaction.guildId));

        } else if (interaction.isStringSelectMenu() && interaction.customId === 'music-add-song') {
            // Say so now instead of after the form (the form's submit refuses too).
            const no = await this.refusal(interaction, 'add');
            if (no) return refuse(no);
            if (interaction.values[0] === 'start_dj_modal') {
                const dj = await checkAIDJAccess(interaction, { anyChannel: true });
                if (!dj.permitted) return refuse(dj.message);
            }
            if (interaction.values[0] === 'add_song_modal') {
                try {
                    const modal = modalForm('add-song-modal', 'Add Song or Playlist', [
                        { id: 'song-input', label: "Song/Playlist name or URL",
                            placeholder: "e.g., Never Gonna Give You Up, or a Spotify/YouTube link" },
                    ]);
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
                    const modal = modalForm('ai-dj-modal', 'Start an AI DJ Session', [
                        { id: 'dj-playlist-input', label: 'A playlist', help: 'A Spotify or YouTube link. It is played with the DJ.',
                            required: false },
                        { id: 'dj-prompt-input', label: "Or describe what you want to hear", required: false,
                            placeholder: "e.g., '90s rock party' or 'chill lofi beats'" },
                        { id: 'dj-song-input', label: "Song to base playlist on", required: false },
                        { id: 'dj-artist-input', label: "Artist to base playlist on", required: false },
                        { id: 'dj-genre-input', label: "Genre preference", required: false },
                    ]);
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
}

/*
 * A server has one player panel (music_panels). It is posted and removed with /music panel and on the Music page, which runs
 * in another process than the player: PANEL_CHANGED tells every process, and the one that runs the server's bot draws it.
 */
const PANEL_CHANGED = 'core/music-panel.js#panelChanged';

/** Where the server's panel is: { channel_id, message_id }, or null. */
export async function getPanel(guildId) {
    const [rows] = await pool.execute('SELECT channel_id, message_id FROM music_panels WHERE guild_id = ?', [guildId]);
    return rows[0] || null;
}

async function deleteMessage(client, guildId, stored) {
    try {
        const channel = await fetchChannelIn(client, guildId, stored.channel_id);
        await (await channel.messages.fetch(stored.message_id)).delete();
    } catch (e) {
        logger.warn(`[Music Panel] Could not delete the old panel message ${stored.message_id}: ${e.message}`);
    }
}

/** Post the server's panel in `channel`; the one it had goes away. Throws when the bot cannot post there. */
export async function postPanel(client, channel) {
    const guildId = channel.guild.id;
    const old = await getPanel(guildId);
    const panel = new MusicPanel(client, guildId);
    const message = await panel.createPanel(channel);
    await pool.execute(
        `INSERT INTO music_panels (guild_id, channel_id, message_id) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE channel_id = VALUES(channel_id), message_id = VALUES(message_id)`,
        [guildId, channel.id, message.id]);
    global.musicPanelManager?.set(guildId, panel);
    publishInvalidate(PANEL_CHANGED, [guildId, true]);
    if (old) await deleteMessage(client, guildId, old);
    return message;
}

/** Remove the server's panel. false when it has none. */
export async function removePanel(client, guildId) {
    const stored = await getPanel(guildId);
    if (!stored) return false;
    await deleteMessage(client, guildId, stored);
    await pool.execute('DELETE FROM music_panels WHERE guild_id = ?', [guildId]);
    global.musicPanelManager?.delete(guildId);
    publishInvalidate(PANEL_CHANGED, [guildId, false]);
    return true;
}

/** Something the panel shows was switched on the dashboard: the process of the server's bot draws it again. */
export async function redrawPanel(guildId) {
    if (!(await getPanel(guildId))) return;
    panelChangedInProcess(guildId, true);
    publishInvalidate(PANEL_CHANGED, [guildId, true]);
}

/** Another process posted (`there`) or removed this server's panel, or it has to be drawn again. */
export function panelChangedInProcess(guildId, there) {
    const panels = global.musicPanelManager;
    if (!panels) return;   // this process runs no player
    panels.delete(guildId);
    const client = there ? global.botManager?.getLocalClientForGuild?.(guildId) : null;
    if (!client) return;   // its bot runs in another process, which draws it
    const panel = new MusicPanel(client, guildId);
    panels.set(guildId, panel);
    panel.updatePanel((client.player || global.player)?.nodes?.get(guildId))
        .catch(err => logger.warn(`[Music Panel] Could not draw the new panel of ${guildId}: ${err.message}`));
}
registerInvalidator(PANEL_CHANGED, panelChangedInProcess);

export default MusicPanel;
