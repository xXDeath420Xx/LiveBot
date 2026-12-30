/*
 * A member's own playlists in a server (table user_playlists): /music playlist (handlers/music/playlist.js) and the web
 * player (dashboard/routes/music-player.js) read and change them here. Only the owner's lists are ever found.
 * A song is { title, url, author?, seconds?, thumbnail? }.
 * Tested in tests/music-playlists.test.js.
 */
import pool from '../utils/db.js';
import { getMusicConfig } from '../utils/music_helpers.js';

export const NAME_MAX = 100;   // the longest Discord can suggest while somebody types
const clip = (v, n) => { const s = String(v ?? '').trim(); return s ? s.slice(0, n) : null; };
const link = (v) => (/^https?:\/\/\S+$/i.test(String(v ?? '')) ? String(v).slice(0, 1000) : null);

/** What went wrong, in words for the member. */
export class PlaylistError extends Error {}

/** Per-server limits from the dashboard's Music page (music_config); null = no limit. */
export async function playlistLimits(guildId) {
    const config = await getMusicConfig(guildId).catch(() => null);
    const positive = (v) => (Number(v) > 0 ? Number(v) : null);
    return { maxPlaylists: positive(config?.max_playlists_per_user), maxSongs: positive(config?.max_songs_per_playlist) };
}

/** A track, or what a page sent, as a song to keep; null without a link that can be played again. */
export function songOf(track) {
    const url = link(track?.url);
    if (!url) return null;
    const seconds = Math.round(Number(track.seconds)) || 0;
    return {
        title: clip(track.title, 300) || 'Unknown', url,
        ...(clip(track.author, 200) ? { author: clip(track.author, 200) } : {}),
        ...(seconds > 0 && seconds < 360_000 ? { seconds } : {}),
        ...(link(track.thumbnail) ? { thumbnail: link(track.thumbnail) } : {}),
    };
}

function parsed(row) {
    let songs = [];
    try { songs = JSON.parse(row.songs || '[]'); } catch { /* nothing usable is stored */ }
    return { id: Number(row.playlist_id), name: row.name, songs: Array.isArray(songs) ? songs.filter((s) => s && s.url) : [] };
}

export async function listPlaylists(guildId, userId) {
    const [rows] = await pool.execute('SELECT playlist_id, name, songs FROM user_playlists WHERE guild_id = ? AND user_id = ? ORDER BY name', [guildId, userId]);
    return rows.map(parsed);
}

/** By name (the command) or by number (the page). */
export async function getPlaylist(guildId, userId, which) {
    const byId = typeof which === 'number';
    const [rows] = await pool.execute(
        `SELECT playlist_id, name, songs FROM user_playlists WHERE guild_id = ? AND user_id = ? AND ${byId ? 'playlist_id' : 'name'} = ?`, [guildId, userId, which]);
    if (!rows.length) throw new PlaylistError(byId ? 'That playlist is not there any more.' : `You don't have a playlist named **${which}**.`);
    return parsed(rows[0]);
}

function goodName(value) {
    const name = clip(value, NAME_MAX);
    if (!name) throw new PlaylistError('Give the playlist a name.');
    return name;
}
const taken = (name) => (err) => { if (err.code === 'ER_DUP_ENTRY') throw new PlaylistError(`You already have a playlist named **${name}**.`); throw err; };

export async function createPlaylist(guildId, userId, value) {
    const name = goodName(value);
    const { maxPlaylists } = await playlistLimits(guildId);
    if (maxPlaylists) {
        const [[{ count }]] = await pool.execute('SELECT COUNT(*) AS count FROM user_playlists WHERE guild_id = ? AND user_id = ?', [guildId, userId]);
        if (Number(count) >= maxPlaylists) throw new PlaylistError(`You can have at most **${maxPlaylists}** playlists on this server. Delete one first.`);
    }
    const [r] = await pool.execute('INSERT INTO user_playlists (guild_id, user_id, name, songs) VALUES (?,?,?,?)', [guildId, userId, name, '[]']).catch(taken(name));
    return { id: Number(r?.insertId), name, songs: [] };
}

export async function renamePlaylist(guildId, userId, id, value) {
    const name = goodName(value);
    const list = await getPlaylist(guildId, userId, id);
    await pool.execute('UPDATE user_playlists SET name = ? WHERE playlist_id = ? AND user_id = ?', [name, list.id, userId]).catch(taken(name));
    return { ...list, name };
}

/** @returns {Promise<boolean>} false: there was none */
export async function deletePlaylist(guildId, userId, which) {
    const byId = typeof which === 'number';
    const [r] = await pool.execute(`DELETE FROM user_playlists WHERE guild_id = ? AND user_id = ? AND ${byId ? 'playlist_id' : 'name'} = ?`, [guildId, userId, which]);
    return r.affectedRows > 0;
}

const save = (list, userId) => pool.execute('UPDATE user_playlists SET songs = ? WHERE playlist_id = ? AND user_id = ?', [JSON.stringify(list.songs), list.id, userId]);

/** Add songs at the end, as many as fit. @returns {Promise<{ list, added: number, left: number }>} left: no room for these */
export async function addToPlaylist(guildId, userId, which, tracks) {
    const songs = [].concat(tracks).map(songOf).filter(Boolean);
    if (!songs.length) throw new PlaylistError('That cannot be saved: it has no link.');
    const list = await getPlaylist(guildId, userId, which);
    const { maxSongs } = await playlistLimits(guildId);
    const room = maxSongs ? Math.max(0, maxSongs - list.songs.length) : Infinity;
    if (!room) throw new PlaylistError(`**${list.name}** is full (${maxSongs} songs max on this server).`);
    const fits = songs.slice(0, room);
    list.songs.push(...fits);
    await save(list, userId);
    return { list, added: fits.length, left: songs.length - fits.length };
}

/** Remove the song at `index` (from 0). `url` makes sure that it is still the one the member saw. */
export async function removeFromPlaylist(guildId, userId, which, index, url = null) {
    const list = await getPlaylist(guildId, userId, which);
    const song = Number.isInteger(index) ? list.songs[index] : null;
    if (!song || (url && song.url !== url)) throw new PlaylistError(url ? 'That song is not there any more.' : 'Invalid song position.');
    list.songs.splice(index, 1);
    await save(list, userId);
    return { list, song };
}
