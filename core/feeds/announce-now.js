/*
 * Announce-now requests for subscriptions created while the streamer is live (feed-latency work, 2026-11-29).
 *
 * A go-live push (EventSub stream.online, Kick webhook, fast lane) reads the streamer's subscriptions ONCE, at the
 * moment it arrives (core/stream-manager.js checkStreamerNow). A subscription created a few seconds later is not in
 * that read, so its server only got the post when the Stream Check Scheduler's per-bot pass next reached the server's
 * bot: up to one whole cycle (2-3 min, 45 bots). That is what auto-track does on every go-live of a member nobody added
 * by hand: Discord's "Streaming" status (events/presenceUpdate.js) often arrives AFTER EventSub. Incident 2026-11-29:
 * moonfern369 (streamer 7374) went live 04:13:22 UTC, EventSub 04:13:42 posted the one server that already tracked
 * her within 0.4 s, that server's auto-track subscribed her at 04:13:53 (cf-bots worker), and that server got the post from the
 * scheduler pass at 04:16:06 (ledger 7374:1795925602, send_ms 144732).
 *
 * So whoever creates such a subscription asks for a targeted check of that streamer in those servers. The check runs
 * in the process that runs the Stream Check Scheduler and the go-live pushes (the bot process): its in-memory
 * announcement state is the one the pushes and the scheduler share. A request made there is queued directly; one made
 * in another process (a custom-bot worker, where auto-track runs for the workers' bots) goes over the cache bus
 * (core/cache-bus.js, Redis cf:invalidate), and only the bot process registers a handler for it. No bus or no bot
 * process listening: the request is dropped and the scheduler posts as before, so nothing is ever lost.
 *
 * The check is the ordinary pipeline (checkStreamerNow with guildIds, Helix live check, NOT forceLive: a Discord
 * status is no proof of a live stream), so the slot reservation (no duplicate posts), the re-announcement cooldown,
 * the late re-post guard, the go-live filters and the blocked-streamers list all apply exactly as in a scheduler pass.
 * The queue runs one check at a time, merges requests that arrive within DEBOUNCE_MS (auto-track, then its
 * cross-pollinated servers), asks for the same streamer + server at most once per REPEAT_GAP_MS (a status that flaps
 * never re-runs it) and holds at most MAX_PENDING streamers (a startup scan that subscribes many members at once
 * leaves the rest to the scheduler).
 *
 * Ledger: the post is recorded like any go-live. A subscription created after the stream started is a catch-up
 * (core/feeds/latency-ledger.js catchUpReason 'subscription', from subscriptions.created_at, migration 520), so it
 * stays out of the GoLiveSlow p95 either way; this only makes the post itself prompt.
 */
import { registerInvalidator, publishInvalidate } from '../cache-bus.js';

export const BUS_NAME = 'core/feeds/announce-now.js#announceNow';
export const DEBOUNCE_MS = 1500;
export const REPEAT_GAP_MS = 10 * 60_000;
export const MAX_PENDING = 50;
export const MAX_GUILDS = 25;

const SNOWFLAKE = /^\d{17,20}$/;
const ID = /^\d{1,12}$/;

/** Clean (streamerId, guildIds): a streamer id string and up to MAX_GUILDS distinct guild snowflakes, or null. */
export function normalizeRequest(streamerId, guildIds) {
    const s = streamerId == null ? '' : String(streamerId).trim();
    if (!ID.test(s) || s === '0') return null;
    const list = Array.isArray(guildIds) ? guildIds : [guildIds];
    const ids = [...new Set(list.slice(0, MAX_GUILDS).map(g => (g == null ? '' : String(g).trim())).filter(g => SNOWFLAKE.test(g)))].slice(0, MAX_GUILDS);
    return ids.length ? { streamerId: s, guildIds: ids } : null;
}

/**
 * The queue. `run(streamerId, guildIds)` does the check (async); it is called for one streamer at a time.
 * Pure apart from the timer, so it is unit-tested with a fake clock.
 */
