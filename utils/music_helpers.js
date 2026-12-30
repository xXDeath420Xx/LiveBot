import { registerInvalidator, publishInvalidate } from '../core/cache-bus.js';
import pool from './db.js';
import { PermissionsBitField } from 'discord.js';
import logger from './logger.js';
import { EMPTY_IDLE_MS } from '../core/music-leave-policy.js';
import { peopleIn } from '../core/voice-people.js';

const configCache = new Map();
setInterval(() => {
    configCache.clear();
}, 5 * 60 * 1000).unref(); // a cache sweep never keeps the process (or a test) alive

/**
 * Get full music config for a guild
 */
async function getMusicConfig(guildId) {
    let config = configCache.get(guildId);
    if (config === undefined) {
        const [dbConfigRows] = await pool.execute(
            'SELECT * FROM music_config WHERE guild_id = ?',
            [guildId]
        );
        config = dbConfigRows[0] || null;
        configCache.set(guildId, config);
    }
    return config;
}

/** Save music settings, also for a server that has none yet. Music itself is not switched on by that: see musicOffNote. */
async function updateMusicConfig(guildId, updates) {
    const keys = Object.keys(updates);   // column names from our own code, never from a person
    await pool.execute(
        `INSERT INTO music_config (guild_id, ${keys.join(', ')}) VALUES (?${', ?'.repeat(keys.length)})
         ON DUPLICATE KEY UPDATE ${keys.map(key => `${key} = VALUES(${key})`).join(', ')}`,
        [guildId, ...Object.values(updates)]
    );
    invalidateMusicConfigCache(guildId);
}

const site = () => (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/$/, '');
const musicPage = (guildId) => `<${site()}/manage/${guildId}?page=music>`;

/** What a person typed to find a song. Never a path: the player also reads the bot's own sound files, by their full path. */
const typedSong = (text) => String(text ?? '').trim().replace(/^[/\\]+/, '');

/** The web player (core/music-web.js): on when an admin switched it on under Music on the dashboard, and Music itself is on. */
const webPlayerOn = (config) => !!config?.enabled && Number(config.web_player) === 1;
const webPlayerUrl = (guildId) => `${site()}/player/${guildId}`;

/** For replies that a music setting was saved: a sentence when Music itself is still off, else ''. */
async function musicOffNote(guildId) {
    if ((await getMusicConfig(guildId))?.enabled) return '';
    return `\n\nMusic is still off in this server, so this has no effect yet. An admin can switch it on here: ${musicPage(guildId)}`;
}

/**
 * Check if 24/7 mode is enabled for a guild
 */
async function is247Enabled(guildId) {
    const config = await getMusicConfig(guildId);
    return config?.twenty_four_seven === 1;
}

/**
 * Check if autoplay is enabled for a guild
 */
async function isAutoplayEnabled(guildId) {
    const config = await getMusicConfig(guildId);
    return config?.autoplay_enabled === 1;
}

/**
 * Get autoplay source: 'ai' (Gemini) or 'youtube', the stored name for similar songs (core/music-autoplay.js)
 */
async function getAutoplaySource(guildId) {
    const config = await getMusicConfig(guildId);
    return config?.autoplay_source || 'youtube';
}

/**
 * Get request channel ID for a guild
 */
async function getRequestChannel(guildId) {
    const config = await getMusicConfig(guildId);
    return config?.request_channel_id || null;
}

/**
 * Check if vote skip is enabled
 */
async function isVoteSkipEnabled(guildId) {
    const config = await getMusicConfig(guildId);
    return config?.vote_skip_enabled === 1;
}

/**
 * Get vote skip percentage threshold
 */
async function getVoteSkipPercentage(guildId) {
    const config = await getMusicConfig(guildId);
    return config?.vote_skip_percentage || 50;
}


/** The ids in "Only in these channels" on the Music page that still exist. None: music commands work everywhere. */
function musicChannelIds(config, guild) {
    let ids = [];
    try { ids = JSON.parse(config.text_channel_ids || '[]'); } catch { /* nothing usable is stored */ }
    const known = guild.channels?.cache;
    return ids.map(String).filter(id => !known?.size || known.has(id));   // a deleted channel must not lock music everywhere
}

/** Does nobody else hear what this member changes? Alone in the bot's channel, or alone while nobody listens to the bot. */
function isAloneWithMusic(member, guild) {
    const own = member.voice?.channel?.id;
    if (!own || peopleIn(guild, own).length > 1) return false;
    const bots = guild.members?.me?.voice?.channel?.id;
    return !bots || bots === own || peopleIn(guild, bots).length === 0;
}

/**
 * May this member use music here: the Music switch, "Only in these channels" and the DJ role.
 *   requireDJ: false   for what every listener may do even when a DJ role is set: starting a vote to skip, seeing the queue
 *   anyChannel: true   for places the server has chosen itself: the player panel and the song request channel
 * `interaction` may be a message as well.
 */
