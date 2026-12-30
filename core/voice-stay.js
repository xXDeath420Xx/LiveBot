/**
 * Stay in voice (2026-12-29): one place to keep the bot in a voice channel, for servers that use it
 * for the chat reader, live captions or translated captions rather than (or as well as) music.
 *
 * ONE SETTING, NOT TWO. Staying was two music_config columns that the Music page, /music settings 247
 * and /music settings camp each edited separately: `twenty_four_seven` (whether) and
 * `default_voice_channel_id` (where; camp only happens with 24/7 on, core/voice-camp-manager.js).
 * They read here as one choice, and every editor (this page, /voice stay, the /music commands)
 * writes both columns together through setStay, so no combination is left that does nothing:
 *
 *   off      twenty_four_seven 0, channel NULL   leave when nothing needs voice (core/music-leave-policy.js)
 *   last     twenty_four_seven 1, channel NULL   stay wherever it was last used
 *   channel  twenty_four_seven 1, channel <id>   stay in that channel, and go back to it after music
 *
 * AUTO CAPTIONS (off by default, guild_feature_config 'voice_stay' { autoCaptions }): with a stay
 * channel, the first person joining it starts a live-captions session (core/voice-transcription-
 * manager.js) exactly as /voice transcribe start would: everyone is told, opt-outs are honoured, and the
 * session ends a minute after the room empties, posting the transcript. Someone stopping it by hand
 * (/voice transcribe stop) holds auto-start off until the room has emptied, so it is not restarted
 * over them; a bot restart does not lift that (the last session's end_reason says it was stopped by
 * hand). A failed start (speech service offline, captions not allowed) waits FAIL_BACKOFF_MS.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { registerInvalidator, publishInvalidate } from './cache-bus.js';
import { peopleIn } from './voice-people.js';

export const FEATURE_KEY = 'voice_stay';
export const MODES = Object.freeze(['off', 'last', 'channel']);
export const FAIL_BACKOFF_MS = 10 * 60_000;
const SETTINGS_TTL_MS = 60_000;
const LOG = '[VoiceStay]';

const truthy = v => v === 1 || v === true || v === '1';

// ── the stay choice ─────────────────────────────────────────────────────────────────

/** music_config row (or null) -> { mode, channelId }. A saved channel with 24/7 off is "off". */
export function modeFrom(row) {
    if (!row || !truthy(row.twenty_four_seven)) return { mode: 'off', channelId: null };
    const id = row.default_voice_channel_id ? String(row.default_voice_channel_id) : null;
    return id ? { mode: 'channel', channelId: id } : { mode: 'last', channelId: null };
}

/** { mode, channelId } -> the two music_config columns. Throws on a mode or channel that cannot be saved. */
export function columnsFor(mode, channelId = null) {
    if (!MODES.includes(mode)) throw new Error(`Unknown stay mode "${mode}"`);
    if (mode === 'channel') {
        if (!/^\d{17,20}$/.test(String(channelId || ''))) throw new Error('Pick a voice channel to stay in.');
        return { twenty_four_seven: 1, default_voice_channel_id: String(channelId) };
    }
    return { twenty_four_seven: mode === 'last' ? 1 : 0, default_voice_channel_id: null };
}

/** The current choice, read from the database (not the music cache: this must be right, not fast). */
export async function getStay(guildId, { db = pool } = {}) {
    const [rows] = await db.execute('SELECT twenty_four_seven, default_voice_channel_id FROM music_config WHERE guild_id = ?', [String(guildId)]);
    return modeFrom(rows[0] || null);
}

/** Save the choice (both columns together) and drop every process's cached music config. */
export async function setStay(guildId, mode, channelId = null, { db = pool } = {}) {
    const cols = columnsFor(mode, channelId);
    await db.execute(
        `INSERT INTO music_config (guild_id, twenty_four_seven, default_voice_channel_id) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE twenty_four_seven = VALUES(twenty_four_seven), default_voice_channel_id = VALUES(default_voice_channel_id)`,
        [String(guildId), cols.twenty_four_seven, cols.default_voice_channel_id]);
    try {
        const { invalidateMusicConfigCache } = await import('../utils/music_helpers.js');
        invalidateMusicConfigCache(String(guildId));
    } catch (err) { logger.warn(`${LOG} could not invalidate the music config cache: ${err.message}`); }
    return modeFrom(cols);
}

/** One line for replies and the dashboard. */
export function describeStay({ mode, channelId }) {
    if (mode === 'channel') return `stays in <#${channelId}>, and goes back there after music`;
    if (mode === 'last') return 'stays wherever it was last used';
    return 'leaves voice when nothing needs it';
}

