/*
 * Stream bot wave 4b (wave4b-report.md): what wave 4 left undone. Module map:
 *
 *   countdowns.js   countdowns that survive restarts and overlay reloads (stream_bot_countdowns, migration 486)
 *   leaderboard.js  the Leaderboard overlay's data and its overlay-service plugin
 *   widgets.js      custom HTML widgets: the sandboxed frame, its CSP, the postMessage feed, the super-admin kill switch
 *   decks.js        phone control decks: buttons, deck keys with per-key button lists, pressing a button
 *   groups-admin.js the Viewer groups page: search, add and remove by hand, CSV import and export
 *
 *   attachWave4b(box, { fx, groups }) → { countdowns, leaderboard, moderation, decks: { dstore, service }, groupsAdmin, start(), stop() }
 *     Called from core/stream-bot/wave4/index.js (after wave 4 has made the countdown effects and the group store), so
 *     core/stream-bot/index.js does not change. It plugs into the overlay service with service.use() (overlays/service.js):
 *       leaderboard, widget   two more overlay types
 *       countdown pages       a Text and media page (or the alert box when there is none) that opens or reloads is sent the
 *                             countdowns meant for it again
 *     start() restores the stored countdowns (wave4 start()).
 */
import { createCountdownStore } from './countdowns.js';
import { createLeaderboardData, leaderboardPlugin } from './leaderboard.js';
import { createWidgetModeration, widgetPlugin } from './widgets.js';
import { createDeckStore, createDeckService } from './decks.js';
import { createGroupsAdmin } from './groups-admin.js';
import { describeEvent } from '../events.js';

/** Overlay plugin: countdowns again for a page that opens (OBS loading the source, a reload, a reconnect after a restart). */
export function countdownPagePlugin({ fx, ostore }) {
    return {
        types: [],
        async onAttach(e, client) {
            const o = e.overlay;
            if (o.type !== 'canvas' && o.type !== 'alerts') return;
            let onlyChosen = false;
            // A countdown with no overlay chosen shows on the Text and media overlay, or on the alert box when there is none.
            if (o.type === 'alerts') onlyChosen = (await ostore.list(o.profileId).catch(() => [])).some((x) => x.type === 'canvas');
            for (const frame of fx.framesFor(o.profileId, o, { onlyChosen })) client.send('action', frame);
        },
    };
}

export async function attachWave4b(box, { fx, groups } = {}) {
    const { pool, store, logger, hub } = box;
    const prefix = store.prefix || 'stream_bot_';
    const countdowns = createCountdownStore({ db: pool, prefix, logger });

    const [{ withDefaults: viewerDefaults }] = await Promise.all([import('../viewers/settings.js')]);
    const leaderboard = createLeaderboardData({ db: pool, prefix, store, viewerSettings: (p) => viewerDefaults(p?.settings?.viewers),
        excludeLogins: async (pid) => (await box.viewers?.service?.botsFor(pid))?.list,
        streamStart: (pid) => box.overlays?.ostore?.lastStreamStart(pid, new Date(Date.now() - 36 * 3600_000)) ?? null });
    const moderation = createWidgetModeration({ db: pool, prefix });

    const svc = box.overlays?.service || null;
    if (svc?.use) {
        svc.use(leaderboardPlugin({ data: leaderboard }));
        svc.use(widgetPlugin({ moderation, store, media: box.overlays.media, describe: (ev) => { try { return describeEvent(ev); } catch { return ev?.type || ''; } } }));
        if (fx) svc.use(countdownPagePlugin({ fx, ostore: box.overlays.ostore }));
    } else {
        logger?.warn?.('[StreamBotWave4b] the overlay service has no plugin hook: the Leaderboard and Custom widget overlays are off');
    }

    const dstore = createDeckStore({ db: pool, prefix });
    const decks = { dstore, service: createDeckService({ dstore, store, engine: box.engine, io: box.io, hub, ostore: box.overlays?.ostore || null }) };
    const groupsAdmin = groups ? createGroupsAdmin({ db: pool, prefix, groups }) : null;

    return {
        countdowns, leaderboard, moderation, decks, groupsAdmin,
        async start() {
            if (!fx) return;
            const n = await fx.restore();
            if (n) logger?.info?.(`[StreamBotWave4b] ${n} countdown${n === 1 ? '' : 's'} resumed after the restart`);
        },
        stop() {},
    };
}

export default { attachWave4b, countdownPagePlugin };
