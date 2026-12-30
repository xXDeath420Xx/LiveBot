/*
 * Live connections (server-sent events, socket.io) are let in once, by the session they open with, and then stay open for
 * hours. This ends the ones whose session is gone since: signed out, here or from another browser (/settings/sign-ins),
 * or expired. Checked once a minute in every process that serves the site, because the sign-out may have been handled by
 * another one.
 *
 * A source is a function that lists its open connections: [{ sessionId, end() }].
 */
import logger from '../../utils/logger.js';

const sources = new Set();
const responses = new Map();   // session id -> Set of responses still open

export const addLiveSource = (list) => { sources.add(list); return () => sources.delete(list); };

/** Remember a signed-in person's response until it is over. Called for every request; only event streams stay open. */
export function trackResponse(sessionId, res) {
    if (typeof res?.once !== 'function') return;
    if (!responses.has(sessionId)) responses.set(sessionId, new Set());
    const set = responses.get(sessionId);
    set.add(res);
    res.once('close', () => { set.delete(res); if (!set.size && responses.get(sessionId) === set) responses.delete(sessionId); });
}

const eventStreams = () => [...responses].flatMap(([sessionId, set]) => [...set]
    .filter((res) => String(res.getHeader?.('content-type') || '').startsWith('text/event-stream'))
    .map((res) => ({ sessionId, end: () => res.end() })));
addLiveSource(eventStreams);

/** `signedIn(ids)` resolves to the Set of those session ids that are still signed in. */
export async function endOrphans(signedIn) {
    const open = [...sources].flatMap((list) => list());
    if (!open.length) return 0;
    const alive = await signedIn([...new Set(open.map((c) => c.sessionId))]);
    const gone = open.filter((c) => !alive.has(c.sessionId));
    for (const c of gone) { try { c.end(); } catch { /* already closed */ } }
    return gone.length;
}

export function watchLiveConnections(signedIn, everyMs = 60_000) {
    const timer = setInterval(() => {
        endOrphans(signedIn).catch((err) => logger.warn('[Session] Could not check live connections', { error: err.message }));
    }, everyMs);
    timer.unref?.();
    return () => clearInterval(timer);
}

export default { addLiveSource, trackResponse, endOrphans, watchLiveConnections };
