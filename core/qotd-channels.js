/*
 * The channels a server has for Question of the Day (qotd_channels): adding, changing and removing them. One set of rules for /qotd, the
 * page (core/page-lists/qotd.js) and the setup wizard. When a channel posts is in core/qotd-schedule.js, what it posts in core/qotd-poster.js.
 *
 *   source_mode       library: the shared questions. deck: only the server's deck. mixed: the deck first, then the library
 *   schedule_set_at   when the channel was added, moved to another time or switched on: a time before that was not missed (migration 705)
 */
import pool from '../utils/db.js';
import { getGuildTimezone } from '../utils/guild-timezone.js';
import { deckOf } from './qotd-decks.js';
import { isValidTimeZone, normaliseTime, parseDays } from './qotd-schedule.js';

/** A stored JSON array, or an array, as a list of texts. */
export function listOf(v) {
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return []; } }
    return Array.isArray(v) ? v.map(String) : [];
}
const asJson = (v) => { const list = listOf(v); return [list.length ? JSON.stringify(list) : null]; };
const text = (max) => (v) => [String(v ?? '').trim().slice(0, max) || null];
const flag = (v) => [v ? 1 : 0];
const oneOf = (values, why) => (v) => (values.includes(v) ? [v] : [null, why]);
const whole = (min, max, why) => (v) => { const n = Math.trunc(Number(v)); return n >= min && n <= max ? [n] : [null, why]; };

