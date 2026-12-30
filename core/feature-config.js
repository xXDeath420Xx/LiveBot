/*
 * Read/write access to per-guild feature settings.
 *
 * Two backing stores, chosen per feature in core/feature-config-spec.js:
 *   - a feature's own config table, when it already had one
 *   - `guild_feature_config` (migration 197) for features that had nowhere to store settings
 *
 * Callers do not care which: `getConfig('grow', guildId)` returns a plain object with defaults
 * filled in either way.
 *
 * Reads are cached for a short window because these are consulted on the hot path — every
 * invocation of a gated command hits `isEnabledIn()` — and a guild's settings change rarely.
 * Any write through this module invalidates the entry, so the dashboard never shows stale state.
 */

import { registerInvalidator, publishInvalidate } from './cache-bus.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { getSpec, defaultsFor, OPT_IN_FEATURES } from './feature-config-spec.js';

let db = pool; // test seam, see _setDb

const CACHE_TTL_MS = 60_000;
const cache = new Map(); // `${feature}:${guildId}` -> { value, expires }

function cacheKey(feature, guildId) {
    return `${feature}:${guildId}`;
}

function invalidateInProcess(feature, guildId) {
    cache.delete(cacheKey(feature, guildId));
}

function invalidateGuildInProcess(guildId) {
    for (const k of cache.keys()) {
        if (k.endsWith(`:${guildId}`)) cache.delete(k);
    }
}

/**
 * Current settings for a feature in a guild, with spec defaults filled in for anything unset.
 * Never throws — a config read failing must not take a command down with it, so on error the
 * defaults are returned and the problem is logged.
 */
export async function getConfig(feature, guildId) {
    return (await loadConfig(feature, guildId)).value;
}

/**
 * getConfig plus whether the read failed ({ value, failed }; then value is only the spec defaults). fresh: read the
 * database now, not this process's cache. For callers that act on the exact saved values: the dashboard's change
 * history and Revert, which must never write a default back as if it had been the server's own setting.
 */
export async function readConfig(feature, guildId, { fresh = false } = {}) {
    if (fresh) cache.delete(cacheKey(feature, guildId));
    return loadConfig(feature, guildId);
}

/** getConfig plus whether the read failed (then value is only the spec defaults and is not cached). */
async function loadConfig(feature, guildId) {
    const spec = getSpec(feature);
    if (!spec) return { value: {}, failed: false };

    const key = cacheKey(feature, guildId);
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) return { value: hit.value, failed: false };

    let stored = {};
    try {
        if (spec.storage.kind === 'table') {
            const columns = spec.storage.only?.map((c) => `\`${c}\``).join(', ') ?? '*';   // `only`: a table that holds much else besides
            const [rows] = await db.execute(
                `SELECT ${columns} FROM \`${spec.storage.table}\` WHERE \`${spec.storage.key}\` = ? LIMIT 1`,
                [guildId]
            );
            stored = rows[0] ?? {};
        } else {
            const [rows] = await db.execute(
                'SELECT config FROM guild_feature_config WHERE guild_id = ? AND feature_key = ?',
                [guildId, feature]
            );
            if (rows[0]?.config) {
                stored = typeof rows[0].config === 'string' ? JSON.parse(rows[0].config) : rows[0].config;
            }
        }
    } catch (err) {
        logger.error(`[FeatureConfig] Failed to read ${feature} for ${guildId}: ${err.message}`);
        return { value: defaultsFor(feature), failed: true };
    }

    // Spec defaults underneath, stored values on top — but a stored NULL means "unset", not
    // "explicitly empty", so it must not shadow a default.
    const value = { ...defaultsFor(feature) };
    for (const [k, v] of Object.entries(stored)) {
        if (v !== null && v !== undefined) value[k] = v;
    }
    // A saved row from before the column of a field: `before` is what that server has, not the default for new ones.
    if (Object.keys(stored).length) for (const f of spec.fields) if (f.before !== undefined && !(f.key in stored)) value[f.key] = f.before;

    cache.set(key, { value, expires: Date.now() + CACHE_TTL_MS });
    return { value, failed: false };
}

