/*
 * Per-guild translation settings and per-member preferences.
 *
 * Never throws. A failed settings read logs once and returns the defaults (every feature off
 * except right-click); a failed prefs read treats the member as opted out (fail closed). Both
 * failures are remembered for 30 s so a missing table does not log on every message.
 * The caching logic lives in config-store.js (database injected, tested without MySQL).
 */
import { registerInvalidator, publishInvalidate } from '../cache-bus.js';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { parseConfigRow, DEFAULTS } from './config-parse.js';
import { createStore } from './config-store.js';

export { parseConfigRow, DEFAULTS };

const store = createStore({
    query: async (sql, params) => (await pool.execute(sql, params))[0],
    warn: (msg) => logger.warn(msg),
});

export const getTranslationConfig = store.getTranslationConfig;
export const getUserPrefs = store.getUserPrefs;
export const setUserLanguage = store.setUserLanguage;
export const setUserOptOut = store.setUserOptOut;

/** Drop this guild's cached settings in every process (cache bus). */
export function invalidateTranslationConfig(guildId) {
    store.invalidate(guildId);
    publishInvalidate('core/translate/config.js#invalidate', [guildId]);
}
registerInvalidator('core/translate/config.js#invalidate', store.invalidate);

export default { getTranslationConfig, getUserPrefs, setUserLanguage, setUserOptOut, invalidateTranslationConfig, parseConfigRow };
