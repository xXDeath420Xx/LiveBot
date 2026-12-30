/*
 * The AI DJ's lists of a server: presets, songs and artists it must never play, and favourites. They are managed on the AI DJ
 * page (dashboard/routes/api/features/dj-library.js) and with /music settings djpreset, djblock and djfavorite
 * (handlers/music/dj-library.js), and both save here, by the same rules. Matching and prompt wording: core/dj-blocklist.cjs.
 *
 *   loadPresets(guildId) · loadPreset(guildId, name) → { id, name, description, times_used, cfg }       ai_dj_playlists
 *   savePreset(guildId, { name, description, prompt, song, artist, genre, playlistLink }, userId) → { error } | { name, cfg, updated }
 *   deletePreset(guildId, { id } | { name }) → was it there · markPresetUsed(id)
 *   loadBlocklist(guildId) → entries (entryFromRow)                                                  ai_dj_blacklist
 *   block(guildId, { type, title, artist, reason }, userId) → { error } | { entry, added, removed }  removed: queued songs it took out in
 *                                                                                                   this process
 *   unblock(guildId, { id } | { name }) → how many
 *   loadFavorites(guildId) → rows, the heaviest first                                                ai_dj_favorites
 *   addFavorite(guildId, { title, artist, url, weight }, userId) → { error } | { title, artist, weight, added }
 *   removeFavorite(guildId, { id } | { title }) → was it there
 *
 * A change reaches the DJ in whichever process it plays (core/cache-bus.js): it forgets its copy of the lists, and a running
 * session drops the queued songs that were just blocked. Tested in tests/dj-library.test.js.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { publishInvalidate, registerInvalidator } from './cache-bus.js';
import rules from './dj-blocklist.cjs';

const clip = (s, n) => String(s ?? '').trim().slice(0, n);
export const MAX_WEIGHT = 10;

/** In this process (one player and one DJ each). blocked: the row that was just blocked. → queued songs it took out */
function changedHere(guildId, blocked = null) {
    global.djManager?.invalidateDJLibrary?.(guildId);
    const queue = blocked && global.player?.nodes?.get(guildId);
    if (!queue?.metadata?.djMode) return 0;
    const entry = rules.entryFromRow(blocked);
    let removed = 0;
    for (const track of queue.tracks.toArray()) {
        if (rules.blockedBy(track, [entry])) { try { queue.removeTrack(track); removed++; } catch { /* already gone */ } }
    }
    return removed;
}
const BUS = 'core/dj-library.js#changed';
registerInvalidator(BUS, changedHere);
function changed(guildId, blocked = null) {
    publishInvalidate(BUS, [guildId, blocked]);
    return changedHere(guildId, blocked);
}

// ── presets ──

const presetOf = (r) => ({ ...r, cfg: rules.parsePresetConfig(r.config) });

export async function loadPresets(guildId) {
    const [rows] = await pool.execute('SELECT id, name, description, config, times_used FROM ai_dj_playlists WHERE guild_id = ? ORDER BY name', [guildId]);
    return rows.map(presetOf);
}

/** By name, in upper or lower case. */
export async function loadPreset(guildId, name) {
    const [rows] = await pool.execute('SELECT id, name, description, config, times_used FROM ai_dj_playlists WHERE guild_id = ? AND name = ? LIMIT 1', [guildId, clip(name, 100)]);
    return rows[0] ? presetOf(rows[0]) : null;
}

/** Under a name that is taken it replaces that preset. No description (null) keeps the old one, an empty one clears it. */
export async function savePreset(guildId, preset, userId) {
    const name = clip(preset.name, 100), cfg = rules.buildPresetConfig(preset);
    if (!name) return { error: 'Give the preset a name.' };
    if (!Object.keys(cfg).length) return { error: 'Give at least one of prompt, song, artist, genre or playlist link.' };
    const existing = await loadPreset(guildId, name);
    await pool.execute(
        `INSERT INTO ai_dj_playlists (guild_id, name, description, config, created_by) VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE description = COALESCE(VALUES(description), description), config = VALUES(config)`,
        [guildId, name, preset.description == null ? null : clip(preset.description, 1000), JSON.stringify(cfg), userId]);
    logger.info(`[DJ Library] preset "${name}" ${existing ? 'updated' : 'saved'} in ${guildId} by ${userId}`);
    return { name, cfg, updated: !!existing };
}