export function createAnnounceNowQueue({
    run,
    debounceMs = DEBOUNCE_MS,
    repeatGapMs = REPEAT_GAP_MS,
    maxPending = MAX_PENDING,
    now = Date.now,
    setTimer = setTimeout,
    log = null,
} = {}) {
    if (typeof run !== 'function') throw new TypeError('announce-now: run must be a function');
    const pending = new Map();   // streamerId -> Set<guildId>
    const recent = new Map();    // `${streamerId}:${guildId}` -> last request ms
    const stats = { requested: 0, queued: 0, repeats: 0, dropped: 0, runs: 0, errors: 0, lastError: null };
    let timer = null;
    let draining = null;

    function request(streamerId, guildIds) {
        const req = normalizeRequest(streamerId, guildIds);
        if (!req) return 0;
        stats.requested++;
        const t = now();
        if (recent.size > 5000) for (const [k, at] of recent) if (t - at >= repeatGapMs) recent.delete(k);
        const fresh = req.guildIds.filter((g) => {
            const at = recent.get(`${req.streamerId}:${g}`);
            return !(at != null && t - at < repeatGapMs);
        });
        stats.repeats += req.guildIds.length - fresh.length;
        if (!fresh.length) return 0;
        if (!pending.has(req.streamerId) && pending.size >= maxPending) {
            stats.dropped++;
            log?.debug?.(`[AnnounceNow] queue full (${maxPending} streamers): streamer ${req.streamerId} left to the scheduler`);
            return 0;
        }
        for (const g of fresh) recent.set(`${req.streamerId}:${g}`, t);
        if (!pending.has(req.streamerId)) pending.set(req.streamerId, new Set());
        const set = pending.get(req.streamerId);
        for (const g of fresh) set.add(g);
        stats.queued += fresh.length;
        schedule();
        return fresh.length;
    }

    function schedule() {
        if (timer || draining) return;   // a drain in progress picks new entries up itself
        timer = setTimer(() => { timer = null; drain(); }, debounceMs);
        timer?.unref?.();
    }

    function drain() {
        if (draining) return draining;
        // Nothing queued: return without touching `draining`. The async body below would finish synchronously, its
        // finally would clear `draining` BEFORE the assignment stored the settled promise, and schedule() would then
        // never fire again.
        if (!pending.size) return Promise.resolve();
        draining = (async () => {
            try {
                while (pending.size) {
                    const [streamerId, set] = pending.entries().next().value;
                    pending.delete(streamerId);
                    stats.runs++;
                    try { await run(streamerId, [...set]); } catch (err) {
                        stats.errors++; stats.lastError = err?.message || String(err);
                        log?.warn?.(`[AnnounceNow] check of streamer ${streamerId} failed: ${stats.lastError}`);
                    }
                }
            } finally { draining = null; }
        })();
        return draining;
    }

    return { request, drain, stats, pendingSnapshot: () => [...pending].map(([s, g]) => [s, [...g]]) };
}

// ---------------------------------------------------------------- the process-wide entry points
let local = null;
let publish = publishInvalidate;
let unregister = null;

/**
 * Called once in the process that runs the Stream Check Scheduler (jobs/stream-check-scheduler.js): from then on this
 * process serves the requests, its own directly and the other processes' over the cache bus.
 */
export function startAnnounceNowHandler(run, opts = {}) {
    if (local) return local;
    local = createAnnounceNowQueue({ run, ...opts });
    unregister = registerInvalidator(BUS_NAME, (streamerId, guildIds) => { local?.request(streamerId, guildIds); });
    return local;
}

/**
 * A subscription of `streamerId` was just created in `guildIds` (while the streamer may be live): ask for a prompt
 * targeted check instead of waiting for the scheduler. Never throws.
 * @returns {'local'|'bus'|'none'|'invalid'}
 */
export function requestAnnounceNow(streamerId, guildIds) {
    try {
        const req = normalizeRequest(streamerId, guildIds);
        if (!req) return 'invalid';
        if (local) { local.request(req.streamerId, req.guildIds); return 'local'; }
        return publish(BUS_NAME, [req.streamerId, req.guildIds]) ? 'bus' : 'none';
    } catch {
        return 'none';
    }
}

export function announceNowStatus() {
    return local ? { serving: true, ...local.stats, pending: local.pendingSnapshot().length } : { serving: false };
}

/** Tests only: replace the bus publisher, or drop the local handler. */
export function _setPublishForTest(fn) { publish = typeof fn === 'function' ? fn : publishInvalidate; }
export function _resetForTest() { unregister?.(); unregister = null; local = null; publish = publishInvalidate; }