/**
 * Act on a new choice now, where this process runs the server's bot (otherwise the 2-minute camp
 * reconciler and the leave sweep catch up). Never interrupts music: a playing queue is left where it is
 * and returns to the channel when it ends (core/voice-camp-manager.js returnToCamp).
 * @returns {Promise<string>} what happened, for the reply ('' when nothing could be done here)
 */
export async function applyStayNow(guildId, stay, { client = null } = {}) {
    try {
        const camp = await import('./voice-camp-manager.js');
        const owner = camp.localClientFor(guildId, client);
        const guild = owner?.guilds?.cache?.get(String(guildId));
        if (!guild) return '';
        const player = owner.player || global.player;
        const queue = player?.nodes?.get(String(guildId));
        const busy = !!(queue?.isPlaying?.() || queue?.tracks?.size > 0);
        const where = guild.members.me?.voice?.channelId ?? null;

        if (stay.mode === 'channel') {
            if (where === stay.channelId) return ' It is already there.';
            if (busy) return ' It moves there when the music ends.';
            await camp.rejoinCamp(owner, player, String(guildId));
            const now = guild.members.me?.voice?.channelId ?? null;
            return now === stay.channelId ? ' It has joined.' : ' It joins within two minutes.';
        }
        if (stay.mode === 'off' && queue && where) {
            const { manageLeave, leaveIfIdle } = await import('./music-leave-policy.js');
            manageLeave(queue);
            const left = await leaveIfIdle(queue, { reason: 'stay in voice turned off', player });
            return left ? ' It has left voice.' : ' It stays while something is still using voice.';
        }
        return '';
    } catch (err) {
        logger.warn(`${LOG} applying the new choice in ${guildId} failed: ${err.message}`);
        return '';
    }
}

// ── auto captions settings ───────────────────────────────────────────────────────────

export const DEFAULT_SETTINGS = Object.freeze({ autoCaptions: false });
const settingsCache = new Map();   // guildId -> { value, expires }

export function settingsFrom(stored) {
    let s = stored;
    if (typeof s === 'string') { try { s = JSON.parse(s); } catch { s = null; } }
    return { autoCaptions: !!(s && s.autoCaptions === true) };
}

export async function getSettings(guildId, { db = pool, fresh = false } = {}) {
    const id = String(guildId);
    const hit = settingsCache.get(id);
    if (!fresh && hit && hit.expires > Date.now()) return hit.value;
    let value = { ...DEFAULT_SETTINGS };
    try {
        const [rows] = await db.execute('SELECT config FROM guild_feature_config WHERE guild_id = ? AND feature_key = ?', [id, FEATURE_KEY]);
        value = settingsFrom(rows[0]?.config ?? null);
    } catch (err) {
        logger.warn(`${LOG} could not read settings for ${id}: ${err.message}`);
        if (hit) return hit.value;
    }
    settingsCache.set(id, { value, expires: Date.now() + SETTINGS_TTL_MS });
    return value;
}

export async function saveSettings(guildId, patch, by = null, { db = pool } = {}) {
    const value = settingsFrom({ ...(await getSettings(guildId, { db, fresh: true })), ...patch });
    await db.execute(
        `INSERT INTO guild_feature_config (guild_id, feature_key, config, updated_by) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE config = VALUES(config), updated_by = VALUES(updated_by)`,
        [String(guildId), FEATURE_KEY, JSON.stringify(value), by]);
    invalidateStaySettings(String(guildId));
    return value;
}

function invalidateStaySettingsInProcess(guildId) { settingsCache.delete(String(guildId)); }
// Every process drops its copy (the dashboard saves, a custom-bot worker may be the one that acts).
export function invalidateStaySettings(...args) { const r = invalidateStaySettingsInProcess(...args); publishInvalidate('core/voice-stay.js#invalidateStaySettings', args); return r; }
registerInvalidator('core/voice-stay.js#invalidateStaySettings', invalidateStaySettingsInProcess);

// ── auto captions ───────────────────────────────────────────────────────────────────

const suppressed = new Set();   // guildIds stopped by hand; cleared once the stay channel empties
const recalled = new Set();     // guildIds whose stop by hand before the last restart has been looked up
const backoff = new Map();      // guildId -> ms before which no start is tried again
const starting = new Set();     // guildIds with a start in flight (several people joining at once)

/** Someone stopped captions by hand: do not start them again until the room has emptied. */
export function suppressAutoCaption(guildId) { suppressed.add(String(guildId)); }

