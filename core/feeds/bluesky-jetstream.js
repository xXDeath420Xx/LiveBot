/*
 * Bluesky push through Jetstream (feed-latency work, 2026-11-21).
 *
 * Jetstream (github.com/bluesky-social/jetstream, run by Bluesky at jetstream{1,2}.us-{east,west}.bsky.network)
 * is the public JSON firehose. We open ONE WebSocket filtered to the DIDs our bluesky_feeds follow
 * (wantedDids) and to posts and reposts (wantedCollections), so only our creators' events arrive. On a create
 * event the feeds of that account run at once (core/bluesky-feed.js checkBlueskyFeedsForDid), instead of
 * waiting for the 15-minute poll.
 *
 *   resume    every event carries time_us; the newest is saved to feed_push_state every 10 s, and a
 *             reconnect (or a restart) asks for `cursor = saved - 5 s`, so events during a disconnect or
 *             downtime are replayed (Jetstream keeps about a day). Older cursors are dropped: the poll
 *             catches up instead.
 *   failover  a closed or failing socket reconnects with backoff (1 s .. 60 s) and moves to the next host.
 *   filter    the DID list is re-read every minute; a change reconnects with the new list (with the cursor).
 *   silence   our accounts post rarely, so a quiet socket is normal; it is still recycled after 15 minutes
 *             without any frame, with the cursor, so a dead TCP connection can never hide events for long.
 *   health    'bluesky:jetstream' is OK while the socket is open, failing while it cannot connect.
 *
 * Node 22's global WebSocket is used (no new dependency).
 */
import logger from '../../utils/logger.js';
import { reportOk, reportFail } from './feed-health.js';

export const JETSTREAM_HOSTS = Object.freeze([
    'jetstream2.us-east.bsky.network',
    'jetstream1.us-east.bsky.network',
    'jetstream1.us-west.bsky.network',
    'jetstream2.us-west.bsky.network',
]);
export const COLLECTIONS = Object.freeze(['app.bsky.feed.post', 'app.bsky.feed.repost']);
const CURSOR_KEY = 'bluesky:jetstream:cursor';
const REPLAY_US = 5_000_000;            // ask for 5 s before the last event we saw
const MAX_CURSOR_AGE_US = 20 * 3600e6;  // older than this: no cursor (Jetstream would not have it anyway)
const SILENCE_MS = 15 * 60_000;
const DEBOUNCE_MS = 500; // a thread arrives as several creates within milliseconds

/** Pure: the subscribe URL. */
export function buildJetstreamUrl(host, dids, cursorUs = null, nowUs = Date.now() * 1000) {
    const q = new URLSearchParams();
    for (const c of COLLECTIONS) q.append('wantedCollections', c);
    for (const d of [...new Set(dids)].sort()) q.append('wantedDids', d);
    if (cursorUs && nowUs - cursorUs < MAX_CURSOR_AGE_US) q.set('cursor', String(Math.max(0, Math.floor(cursorUs - REPLAY_US))));
    return `wss://${host}/subscribe?${q.toString()}`;
}

/** Pure: a Jetstream frame -> { did, uri, collection, timeUs, createdAt } for a create we care about, or null. */
export function parseJetstreamEvent(raw, dids = null) {
    let ev;
    try { ev = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(Buffer.from(raw).toString('utf8')); } catch { return null; }
    if (ev?.kind !== 'commit' || ev.commit?.operation !== 'create') return { timeUs: ev?.time_us || null };
    const { collection, rkey, record } = ev.commit;
    if (!COLLECTIONS.includes(collection) || !ev.did || !rkey) return { timeUs: ev.time_us || null };
    if (dids && !dids.has(ev.did)) return { timeUs: ev.time_us || null };
    return {
        did: ev.did, collection, rkey, timeUs: ev.time_us || null,
        uri: `at://${ev.did}/${collection}/${rkey}`,
        createdAt: record?.createdAt || null,
        // a reply is a post with record.reply; feeds that filter replies drop it in the normal walk anyway
        isReply: !!record?.reply,
        subjectUri: record?.subject?.uri || null,
    };
}

/**
 * @param {object} d
 * @param {() => Promise<string[]>} d.listDids          DIDs to follow (from bluesky_feeds)
 * @param {(ev) => Promise<void>} d.onPost              a create event for one of them
 * @param {{get(k), set(k, v)}} d.state                 cursor store (feed_push_state)
 * @param {typeof WebSocket} [d.WS]
 */
