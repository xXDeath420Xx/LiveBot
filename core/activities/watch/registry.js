/*
 * Watch Together as the rest of the bot sees it: what is playing in a server, and stop, skip, pause, play and jump from
 * Discord (/movie and /watch, and the buttons of the film panel).
 *
 * The sessions live in the process that serves /activity, the bot process (dashboard/routes/activities/index.js registers its
 * manager here). The commands of a server with its own bot run in another process (pm2 cf-bots). So:
 *   - what is playing is read from the saved sessions (table activity_watch_sessions, store.js), which the manager writes
 *     within a second of every change;
 *   - a request goes straight to the manager in its own process, and over the cache bus (core/cache-bus.js) from any other,
 *     the way core/feeds/announce-now.js sends its requests. It brings no answer back: the caller watches the saved
 *     sessions until the change shows (waitForWatch).
 */
import pool from '../../../utils/db.js';
import logger from '../../../utils/logger.js';
import { registerInvalidator, publishInvalidate } from '../../cache-bus.js';

export const BUS_NAME = 'core/activities/watch/registry.js#request';
export const ACTIONS = Object.freeze(['stop', 'next', 'pause', 'play', 'seek']);

let current = null;
let publish = publishInvalidate;

/** The live session manager (core/activities/watch/sessions.js), in the process that runs the sessions; null elsewhere. */
export function setWatchSessions(manager) { current = manager || null; }
export function getWatchSessions() { return current; }

async function carryOut(sessionId, action, position) {
    const s = current?.getById(String(sessionId));
    if (!s) return;
    try {
        if (action === 'stop') await current.end(s, 'stopped from Discord');
        else if (action === 'next') await current.next(s);
        else await current.control(s, { action, position });
    } catch (e) {
        logger.info(`[watch] ${action} from Discord was refused in session ${s.id.slice(0, 6)}: ${e.code || e.message}`);
    }
}
registerInvalidator(BUS_NAME, (sessionId, action, position) => (current && ACTIONS.includes(action) ? carryOut(sessionId, action, position) : null));

/** Ask for one of ACTIONS in a session. The caller checks who may. false: nobody could be asked (the bus is down). */
export function requestWatch(sessionId, action, position = null) {
    if (!sessionId || !ACTIONS.includes(action)) return false;
    if (current) { carryOut(sessionId, action, position); return true; }
    return publish(BUS_NAME, [String(sessionId), action, position]) === true;
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** One saved session as a command or a panel needs it. label is null while nothing has been picked. */
function fromRow(r, now) {
    let st = null;
    try { st = JSON.parse(r.state_json); } catch { st = null; }
    const m = st?.media || null;
    const p = st?.playback || {};
    const paused = p.paused !== false;
    const runtimeSec = num(m?.runtimeSec);
    const at = num(p.at) || now;
    const position = num(p.position) + (paused ? 0 : (now - at) / 1000);
    const queue = Array.isArray(st?.queue) ? st.queue.map((q) => String(q?.label || 'Episode')) : [];
    return {
        id: r.id, channelId: r.channel_id || null, hostId: r.user_id, label: m?.label || null, paused,
        positionSec: Math.max(0, runtimeSec ? Math.min(runtimeSec, position) : position), runtimeSec,
        endsAt: !paused && runtimeSec ? at + (runtimeSec - num(p.position)) * 1000 : null,
        queue, queueIndex: Number.isInteger(st?.queueIndex) ? st.queueIndex : -1,
        watching: Number.isInteger(st?.watching) ? st.watching : null,
        change: `${m?.gen ?? 0}:${at}:${paused}`,   // another value after every title, pause, play and jump
    };
}

/** The Watch Together sessions running in a server, the last one that changed first. */
export async function liveSessions(guildId, { db = pool, now = Date.now() } = {}) {
    if (!guildId) return [];
    const [rows] = await db.execute(
        `SELECT id, channel_id, user_id, state_json FROM activity_watch_sessions
          WHERE guild_id = ? AND ended_at IS NULL AND updated_at > (NOW() - INTERVAL 6 HOUR) ORDER BY updated_at DESC LIMIT 20`, [String(guildId)]);
    return rows.map((r) => fromRow(r, now));
}

/** Read the server's sessions until done(sessions) is true. The sessions then, or null when it did not happen in time. */
export async function waitForWatch(guildId, done, { tries = 12, everyMs = 400, read = liveSessions } = {}) {
    for (let i = 0; i < tries; i++) {
        await new Promise((r) => setTimeout(r, everyMs));
        const list = await read(guildId).catch(() => null);
        if (list && done(list)) return list;
    }
    return null;
}

export function _setPublishForTest(fn) { publish = typeof fn === 'function' ? fn : publishInvalidate; }
