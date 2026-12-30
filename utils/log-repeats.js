/*
 * A warning that can repeat for hours is logged once, and then once an hour with how often it came in between
 * (29 December 2026: nine messages were 96% of 18,700 warnings a week, and the other 4% were the ones worth reading).
 */
import logger from './logger.js';

const HOUR = 60 * 60 * 1000;
const MAX_KEYS = 2000;

export function createRepeating({ log = logger, now = Date.now } = {}) {
    const seen = new Map();   // key -> { at, more }
    /** @returns {boolean} true when it was logged, false when it was only counted */
    return function warnRepeating(key, message, meta, { every = HOUR } = {}) {
        const t = now();
        const hit = seen.get(key);
        if (hit && t - hit.at < every) { hit.more++; return false; }
        if (!hit && seen.size >= MAX_KEYS) seen.delete(seen.keys().next().value);
        seen.set(key, { at: t, more: 0 });
        log.warn(hit?.more ? `${message} (${hit.more} more since ${new Date(hit.at).toISOString().slice(11, 16)} UTC)` : message, meta);
        return true;
    };
}

export const warnRepeating = createRepeating();
export default { warnRepeating, createRepeating };
