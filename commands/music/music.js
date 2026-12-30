import { SlashCommandBuilder, ChannelType } from 'discord.js';
import { QueueRepeatMode } from 'discord-player';
import pool from '../../utils/db.js';

// Import all handler modules
import * as playlistHandlers from '../../handlers/music/playlist.js';
import * as playerHandlers from '../../handlers/music/player.js';
import * as queueHandlers from '../../handlers/music/queue.js';
import * as controlsHandlers from '../../handlers/music/controls.js';
import * as featuresHandlers from '../../handlers/music/features.js';
import * as lastfmHandlers from '../../handlers/music/lastfm.js';
import * as panelHandlers from '../../handlers/music/panel.js';
import * as djLibraryHandlers from '../../handlers/music/dj-library.js';
import * as recordingHandlers from '../../handlers/music/recording.js';
import { pinnedRefusal } from '../../core/voice-pin.js';
import { musicChanged } from '../../core/music-live.js';
import { LASTFM_WORKS, LASTFM_OFF_TEXT } from '../../core/lastfm-status.js';

// Subcommands that bring the bot into the caller's voice channel. While the bot is pinned to another channel
// (/voice join, core/voice-pin.js) they are turned down with where it is pinned and how to unpin it.
const JOINS_VOICE = new Set(['play', 'dj', 'record', 'playlist play']);

// While Last.fm does not answer us (core/lastfm-status.js) only unlink is there, so a link made before can be removed.
const unlinkOnly = group =>
    group.setName('lastfm').setDescription('Last.fm music statistics and scrobbling')
        .addSubcommand(subcommand => subcommand.setName('unlink').setDescription('Unlink your Last.fm account'));
const lastfmGroup = group =>
    unlinkOnly(group)
        .addSubcommand(subcommand =>
            subcommand.setName('link').setDescription('Link your Last.fm account')
                .addStringOption(option => option.setName('username').setDescription('Your Last.fm username').setRequired(true)))
        .addSubcommand(subcommand =>
            subcommand.setName('nowplaying').setDescription('Show what you\'re currently listening to')
                .addUserOption(option => option.setName('user').setDescription('Discord user (defaults to you)').setRequired(false)))
        .addSubcommand(subcommand =>
            subcommand.setName('recent').setDescription('Show your recent tracks')
                .addUserOption(option => option.setName('user').setDescription('Discord user (defaults to you)').setRequired(false)))
        .addSubcommand(subcommand =>
            subcommand.setName('topartists').setDescription('Show your top artists')
                .addStringOption(option =>
                    option.setName('period').setDescription('Time period').setRequired(false)
                        .addChoices(
                            { name: 'Last 7 Days', value: '7day' }, { name: 'Last Month', value: '1month' },
                            { name: 'Last 3 Months', value: '3month' }, { name: 'Last 6 Months', value: '6month' },
                            { name: 'Last Year', value: '12month' }, { name: 'All Time', value: 'overall' }))
                .addUserOption(option => option.setName('user').setDescription('Discord user (defaults to you)').setRequired(false)))
        .addSubcommand(subcommand =>
            subcommand.setName('toptracks').setDescription('Show your top tracks')
                .addStringOption(option =>
                    option.setName('period').setDescription('Time period').setRequired(false)
                        .addChoices(
                            { name: 'Last 7 Days', value: '7day' }, { name: 'Last Month', value: '1month' },
                            { name: 'Last 3 Months', value: '3month' }, { name: 'Last 6 Months', value: '6month' },
                            { name: 'Last Year', value: '12month' }, { name: 'All Time', value: 'overall' }))
                .addUserOption(option => option.setName('user').setDescription('Discord user (defaults to you)').setRequired(false)))
        .addSubcommand(subcommand =>
            subcommand.setName('topalbums').setDescription('Show your top albums')
                .addStringOption(option =>
                    option.setName('period').setDescription('Time period').setRequired(false)
                        .addChoices(
                            { name: 'Last 7 Days', value: '7day' }, { name: 'Last Month', value: '1month' },
                            { name: 'Last 3 Months', value: '3month' }, { name: 'Last 6 Months', value: '6month' },
                            { name: 'Last Year', value: '12month' }, { name: 'All Time', value: 'overall' }))
                .addUserOption(option => option.setName('user').setDescription('Discord user (defaults to you)').setRequired(false)))
        .addSubcommand(subcommand =>
            subcommand.setName('compare').setDescription('Compare your music taste with another user')
                .addUserOption(option => option.setName('user').setDescription('Discord user to compare with').setRequired(true)))
        .addSubcommand(subcommand =>
            subcommand.setName('profile').setDescription('View Last.fm profile')
                .addUserOption(option => option.setName('user').setDescription('Discord user (defaults to you)').setRequired(false)));

