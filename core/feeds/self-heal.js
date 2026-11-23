/*
 * Feed self-healing (2026-11-22): the recovery each feed source already has, registered with core/feeds/feed-health.js
 * so a source that goes DOWN tries it before anyone is alerted. Each healer uses the feed module's own functions:
 *
 *   bluesky:jetstream   jetstream.reconnect()               drop the socket, connect again (next host if it never opened)
 *   youtube:websub      websub.renewAll({ force: true })    re-subscribe every followed channel at the hub
 *   kick:webhook        repairKickIds + ensureLiveSubscriptions   re-check ids, re-create missing live-status webhooks
 *   kick:api            the same, then one fast-lane pass   (the pass reports OK itself when the API answers)
 *   twitch:helix        new app token, ensureConduit, one fast-lane pass   (EventSub conduit shard re-registered if wrong)
 *   tiktok:<user>       forget the cached profile, re-resolve it, fetch its videos again
 *
 * A healer resolves when the recovery worked and throws when it did not; feed-health retries it with backoff and logs
 * "[FeedHealth] Self-heal ok/failed: <label>". X accounts, YouTube RSS channels and the Bluesky AppView have no
 * recovery of their own (they are plain polls): they alert as before.
 *
 * Dependencies are injectable for tests (tests/feed-self-heal.test.js).
 */
import { registerHealer } from './feed-health.js';

async function defaultDeps() {
    const [kick, tfl, twitch, conduit, tiktok] = await Promise.all([
        import('./kick-live-push.js'), import('./twitch-fast-lane.js'), import('../../utils/platforms/twitch.js'),
        import('../twitch-conduit.js'), import('../../utils/platforms/tiktok.js'),
    ]);
    return {
        repairKickIds: kick.repairKickIds, ensureLiveSubscriptions: kick.ensureLiveSubscriptions, fastLaneTick: kick.fastLaneTick,
        twitchFastLaneTick: tfl.twitchFastLaneTick, forgetAppToken: twitch.forgetAppToken, ensureConduit: conduit.ensureConduit,
        forgetTikTokUser: tiktok.forgetTikTokUser, getUserProfile: tiktok.getUserProfile, getUserVideos: tiktok.getUserVideos,
    };
}

/** The healers, as plain async functions of the source state (exported for tests). */
export function buildHealers({ jetstream = null, websub = null, deps = defaultDeps } = {}) {
    let cached = null;
    const d = async () => (cached ||= (typeof deps === 'function' ? await deps() : deps));
    const kickHeal = async (s) => {
        const x = await d();
        await x.repairKickIds();
        const r = await x.ensureLiveSubscriptions();
        if (r?.error) throw new Error(`Kick subscriptions: ${r.error}`);
        if (r?.failed && !r.subscribed && !r.already) throw new Error(`Kick subscriptions: all ${r.failed} failed`);
        if (s?.key === 'kick:api') await x.fastLaneTick();
        return true;
    };
    return {
        'bluesky:jetstream': async () => {
            if (!jetstream?.reconnect) throw new Error('Jetstream is not running in this process');
            if (!(await jetstream.reconnect('self-heal'))) throw new Error('the socket did not open within 20 s');
            return true;
        },
        'youtube:websub': async () => {
            if (!websub?.renewAll) throw new Error('WebSub is not running in this process');
            const r = await websub.renewAll({ force: true });
            if (r?.error) throw new Error(`cannot list channels: ${r.error}`);
            if (!r?.total) return true;   // nothing followed: nothing to subscribe
            if (r.failed) throw new Error(`${r.failed} of ${r.total} subscription(s) failed`);
            return true;
        },
        'kick:webhook': kickHeal,
        'kick:api': kickHeal,
        'twitch:helix': async () => {
            const x = await d();
            x.forgetAppToken?.();
            await x.ensureConduit();
            await x.twitchFastLaneTick();
            return true;
        },
        'tiktok:': async (s) => {
            const x = await d();
            const user = String(s?.key || '').slice('tiktok:'.length);
            if (!user) throw new Error('no username');
            x.forgetTikTokUser?.(user);
            await x.getUserProfile?.(user);   // re-resolve (secUid, avatar); null is fine when only the video list works
            const videos = await x.getUserVideos(user, 5);
            if (!videos?.length) throw new Error('still no videos returned');
            return true;
        },
    };
}

let unregister = [];

/** Register the healers with feed-health (jobs/social-feed-scheduler.js, after Jetstream and WebSub are created). */
export function registerFeedHealers(opts = {}) {
    unregisterFeedHealers();
    for (const [match, heal] of Object.entries(buildHealers(opts))) unregister.push(registerHealer(match, heal, match));
    return unregister.length;
}

export function unregisterFeedHealers() {
    for (const u of unregister) u();
    unregister = [];
}
