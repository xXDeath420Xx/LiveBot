/*
 * One gateway session per bot token, across processes (2026-11-21, reliability item 2).
 *
 * Before a bot logs in to the Discord gateway its process takes a lease in Redis: cf:bot-session:<botId> =
 * "<host>:<pid>:<boot>", 60 s TTL, renewed every 20 s while the client lives, deleted when it is destroyed. A
 * second login for the same bot, from this process (a dashboard "restart bot" racing startup) or from another
 * (a future custom-bot worker, a second copy started by hand), finds the lease taken and does not log in, so
 * Discord never sees two sessions that would both answer every command.
 *
 * A lease left behind by a process that died (pm2 restart, crash) does not block the next one for the TTL: when
 * the holder is on this host and its pid is gone, the lease is taken over at once (compare-and-set). On another
 * host it simply expires.
 *
 * Redis down: the lease is skipped with a warning (fail open), because refusing every login would take the whole
 * network offline. CF_BOT_LEASE_STRICT=1 makes it fail closed (for worker processes, where a duplicate is the
 * bigger risk). CF_BOT_LEASE=0 turns the lease off entirely.
 *
 * The compare-and-set, renew and release steps are small Lua scripts registered with ioredis defineCommand
 * (cfLeaseCas / cfLeaseRenew / cfLeaseRelease), so each is atomic in Redis.
 *
 * Tested in tests/bot-session-lease.test.js.
 */
import os from 'node:os';
import crypto from 'node:crypto';

export const LEASE_TTL_MS = 60_000;
export const RENEW_MS = 20_000;
const BOOT = crypto.randomBytes(4).toString('hex');
export const OWNER = `${os.hostname()}:${process.pid}:${BOOT}`;
const prefix = () => `${process.env.CF_BOT_LEASE_PREFIX || 'cf:bot-session:'}`;

/** Lua for the three atomic steps; registered on the client by registerLeaseCommands(). */
export const LEASE_SCRIPTS = {
    // SET only when the value is still ARGV[1] (take over a dead holder's lease).
    cfLeaseCas: "if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3]) return 1 end return 0",
    // PEXPIRE / DEL only while we still hold it.
    cfLeaseRenew: "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end return 0",
    cfLeaseRelease: "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0",
};
export function registerLeaseCommands(redis) {
    for (const [name, lua] of Object.entries(LEASE_SCRIPTS)) {
        if (typeof redis[name] !== 'function') redis.defineCommand(name, { numberOfKeys: 1, lua });
    }
    return redis;
}

/** Is the process that wrote `owner` gone? Only answerable for this host; elsewhere: unknown (false). */
export function holderIsDead(owner, { hostname = os.hostname(), isAlive = pidAlive } = {}) {
    const [host, pidStr] = String(owner || '').split(':');
    const pid = Number(pidStr);
    if (host !== hostname || !Number.isInteger(pid) || pid <= 0) return false;
    if (pid === process.pid) return owner !== OWNER;   // an earlier boot that reused our pid (containers)
    return !isAlive(pid);
}
function pidAlive(pid) {
    try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

/**
 * @param {object} deps
 * @param {() => Promise<object|null>} deps.getRedis   ioredis client with registerLeaseCommands() applied, or null
 */
export function createLeaseManager({ getRedis, log = console, owner = OWNER, ttlMs = LEASE_TTL_MS, renewMs = RENEW_MS, hostname, isAlive } = {}) {
    const held = new Map();   // botId -> renew timer
    const enabled = () => process.env.CF_BOT_LEASE !== '0';
    const strict = () => process.env.CF_BOT_LEASE_STRICT === '1';

    function startRenew(botId, redis) {
        if (held.has(botId)) clearInterval(held.get(botId));
        const t = setInterval(async () => {
            try {
                const ok = await redis.cfLeaseRenew(prefix() + botId, owner, String(ttlMs));
                if (!Number(ok)) log.warn?.(`[BotLease] lost the gateway lease for ${botId} (another process took it?)`);
            } catch (err) { log.warn?.(`[BotLease] renew failed for ${botId}: ${err.message}`); }
        }, renewMs);
        t.unref?.();
        held.set(botId, t);
    }

    /**
     * Take the lease for botId: { ok: true } or { ok: false, holder } when another live session holds it.
     * Already holding it (same process) counts as ok.
     */
    async function acquire(botId, depth = 0) {
        if (!enabled()) return { ok: true, skipped: 'disabled' };
        let redis;
        try { redis = await getRedis(); } catch (err) { redis = null; log.warn?.(`[BotLease] Redis unavailable: ${err.message}`); }
        if (!redis) {
            if (strict()) return { ok: false, holder: 'unknown (Redis unavailable, strict mode)' };
            return { ok: true, skipped: 'no-redis' };
        }
        const key = prefix() + botId;
        try {
            const set = await redis.set(key, owner, 'PX', ttlMs, 'NX');
            if (set === 'OK') { startRenew(botId, redis); return { ok: true }; }
            const holder = await redis.get(key);
            if (holder === owner) { startRenew(botId, redis); return { ok: true, already: true }; }
            if (holder === null && depth < 3) return acquire(botId, depth + 1);   // expired between the two calls
            if (holderIsDead(holder, { hostname, isAlive })) {
                const took = await redis.cfLeaseCas(key, holder, owner, String(ttlMs));
                if (Number(took)) {
                    log.info?.(`[BotLease] took over the gateway lease for ${botId} from a process that is gone (${holder})`);
                    startRenew(botId, redis);
                    return { ok: true, tookOver: holder };
                }
                if (depth < 3) return acquire(botId, depth + 1);
            }
            return { ok: false, holder };
        } catch (err) {
            log.warn?.(`[BotLease] lease check failed for ${botId}: ${err.message}`);
            return strict() ? { ok: false, holder: `unknown (${err.message})` } : { ok: true, skipped: 'redis-error' };
        }
    }

    async function release(botId) {
        const t = held.get(botId);
        if (t) clearInterval(t);
        held.delete(botId);
        if (!enabled()) return;
        try {
            const redis = await getRedis();
            if (redis) await redis.cfLeaseRelease(prefix() + botId, owner);
        } catch (err) { log.warn?.(`[BotLease] release failed for ${botId}: ${err.message}`); }
    }

    async function releaseAll() { await Promise.all([...held.keys()].map((id) => release(id))); }

    return { acquire, release, releaseAll, held: () => [...held.keys()], owner };
}

// ---------------------------------------------------------------- the process-wide instance
let redisPromise = null;
async function defaultRedis() {
    if (!process.env.REDIS_HOST) return null;
    if (!redisPromise) {
        redisPromise = (async () => {
            const { default: Redis } = await import('ioredis');
            const r = new Redis({
                host: process.env.REDIS_HOST,
                port: Number(process.env.REDIS_PORT || 6379),
                username: process.env.REDIS_USERNAME || undefined,
                password: process.env.REDIS_PASSWORD || undefined,
                lazyConnect: true,
                enableOfflineQueue: false,
                maxRetriesPerRequest: 1,
                connectTimeout: 3000,
                commandTimeout: 3000,
            });
            r.on('error', () => { /* reported per call */ });
            await r.connect();
            return registerLeaseCommands(r);
        })().catch((err) => { redisPromise = null; throw err; });
    }
    return redisPromise;
}

let instance = null;
export function botLeases(log) {
    if (!instance) instance = createLeaseManager({ getRedis: defaultRedis, log: log || console });
    return instance;
}
