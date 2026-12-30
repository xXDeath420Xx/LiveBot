/*
 * AI DJ library: presets, blocklist and favourites (/music settings djpreset | djblock | djfavorite,
 * and `/music dj preset:`). Managing them needs Manage Server; starting a preset needs only what
 * /music dj needs.
 *
 * What is saved, and by which rules: core/dj-library.js, which the AI DJ page on the dashboard uses too. Matching and prompt
 * wording live in core/dj-blocklist.cjs (shared with core/dj-manager.cjs).
 */
import { EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import djLibrary from '../../core/dj-blocklist.cjs';
import { addFavorite, block, deletePreset, loadBlocklist, loadFavorites, loadPreset, loadPresets, removeFavorite, savePreset, unblock } from '../../core/dj-library.js';

const DJ_COLOR = '#9B59B6';

const clip = (s, n) => String(s ?? '').slice(0, n);

function isManager(interaction) {
    return !!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
}

async function denyUnlessManager(interaction) {
    if (isManager(interaction)) return false;
    await interaction.reply({ content: 'You need the **Manage Server** permission to manage the AI DJ library.', ephemeral: true });
    return true;
}

/** "Artist - Title (Official Video)" by "ArtistVEVO" → { title: 'Title (Official Video)', artist: 'Artist' } */
function describeTrack(track) {
    if (!track) return null;
    const dash = djLibrary.splitDashTitle(track.title);
    const author = String(track.author || '').replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').trim();
    return dash ? { title: dash.title.trim(), artist: dash.artist.trim() } : { title: String(track.title || '').trim(), artist: author };
}

function currentTrackOf(interaction) {
    const queue = interaction.client.player?.nodes?.get(interaction.guildId);
    return queue?.currentTrack || null;
}

// ── presets ─────────────────────────────────────────────────────────────────

export async function handleDJPreset(interaction) {
    if (await denyUnlessManager(interaction)) return;
    const action = interaction.options.getString('action');
    const name = interaction.options.getString('name')?.trim();
    const guildId = interaction.guildId;

    if (action === 'list') {
        const rows = await loadPresets(guildId);
        if (!rows.length) {
            return interaction.reply({ content: 'No AI DJ presets yet. Save one with `/music settings djpreset action:Save name:<name> prompt:<…>` — or with no seed options while a DJ session is running to save that session.', ephemeral: true });
        }
        const lines = rows.map(r => `**${r.name}** — ${djLibrary.describePreset(r.cfg)}`
            + `${r.description ? `\n  _${clip(r.description, 120)}_` : ''} · used ${Number(r.times_used) || 0}×`);
        const embed = new EmbedBuilder().setColor(DJ_COLOR).setTitle(`AI DJ presets (${rows.length})`)
            .setDescription(clip(lines.join('\n'), 4000))
            .setFooter({ text: 'Start one with /music dj preset:<name>' });
        return interaction.reply({ embeds: [embed], ephemeral: true });
    }

    if (!name) return interaction.reply({ content: 'Give the preset a `name`.', ephemeral: true });

    if (action === 'show') {
        const preset = await loadPreset(guildId, name);
        if (!preset) return interaction.reply({ content: `No preset called **${clip(name, 100)}**.`, ephemeral: true });
        const c = preset.cfg;
        const embed = new EmbedBuilder().setColor(DJ_COLOR).setTitle(`AI DJ preset: ${preset.name}`)
            .setDescription(preset.description ? clip(preset.description, 1000) : 'No description.')
            .addFields(
                { name: 'Prompt', value: clip(c.prompt || '—', 1024) },
                { name: 'Song', value: clip(c.song || '—', 1024), inline: true },
                { name: 'Artist', value: clip(c.artist || '—', 1024), inline: true },
                { name: 'Genre', value: clip(c.genre || '—', 1024), inline: true },
                { name: 'Playlist link', value: clip(c.playlistLink || '—', 1024) },
            )
            .setFooter({ text: `Used ${Number(preset.times_used) || 0} times` });
        return interaction.reply({ embeds: [embed], ephemeral: true });
    }

    if (action === 'delete') {
        return interaction.reply({
            content: await deletePreset(guildId, { name }) ? `🗑️ Deleted the AI DJ preset **${clip(name, 100)}**.` : `No preset called **${clip(name, 100)}**.`,
            ephemeral: true,
        });
    }

    // save
    let cfg = djLibrary.buildPresetConfig({
        prompt: interaction.options.getString('prompt'),
        song: interaction.options.getString('song'),
        artist: interaction.options.getString('artist'),
        genre: interaction.options.getString('genre'),
        playlistLink: interaction.options.getString('playlist_link'),
    });
    let fromSession = false;
    if (!Object.keys(cfg).length) {
        const queue = interaction.client.player?.nodes?.get(guildId);
        const inputs = queue?.metadata?.djMode ? queue.metadata.presetInputs : null;
        cfg = djLibrary.buildPresetConfig(inputs || {});
        fromSession = Object.keys(cfg).length > 0;
        if (!fromSession) {
            return interaction.reply({ content: 'Give at least one of `prompt`, `song`, `artist`, `genre` or `playlist_link` — or run this while a DJ session started with those options is playing to save it.', ephemeral: true });
        }
    }
    const { error, updated } = await savePreset(guildId, { name, description: interaction.options.getString('description'), ...cfg }, interaction.user.id);
    if (error) return interaction.reply({ content: error, ephemeral: true });
    return interaction.reply({
        content: `💾 ${updated ? 'Updated' : 'Saved'} the AI DJ preset **${clip(name, 100)}**${fromSession ? ' from the running DJ session' : ''}: ${djLibrary.describePreset(cfg)}.\nAnyone who can use \`/music dj\` can start it with \`/music dj preset:${clip(name, 100)}\`.`,
        ephemeral: true,
    });
}

// ── blocklist ───────────────────────────────────────────────────────────────

function entryLabel(e) {
    return e.type === 'artist' ? `🎤 **${clip(e.artist, 80)}** (artist)` : `🎵 **${clip(e.title, 80)}**${e.artist ? ` by ${clip(e.artist, 60)}` : ''}`;
}

export async function handleDJBlock(interaction) {
    if (await denyUnlessManager(interaction)) return;
    const action = interaction.options.getString('action');
    const guildId = interaction.guildId;

    if (action === 'list') {
        const entries = await loadBlocklist(guildId);
        if (!entries.length) return interaction.reply({ content: 'The AI DJ blocklist is empty.', ephemeral: true });
        const lines = entries.map(e => `${entryLabel(e)}${e.reason ? ` — _${clip(e.reason, 80)}_` : ''}`);
        const embed = new EmbedBuilder().setColor(DJ_COLOR).setTitle(`AI DJ blocklist (${entries.length})`)
            .setDescription(clip(lines.join('\n'), 4000))
            .setFooter({ text: 'The DJ never queues these. Remove one with /music settings djblock action:Remove' });
        return interaction.reply({ embeds: [embed], ephemeral: true });
    }

    const value = interaction.options.getString('value')?.trim() || '';

    if (action === 'remove') {
        if (!value) return interaction.reply({ content: 'Pick the entry to remove in `value`.', ephemeral: true });
        const id = value.match(/^id:(\d+)$/)?.[1];
        const gone = await unblock(guildId, id ? { id } : { name: value });
        return interaction.reply({
            content: gone ? `✅ Removed ${gone === 1 ? 'that entry' : `${gone} entries`} from the AI DJ blocklist.` : 'Nothing on the blocklist matched that.',
            ephemeral: true,
        });
    }

    // add
    const type = interaction.options.getString('type') || 'song';
    let title = null, artist = interaction.options.getString('artist')?.trim() || null;
    if (value) {
        if (type === 'artist') artist = value; else title = value;
    } else {
        const t = describeTrack(currentTrackOf(interaction));
        if (!t) return interaction.reply({ content: `Name the ${type} to block in \`value\` (or run this while the ${type === 'artist' ? 'artist' : 'song'} is playing).`, ephemeral: true });
        if (type === 'artist') artist = t.artist; else { title = t.title; artist = artist || t.artist || null; }
    }
    if (type === 'artist' && !artist) return interaction.reply({ content: 'The playing track has no artist I can block — name one in `value`.', ephemeral: true });
    const { error, entry, added, removed } = await block(guildId, { type, title, artist, reason: interaction.options.getString('reason') }, interaction.user.id);
    if (error) return interaction.reply({ content: error, ephemeral: true });
    return interaction.reply({
        content: `${added ? '🚫 Added to' : '🚫 Already on'} the AI DJ blocklist: ${entryLabel(entry)}. The DJ will never queue it.`
            + (removed ? `\nRemoved ${removed} queued track${removed === 1 ? '' : 's'} it matched.` : ''),
        ephemeral: true,
    });
}

// ── favourites ──────────────────────────────────────────────────────────────

export async function handleDJFavorite(interaction) {
    if (await denyUnlessManager(interaction)) return;
    const action = interaction.options.getString('action');
    const guildId = interaction.guildId;

    if (action === 'list') {
        const rows = await loadFavorites(guildId);
        if (!rows.length) return interaction.reply({ content: 'No AI DJ favourites yet. When a DJ session starts with no seed, a few favourites (picked by weight) become its seed.', ephemeral: true });
        const lines = rows.map(r => `**${clip(r.song_title, 80)}** by ${clip(r.artist, 60)} · weight ${Number(r.priority) || 1}`);
        const embed = new EmbedBuilder().setColor(DJ_COLOR).setTitle(`AI DJ favourites (${rows.length})`)
            .setDescription(clip(lines.join('\n'), 4000))
            .setFooter({ text: 'Used as the seed when /music dj is started without a prompt, song, artist, genre or preset' });
        return interaction.reply({ embeds: [embed], ephemeral: true });
    }

    const song = interaction.options.getString('song')?.trim() || '';

    if (action === 'remove') {
        if (!song) return interaction.reply({ content: 'Pick the favourite to remove in `song`.', ephemeral: true });
        const id = song.match(/^id:(\d+)$/)?.[1];
        return interaction.reply({ content: await removeFavorite(guildId, id ? { id } : { title: song }) ? '✅ Removed from the AI DJ favourites.' : 'No favourite matched that.', ephemeral: true });
    }

    // add
    let title = song, artist = interaction.options.getString('artist')?.trim() || '', url = null;
    if (!title) {
        const track = currentTrackOf(interaction);
        const t = describeTrack(track);
        if (!t) return interaction.reply({ content: 'Name the `song` (and `artist`) to add, or run this while it is playing.', ephemeral: true });
        title = t.title;
        artist = artist || t.artist;
        url = /^https?:\/\//.test(track?.url || '') ? track.url : null;
    }
    const saved = await addFavorite(guildId, { title, artist, url, weight: interaction.options.getInteger('weight') ?? 1 }, interaction.user.id);
    if (saved.error) return interaction.reply({ content: saved.error, ephemeral: true });
    return interaction.reply({
        content: `${saved.added ? '⭐ Added' : '⭐ Updated'} **${clip(saved.title, 100)}** by ${clip(saved.artist, 80)} (weight ${saved.weight}) in the AI DJ favourites.`,
        ephemeral: true,
    });
}

// ── /music dj helpers ───────────────────────────────────────────────────────

/** Drop blocked tracks from a search result in place (the DJ's playlist-link path). Returns how many went. */
export function stripBlockedFromResult(searchResult, entries) {
    if (!entries?.length || !searchResult?.tracks?.length) return 0;
    const { kept, blocked } = djLibrary.filterBlocked([...searchResult.tracks], entries);
    if (!blocked.length) return 0;
    const playlistTracks = searchResult.playlist?.tracks;
    searchResult.tracks.length = 0;
    searchResult.tracks.push(...kept);
    if (playlistTracks && playlistTracks !== searchResult.tracks) {
        playlistTracks.length = 0;
        playlistTracks.push(...kept);
    }
    return blocked.length;
}

// ── autocomplete ────────────────────────────────────────────────────────────

/**
 * Autocomplete for the DJ library options. Returns true when it answered the interaction.
 *   /music dj preset, /music settings djpreset name  → preset names
 *   /music settings djblock value (Remove)           → blocklist entries
 *   /music settings djfavorite song (Remove)         → favourites
 */
export async function autocomplete(interaction) {
    const group = interaction.options.getSubcommandGroup(false);
    const sub = interaction.options.getSubcommand(false);
    const focused = interaction.options.getFocused(true);
    const typed = String(focused.value || '').toLowerCase();
    const guildId = interaction.guildId;
    const respond = (choices) => interaction.respond(choices.slice(0, 25).map(c => ({ name: clip(c.name, 100), value: clip(c.value, 100) })));

    if ((!group && sub === 'dj' && focused.name === 'preset') || (group === 'settings' && sub === 'djpreset' && focused.name === 'name')) {
        const presets = (await loadPresets(guildId)).sort((a, b) => (b.times_used || 0) - (a.times_used || 0));
        await respond(presets.filter(r => r.name.toLowerCase().includes(typed))
            .map(r => ({ name: `${r.name} — ${djLibrary.describePreset(r.cfg)}`, value: r.name })));
        return true;
    }
    if (group === 'settings' && sub === 'djblock' && focused.name === 'value') {
        if (interaction.options.getString('action') !== 'remove') {
            const t = describeTrack(currentTrackOf(interaction));
            const type = interaction.options.getString('type') || 'song';
            const suggestion = t ? (type === 'artist' ? t.artist : t.title) : '';
            await respond(suggestion && suggestion.toLowerCase().includes(typed) ? [{ name: `Now playing: ${suggestion}`, value: suggestion }] : []);
            return true;
        }
        const entries = await loadBlocklist(guildId);
        await respond(entries.filter(e => `${e.title} ${e.artist}`.toLowerCase().includes(typed))
            .map(e => ({ name: e.type === 'artist' ? `Artist: ${e.artist}` : `Song: ${e.title}${e.artist ? ` — ${e.artist}` : ''}`, value: `id:${e.id}` })));
        return true;
    }
    if (group === 'settings' && sub === 'djfavorite' && focused.name === 'song') {
        if (interaction.options.getString('action') !== 'remove') {
            const t = describeTrack(currentTrackOf(interaction));
            await respond(t?.title && t.title.toLowerCase().includes(typed) ? [{ name: `Now playing: ${t.title}`, value: t.title }] : []);
            return true;
        }
        const rows = await loadFavorites(guildId);
        await respond(rows.filter(r => `${r.song_title} ${r.artist}`.toLowerCase().includes(typed))
            .map(r => ({ name: `${r.song_title} — ${r.artist}`, value: `id:${r.id}` })));
        return true;
    }
    return false;
}
