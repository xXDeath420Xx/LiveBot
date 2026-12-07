/*
 * The translation settings/prefs readers with their caches, with the database injected so the
 * behaviour (60 s cache, 30 s failure cache, fail-closed prefs) is testable without MySQL.
 * core/translate/config.js wires this to utils/db.js and the cache bus.
 */
import { LANGS } from './langs.js';
import { parseConfigRow } from './config-parse.js';

export const CACHE_TTL_MS = 60_000;
export const FAILURE_TTL_MS = 30_000;

/**
 * @param {{ query: (sql: string, params: any[]) => Promise<any[]>, warn?: (msg: string) => void, now?: () => number }} deps
 *   query resolves to the rows array.
 */
export function createStore({ query, warn = () => {}, now = Date.now }) {
    const configCache = new Map(); // guildId -> { value, expires }
    const prefsFailure = new Map(); // userId -> { value, expires }

    function invalidate(guildId) { configCache.delete(guildId); }

    async function getTranslationConfig(guildId) {
        const hit = configCache.get(guildId);
        if (hit && hit.expires > now()) return hit.value;
        try {
            const rows = await query('SELECT * FROM translation_config WHERE guild_id = ? LIMIT 1', [guildId]);
            const value = parseConfigRow(rows[0]);
            configCache.set(guildId, { value, expires: now() + CACHE_TTL_MS });
            return value;
        } catch (err) {
            warn(`[Translate] Could not read translation_config for ${guildId}: ${err.message}`);
            // Remember the failure briefly so a down table does not log and query on every message.
            const value = parseConfigRow(null);
            configCache.set(guildId, { value, expires: now() + FAILURE_TTL_MS });
            return value;
        }
    }

    /** Fails closed: if the read fails the member is treated as opted out. */
    async function getUserPrefs(userId) {
        const hit = prefsFailure.get(userId);
        if (hit && hit.expires > now()) return { ...hit.value };
        try {
            const rows = await query('SELECT language, opted_out FROM translation_user_prefs WHERE user_id = ? LIMIT 1', [userId]);
            const r = rows[0];
            if (!r) return { language: null, opted_out: false };
            return { language: LANGS.includes(r.language) ? r.language : null, opted_out: !!r.opted_out };
        } catch (err) {
            warn(`[Translate] Could not read translation_user_prefs for ${userId}, treating as opted out: ${err.message}`);
            const value = { language: null, opted_out: true };
            prefsFailure.set(userId, { value, expires: now() + FAILURE_TTL_MS });
            if (prefsFailure.size > 5000) {
                for (const [k, v] of prefsFailure) if (v.expires <= now()) prefsFailure.delete(k);
            }
            return { ...value };
        }
    }

    async function setUserLanguage(userId, lang) {
        if (lang !== null && !LANGS.includes(lang)) return false;
        try {
            await query(
                'INSERT INTO translation_user_prefs (user_id, language) VALUES (?, ?) ON DUPLICATE KEY UPDATE language = VALUES(language)',
                [userId, lang],
            );
            prefsFailure.delete(userId);
            return true;
        } catch (err) {
            warn(`[Translate] Could not save language for ${userId}: ${err.message}`);
            return false;
        }
    }

    async function setUserOptOut(userId, optedOut) {
        try {
            await query(
                'INSERT INTO translation_user_prefs (user_id, opted_out) VALUES (?, ?) ON DUPLICATE KEY UPDATE opted_out = VALUES(opted_out)',
                [userId, optedOut ? 1 : 0],
            );
            prefsFailure.delete(userId);
            return true;
        } catch (err) {
            warn(`[Translate] Could not save opt-out for ${userId}: ${err.message}`);
            return false;
        }
    }

    return { getTranslationConfig, getUserPrefs, setUserLanguage, setUserOptOut, invalidate };
}
