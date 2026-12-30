/*
 * Replay protection for signed webhooks (audit 2026-11-22 M12, Kick first).
 *
 * A valid signature only proves a delivery came from the sender once. Kick signs every app's deliveries with
 * ONE global key, so anyone with their own Kick app (or one captured delivery) could replay signed events here.
 *   timestampFresh(ts):  the delivery's own timestamp is within ±windowMs of now (unparseable = stale).
 *   firstDelivery(id):   true the first time an id is seen; Redis SET NX EX across every worker, with an
 *                        in-process map when Redis is not reachable (then dedup is per process only).
 */
const memory = new Map(); // key -> expiresAt
const MEMORY_MAX = 50_000;

export function timestampFresh(ts, { now = Date.now(), windowMs = 10 * 60 * 1000 } = {}) {
    if (ts === undefined || ts === null || ts === '') return false;
    let t = Date.parse(String(ts));
    if (!Number.isFinite(t) && /^\d+$/.test(String(ts))) {
        const n = Number(ts);
        t = n < 1e12 ? n * 1000 : n; // seconds or milliseconds
    }
    return Number.isFinite(t) && Math.abs(now - t) <= windowMs;
}

let redisPromise = null;
/**
 * This process's connection for short-lived keys and small one-off commands (also core/job-progress.js), made when first
 * needed; null without REDIS_HOST. Throws when Redis does not answer.
 */
export async function defaultRedis() {
    if (!process.env.REDIS_HOST) return null;
    if (!redisPromise) {
        redisPromise = (async () => {
            const { default: Redis } = await import('ioredis');
            const r = new Redis({
                host: process.env.REDIS_HOST,
                port: Number(process.env.REDIS_PORT || 6379),
                username: process.env.REDIS_USERNAME || undefined,
                password: process.env.REDIS_PASSWORD || undefined,
                lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1,
                connectTimeout: 3000, commandTimeout: 1000,
            });
            r.on('error', () => { /* reported per call */ });
            await r.connect();
            return r;
        })().catch((err) => { redisPromise = null; throw err; });
    }
    return redisPromise;
}

function memoryFirst(key, ttlSec, now) {
    const exp = memory.get(key);
    if (exp && exp > now) return false;
    if (memory.size >= MEMORY_MAX) {
        for (const [k, e] of memory) { if (e <= now) memory.delete(k); }
        if (memory.size >= MEMORY_MAX) memory.delete(memory.keys().next().value);
    }
    memory.set(key, now + ttlSec * 1000);
    return true;
}

export async function firstDelivery(namespace, id, { ttlSec = 24 * 3600, getRedis = defaultRedis, now = Date.now() } = {}) {
    if (!id) return false;
    const key = `cf:webhook-seen:${namespace}:${String(id).slice(0, 200)}`;
    try {
        const r = await getRedis();
        if (r) return (await r.set(key, '1', 'EX', ttlSec, 'NX')) === 'OK';
    } catch { /* fall back to memory */ }
    return memoryFirst(key, ttlSec, now);
}

export function _resetMemory() { memory.clear(); }

export default { timestampFresh, firstDelivery };