export default {
    data: new SlashCommandBuilder()
        .setName('music')
        .setDescription('Music commands')
        .addSubcommand(subcommand =>
            subcommand
                .setName('play')
                .setDescription('Play a song, playlist, or album from YouTube, Spotify, or SoundCloud')
                .addStringOption(option => option.setName('query').setDescription('Song name, artist, or URL (Spotify/YouTube/SoundCloud)').setRequired(true)))
        .addSubcommand(subcommand => subcommand.setName('skip').setDescription('Skips the current song'))
        .addSubcommand(subcommand => subcommand.setName('stop').setDescription('Stops the music and clears the queue'))
        .addSubcommand(subcommand => subcommand.setName('pause').setDescription('Pause the music'))
        .addSubcommand(subcommand => subcommand.setName('resume').setDescription('Resume the music'))
        .addSubcommand(subcommand => subcommand.setName('queue').setDescription('Displays the current music queue'))
        .addSubcommand(subcommand => subcommand.setName('nowplaying').setDescription('Displays information about the currently playing song'))
        .addSubcommand(subcommand =>
            subcommand
                .setName('loop')
                .setDescription('Sets the loop mode for the music player')
                .addIntegerOption(option =>
                    option.setName("mode").setDescription("The loop mode to set").setRequired(true)
                        .addChoices(
                            { name: "Off", value: QueueRepeatMode.OFF },
                            { name: "Track", value: QueueRepeatMode.TRACK },
                            { name: "Queue", value: QueueRepeatMode.QUEUE },
                            { name: "Autoplay", value: QueueRepeatMode.AUTOPLAY },
                        )))
        .addSubcommand(subcommand => subcommand.setName('lyrics').setDescription('Gets the lyrics for the currently playing song'))
        .addSubcommand(subcommand =>
            subcommand
                .setName('volume')
                .setDescription('Adjusts the playback volume')
                .addIntegerOption(option => option.setName("level").setDescription("The volume level (0-100)").setRequired(true).setMinValue(0).setMaxValue(100)))
        .addSubcommand(subcommand => subcommand.setName('shuffle').setDescription('Shuffles the current queue'))
        .addSubcommand(subcommand =>
            subcommand
                .setName('remove')
                .setDescription('Removes a song from the queue')
                .addIntegerOption(option => option.setName("track").setDescription("The track number to remove").setRequired(true).setMinValue(1)))
        .addSubcommand(subcommand =>
            subcommand
                .setName('search')
                .setDescription('Search for a song and choose from results')
                .addStringOption(option => option.setName("query").setDescription("Song name, artist, or search term").setRequired(true)))
        .addSubcommand(subcommand => subcommand.setName('clear').setDescription('Clears all songs from the queue'))
        .addSubcommand(subcommand =>
            subcommand
                .setName("filter").setDescription("Applies an audio filter to the music")
                .addStringOption(option =>
                    // Autocomplete, not fixed choices: it lists the filters this server allows (Music page).
                    option.setName("filter").setDescription("The filter to apply or remove").setRequired(true).setAutocomplete(true))
                .addStringOption(option =>
                    option.setName("action").setDescription("Whether to enable or disable the filter").setRequired(true)
                        .addChoices({ name: "Enable", value: "enable" }, { name: "Disable", value: "disable" })))
        .addSubcommandGroup(group =>
            group.setName('playlist').setDescription('Manages your custom playlists')
                .addSubcommand(subcommand => subcommand.setName('create').setDescription('Creates a new playlist').addStringOption(option => option.setName('name').setDescription('The name of the playlist').setRequired(true)))
                .addSubcommand(subcommand => subcommand.setName('delete').setDescription('Deletes a playlist').addStringOption(option => option.setName('name').setDescription('The name of the playlist to delete').setRequired(true).setAutocomplete(true)))
                .addSubcommand(subcommand => subcommand.setName('add').setDescription('Adds the current song to a playlist').addStringOption(option => option.setName('name').setDescription('The name of the playlist').setRequired(true).setAutocomplete(true)))
                .addSubcommand(subcommand => subcommand.setName('remove').setDescription('Removes a song from a playlist').addIntegerOption(option => option.setName('position').setDescription('The position of the song to remove').setRequired(true).setMinValue(1)).addStringOption(option => option.setName('name').setDescription('The name of the playlist').setRequired(true).setAutocomplete(true)))
                .addSubcommand(subcommand => subcommand.setName('list').setDescription('Lists all of your playlists'))
                .addSubcommand(subcommand => subcommand.setName('show').setDescription('Shows the songs in a playlist').addStringOption(option => option.setName('name').setDescription('The name of the playlist').setRequired(true).setAutocomplete(true)))
                .addSubcommand(subcommand => subcommand.setName('play').setDescription('Plays a playlist').addStringOption(option => option.setName('name').setDescription('The name of the playlist').setRequired(true).setAutocomplete(true))))
        .addSubcommand(subcommand =>
            subcommand.setName('dj').setDescription('Starts an AI DJ session in your voice channel')
                .addStringOption(option => option.setName('prompt').setDescription('A direct prompt to influence the DJ').setRequired(false))
                .addStringOption(option => option.setName('song').setDescription('A song title to influence the DJ').setRequired(false))
                .addStringOption(option => option.setName('artist').setDescription('An artist to influence the DJ').setRequired(false))
                .addStringOption(option => option.setName('genre').setDescription('A genre to influence the DJ').setRequired(false))
                .addStringOption(option => option.setName('playlist_link').setDescription('A link to a Spotify or YouTube playlist to play').setRequired(false))
                .addStringOption(option => option.setName('preset').setDescription('Start a saved AI DJ preset (other options override its fields)').setRequired(false).setAutocomplete(true)))
        .addSubcommand(subcommand =>
            subcommand.setName('record').setDescription('Record the voice channel you are in (must be enabled by an admin; everyone is told)')
                .addStringOption(option =>
                    option.setName('action').setDescription('Start, stop, or check the recording').setRequired(true)
                        .addChoices({ name: 'Start', value: 'start' }, { name: 'Stop', value: 'stop' }, { name: 'Status', value: 'status' }))
                .addIntegerOption(option => option.setName('minutes').setDescription('Stop after this many minutes (the server limit still applies)').setRequired(false).setMinValue(1).setMaxValue(120)))
        .addSubcommand(subcommand =>
            subcommand.setName('seek').setDescription('Seeks to a specific time in the current song')
                .addStringOption(option => option.setName("time").setDescription("The time to seek to (e.g., 1m30s, 2h, 45s)").setRequired(true)))
        .addSubcommand(subcommand =>
            subcommand.setName('voteskip').setDescription('Start a vote to skip the current song'))
        .addSubcommand(subcommand =>
            subcommand.setName('forceskip').setDescription('Force skip the current song (DJ/Admin only)'))
        .addSubcommand(subcommand =>
            subcommand.setName('eq').setDescription('Apply an equalizer preset')
                .addStringOption(option =>
                    option.setName('preset').setDescription('The equalizer preset').setRequired(true)
                        .addChoices(
                            { name: 'Flat (Reset)', value: 'flat' },
                            { name: 'Bass Boost', value: 'bass' },
                            { name: 'Treble Boost', value: 'treble' },
                            { name: 'Pop', value: 'pop' },
                            { name: 'Rock', value: 'rock' },
                            { name: 'Electronic', value: 'electronic' },
                            { name: 'Soft', value: 'soft' },
                            { name: 'Karaoke (Vocal Remove)', value: 'karaoke' }
                        )))
        .addSubcommandGroup(group =>
            group.setName('settings').setDescription('Configure music settings (Admin only)')
                .addSubcommand(subcommand =>
                    subcommand.setName('247').setDescription('Toggle 24/7 mode (bot stays in voice channel)')
                        .addStringOption(option =>
                            option.setName('toggle').setDescription('Enable or disable 24/7 mode').setRequired(true)
                                .addChoices({ name: 'On', value: 'on' }, { name: 'Off', value: 'off' })))
                .addSubcommand(subcommand =>
                    subcommand.setName('camp').setDescription('Set a voice channel the bot always stays in (leave empty to disable)')
                        .addChannelOption(option =>
                            option.setName('channel').setDescription('Voice channel to camp in (omit to disable)')
                                .addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice)
                                .setRequired(false)))
                .addSubcommand(subcommand =>
                    subcommand.setName('autoplay').setDescription('Toggle autoplay (automatically play similar songs)')
                        .addStringOption(option =>
                            option.setName('mode').setDescription('Autoplay mode').setRequired(true)
                                .addChoices(
                                    { name: 'On (similar songs)', value: 'youtube' },
                                    { name: 'On (AI Recommendations)', value: 'ai' },
                                    { name: 'Off', value: 'off' }
                                )))
                .addSubcommand(subcommand =>
                    subcommand.setName('requestchannel').setDescription('Set the song request channel')
                        .addChannelOption(option => option.setName('channel').setDescription('Channel for song requests (leave empty to disable)').setRequired(false)))
                .addSubcommand(subcommand =>
                    subcommand.setName('voteskip').setDescription('Configure vote skip settings')
                        .addStringOption(option =>
                            option.setName('enabled').setDescription('Enable or disable vote skip').setRequired(false)
                                .addChoices({ name: 'On', value: 'on' }, { name: 'Off', value: 'off' }))
                        .addIntegerOption(option =>
                            option.setName('percentage').setDescription('Percentage of listeners required to skip (1-100)').setRequired(false).setMinValue(1).setMaxValue(100)))
                .addSubcommand(subcommand =>
                    subcommand.setName('djpreset').setDescription('Save, list, show or delete AI DJ presets (Manage Server)')
                        .addStringOption(option =>
                            option.setName('action').setDescription('What to do').setRequired(true)
                                .addChoices({ name: 'Save', value: 'save' }, { name: 'List', value: 'list' }, { name: 'Show', value: 'show' }, { name: 'Delete', value: 'delete' }))
                        .addStringOption(option => option.setName('name').setDescription('Preset name').setRequired(false).setMaxLength(100).setAutocomplete(true))
                        .addStringOption(option => option.setName('prompt').setDescription('A direct prompt for the DJ').setRequired(false).setMaxLength(1000))
                        .addStringOption(option => option.setName('song').setDescription('A song to base the mix on').setRequired(false).setMaxLength(200))
                        .addStringOption(option => option.setName('artist').setDescription('An artist to base the mix on').setRequired(false).setMaxLength(200))
                        .addStringOption(option => option.setName('genre').setDescription('A genre for the mix').setRequired(false).setMaxLength(100))
                        .addStringOption(option => option.setName('playlist_link').setDescription('A Spotify or YouTube playlist to start from').setRequired(false).setMaxLength(500))
                        .addStringOption(option => option.setName('description').setDescription('A note about this preset').setRequired(false).setMaxLength(500)))
                .addSubcommand(subcommand =>
                    subcommand.setName('djblock').setDescription('Songs or artists the AI DJ must never play (Manage Server)')
                        .addStringOption(option =>
                            option.setName('action').setDescription('What to do').setRequired(true)
                                .addChoices({ name: 'Add', value: 'add' }, { name: 'Remove', value: 'remove' }, { name: 'List', value: 'list' }))
                        .addStringOption(option =>
                            option.setName('type').setDescription('Block a song or a whole artist (default: song)').setRequired(false)
                                .addChoices({ name: 'Song', value: 'song' }, { name: 'Artist', value: 'artist' }))
                        .addStringOption(option => option.setName('value').setDescription('Song title or artist name (empty = what is playing now)').setRequired(false).setMaxLength(255).setAutocomplete(true))
                        .addStringOption(option => option.setName('artist').setDescription('Only block the song when it is by this artist').setRequired(false).setMaxLength(255))
                        .addStringOption(option => option.setName('reason').setDescription('Why (shown in the list)').setRequired(false).setMaxLength(255)))
                .addSubcommand(subcommand =>
                    subcommand.setName('djfavorite').setDescription('Favourite songs the AI DJ seeds from when given no seed (Manage Server)')
                        .addStringOption(option =>
                            option.setName('action').setDescription('What to do').setRequired(true)
                                .addChoices({ name: 'Add', value: 'add' }, { name: 'Remove', value: 'remove' }, { name: 'List', value: 'list' }))
                        .addStringOption(option => option.setName('song').setDescription('Song title (empty = what is playing now)').setRequired(false).setMaxLength(255).setAutocomplete(true))
                        .addStringOption(option => option.setName('artist').setDescription('Artist of the song').setRequired(false).setMaxLength(255))
                        .addIntegerOption(option => option.setName('weight').setDescription('How often it is picked as a seed (1-10, default 1)').setRequired(false).setMinValue(1).setMaxValue(10)))
                .addSubcommand(subcommand =>
                    subcommand.setName('recording').setDescription('Voice recording: turn it on, who may record, where files go (Manage Server)')
                        .addStringOption(option =>
                            option.setName('enabled').setDescription('Allow voice recording on this server').setRequired(false)
                                .addChoices({ name: 'On', value: 'on' }, { name: 'Off', value: 'off' }))
                        .addChannelOption(option =>
                            option.setName('output_channel').setDescription('Where recordings are posted (default: where it was started)')
                                .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(false))
                        .addBooleanOption(option => option.setName('clear_output_channel').setDescription('Post recordings where they were started again').setRequired(false))
                        .addIntegerOption(option => option.setName('max_minutes').setDescription('Longest recording in minutes (also capped by the upload limit)').setRequired(false).setMinValue(1).setMaxValue(120))
                        .addRoleOption(option => option.setName('allow_role').setDescription('Let this role start recordings').setRequired(false))
                        .addRoleOption(option => option.setName('remove_role').setDescription('Stop this role from starting recordings').setRequired(false))))
        .addSubcommandGroup(group =>
            group.setName('panel').setDescription('Manage the music control panel')
                .addSubcommand(subcommand => subcommand.setName('create').setDescription('Create a music control panel in this channel'))
                .addSubcommand(subcommand => subcommand.setName('delete').setDescription('Delete the music control panel')))
        .addSubcommandGroup(LASTFM_WORKS ? lastfmGroup : unlinkOnly),

    async autocomplete(interaction) {
        const focusedOption = interaction.options.getFocused(true);

        // /music filter: the filters this server allows (Music page; none ticked = all of them).
        if (focusedOption.name === 'filter' && interaction.options.getSubcommand(false) === 'filter') {
            try {
                const { allowedFilterNames, offeredFilters } = await import('../../core/music-filters.js');
                const { getMusicConfig } = await import('../../utils/music_helpers.js');
                const allowed = allowedFilterNames((await getMusicConfig(interaction.guildId))?.enabled_filters);
                const typed = String(focusedOption.value || '').toLowerCase();
                const list = offeredFilters(allowed)
                    .filter(f => !typed || f.label.toLowerCase().includes(typed) || f.value.toLowerCase().includes(typed))
                    .slice(0, 25);
                await interaction.respond(list.map(f => ({ name: f.label, value: f.value })));
            } catch (error) {
                console.error('[Filter Autocomplete Error]', error.message);
                if (!interaction.responded) await interaction.respond([]).catch(() => {});
            }
            return;
        }

        // AI DJ presets / blocklist / favourites (/music dj preset, /music settings dj*).
        try {
            if (await djLibraryHandlers.autocomplete(interaction)) return;
        } catch (error) {
            console.error("[DJ Library Autocomplete Error]", error.message);
            if (!interaction.responded) await interaction.respond([]).catch(() => {});
            return;
        }

        if (focusedOption.name === "name") {
            const focusedValue = interaction.options.getString('name') || '';
            try {
                const [playlists] = await pool.execute(
                    "SELECT name FROM user_playlists WHERE guild_id = ? AND user_id = ? AND name LIKE ? LIMIT 25",
                    [interaction.guild?.id, interaction.user.id, `${focusedValue}%`]
                );
                await interaction.respond(playlists.map(p => ({ name: p.name, value: p.name })));
            } catch (error) {
                console.error("[Playlist Autocomplete Error]", error.message);
                await interaction.respond([]);
            }
        }
    },

    async execute(interaction) {
        const subcommandGroup = interaction.options.getSubcommandGroup();
        const subcommand = interaction.options.getSubcommand();

        const memberVc = interaction.member?.voice?.channelId;
        if (memberVc && JOINS_VOICE.has(subcommandGroup ? `${subcommandGroup} ${subcommand}` : subcommand)) {
            const refusal = pinnedRefusal(interaction.guildId, memberVc, 'music');
            if (refusal) return interaction.reply({ content: refusal, ephemeral: true, allowedMentions: { parse: [] } });
        }

        try {
            if (subcommandGroup === 'playlist') {
                // Route to playlist handlers
                switch (subcommand) {
                    case 'create': await playlistHandlers.handleCreate(interaction); break;
                    case 'delete': await playlistHandlers.handleDelete(interaction); break;
                    case 'add': await playlistHandlers.handleAdd(interaction); break;
                    case 'remove': await playlistHandlers.handleRemove(interaction); break;
                    case 'list': await playlistHandlers.handleList(interaction); break;
                    case 'show': await playlistHandlers.handleShow(interaction); break;
                    case 'play': await playlistHandlers.handlePlay(interaction); break;
                    default:
                        await interaction.reply({ content: 'Invalid playlist subcommand.', ephemeral: true });
                }
            } else if (subcommandGroup === 'settings') {
                // Route to settings handlers (Admin features)
                switch (subcommand) {
                    case '247': await controlsHandlers.handle247(interaction); break;
                    case 'camp': await controlsHandlers.handleCamp(interaction); break;
                    case 'autoplay': await controlsHandlers.handleAutoplay(interaction); break;
                    case 'requestchannel': await controlsHandlers.handleRequestChannel(interaction); break;
                    case 'voteskip': await controlsHandlers.handleVoteSkipSettings(interaction); break;
                    case 'djpreset': await djLibraryHandlers.handleDJPreset(interaction); break;
                    case 'djblock': await djLibraryHandlers.handleDJBlock(interaction); break;
                    case 'djfavorite': await djLibraryHandlers.handleDJFavorite(interaction); break;
                    case 'recording': await recordingHandlers.handleRecordingSettings(interaction); break;
                    default:
                        await interaction.reply({ content: 'Invalid settings subcommand.', ephemeral: true });
                }
            } else if (subcommandGroup === 'panel') {
                // Route to panel handlers
                switch (subcommand) {
                    case 'create': await panelHandlers.handleCreate(interaction); break;
                    case 'delete': await panelHandlers.handleDelete(interaction); break;
                    default:
                        await interaction.reply({ content: 'Invalid panel subcommand.', ephemeral: true });
                }
            } else if (subcommandGroup === 'lastfm') {
                // Somebody's Discord may still list the commands for a while. Removing a link always works.
                if (!LASTFM_WORKS && subcommand !== 'unlink') return await interaction.reply({ content: LASTFM_OFF_TEXT, ephemeral: true });
                // Route to Last.fm handlers
                switch (subcommand) {
                    case 'link': await lastfmHandlers.handleLink(interaction); break;
                    case 'unlink': await lastfmHandlers.handleUnlink(interaction); break;
                    case 'nowplaying': await lastfmHandlers.handleNowPlaying(interaction); break;
                    case 'recent': await lastfmHandlers.handleRecent(interaction); break;
                    case 'topartists': await lastfmHandlers.handleTopArtists(interaction); break;
                    case 'toptracks': await lastfmHandlers.handleTopTracks(interaction); break;
                    case 'topalbums': await lastfmHandlers.handleTopAlbums(interaction); break;
                    case 'compare': await lastfmHandlers.handleCompare(interaction); break;
                    case 'profile': await lastfmHandlers.handleProfile(interaction); break;
                    default:
                        await interaction.reply({ content: 'Invalid lastfm subcommand.', ephemeral: true });
                }
            } else {
                // Route to other handlers based on subcommand
                switch (subcommand) {
                    // Player handlers
                    case 'play': await playerHandlers.handlePlay(interaction); break;
                    case 'pause': await playerHandlers.handlePause(interaction); break;
                    case 'resume': await playerHandlers.handleResume(interaction); break;
                    case 'skip': await playerHandlers.handleSkip(interaction); break;
                    case 'stop': await playerHandlers.handleStop(interaction); break;
                    case 'nowplaying': await playerHandlers.handleNowPlaying(interaction); break;

                    // Queue handlers
                    case 'queue': await queueHandlers.handleQueue(interaction); break;
                    case 'shuffle': await queueHandlers.handleShuffle(interaction); break;
                    case 'clear': await queueHandlers.handleClear(interaction); break;
                    case 'remove': await queueHandlers.handleRemove(interaction); break;

                    // Control handlers
                    case 'volume': await controlsHandlers.handleVolume(interaction); break;
                    case 'loop': await controlsHandlers.handleLoop(interaction); break;
                    case 'filter': await controlsHandlers.handleFilter(interaction); break;
                    case 'seek': await controlsHandlers.handleSeek(interaction); break;

                    // Feature handlers
                    case 'lyrics': await featuresHandlers.handleLyrics(interaction); break;
                    case 'search': await featuresHandlers.handleSearch(interaction); break;
                    case 'dj': await featuresHandlers.handleDJ(interaction); break;
                    case 'record': await recordingHandlers.handleRecord(interaction); break;

                    // FlaviBot-style handlers (standalone commands)
                    case 'voteskip': await controlsHandlers.handleVoteSkip(interaction); break;
                    case 'forceskip': await controlsHandlers.handleForceSkip(interaction); break;
                    case 'eq': await controlsHandlers.handleEqualizer(interaction); break;

                    default:
                        await interaction.reply({ content: 'Invalid music subcommand.', ephemeral: true });
                }
            }
        } catch (error) {
            console.error(`[Music Command] Error in ${subcommandGroup || 'root'}/${subcommand}:`, error);
            const errorMessage = { content: 'An unexpected error occurred while executing this command.', ephemeral: true };
            if (interaction.deferred) {
                await interaction.editReply(errorMessage);
            } else if (!interaction.replied) {
                await interaction.reply(errorMessage);
            }
        } finally {
            musicChanged(interaction.guildId);   // the web player: loop, shuffle and clear have no event of their own
        }
    },

    category: 'music'
};