export async function deletePreset(guildId, { id = null, name = null }) {
    const [r] = await pool.execute(`DELETE FROM ai_dj_playlists WHERE guild_id = ? AND ${id ? 'id' : 'name'} = ?`, [guildId, id ?? clip(name, 100)]);
    return r.affectedRows > 0;
}

export async function markPresetUsed(id) {
    await pool.execute('UPDATE ai_dj_playlists SET times_used = COALESCE(times_used, 0) + 1, last_used = NOW() WHERE id = ?', [id])
        .catch((e) => logger.warn(`[DJ Library] could not count preset use ${id}: ${e.message}`));
}

// ── never play ──

export async function loadBlocklist(guildId) {
    const [rows] = await pool.execute('SELECT id, entry_type, song_identifier, title, artist, reason FROM ai_dj_blacklist WHERE guild_id = ?', [guildId]);
    return rows.map(rules.entryFromRow).filter(Boolean);
}

export async function block(guildId, { type = 'song', title = null, artist = null, reason = null }, userId) {
    const what = type === 'artist' ? 'artist' : 'song';
    const row = { entry_type: what, title: what === 'song' ? clip(title, 255) || null : null, artist: clip(artist, 255) || null };
    if (!(what === 'artist' ? row.artist : row.title)) return { error: `Name the ${what} the DJ must not play.` };
    const entry = rules.entryFromRow(row);
    if (!entry) return { error: 'That is not something I can match: use letters or numbers.' };
    const [r] = await pool.execute(
        `INSERT INTO ai_dj_blacklist (guild_id, song_identifier, entry_type, title, artist, reason, added_by) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE reason = COALESCE(VALUES(reason), reason), title = VALUES(title), artist = VALUES(artist)`,
        [guildId, rules.entryKey(what, row.title, row.artist), what, row.title, row.artist, clip(reason, 255) || null, userId]);
    logger.info(`[DJ Library] blocked ${what} "${row.title ?? row.artist}" in ${guildId} by ${userId}`);
    return { entry, added: r.affectedRows === 1, removed: changed(guildId, row) };
}

/** name: as it was typed; it can be a song or an artist. */
export async function unblock(guildId, { id = null, name = null }) {
    const [r] = id
        ? await pool.execute('DELETE FROM ai_dj_blacklist WHERE guild_id = ? AND id = ?', [guildId, id])
        : await pool.execute('DELETE FROM ai_dj_blacklist WHERE guild_id = ? AND song_identifier IN (?, ?, ?)', [guildId, rules.entryKey('artist', null, name), rules.entryKey('song', name, ''), name]);
    if (r.affectedRows) changed(guildId);
    return r.affectedRows;
}

// ── favourites ──

export async function loadFavorites(guildId) {
    const [rows] = await pool.execute('SELECT id, song_title, artist, url, priority FROM ai_dj_favorites WHERE guild_id = ? ORDER BY priority DESC, id ASC', [guildId]);
    return rows;
}

export async function addFavorite(guildId, { title, artist, url = null, weight = 1 }, userId) {
    const song = clip(title, 255), by = clip(artist, 255), times = Number(weight ?? 1);
    if (!song) return { error: 'Name the song.' };
    if (!by) return { error: 'Give the artist too: the DJ needs it to find similar music.' };
    if (!Number.isInteger(times) || times < 1 || times > MAX_WEIGHT) return { error: `How often it is picked is a number from 1 to ${MAX_WEIGHT}.` };
    const [r] = await pool.execute(
        `INSERT INTO ai_dj_favorites (guild_id, song_title, artist, url, priority, added_by) VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE priority = VALUES(priority), url = COALESCE(VALUES(url), url)`, [guildId, song, by, url, times, userId]);
    changed(guildId);
    return { title: song, artist: by, weight: times, added: r.affectedRows === 1 };
}

export async function removeFavorite(guildId, { id = null, title = null }) {
    const [r] = await pool.execute(`DELETE FROM ai_dj_favorites WHERE guild_id = ? AND ${id ? 'id' : 'song_title'} = ?`, [guildId, id ?? clip(title, 255)]);
    if (r.affectedRows) changed(guildId);
    return r.affectedRows > 0;
}

export default { loadPresets, loadPreset, savePreset, deletePreset, markPresetUsed, loadBlocklist, block, unblock, loadFavorites, addFavorite, removeFavorite, MAX_WEIGHT };
