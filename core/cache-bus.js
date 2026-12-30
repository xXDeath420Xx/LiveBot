/*
 * Cache bus (2026-11-21, reliability phase 2).
 *
 * Many modules keep a process-local cache of settings (automod rules, link policy, autoroles, configCache, ...) and
 * export an invalidate*() function that the dashboard calls after it writes the database. With one process that is
 * enough. Once the dashboard, the bot and the custom-bot workers are separate processes, a save on the dashboard has
 * to drop the copy in every process, or the bot keeps acting on the old settings until the cache times out.
 *
 * So every invalidate*() also publishes { o: origin, n: name, a: args } on the Redis channel cf:invalidate, and every
 * process that started the bus runs its own local invalidator for that name when a message arrives (never the
 * publishing wrapper, so a message is never re-published). A name nobody registered in this process is ignored: that
 * process never loaded the module, so it holds no copy.
 *
 * A module takes part with two lines (see registerInvalidator / publishInvalidate below):
 *     export function invalidateX(g) { const r = invalidateXLocal(g); publishInvalidate('core/x.js#invalidateX', [g]); return r; }
 *     registerInvalidator('core/x.js#invalidateX', invalidateXLocal);
 *
 * Safe with a single process: the local call happens first and synchronously, exactly as before; publishing is fire
 * and forget, and a process ignores its own messages. Nothing is published or subscribed until startCacheBus() is
 * called (index.js, the dashboard and worker entries), so tests and scripts that import these modules open no Redis
 * connection. CF_CACHE_BUS=0 turns it off. Redis down: the local call still works, the publish is counted as dropped.
 *
 * Something that rewrites many of a server's settings at once (a backup restore) calls invalidateServer(guildId): every
 * process then runs each of its '#invalidate...' functions for that server.
 *
 * Args must be JSON (guild ids, names). Tested in tests/cache-bus.test.js.
 */
import os from 'node:os';
import crypto from 'node:crypto';

export const CHANNEL = 'cf:invalidate';
const WHOLE_SERVER = 'core/cache-bus.js#wholeServer';

/**
 * A bus over a pub and a sub connection (ioredis-shaped: publish(channel, msg), subscribe(channel), on('message')).
 * @param {object} opts
 * @param {string} [opts.origin]    unique per process boot
 * @param {object} [opts.log]
 */
