/*
 * The settings of adaptive spam detection: limits, defaults and saving in one place, for the detector
 * (core/adaptive-spam-manager.js), the Raid lockdown page, the AuditBot page and /protection spam. Each used to keep its
 * own list, and the pages offered boosts for new accounts that the detector cut off.
 *
 * Not here: deviation_multiplier. It was offered as "flag when a member's rate exceeds their baseline", but the detector
 * never counted how much somebody writes. What servers saved stays in the table.
 */
import pool from '../utils/db.js';
import configCache from '../utils/configCache.js';

export const SPAM_NUMBERS = Object.freeze({
    cross_channel_threshold: { min: 2, max: 10, def: 3, whole: true },
    decisive_channel_count: { min: 2, max: 10, def: 6, whole: true },
    cross_channel_timeframe_minutes: { min: 1, max: 30, def: 5, whole: true },
    new_account_multiplier_7d: { min: 1, max: 1.5, def: 1.5 },
    new_account_multiplier_24h: { min: 1, max: 2, def: 2 },
});
export const SPAM_ACTIONS = Object.freeze(['alert', 'mute', 'kick', 'ban', 'delete+warn']);

/** A saved or sent number within its limits, or the default when there is none. */
export function spamNumber(key, value) {
    const { min, max, def, whole } = SPAM_NUMBERS[key];
    const n = whole ? Number.parseInt(value, 10) : Number.parseFloat(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}

/**
 * Save settings for a server. What is not sent (undefined) stays as saved.
 * @param {string} guildId
 * @param {object} sent  column name -> value; exempt_channels is a list of channel ids
 * @returns {Promise<object>} what was saved
 */
export async function saveSpamSettings(guildId, sent, db = pool) {
    const row = {};
    for (const key of ['enabled', 'near_duplicate_matching']) if (sent[key] !== undefined) row[key] = sent[key] ? 1 : 0;
    for (const key of Object.keys(SPAM_NUMBERS)) if (sent[key] !== undefined) row[key] = spamNumber(key, sent[key]);
    if (sent.action !== undefined) row.action = SPAM_ACTIONS.includes(sent.action) ? sent.action : 'alert';
    if (sent.alert_channel_id !== undefined) row.alert_channel_id = sent.alert_channel_id || null;
    if (sent.exempt_channels !== undefined) row.exempt_channels = JSON.stringify([...new Set(sent.exempt_channels)]);
    const columns = Object.keys(row);
    await db.execute(
        `INSERT INTO adaptive_spam_config (guild_id, ${columns.join(', ')}) VALUES (?${', ?'.repeat(columns.length)})
         ON DUPLICATE KEY UPDATE ${columns.map((c) => `${c} = VALUES(${c})`).join(', ')}`,
        [guildId, ...Object.values(row)]);
    configCache.invalidate('adaptive_spam_config', guildId);   // the detector reads the row through a 60 s cache
    return row;
}