async function checkMusicPermissions(interaction, { requireDJ = true, anyChannel = false } = {}) {
    const { guild, member } = interaction;
    const config = await getMusicConfig(guild.id);

    if (!config || !config.enabled) {
        return { permitted: false, off: true, message: `The music system is disabled on this server. An admin can switch it on under Music on the dashboard: ${musicPage(guild.id)}` };
    }

    const only = anyChannel ? [] : musicChannelIds(config, guild);
    const parent = interaction.channel?.isThread?.() ? interaction.channel.parentId : null;
    if (only.length > 0 && !only.includes(interaction.channelId) && !only.includes(parent)) {
        return {
            permitted: false,
            message: `Music commands can only be used in the following channels: ${only.map(id => `<#${id}>`).join(', ')}.`
        };
    }

    // The DJ role limits who controls playback, not who may ask the room to skip (H-667).
    const djRoleId = config.dj_role_id;
    if (!requireDJ || !djRoleId) return { permitted: true };

    if (member.roles.cache.has(djRoleId) || member.permissions.has(PermissionsBitField.Flags.Administrator) || isAloneWithMusic(member, guild)) {
        return { permitted: true };
    }
    // Bot owner / super admin always has access
    try {
        const { isSuperAdmin } = await import('./constants.js');
        if (isSuperAdmin(member.id)) return { permitted: true };
    } catch {}

    return {
        permitted: false,
        message: `You need the <@&${djRoleId}> role to control music here. Administrators can too, and anyone who is alone with the music.`
    };
}

/**
 * The AI DJ switch. ai_dj_config.enabled is the only one: the Music page's AI DJ switch and the AI DJ
 * page both write it (H-667; music_config.dj_enabled is no longer read).
 */
async function isAIDJEnabled(guildId) {
    const [rows] = await pool.execute('SELECT enabled FROM ai_dj_config WHERE guild_id = ?', [guildId]);
    return Number(rows[0]?.enabled) === 1;
}

/** Who may start an AI DJ session (/music dj, the panel's Start DJ form): the music checks, then the AI DJ switch. */
async function checkAIDJAccess(interaction, opts = {}) {
    const music = await checkMusicPermissions(interaction, opts);
    if (!music.permitted) return music;
    if (!(await isAIDJEnabled(interaction.guild.id))) {
        return { permitted: false, message: 'The AI DJ is not enabled on this server. An admin can switch it on in the dashboard.' };
    }
    return { permitted: true };
}

// Helper function to get the player instance for a specific client
// Accepts either a client object or an interaction object
function useMainPlayer(clientOrInteraction) {
    if (!clientOrInteraction) {
        // Fallback to global player for backward compatibility
        return global.player;
    }

    // If it's an interaction, get the client from it
    const client = clientOrInteraction.client || clientOrInteraction;

    // Return the client-specific player (works for both default and custom bots)
    return client.player || global.player;
}

/**
 * Invalidate the cached music config for a guild.
 * Call this after directly writing to the music_config table outside of updateMusicConfig().
 */
function invalidateMusicConfigCacheInProcess(guildId) {
    configCache.delete(guildId);
}

/**
 * The leave-related nodeOptions for a new queue.
 *
 * Leaving voice is decided by core/music-leave-policy.js (stay while music plays, with 24/7 on, or while a
 * voice tool needs the connection; otherwise leave as soon as the queue ends), so discord-player's own
 * leave timers are always off — they only dropped the connection and left a zombie queue behind, and
 * could not see transcription, the chat reader or a recording. The policy's queueCreate / playerStart
 * hooks apply the same values to every queue; these keep a freshly created one consistent from the start.
 *
 * Kept async with the guildId parameter: callers spread it into nodeOptions. Music that a person starts uses
 * getPlayOptions, which adds the volume.
 *
 * @param {string} _guildId
 * @returns {Promise<{leaveOnEmpty:false, leaveOnEnd:false, leaveOnStop:false, pauseOnEmpty:false, leaveOnEmptyCooldown:number}>}
 */
async function getLeaveOptions(_guildId) {
    return {
        leaveOnEmpty: false,
        leaveOnEnd: false,
        leaveOnStop: false,
        pauseOnEmpty: false,
        leaveOnEmptyCooldown: EMPTY_IDLE_MS
    };
}

export const DEFAULT_START_VOLUME = 80;

/**
 * The nodeOptions every start of music shares: the start volume from the Music page (migration 582) and getLeaveOptions.
 * discord-player ignores nodeOptions for a queue that is there already (24/7, the chat reader), so an idle one gets the
 * chosen volume here. The AI DJ has its own volume on its own page.
 */
async function getPlayOptions(player, guildId) {
    const chosen = Number((await getMusicConfig(guildId))?.start_volume) || null;
    const queue = player?.nodes?.get(guildId);
    if (chosen && queue && !queue.currentTrack && !queue.tracks?.size) queue.node?.setVolume?.(chosen);
    return { volume: chosen ?? DEFAULT_START_VOLUME, ...(await getLeaveOptions(guildId)) };
}

export {
    musicOffNote,
    webPlayerOn,
    webPlayerUrl,
    typedSong,
    getPlayOptions,
    isAIDJEnabled,
    checkAIDJAccess,
    checkMusicPermissions,
    useMainPlayer,
    getMusicConfig,
    updateMusicConfig,
    invalidateMusicConfigCache,
    is247Enabled,
    getLeaveOptions,
    isAutoplayEnabled,
    getAutoplaySource,
    getRequestChannel,
    isVoteSkipEnabled,
    getVoteSkipPercentage
};

// Every process drops its copy when any process invalidates (cache bus (reliability phase 2), core/cache-bus.js).
function invalidateMusicConfigCache(...args) { const r = invalidateMusicConfigCacheInProcess(...args); publishInvalidate('utils/music_helpers.js#invalidateMusicConfigCache', args); return r; }
registerInvalidator('utils/music_helpers.js#invalidateMusicConfigCache', invalidateMusicConfigCacheInProcess);
