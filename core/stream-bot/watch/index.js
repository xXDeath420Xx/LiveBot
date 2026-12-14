/*
 * Game watcher (2026-12-13/14; Member72's R.E.P.O. cart-hit counter). Module map:
 *
 *   settings.js  the Game watcher overlay's settings (pure)
 *   frames.js    pictures from the page, kept on disk; examples saved by the step
 *   steps.js     "Game watcher: save the last seconds as examples" (registered with the overlay steps, overlays/index.js)
 *   embedder.js  a picture → a fingerprint (small open model on this server's CPU, read from disk only)
 *   detector.js  live: the newest picture against the saved examples; shadow log until "Count moments by itself" is ticked
 *
 *   attachWatch(box) → { start(), stop(), detector }   called from core/stream-bot/index.js build(), after the overlays.
 *     Registers the 'game.moment' trigger ("Game watcher: a moment seen", optional moment name) and lets ingest.internal take it.
 *     start() runs the detector; startStreamBot calls it, so it runs only in the bot process (never in the dashboard workers).
 */
import { createGameWatchDetector } from './detector.js';
import { createEmbedder } from './embedder.js';
import { cleanWatch } from './settings.js';

export const GAME_MOMENT = Object.freeze({
    type: 'game.moment', label: 'Game watcher: a moment seen', group: 'Stream bot', platforms: ['bot'], fields: ['amount'],
    // 2026-12-14: `when` — counted ("Count moments by itself" is on; the default), guess (shadow mode: say it, mods correct it), any.
    config: Object.freeze([{ name: 'label', kind: 'text', label: 'Moment name, such as cart_hit (empty: any moment)' },
        { name: 'when', kind: 'select', label: 'Run for', options: ['counted', 'guess', 'any'], default: 'counted',
            optionLabels: { counted: 'Moments it counts (Count moments by itself is on)', guess: 'Its guesses while it is still learning', any: 'Both' } }]),
    sample: Object.freeze({ amount: null, metadata: Object.freeze({ label: 'cart_hit', margin: 0.08, counted: true }) }),
    match: (cfg, ev) => {
        if (ev.test) return true;
        if (String(cfg.label || '').trim() && String(cfg.label).trim().toLowerCase() !== ev.metadata?.label) return false;
        const when = cfg.when || 'counted';
        return when === 'any' || (when === 'guess' ? ev.metadata?.counted === false : ev.metadata?.counted !== false);
    },
});

const SETTINGS_CACHE_MS = 30_000;

export async function attachWatch(box) {
    const { ingest, logger } = box;
    const eventsMod = await import('../events.js');
    eventsMod.registerEventType(GAME_MOMENT);
    eventsMod.registerDescriber?.((ev) => (ev.type === 'game.moment' ? `Game watcher saw ${ev.metadata?.label || 'a moment'}` : null));
    ingest?.allowInternal?.('game.moment', { store: false });

    const cache = new Map();   // profile id → { at, value }
    /** The profile's Game watcher settings (its first watch overlay), or null when it has none. */
    async function settingsFor(profileId) {
        const hit = cache.get(profileId);
        if (hit && Date.now() - hit.at < SETTINGS_CACHE_MS) return hit.value;
        let value = null;
        try {
            const list = await box.overlays?.ostore?.list(profileId);
            const o = (list || []).find((x) => x.type === 'watch');
            value = o ? cleanWatch(o.config || {}) : null;
        } catch { value = hit?.value ?? null; }
        cache.set(profileId, { at: Date.now(), value });
        return value;
    }

    const detector = createGameWatchDetector({
        embedder: createEmbedder(), settingsFor, logger,
        onMoment: (profileId, m) => ingest.internal(Number(profileId), {
            platform: 'bot', type: 'game.moment', channelId: null, user: null, amount: null, currency: null, message: null,
            metadata: { label: m.label, margin: m.margin, counted: !!m.counted }, raw: null, occurredAt: new Date(m.at), dedupeKey: null,
        }),
    });
    return { detector, start: () => detector.start(), stop: () => detector.stop() };
}
