/**
 * What the public schedule pages know about a streamer (GET /schedule/:username and its .png, dashboard/server.js):
 *
 *   { state: 'planned', user, segments }   there is something to draw
 *   { state: 'none', user, segments: [] }  Twitch answered that nothing is planned
 *   { state: 'unknown' }                   Twitch has no such account, or did not answer
 *
 * Kept for ten minutes per name, as long as the picture is cached, so the page and its picture ask Twitch once.
 */
const KEEP_MS = 10 * 60_000;
const MAX_NAMES = 500;
const seen = new Map();   // login -> { at, value }

export async function readTwitchSchedule(username, { api = null, now = Date.now } = {}) {
    const login = String(username).toLowerCase();
    const hit = seen.get(login);
    if (hit && now() - hit.at < KEEP_MS) return hit.value;
    const { getTwitchUser, getPlannedStreams } = api || await import('../../utils/platforms/twitch-api.js');
    const user = await getTwitchUser(login).catch(() => null);
    if (!user?.id) return { state: 'unknown' };
    const { answered, segments } = await getPlannedStreams(String(user.id));
    if (!answered) return { state: 'unknown', user };
    const value = { state: segments.length ? 'planned' : 'none', user, segments };
    seen.delete(login);
    seen.set(login, { at: now(), value });
    if (seen.size > MAX_NAMES) seen.delete(seen.keys().next().value);
    return value;
}

/** For tests. */
export const _forget = () => seen.clear();

export default { readTwitchSchedule };
