/**
 * What the "stream has ended" edit links to, per platform (2026-12-03). It was Twitch only, so an ended Kick or
 * YouTube post said "This streamer does not have VODs enabled", which was rarely true.
 *   twitch  - the latest VOD (utils/platforms/twitch.js getLatestVod).
 *   youtube - the stream's own replay (utils/platforms/youtube.js getLatestLiveReplay, Data API).
 *   kick    - the channel's videos page: Kick has no public VOD API (same choice as core/highlights/service.js).
 * Returns { url, title, label? } or null and never throws: a failed lookup must not block the end-of-stream edit.
 * One answer per streamer for MEMO_MS, since one stream ending is edited in every server that announced it.
 */
import * as twitchApi from '../utils/platforms/twitch.js';
import { getLatestLiveReplay } from '../utils/platforms/youtube.js';

export const MEMO_MS = 5 * 60_000;
const memo = new Map();   // "platform:username" -> { at, promise }

export function kickPastStreams(slug) {
    const s = String(slug || '').trim().toLowerCase();
    return s ? { url: `https://kick.com/${encodeURIComponent(s)}/videos`, title: null, label: 'Watch past streams on Kick' } : null;
}

export async function getEndedStreamVod(platform, username, {
    startedAt = null,
    twitchVod = (u) => twitchApi.getLatestVod(u),
    youtubeReplay = (u, o) => getLatestLiveReplay(u, o),
    cache = memo,
    now = Date.now(),
} = {}) {
    const p = String(platform || '').toLowerCase();
    if (!username || !['twitch', 'youtube', 'kick'].includes(p)) return null;
    if (p === 'kick') return kickPastStreams(username);
    const k = `${p}:${String(username).toLowerCase()}`;
    const hit = cache.get(k);
    if (hit && now - hit.at < MEMO_MS) return hit.promise;
    const promise = (async () => {
        try {
            const vod = p === 'twitch' ? await twitchVod(username) : await youtubeReplay(username, { startedAt });
            return vod?.url ? vod : null;
        } catch {
            return null;
        }
    })();
    cache.set(k, { at: now, promise });
    if (cache.size > 500) for (const [key, v] of cache) if (now - v.at > MEMO_MS) cache.delete(key);
    return promise;
}