/** Merge a partial update into a feature's settings. Returns the new full config. */
export async function setConfig(feature, guildId, patch, updatedBy = null) {
    const spec = getSpec(feature);
    if (!spec) throw new Error(`Unknown feature "${feature}"`);

    const allowed = new Set(spec.fields.map(f => f.key));
    const clean = {};
    for (const [k, v] of Object.entries(patch)) {
        if (allowed.has(k)) clean[k] = v;
    }
    if (!Object.keys(clean).length) return getConfig(feature, guildId);

    if (spec.storage.kind === 'table') {
        // Column names come from the spec, never from the request body.
        const write = (cols) => db.execute(
            `INSERT INTO \`${spec.storage.table}\` (\`${spec.storage.key}\`, ${cols.map(c => `\`${c}\``).join(', ')})
             VALUES (?, ${cols.map(() => '?').join(', ')})
             ON DUPLICATE KEY UPDATE ${cols.map(c => `\`${c}\` = VALUES(\`${c}\`)`).join(', ')}`,
            [guildId, ...cols.map(c => clean[c])]
        );
        const cols = Object.keys(clean);
        try {
            await write(cols);
        } catch (err) {
            // The page sends every field. One whose column comes with a migration that has not run yet must not keep the others
            // from being saved, as long as nothing was chosen in it (then the save has to fail: it would be lost). What the page shows
            // without anybody choosing is the field's default.
            const missing = err?.code === 'ER_BAD_FIELD_ERROR' ? /Unknown column '([^']+)'/.exec(err.message)?.[1] : null;
            const rest = cols.filter(c => c !== missing);
            if (!missing || rest.length === cols.length || !rest.length || (clean[missing] && Number(clean[missing]) !== spec.fields.find(f => f.key === missing)?.default)) throw err;
            await write(rest);
        }
    } else {
        const current = await getRawManaged(guildId, feature);
        const merged = { ...current, ...clean };
        await db.execute(
            `INSERT INTO guild_feature_config (guild_id, feature_key, config, updated_by)
             VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE config = VALUES(config), updated_by = VALUES(updated_by)`,
            [guildId, feature, JSON.stringify(merged), updatedBy]
        );
    }

    invalidate(feature, guildId);
    return getConfig(feature, guildId);
}

async function getRawManaged(guildId, feature) {
    const [rows] = await db.execute(
        'SELECT config FROM guild_feature_config WHERE guild_id = ? AND feature_key = ?',
        [guildId, feature]
    );
    if (!rows[0]?.config) return {};
    return typeof rows[0].config === 'string' ? JSON.parse(rows[0].config) : rows[0].config;
}

/**
 * Truthy across the shapes these values arrive in: 1/0 from MySQL, true/false from JSON, and '1'/'true' as
 * strings: the same values listGuildsWithFeatureOn's SQL (and core/cannabis-settings.js isOn) count as on.
 */
export function isEnabledValue(v) {
    return v === true || v === 1 || v === '1' || v === 'true';
}
const truthy = isEnabledValue;

/**
 * Should this feature run for this interaction?
 *
 * Answers the enabled flag, the channel allowlist and the age-gate role in one call, so a
 * command needs one guard rather than three. Returns `{ allowed, reason }` — the reason is
 * written for the member, not the log.
 */
export async function checkAccess(feature, interaction, enabledKey = 'enabled') {
    const spec = getSpec(feature);
    if (!spec || !interaction.guild) return { allowed: true, reason: null };

    const cfg = await getConfig(feature, interaction.guild.id);

    // Features use either `enabled` or a per-section flag; absent means "no switch, always on".
    if (enabledKey in cfg && !truthy(cfg[enabledKey])) {
        return { allowed: false, reason: `**${spec.label}** is turned off in this server.` };
    }

    const allowedChannels = normaliseIdList(cfg.allowed_channels);
    if (allowedChannels.length && !allowedChannels.includes(interaction.channelId)) {
        return {
            allowed: false,
            reason: `**${spec.label}** can only be used in ${allowedChannels.map(id => `<#${id}>`).join(', ')}.`,
        };
    }

    if (truthy(cfg.require_age_gate) && cfg.age_role_id) {
        const member = interaction.member;
        const has = member?.roles?.cache?.has?.(cfg.age_role_id);
        if (!has) {
            return {
                allowed: false,
                reason: `**${spec.label}** requires the <@&${cfg.age_role_id}> role in this server.`,
            };
        }
    }

    return { allowed: true, reason: null };
}

/**
 * Channel/role lists are stored as a JSON array by the dashboard but may be a comma-separated
 * string in an older column. Accept both and always hand back an array of id strings.
 */
export function normaliseIdList(v) {
    if (!v) return [];
    if (Array.isArray(v)) return v.map(String).filter(Boolean);
    if (typeof v === 'string') {
        const t = v.trim();
        if (t.startsWith('[')) {
            try { return JSON.parse(t).map(String).filter(Boolean); } catch { return []; }
        }
        return t.split(',').map(s => s.trim()).filter(Boolean);
    }
    return [];
}

/**
 * Is this feature switched on for the guild? False without a guild; a failed read falls back to
 * the spec default, which is off for opt-in features.
 */
export async function isFeatureOn(feature, guildId, enabledKey = 'enabled') {
    if (!guildId) return false;
    const cfg = await getConfig(feature, guildId);
    return truthy(cfg?.[enabledKey]);
}

/**
 * Tri-state read for callers that must not act destructively on a guess: 'on', 'off', or 'unknown' when the config
 * read failed (isFeatureOn reads a failure as off, which suits "do nothing" but not "close/delete").
 */
export async function featureState(feature, guildId, enabledKey = 'enabled') {
    if (!guildId) return 'off';
    const { value, failed } = await loadConfig(feature, guildId);
    if (failed) return 'unknown';
    return truthy(value?.[enabledKey]) ? 'on' : 'off';
}

/** Guild ids with an opt-in feature switched on (managed storage). Empty set on error. */
export async function listGuildsWithFeatureOn(feature) {
    if (!OPT_IN_FEATURES.has(feature)) throw new Error(`"${feature}" is not an opt-in feature`);
    try {
        const [rows] = await db.execute(
            "SELECT guild_id FROM guild_feature_config WHERE feature_key = ? AND JSON_UNQUOTE(JSON_EXTRACT(config, '$.enabled')) IN ('1', 'true')",
            [feature]
        );
        return new Set(rows.map(r => String(r.guild_id)));
    } catch (err) {
        logger.error(`[FeatureConfig] Failed to list guilds with ${feature} on: ${err.message}`);
        return new Set();
    }
}

/** Test seam: swap the db handle and drop cached reads. */
export function _setDb(next) { db = next ?? pool; cache.clear(); }

export default { getConfig, readConfig, setConfig, checkAccess, isFeatureOn, featureState, listGuildsWithFeatureOn, invalidate, invalidateGuild, normaliseIdList };

// Every process drops its copy when any process invalidates (cache bus (reliability phase 2), core/cache-bus.js).
export function invalidate(...args) { const r = invalidateInProcess(...args); publishInvalidate('core/feature-config.js#invalidate', args); return r; }
registerInvalidator('core/feature-config.js#invalidate', invalidateInProcess);
export function invalidateGuild(...args) { const r = invalidateGuildInProcess(...args); publishInvalidate('core/feature-config.js#invalidateGuild', args); return r; }
registerInvalidator('core/feature-config.js#invalidateGuild', invalidateGuildInProcess);
