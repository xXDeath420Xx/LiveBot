/*
 * Per-server settings for the security guards added 2026-11-22, and the stored permission-drift result.
 *
 * No new table: both live in guild_feature_config (migration 197), the JSON store for features without a config
 * table of their own, under two keys the generic feature-config page does not list:
 *   security_guard   { secret_scan, high_risk_alerts, drift_dm_owner }   edited on the dashboard's Security page
 *   security_drift   { checkedAt, problems: [...], keys: [...] }        written by core/perm-drift.js once a day
 *
 * Defaults (a server that never saved): the leaked-secret scanner ON (it protects people), high-risk change alerts ON,
 * DMing the owner about permission problems OFF (they show on the dashboard and in the log channel instead).
 * Reads are cached 60 s per process; a save drops the copy in every process through the cache bus.
 */
import { registerInvalidator, publishInvalidate } from './cache-bus.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';

export const GUARD_KEY = 'security_guard';
export const DRIFT_KEY = 'security_drift';
export const GUARD_DEFAULTS = Object.freeze({ secret_scan: true, high_risk_alerts: true, drift_dm_owner: false });

const TTL_MS = 60_000;
const cache = new Map();   // guildId -> { at, value }

const truthy = (v) => v === true || v === 1 || v === '1' || v === 'on' || v === 'true';

/** Stored JSON -> full settings with defaults; unknown keys dropped. Pure. */
export function guardFrom(stored) {
    const out = { ...GUARD_DEFAULTS };
    if (stored && typeof stored === 'object') {
        for (const k of Object.keys(GUARD_DEFAULTS)) if (stored[k] !== undefined && stored[k] !== null) out[k] = truthy(stored[k]);
    }
    return out;
}

async function readJson(guildId, key) {
    const [rows] = await pool.execute('SELECT config FROM guild_feature_config WHERE guild_id = ? AND feature_key = ?', [String(guildId), key]);
    const raw = rows[0]?.config;
    if (!raw) return null;
    try { return typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return null; }
}

async function writeJson(guildId, key, value, by = null) {
    await pool.execute(
        `INSERT INTO guild_feature_config (guild_id, feature_key, config, updated_by) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE config = VALUES(config), updated_by = VALUES(updated_by)`,
        [String(guildId), key, JSON.stringify(value), by ? String(by).slice(0, 20) : null]);
}

/** The server's guard settings. Never throws: on a read error the defaults apply (the scanner stays on). */
export async function getGuardSettings(guildId) {
    const hit = cache.get(guildId);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
    let value;
    try {
        value = guardFrom(await readJson(guildId, GUARD_KEY));
    } catch (err) {
        logger.warn(`[SecurityGuard] could not read settings for ${guildId}: ${err.message}`);
        return { ...GUARD_DEFAULTS };
    }
    cache.set(guildId, { at: Date.now(), value });
    if (cache.size > 20_000) cache.delete(cache.keys().next().value);
    return value;
}

/** Save a partial change (only the known keys). Returns the full settings. */
export async function saveGuardSettings(guildId, patch, by = null) {
    const current = guardFrom(await readJson(guildId, GUARD_KEY).catch(() => null));
    const next = { ...current };
    for (const k of Object.keys(GUARD_DEFAULTS)) if (patch && patch[k] !== undefined) next[k] = truthy(patch[k]);
    await writeJson(guildId, GUARD_KEY, next, by);
    invalidateGuard(guildId);
    return next;
}

/** The last permission-drift result for a server, or null. */
export async function getDriftState(guildId) {
    try { return await readJson(guildId, DRIFT_KEY); } catch { return null; }
}

/** How many things need fixing in each of these servers: Map(guildId -> n), servers with nothing left out. */
export async function countDrift(guildIds) {
    if (!guildIds?.length) return new Map();
    const [rows] = await pool.query(
        "SELECT guild_id, JSON_LENGTH(JSON_EXTRACT(config, '$.problems')) AS n FROM guild_feature_config WHERE feature_key = ? AND guild_id IN (?)", [DRIFT_KEY, guildIds.map(String)]);
    return new Map(rows.filter((r) => Number(r.n) > 0).map((r) => [String(r.guild_id), Number(r.n)]));
}

export async function saveDriftState(guildId, state) {
    await writeJson(guildId, DRIFT_KEY, state, null);
}

function invalidateGuardInProcess(guildId) { cache.delete(guildId); }
export function invalidateGuard(...args) { const r = invalidateGuardInProcess(...args); publishInvalidate('core/security-guard-settings.js#invalidateGuard', args); return r; }
registerInvalidator('core/security-guard-settings.js#invalidateGuard', invalidateGuardInProcess);

export default { GUARD_DEFAULTS, guardFrom, getGuardSettings, saveGuardSettings, getDriftState, saveDriftState, invalidateGuard };