/** What can be changed, and how it is checked: [the value to save], or [null, why not]. */
const FIELDS = {
    enabled: flag,
    schedule_type: oneOf(['daily', 'weekly', 'custom'], 'Schedule must be daily, weekly or custom.'),
    schedule_days: (v) => { const days = parseDays(v); return [days.length ? JSON.stringify(days) : null]; },
    schedule_time: (v) => { const time = normaliseTime(v); return time ? [time] : [null, 'Time must be 24-hour HH:MM, e.g. 09:30.']; },
    timezone: (v) => (isValidTimeZone(v) ? [v] : [null, `"${v}" is not a timezone. Use a name like America/Los_Angeles.`]),
    custom_interval_minutes: (v) => (v === null || v === '' ? [null] : whole(15, 10080, 'Custom interval must be 15 minutes to 7 days.')(v)),
    source_mode: oneOf(['library', 'deck', 'mixed'], 'Questions come from the library, a deck, or both.'),
    active_deck_id: (v) => (v ? whole(1, 2_147_483_647, 'Choose a deck.')(v) : [null]),
    mode: oneOf(['random', 'sequential'], 'The order is random or as in the deck.'),
    post_format: oneOf(['question', 'poll', 'mixed'], 'Post questions, polls or both.'),
    poll_duration_hours: whole(1, 768, 'Discord lets a poll run from 1 hour to 32 days.'),
    poll_multiselect: flag,
    theme_blocklist: asJson,
    repeat_window_days: whole(7, 730, 'Choose 7 to 730 days before a question may come again.'),
    embed_title: text(255),
    embed_description: text(2048),   // the small line under the question; Discord's limit
    embed_color: (v) => (!v ? [null] : /^#[0-9a-f]{6}$/i.test(v) ? [v] : [null, 'Use a colour like #5865F2.']),
    ping_role_ids: asJson,
    thread_enabled: flag,
    thread_name: text(100),
    pin_message: flag,
};
const TIMES = { schedule_type: String, schedule_days: (v) => parseDays(v).join(), schedule_time: String, timezone: String, custom_interval_minutes: (v) => String(v ?? '') };

/** Whether a channel that is changed from `row` to `next` waits for its next time from now on: it was moved, or switched on again. */
export const startsAnew = (row, next) => (!!Number(next.enabled) && !Number(row.enabled)) || Object.entries(TIMES).some(([key, plain]) => plain(row[key]) !== plain(next[key]));

/**
 * The Question of the Day page's "Enabled" switch (feature-config qotd.enabled). On unless saved
 * off, the spec default. Off: the scheduler posts in none of the server's channels.
 */
export function qotdSwitchOn(cfg) {
    const v = cfg?.enabled;
    return !(v === 0 || v === false || v === '0' || v === 'false');
}

/** Whether scheduled questions may post in this server (qotdSwitchOn on its saved settings). */
export async function qotdEnabledFor(guildId) {
    const { getConfig } = await import('./feature-config.js');
    return qotdSwitchOn(await getConfig('qotd', guildId).catch(() => ({})));
}

export async function channelsOf(guildId) {
    return (await pool.execute('SELECT * FROM qotd_channels WHERE guild_id = ? ORDER BY created_at, channel_id', [String(guildId)]))[0];
}
export async function channelRow(guildId, channelId) {
    return (await pool.execute('SELECT * FROM qotd_channels WHERE channel_id = ? AND guild_id = ?', [String(channelId), String(guildId)]))[0][0] ?? null;
}

/**
 * Values a new qotd_channels row starts with, from the server's saved defaults (Question of the Day page, "For new channels"). The time
 * zone is the server's own (General settings).
 */
export async function newChannelDefaults(guildId) {
    const { getConfig } = await import('./feature-config.js');
    const cfg = await getConfig('qotd', guildId).catch(() => ({}));
    let type = cfg.default_schedule_type === 'interval' ? 'custom' : cfg.default_schedule_type;
    if (!['daily', 'weekly'].includes(type)) type = 'daily'; // an interval needs a length; daily is the safe start
    const days = parseDays(cfg.default_schedule_days);
    if (type === 'weekly' && !days.length) days.push('monday');
    const zone = await getGuildTimezone(guildId);
    const roles = listOf(cfg.default_ping_roles || '[]');
    return {
        schedule_type: type,
        schedule_time: normaliseTime(cfg.default_schedule_time) || '09:00:00',
        schedule_days: days.length ? JSON.stringify(days) : null,
        timezone: isValidTimeZone(zone) ? zone : 'UTC',   // an old fixed offset (UTC-7) is no timezone
        mode: cfg.default_mode === 'sequential' ? 'sequential' : 'random',
        ping_role_ids: roles.length ? JSON.stringify(roles) : null,
        embed_color: /^#[0-9a-f]{6}$/i.test(cfg.default_embed_color || '') ? cfg.default_embed_color : null,   // none: the server's embed theme
        thread_enabled: cfg.default_thread_enabled ? 1 : 0,
        pin_message: cfg.default_pin_message ? 1 : 0,
    };
}

/**
 * Check a change against the row it applies to and write it. Checks the row as it will be, so switching to weekly without days, or to a
 * deck without choosing one, is refused rather than saved and left silently idle.
 * @param {object} patch  values for any of FIELDS
 * @returns {Promise<{ ok: true, row: object } | { ok: false, error: string }>}
 */
export async function updateChannel(guildId, channelId, patch) {
    const row = await channelRow(guildId, channelId);
    if (!row) return { ok: false, error: 'That channel is not set up for questions on this server.' };

    const sets = {};
    for (const [key, check] of Object.entries(FIELDS)) {
        if (patch[key] === undefined) continue;
        const [value, error] = check(patch[key]);
        if (error) return { ok: false, error };
        sets[key] = value;
    }
    const next = { ...row, ...sets };
    if (next.schedule_type === 'weekly' && !parseDays(next.schedule_days).length) return { ok: false, error: 'A weekly schedule needs at least one day.' };
    if (next.schedule_type === 'custom' && !next.custom_interval_minutes) return { ok: false, error: 'A custom schedule needs an interval.' };
    if (('source_mode' in sets || 'active_deck_id' in sets) && (next.source_mode || 'library') !== 'library') {
        if (!next.active_deck_id) return { ok: false, error: 'Choose a deck, or take the questions from the library.' };
        if (!(await deckOf(guildId, next.active_deck_id))) return { ok: false, error: 'That deck is not there any more. Choose another one.' };
    }
    if (sets.theme_blocklist && !(await themesLeft(listOf(sets.theme_blocklist)))) return { ok: false, error: 'Leave at least one topic of the library in.' };

    const columns = Object.keys(sets).map((k) => `\`${k}\` = ?`), values = Object.values(sets);
    if (startsAnew(row, next) && 'schedule_set_at' in row) {
        columns.push('schedule_set_at = NOW()');
        next.schedule_set_at = new Date();
    }
    if (columns.length) await pool.execute(`UPDATE qotd_channels SET ${columns.join(', ')} WHERE channel_id = ? AND guild_id = ?`, [...values, String(channelId), String(guildId)]);
    return { ok: true, row: next };
}

async function themesLeft(blocked) {
    const [rows] = await pool.execute('SELECT DISTINCT theme FROM qotd_library WHERE active = 1');
    return rows.some((r) => !blocked.includes(r.theme));
}

/** Add a channel with the server's defaults, then apply `overrides`. An existing row is kept and just updated. */
export async function createChannel(guildId, channelId, overrides = {}) {
    const d = await newChannelDefaults(guildId);
    const [res] = await pool.execute(`
        INSERT IGNORE INTO qotd_channels (channel_id, guild_id, schedule_type, schedule_time, schedule_days, timezone,
            mode, ping_role_ids, embed_color, thread_enabled, pin_message, source_mode, enabled)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'library', 1)`,
        [String(channelId), String(guildId), d.schedule_type, d.schedule_time, d.schedule_days, d.timezone,
            d.mode, d.ping_role_ids, d.embed_color, d.thread_enabled, d.pin_message]);
    const created = res.affectedRows === 1;
    const r = await updateChannel(guildId, channelId, { enabled: true, ...overrides });
    // A brand-new row that the overrides could not be applied to is removed again, so a bad command never leaves a half-configured
    // channel behind. Not a new one: the channel id belongs to another server, or was here before and stays as it was.
    if (!r.ok && created) await removeChannel(guildId, channelId);
    return r.ok ? { ok: true, created, row: r.row } : r;
}

/** Take a channel off; what was asked there still counts against repeats. Returns whether it was there. */
export async function removeChannel(guildId, channelId) {
    const [res] = await pool.execute('DELETE FROM qotd_channels WHERE channel_id = ? AND guild_id = ?', [String(channelId), String(guildId)]);
    return res.affectedRows > 0;
}

/** The server's switch was turned on again: no channel has missed anything, each waits for its next time. */
export async function restartSchedules(guildId) {
    await pool.execute('UPDATE qotd_channels SET schedule_set_at = NOW() WHERE guild_id = ?', [String(guildId)])
        .catch((err) => { if (err?.code !== 'ER_BAD_FIELD_ERROR') throw err; });   // migration 705 has not run yet
}
