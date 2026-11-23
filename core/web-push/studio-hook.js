/*
 * Web Push: CertiFried Studio lost its connection (core/stream-bot/realtime.js onDisconnect).
 *
 *   studioDisconnectHook({ store, hub, isLive, notify, waitMs, setTimer }) → (conn, code) => void
 *
 * Only a Studio device (kind 'studio'), only for an unexpected close: 1006 (the app or the PC vanished: a crash, sleep or a
 * network drop) or 4408 (no heartbeat). A normal quit (1000/1001), "connected again from somewhere else" (4409), a revoked
 * key (4403) and the server's own restart are not news. It waits `waitMs` (90 s): Studio reconnects on its own after a
 * blip, and then nothing is sent. The streamer gets "Studio lost its connection" (and "while you were live" when they were).
 * Studio Web (a browser tab, core/stream-bot/realtime.js isWebClient) never sends it.
 * Tested in tests/web-push.test.js.
 */
import { pushStudioLost } from './index.js';
import { isWebClient } from '../stream-bot/realtime.js';

export const UNEXPECTED = new Set([1006, 4408]);

export function studioDisconnectHook({ store, hub = null, isLive = async () => false, notify = pushStudioLost, waitMs = 90_000, setTimer = (fn, ms) => setTimeout(fn, ms).unref?.() } = {}) {
    let hubRef = hub;
    const hook = (conn, code) => {
        if (!conn || conn.kind !== 'studio' || !UNEXPECTED.has(Number(code)) || !conn.profileId) return;
        if (isWebClient(conn)) return;   // Studio Web: a closed or sleeping browser tab is not "Studio lost its connection"
        setTimer(async () => {
            try {
                if (hubRef?.connected?.(conn.profileId)?.some((d) => d.deviceId === conn.deviceId)) return;   // back already
                const profile = await store.getProfile(conn.profileId);
                if (!profile?.ownerDiscordId) return;
                notify(String(profile.ownerDiscordId), { live: !!(await isLive(conn.profileId).catch(() => false)) });
            } catch { /* never throw from a timer */ }
        }, waitMs);
    };
    hook.setHub = (h) => { hubRef = h; };
    return hook;
}

export default { studioDisconnectHook, UNEXPECTED };
