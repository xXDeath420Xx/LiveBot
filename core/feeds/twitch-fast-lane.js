/*
 * Twitch go-live safety net (feed-latency work, 2026-11-21).
 *
 * Twitch go-lives arrive by EventSub (stream.online) and are posted ~1 s after Twitch delivers them (Twitch itself
 * delivers ~14 s after the stream starts). When a notification is missed (a subscription that failed, a delivery
 * Twitch dropped, a restart at the wrong moment), the post waited for the stream-check cycle, ~3 minutes; one such
 * second post took 139 s on 2026-11-21.
 *
 * Every 60 s this asks Helix for the live streams of every tracked Twitch channel in batches of 100 ids
 * (GET /helix/streams?user_id=..., about 10 requests a minute for ~940 channels, well inside the 800/min app
 * limit) and announces any stream from its first 15 minutes that has no post up, through the same pipeline
 * EventSub uses. Each broadcast is triggered at most once per 10 minutes (shouldTrigger).
 * TWITCH_FAST_LANE=0 turns it off.
 */
import logger from '../../utils/logger.js';
import { reportOk, reportFail } from './feed-health.js';
import { noteLiveDetected } from './latency-ledger.js';
import { liveWithoutPost, shouldTrigger } from './kick-live-push.js';

const INTERVAL_MS = Math.max(30_000, Number(process.env.TWITCH_FAST_LANE_MS) || 60_000);

/** Pure: Helix /streams URLs for a list of user ids, 100 per request. */
export function streamsUrls(ids) {
    const out = [];
    for (let i = 0; i < ids.length; i += 100) {
        const q = new URLSearchParams({ first: '100' });
        for (const id of ids.slice(i, i + 100)) q.append('user_id', String(id));
        out.push(`https://api.twitch.tv/helix/streams?${q}`);
    }
    return out;
}

async function deps() {
    const [{ default: pool }, sm, tw] = await Promise.all([
        import('../../utils/db.js'), import('../stream-manager.js'), import('../../utils/platforms/twitch-api.js'),
    ]);
    return { pool, checkStreamerNow: sm.checkStreamerNow, getLiveAnnouncements: sm.getLiveAnnouncements, getAccessToken: tw.getAccessToken };
}

export async function twitchFastLaneTick(d = null, fetchImpl = globalThis.fetch) {
    const { pool, checkStreamerNow, getLiveAnnouncements, getAccessToken } = d || await deps();
    const [tracked] = await pool.execute(
        `SELECT DISTINCT s.streamer_id, s.username, s.platform_user_id
           FROM streamers s JOIN subscriptions sub ON sub.streamer_id = s.streamer_id
          WHERE s.platform = 'twitch' AND sub.paused = 0 AND s.platform_user_id REGEXP '^[0-9]+$'`);
    if (!tracked.length) return [];
    const token = await getAccessToken();
    const headers = { 'Client-ID': process.env.TWITCH_CLIENT_ID, Authorization: `Bearer ${token}` };
    const live = new Map();
    for (const url of streamsUrls(tracked.map(t => t.platform_user_id))) {
        const r = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15000) });
        if (!r.ok) throw new Error(`helix streams ${r.status}`);
        const j = await r.json();
        for (const s of j.data || []) if (s.type === 'live') live.set(String(s.user_id), { started_at: s.started_at });
    }
    reportOk('twitch:helix', { platform: 'twitch', label: 'Twitch Helix (go-live safety net)' });
    const due = liveWithoutPost(tracked, live, getLiveAnnouncements().keys(), { platform: 'twitch', maxAgeMs: 15 * 60_000 })
        .filter(s => shouldTrigger(`tw${s.streamer_id}`, s.started_at));
    for (const s of due) {
        noteLiveDetected('twitch', s.username, 'fastlane');
        logger.info(`[TwitchFastLane] ${s.username} is live with no post (EventSub missed it?) — announcing (streamer_id ${s.streamer_id})`);
        checkStreamerNow(s.streamer_id, { forceLive: true }).catch(err => logger.error(`[TwitchFastLane] announce failed for ${s.username}: ${err.message}`));
    }
    return due;
}

let timer = null;
let running = false;
export function startTwitchFastLane() {
    if (timer || process.env.TWITCH_FAST_LANE === '0') return;
    timer = setInterval(() => {
        if (running) return;
        running = true;
        twitchFastLaneTick()
            .catch(err => { reportFail('twitch:helix', err, { platform: 'twitch', label: 'Twitch Helix (go-live safety net)' }); logger.debug(`[TwitchFastLane] failed: ${err.message}`); })
            .finally(() => { running = false; });
    }, INTERVAL_MS);
    timer.unref?.();
}
export function stopTwitchFastLane() { if (timer) clearInterval(timer); timer = null; }
