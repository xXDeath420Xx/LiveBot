// Screenshots for the stream-points guide: the store and the games of the stream bot's Community pages (dashboard/routes/stream-bot-community.js),
// with the page's own defaults and labels. Items, viewers and the running raffle are invented.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export default async function ({ page, ctx, demo }) {
    const imp = (rel) => import(pathToFileURL(path.join(ctx.root, rel)).href);
    const [C, { commandDrafts }, { DELIVERY_LABEL, REDEMPTION_LABEL }] = await Promise.all([imp('core/stream-bot/community/settings.js'), imp('core/stream-bot/community/seed.js'), imp('core/stream-bot/community/shop.js')]);
    const commands = (group) => commandDrafts(group).map((d, i) => ({ name: d.name, command: d.trigger_config.match.text.trim(), id: 700 + i, enabled: true }));
    const item = (id, name, cost, o = {}) => ({ id, name, description: '', cost, stock: null, perUserLimit: null, limitWindow: 'day', cooldownSec: 0, automationId: null, delivery: 'now', restockTo: null, restockHours: null, enabled: true, ...o });
    const redeemed = (id, itemName, platform, viewerName, cost, status, h, min) => ({ id, itemName, platform, viewerName, cost, status, createdAt: demo.D(2026, 11, 18, h, min) });
    page('stream-points-store', 'stream-bot/community-store', () => ({
        active: 'community', section: 'store', ready: true, currency: 'leaves', commands: commands('store'), delivery: DELIVERY_LABEL, states: REDEMPTION_LABEL,
        windows: [{ value: 'day', label: 'in 24 hours' }, { value: 'ever', label: 'ever' }],
        automations: [{ id: 9, name: 'Store: drink some water', enabled: false }, { id: 10, name: 'Store: confetti', enabled: false }],
        items: [item(1, 'Hydrate', 200, { description: 'Reminds the streamer to drink', cooldownSec: 60, automationId: 9 }), item(2, 'Confetti', 500, { automationId: 10 }),
            item(3, 'Pick the next game', 5000, { description: 'We play it this week', stock: 1, perUserLimit: 1, delivery: 'manual' })],
        redemptions: [redeemed(12, 'Hydrate', 'twitch', 'Wren_Reads', 200, 'done', 21, 12), redeemed(11, 'Confetti', 'kick', 'Pip', 500, 'done', 21, 4)],
    }), {
        alt: 'The store page: the items Hydrate, Confetti and Pick the next game with their cost in leaves, the stock, the limit per viewer and the automation each one runs.',
        guides: ['stream-points'], height: 900,
    });
    page('stream-points-games', 'stream-bot/community-games', () => ({
        active: 'community', section: 'games', ready: true, pointsReady: true, tablesReady: true, currency: 'leaves', commands: commands('games'), limits: C.LIMITS,
        settings: C.gamesWithDefaults({ slots: { enabled: true }, duel: { enabled: true } }), heistTargets: C.HEIST_TARGETS.map((k) => ({ value: k, label: C.HEIST_LABEL[k] })),
        live: { lineup: { open: false, liveSize: 1, requireNote: false, token: '', playing: [], list: [] }, panel: null, raffle: null, heist: null },
    }), {
        alt: 'The Chat games page: slots switched on, with the smallest and the largest bet, what two and three matching symbols pay, and the list of symbols.',
        guides: ['stream-points'], height: 1000,
    });
}