/**
 * Pure decision. Starts only with the bot already sitting in the stay channel, so it never moves the
 * bot away from music or another channel.
 * @returns {'start'|'clear'|null} clear = the room is empty: forget a manual stop and any back-off
 */
export function decideAutoCaption({ autoCaptions, stayChannelId, botChannelId, humans, hasSession, allowed, isSuppressed, backoffUntil = 0, now = Date.now() }) {
    if (!autoCaptions || !stayChannelId) return null;
    if (humans === 0) return 'clear';
    if (hasSession || isSuppressed || !allowed) return null;
    if (botChannelId !== stayChannelId) return null;
    if (backoffUntil > now) return null;
    return 'start';
}

/** Check one server (voice events and the reconciler call this). Never throws. */
export async function maybeAutoCaption(client, guild) {
    const guildId = guild?.id;
    if (!guildId || starting.has(guildId)) return false;
    try {
        const settings = await getSettings(guildId);
        if (!settings.autoCaptions) return false;
        const camp = await import('./voice-camp-manager.js');
        if (camp.localClientFor(guildId, client) !== client) return false;   // another bot serves this server
        const stayChannelId = await camp.getCampChannelId(guildId);
        const channel = stayChannelId ? guild.channels.cache.get(stayChannelId) : null;
        if (!channel) return false;
        const humans = peopleIn(guild, channel.id).length;
        const tm = await import('./voice-transcription-manager.js');
        // The first look since the bot started: people are in the room, and the last session was stopped by hand, so it
        // stays stopped until they have all left. When that cannot be read, nothing starts and the next look asks again.
        if (!recalled.has(guildId)) {
            if (humans > 0 && await tm.lastStoppedByHand(guildId)) suppressed.add(guildId);
            recalled.add(guildId);
        }
        const cfg = await tm.getTranscriptionConfig(guildId);
        const verdict = decideAutoCaption({
            autoCaptions: true, stayChannelId, humans,
            botChannelId: guild.members.me?.voice?.channelId ?? null,
            hasSession: !!tm.getSession(guildId),
            allowed: truthy(cfg.enabled),
            isSuppressed: suppressed.has(guildId),
            backoffUntil: backoff.get(guildId) || 0,
        });
        if (verdict === 'clear') { suppressed.delete(guildId); backoff.delete(guildId); return false; }
        if (verdict !== 'start') return false;

        starting.add(guildId);
        try {
            // Captions go to the dashboard's caption channel, else this voice channel's own chat.
            await tm.startSession({ client, channel, starter: guild.members.me, captionChannel: channel });
            logger.info(`${LOG} live captions started automatically in ${guildId} #${channel.name}`);
            return true;
        } catch (err) {
            backoff.set(guildId, Date.now() + FAIL_BACKOFF_MS);
            logger.info(`${LOG} automatic captions not started in ${guildId}: ${err.message} (next try in ${FAIL_BACKOFF_MS / 60000} min)`);
            return false;
        } finally {
            starting.delete(guildId);
        }
    } catch (err) {
        logger.warn(`${LOG} auto-caption check failed in ${guildId}: ${err.message}`);
        return false;
    }
}

/** Every server with auto captions on whose bot runs in this process (the 2-minute reconciler). */
export async function sweepAutoCaptions({ db = pool } = {}) {
    let rows = [];
    try {
        [rows] = await db.query('SELECT guild_id, config FROM guild_feature_config WHERE feature_key = ?', [FEATURE_KEY]);
    } catch (err) { logger.warn(`${LOG} sweep could not list servers: ${err.message}`); return 0; }
    const camp = await import('./voice-camp-manager.js');
    let started = 0;
    for (const r of rows) {
        if (!settingsFrom(r.config).autoCaptions) continue;
        const client = camp.localClientFor(r.guild_id, null);
        const guild = client?.guilds?.cache?.get(String(r.guild_id));
        if (guild && await maybeAutoCaption(client, guild)) started++;
    }
    return started;
}

/** Tests only. */
export function _resetForTests() { suppressed.clear(); recalled.clear(); backoff.clear(); starting.clear(); settingsCache.clear(); }
export function _isSuppressed(guildId) { return suppressed.has(String(guildId)); }

export default {
    modeFrom, columnsFor, getStay, setStay, describeStay, applyStayNow,
    getSettings, saveSettings, settingsFrom, decideAutoCaption, maybeAutoCaption, sweepAutoCaptions, suppressAutoCaption,
};