export function createCacheBus({ origin = `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`, log = console, channel = CHANNEL } = {}) {
    const handlers = new Map();            // name -> Set<fn>
    const stats = { started: false, published: 0, dropped: 0, received: 0, applied: 0, ignored: 0, errors: 0, lastError: null, lastReceivedAt: null };
    let pub = null;
    let sub = null;

    function register(name, fn) {
        if (typeof fn !== 'function') throw new TypeError(`cache bus: invalidator for ${name} is not a function`);
        if (!handlers.has(name)) handlers.set(name, new Set());
        handlers.get(name).add(fn);
        return () => handlers.get(name)?.delete(fn);
    }

    // The same invalidation asked for several times in one tick (a loop over every bot's manager) goes out once.
    const pending = new Set();

    function publish(name, args = []) {
        if (!pub) return false;
        let msg;
        try { msg = JSON.stringify({ o: origin, n: String(name), a: Array.isArray(args) ? args : [args] }); } catch (err) {
            stats.errors++; stats.lastError = `serialize ${name}: ${err.message}`; return false;
        }
        if (pending.has(msg)) return true;
        pending.add(msg);
        const target = pub;
        Promise.resolve().then(() => { pending.delete(msg); return target.publish(channel, msg); }).then(
            () => { stats.published++; },
            (err) => { stats.dropped++; stats.lastError = `publish ${name}: ${err.message}`; },
        );
        return true;
    }

    /** Apply one raw message from the channel. Exported through the bus for tests. */
    function receive(raw) {
        let m;
        try { m = JSON.parse(raw); } catch { stats.errors++; return 'bad-json'; }
        if (!m || typeof m.n !== 'string') { stats.errors++; return 'bad-shape'; }
        if (m.o === origin) return 'own';
        stats.received++; stats.lastReceivedAt = new Date().toISOString();
        const set = handlers.get(m.n);
        if (!set || set.size === 0) { stats.ignored++; return 'unknown'; }
        for (const fn of set) {
            try {
                const r = fn(...(Array.isArray(m.a) ? m.a : []));
                if (r && typeof r.catch === 'function') r.catch((err) => { stats.errors++; stats.lastError = `${m.n}: ${err.message}`; });
            } catch (err) {
                stats.errors++; stats.lastError = `${m.n}: ${err.message}`;
                log.warn?.(`[CacheBus] invalidator ${m.n} threw: ${err.message}`);
            }
        }
        stats.applied++;
        return 'applied';
    }

    /** Attach the connections. sub must be a dedicated connection (it enters subscriber mode). */
    async function attach({ pub: p, sub: s }) {
        pub = p; sub = s;
        if (sub) {
            sub.on('message', (ch, raw) => { if (ch === channel) receive(raw); });
            await sub.subscribe(channel);
        }
        stats.started = true;
    }

    async function stop() {
        stats.started = false;
        const p = pub, s = sub;
        pub = null; sub = null;
        try { await s?.quit?.(); } catch { /* closing */ }
        try { await p?.quit?.(); } catch { /* closing */ }
    }

    function status() {
        return { ...stats, origin, names: handlers.size };
    }

    /** Drop what this process's caches hold for one server. Names that are no cache ('#reload', '#announceNow') do not run. */
    function dropServer(guildId) {
        for (const [name, set] of handlers) {
            if (!/#_?invalidate/.test(name)) continue;
            for (const fn of set) {
                try { Promise.resolve(fn(guildId)).catch((err) => { stats.errors++; stats.lastError = `${name}: ${err.message}`; }); } catch (err) { stats.errors++; stats.lastError = `${name}: ${err.message}`; }
            }
        }
    }
    register(WHOLE_SERVER, dropServer);

    function invalidateServer(guildId) {
        dropServer(String(guildId));
        return publish(WHOLE_SERVER, [String(guildId)]);
    }

    return { register, publish, receive, attach, stop, status, origin, handlers, invalidateServer };
}

// ---------------------------------------------------------------- the process-wide bus
const bus = createCacheBus();
let starting = null;

export function registerInvalidator(name, fn) { return bus.register(name, fn); }
export function publishInvalidate(name, args) { return bus.publish(name, args); }
/** Many of a server's settings were rewritten in the database: every process reads them again. */
export function invalidateServer(guildId) { return bus.invalidateServer(guildId); }
export function cacheBusStatus() { return bus.status(); }
export function receiveForTest(raw) { return bus.receive(raw); }
export function attachForTest(connections) { return bus.attach(connections); }

/**
 * Wrap a local invalidator: the returned function runs it, then publishes. For modules that build their invalidator
 * as a value (closures, object methods) rather than a function declaration.
 */
export function busInvalidator(name, fn) {
    bus.register(name, fn);
    return function busInvalidate(...args) {
        const r = fn.apply(this, args);
        bus.publish(name, args);
        return r;
    };
}

/** Connect and subscribe (idempotent). Never throws: on failure the bus stays local-only and says why in status(). */
export function startCacheBus({ log = console } = {}) {
    if (process.env.CF_CACHE_BUS === '0' || !process.env.REDIS_HOST) return Promise.resolve(bus.status());
    if (starting) return starting;
    starting = (async () => {
        let pub = null, sub = null;
        try {
            const { default: Redis } = await import('ioredis');
            const opts = {
                host: process.env.REDIS_HOST,
                port: Number(process.env.REDIS_PORT || 6379),
                username: process.env.REDIS_USERNAME || undefined,
                password: process.env.REDIS_PASSWORD || undefined,
                connectionName: 'cf-cache-bus',
                maxRetriesPerRequest: 2,
                connectTimeout: 5000,
            };
            pub = new Redis(opts);
            sub = new Redis(opts);
            pub.on('error', () => { /* counted per publish */ });
            let warned = 0;
            sub.on('error', (err) => { if (Date.now() - warned > 60_000) { warned = Date.now(); log.warn?.(`[CacheBus] subscriber: ${err.message}`); } });
            await bus.attach({ pub, sub });
            log.info?.(`[CacheBus] subscribed to ${CHANNEL} (${bus.status().names} invalidators registered so far)`);
        } catch (err) {
            log.warn?.(`[CacheBus] not started, caches stay process-local: ${err.message}`);
            // no Redis (staging's egress guard): stop the connections, or they retry and warn forever
            try { pub?.disconnect(); sub?.disconnect(); } catch { /* closing */ }
            await bus.stop().catch(() => {});
        }
        return bus.status();
    })();
    return starting;
}

export async function stopCacheBus() { starting = null; await bus.stop(); }