export function createJetstream({ listDids, onPost, state, WS = globalThis.WebSocket, log = logger, hosts = JETSTREAM_HOSTS,
    now = () => Date.now(), refreshMs = 60_000 } = {}) {
    let ws = null;
    let hostIdx = 0;
    let dids = new Set();
    let cursorUs = null;
    let savedCursor = null;
    let backoff = 1000;
    let stopped = true;
    let lastFrame = 0;
    let timers = [];
    let reconnectTimer = null;
    const pending = new Map(); // did -> { timer, ev }
    const stats = { connects: 0, events: 0, posts: 0, lastEventAt: null, host: null };

    const health = (ok, err) => ok
        ? reportOk('bluesky:jetstream', { platform: 'bluesky', label: 'Bluesky Jetstream (push)' })
        : reportFail('bluesky:jetstream', err, { platform: 'bluesky', label: 'Bluesky Jetstream (push)' });

    async function loadCursor() {
        try { const v = await state.get(CURSOR_KEY); savedCursor = v ? Number(v) : null; cursorUs = savedCursor; } catch { /* none */ }
    }
    async function saveCursor() {
        if (!cursorUs || cursorUs === savedCursor) return;
        try { await state.set(CURSOR_KEY, String(cursorUs)); savedCursor = cursorUs; } catch (err) { log.debug?.(`[Jetstream] cursor save failed: ${err.message}`); }
    }

    function dispatch(ev) {
        // Several events for one account in a burst (a thread) run the feed once.
        const cur = pending.get(ev.did);
        if (cur) { cur.ev = ev; return; }
        const entry = { ev, detectedAt: now() };
        entry.timer = setTimeout(() => {
            pending.delete(ev.did);
            stats.posts++;
            Promise.resolve(onPost({ ...entry.ev, detectedAt: entry.detectedAt })).catch(err => log.error?.(`[Jetstream] handling ${entry.ev.uri} failed: ${err.message}`));
        }, DEBOUNCE_MS);
        pending.set(ev.did, entry);
    }

    function connect() {
        if (stopped) return;
        if (!dids.size) { scheduleReconnect(refreshMs); return; }
        if (typeof WS !== 'function') { health(false, 'no WebSocket in this runtime'); return; }
        const host = hosts[hostIdx % hosts.length];
        const url = buildJetstreamUrl(host, [...dids], cursorUs, now() * 1000);
        let opened = false;
        try { ws = new WS(url); } catch (err) { health(false, err.message); scheduleReconnect(); return; }
        stats.host = host;
        lastFrame = now(); // the silence timer counts from the connect, not from the epoch
        const sock = ws;
        sock.onopen = () => {
            opened = true; backoff = 1000; lastFrame = now(); stats.connects++;
            health(true);
            log.info?.(`[Jetstream] connected to ${host} for ${dids.size} Bluesky account(s)${url.includes('cursor=') ? ', replaying from the saved cursor' : ''}`);
        };
        sock.onmessage = (msg) => {
            lastFrame = now();
            const ev = parseJetstreamEvent(msg.data, dids);
            if (ev?.timeUs && (!cursorUs || ev.timeUs > cursorUs)) cursorUs = ev.timeUs;
            if (ev?.uri) { stats.events++; stats.lastEventAt = lastFrame; dispatch(ev); }
        };
        sock.onerror = (e) => { if (!opened) health(false, e?.message || `cannot connect to ${host}`); };
        sock.onclose = (e) => {
            if (ws === sock) ws = null;
            if (stopped) return;
            if (!opened) hostIdx++; // never opened: try the next host
            log.debug?.(`[Jetstream] closed (${e?.code || '?'}) from ${host}; reconnecting`);
            scheduleReconnect();
        };
    }

    function scheduleReconnect(ms = null) {
        if (stopped || reconnectTimer) return;
        const wait = ms ?? backoff;
        backoff = Math.min(60_000, backoff * 2);
        reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, wait);
        reconnectTimer.unref?.();
    }

    function recycle(reason) {
        log.debug?.(`[Jetstream] reconnecting: ${reason}`);
        const sock = ws; ws = null;
        try { sock?.close(); } catch { /* already closed */ }
        if (!reconnectTimer) { backoff = 1000; scheduleReconnect(250); }
    }

    async function refresh() {
        let next;
        try { next = new Set(await listDids()); } catch (err) { log.debug?.(`[Jetstream] DID list failed: ${err.message}`); return; }
        const changed = next.size !== dids.size || [...next].some(d => !dids.has(d));
        dids = next;
        if (changed && ws) recycle(`followed accounts changed (${dids.size})`);
        else if (!ws && !reconnectTimer) connect();
        if (ws && ws.readyState === 1 && now() - lastFrame > SILENCE_MS) { lastFrame = now(); recycle('15 min without a frame'); }
        else if (ws && ws.readyState === 1) health(true);
    }

    return {
        async start() {
            if (!stopped) return;
            stopped = false;
            await loadCursor();
            await refresh();
            timers.push(setInterval(() => { refresh().catch(() => {}); }, refreshMs));
            timers.push(setInterval(() => { saveCursor().catch(() => {}); }, 10_000));
            for (const t of timers) t.unref?.();
        },
        async stop() {
            stopped = true;
            for (const t of timers) clearInterval(t);
            timers = [];
            if (reconnectTimer) clearTimeout(reconnectTimer);
            reconnectTimer = null;
            for (const p of pending.values()) clearTimeout(p.timer);
            pending.clear();
            try { ws?.close(); } catch { /* closed */ }
            ws = null;
            await saveCursor();
        },
        stats: () => ({ ...stats, dids: dids.size, cursorUs, open: !!ws && ws.readyState === 1 }),
        /**
         * Self-heal (core/feeds/self-heal.js): drop the socket and connect again now (to the next host when the last
         * attempts never opened). Resolves true once a socket is open, false after waitMs without one.
         */
        async reconnect(reason = 'self-heal', { waitMs = 20_000, pollMs = 250 } = {}) {
            if (stopped) return false;
            const before = stats.connects;
            if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
            if (ws) recycle(reason); else { backoff = 1000; connect(); }
            for (let waited = 0; waited < waitMs; waited += pollMs) {
                await new Promise(r => { const t = setTimeout(r, pollMs); t.unref?.(); });
                if (stats.connects > before && ws && ws.readyState === 1) return true;
            }
            return false;
        },
        _dispatch: dispatch,
    };
}

/** feed_push_state as a tiny key/value store. */
export function dbState(db) {
    return {
        async get(k) {
            const [rows] = await db.execute('SELECT v FROM feed_push_state WHERE k = ?', [k]);
            return rows[0]?.v ?? null;
        },
        async set(k, v) {
            await db.execute('INSERT INTO feed_push_state (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)', [k, String(v)]);
        },
    };
}
