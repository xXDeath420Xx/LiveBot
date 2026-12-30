/*
 * The settings of self-bot detection (selfbot_detection_config), saved here by the Raid lockdown page of the dashboard and by
 * /utilities selfbot, so both have the same limits. core/selfbot-detection-manager.js reads them for every message it checks.
 */
import pool from '../utils/db.js';

/** column -> [lowest, highest, default]. A number outside becomes the nearest one inside. */
export const SELFBOT_NUMBERS = Object.freeze({
    min_response_time_ms: [10, 500, 50], message_burst_threshold: [5, 100, 20], message_burst_window_ms: [100, 5000, 1000],
    pattern_threshold: [1, 10, 3], mute_duration_minutes: [1, 10080, 60],
});
const ACTIONS = ['mute', 'kick', 'ban', 'alert'];

/**
 * Save what is given; what is left out (undefined) stays as it is.
 * @param {string} guildId
 * @param {object} patch   columns of the table; exempt_roles as a list of role ids
 */
export async function saveSelfbotSettings(guildId, patch) {
    const set = {};
    for (const [col, [low, high, usual]] of Object.entries(SELFBOT_NUMBERS)) {
        if (patch[col] === undefined) continue;
        const n = Number.parseInt(patch[col], 10);
        set[col] = Number.isFinite(n) ? Math.min(high, Math.max(low, n)) : usual;
    }
    for (const col of ['enabled', 'purge_messages']) if (patch[col] !== undefined) set[col] = patch[col] ? 1 : 0;
    if (patch.action !== undefined) set.action = ACTIONS.includes(patch.action) ? patch.action : 'alert';
    if (patch.alert_channel_id !== undefined) set.alert_channel_id = patch.alert_channel_id || null;
    if (patch.exempt_roles !== undefined) set.exempt_roles = JSON.stringify([...new Set(patch.exempt_roles.map(String).filter((id) => /^\d{17,20}$/.test(id)))]);
    const cols = Object.keys(set);
    if (cols.length) {
        await pool.execute(
            `INSERT INTO selfbot_detection_config (guild_id, ${cols.join(', ')}) VALUES (?${', ?'.repeat(cols.length)})
             ON DUPLICATE KEY UPDATE ${cols.map((c) => `${c} = VALUES(${c})`).join(', ')}`, [String(guildId), ...cols.map((c) => set[c])]);
    }
    return set;
}

/** Roles it leaves alone. */
export async function selfbotExemptRoles(guildId) {
    const [rows] = await pool.execute('SELECT exempt_roles FROM selfbot_detection_config WHERE guild_id = ?', [String(guildId)]);
    try { const list = JSON.parse(rows[0]?.exempt_roles || '[]'); return Array.isArray(list) ? list.map(String) : []; } catch { return []; }
}

/** The page's form as columns. The browser leaves out a switch that is off and a list with nothing chosen: selfbot_shown says they were there. */
export function selfbotForm(body) {
    const { min_response_time_ms, message_burst_threshold, message_burst_window_ms, pattern_threshold, action = 'alert', alert_channel_id = null } = body;
    return {
        enabled: !!body.enabled, action, alert_channel_id,
        min_response_time_ms: min_response_time_ms ?? null, message_burst_threshold: message_burst_threshold ?? null,
        message_burst_window_ms: message_burst_window_ms ?? null, pattern_threshold: pattern_threshold ?? null,
        ...(body.selfbot_shown ? {
            mute_duration_minutes: body.selfbot_mute_minutes ?? null, purge_messages: !!body.selfbot_purge, exempt_roles: [].concat(body.exempt_roles ?? []),
        } : {}),
    };
}

export default { SELFBOT_NUMBERS, saveSelfbotSettings, selfbotExemptRoles, selfbotForm };
