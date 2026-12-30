/*
 * Discord Activities: what the person who launched the Activity asked for.
 *
 * /movie (and its picker buttons) cannot hand data to the Activity it launches: LAUNCH_ACTIVITY carries none. So the
 * bot leaves an intent, keyed by server and person, and the Activity takes it when that person opens it in that server
 * (POST /activity/api/token answers with it). An intent lasts 10 minutes and is taken once.
 *
 * Kept in memory, in the bot process: that is the one that serves /activity. The commands of a server with its own bot run
 * in another process (pm2 cf-bots), so a pick made there goes to the bot process over the cache bus (core/cache-bus.js), the
 * way core/feeds/announce-now.js sends its requests.
 */
import { registerInvalidator, publishInvalidate } from '../cache-bus.js';
import { runsSingletonJobs } from '../../utils/process-role.js';

export const BUS_NAME = 'core/activities/intents.js#setIntent';
const TTL_MS = 10 * 60 * 1000;
const MAX = 5000;
const intents = new Map(); // `${guildId}:${userId}` -> { intent, at }
let publish = publishInvalidate;

const key = (guildId, userId) => `${guildId}:${userId}`;
const valid = (guildId, userId, intent) => !!guildId && !!userId && !!intent && ['watch', 'greenhouse'].includes(intent.kind);

function sweep(now) {
    for (const [k, v] of intents) if (now - v.at > TTL_MS) intents.delete(k);
}

function keep(guildId, userId, intent, now = Date.now()) {
    if (!valid(guildId, userId, intent)) return false;
    if (intents.size >= MAX) sweep(now);
    if (intents.size >= MAX) intents.delete(intents.keys().next().value);
    intents.set(key(guildId, userId), { intent: { ...intent }, at: now });
    return true;
}
registerInvalidator(BUS_NAME, (guildId, userId, intent) => { if (runsSingletonJobs()) keep(guildId, userId, intent); });

/**
 * intent: { kind: 'watch', itemId, audioIndex?, subIndex?, queue?: [{ itemId, label }], label? } or { kind: 'greenhouse' }
 * @returns {boolean} false: not an intent, or it could not be handed to the process that serves the Activity (say so)
 */
export function setIntent(guildId, userId, intent, now = Date.now()) {
    if (!valid(guildId, userId, intent)) return false;
    if (runsSingletonJobs()) return keep(guildId, userId, intent, now);
    return publish(BUS_NAME, [String(guildId), String(userId), intent]) === true;
}

/** The person's intent in that server, removed as it is read; null when none or too old. */
export function takeIntent(guildId, userId, now = Date.now()) {
    if (!guildId || !userId) return null;
    const k = key(guildId, userId);
    const v = intents.get(k);
    if (!v) return null;
    intents.delete(k);
    return now - v.at > TTL_MS ? null : v.intent;
}

export function _resetIntentsForTests() { intents.clear(); }
export function _setPublishForTest(fn) { publish = typeof fn === 'function' ? fn : publishInvalidate; }
