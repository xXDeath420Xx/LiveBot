/*
 * Requests that rather fail than wait. When Discord says "not now" (a rate limit), discord.js holds the request back and sends
 * it later: a third new name for a channel up to ten minutes later. Somebody who pressed a button has to be told instead.
 *
 *   refuseToWait(info)           for every bot connection, as the option rest.rejectOnRateLimit (core/bot-manager.js)
 *   withoutWaiting(path, fn)     while fn runs, a rate limit on that path (such as /channels/123) throws
 *   waitOf(err) → ms | null      how long Discord wants us to wait, or null when that was not the problem
 * Tested in tests/voice-room-buttons.test.js.
 */
const impatient = new Map();   // path -> how many are running

const endsWith = (url, path) => { try { return new URL(String(url)).pathname.endsWith(path); } catch { return false; } };

export function refuseToWait(info) {
    if (!impatient.size || info?.global) return false;
    for (const path of impatient.keys()) if (endsWith(info?.url, path)) return true;
    return false;
}

export async function withoutWaiting(path, fn) {
    impatient.set(path, (impatient.get(path) ?? 0) + 1);
    try { return await fn(); }
    finally {
        const left = impatient.get(path) - 1;
        if (left) impatient.set(path, left); else impatient.delete(path);
    }
}

export function waitOf(err) {
    if (!/^RateLimitError\b/.test(String(err?.name))) return null;
    return Math.max(Number(err.retryAfter) || 0, Number(err.sublimitTimeout) || 0, Number(err.timeToReset) || 0) || 1000;
}
