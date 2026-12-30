/*
 * Stream highlights (2026-11-21): ranked moments of a finished Twitch or Kick stream, on /stream/bot/highlights.
 *
 *   signals.js     a chat line → counts (pure)              rank.js       minutes + events + audio peaks → moments (pure)
 *   store.js       stream_highlight_* tables (migration 485) twitch.js     Get Videos, Create Clip From VOD (Helix)
 *   service.js     counting, stream lifecycle, ranking, clips, the page
 *   worker-api.js  the owner's PC: audio peaks from a local recording (127.0.0.1:4651, the voice worker pattern)
 *
 *   attachHighlights(box) → { service, store, start(), stop() }
 *     Called once from core/stream-bot/index.js build(). It wraps feed.publish (every published event also reaches the
 *     highlights service, like viewers and overlays). startStreamBot() calls start(): the minute flush, the ranking tick
 *     and the PC job API.
 *
 * Per profile: off by default, on by default for the owner's profile (BOT_OWNER_ID); the Highlights page switches it.
 */
import { createHighlightStore } from './store.js';
import { createHighlightService } from './service.js';
import { createHighlightTwitch } from './twitch.js';
import { createHighlightWorkerApi } from './worker-api.js';
import { helperSeen } from '../pc-helpers.js';

export async function ownerLiveQuery(db, ownerId = process.env.BOT_OWNER_ID) {
    if (!ownerId) return true;
    const [rows] = await db.query('SELECT COUNT(*) AS n FROM live_announcements WHERE offline_check_count = 0 AND discord_user_id = ?', [String(ownerId)]);
    return Number(rows?.[0]?.n) !== 0;
}

export async function attachHighlights(box) {
    const { store: sbStore, feed, logger, pool } = box;
    const store = createHighlightStore({ db: pool, eventsTable: `${sbStore.prefix || 'stream_bot_'}events` });
    const notify = async (userId, payload) => {
        try {
            const { getPush } = await import('../web-push/index.js');
            return await getPush().notifyUser(userId, 'highlights', payload);
        } catch (err) { logger?.debug?.(`[Highlights] push not sent: ${err?.message}`); return null; }
    };
    const service = createHighlightService({ store, sbStore, twitch: createHighlightTwitch({ auth: box.auth }), notify, logger });

    const publish = feed.publish.bind(feed);
    feed.publish = (profileId, ev) => {
        publish(profileId, ev);
        service.onEvent(profileId, ev).catch((err) => logger?.warn?.(`[Highlights] event failed: ${err?.message}`));
    };

    let timers = [];
    let api = null;
    return {
        service, store,
        start() {
            if (timers.length) return;
            store.available().then((ok) => {
                if (!ok) { logger?.info?.('[Highlights] migration 485 has not run: highlights stay off'); return; }
                timers = [
                    setInterval(() => service.flush(), 20_000),
                    setInterval(() => service.tick().catch((err) => logger?.warn?.(`[Highlights] tick failed: ${err?.message}`)), 120_000),
                ];
                for (const t of timers) t.unref?.();
                api = createHighlightWorkerApi({ service, store, ownerLive: () => ownerLiveQuery(pool), logger, seen: (error) => helperSeen('highlights', { error }) });
                api.listen();
            }).catch(() => {});
        },
        stop() { for (const t of timers) clearInterval(t); timers = []; service.flush(true); api?.close(); },
    };
}

export default { attachHighlights, ownerLiveQuery };
