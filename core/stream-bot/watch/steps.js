/*
 * Game watcher (2026-12-13): the automation step that saves the last seconds of the game as examples, e.g. a !hit command
 * that a mod types when Member72 gets hit by the cart. The examples teach the detector what that moment looks like
 * (frames.js keeps the pictures). Registered through actions.js registerActionType().
 *
 *   watch.example  "Game watcher: save the last seconds as examples"   target server   { label, seconds (1-10, default 4) }
 *
 *   watchActionDefs({ store }) → [definition]       registerWatchActions(actionsMod, { store }) → number registered
 */
import { LABEL, NORMAL } from './frames.js';

const f = (name, kind, label, extra = {}) => ({ name, kind, label, ...extra });

export function watchActionDefs({ store }) {
    return [{
        type: 'watch.example', label: 'Game watcher: save the last seconds as examples', target: 'server', group: 'Overlay', phase: 3,
        fields: [f('label', 'text', 'Name of the moment (letters, numbers, _ or -), such as cart_hit', { default: 'cart_hit' }),
            f('seconds', 'number', 'Seconds before now to keep (1-10)', { min: 1, max: 10, default: 4 })],
        validate(s, out, err) {
            out.label = String(s.label ?? '').trim().toLowerCase();
            if (!LABEL.test(out.label) || out.label === NORMAL) err('name the moment with 1 to 32 letters, numbers, _ or -.');
            const n = Math.round(Number(s.seconds ?? 4));
            out.seconds = Number.isFinite(n) ? Math.min(10, Math.max(1, n)) : 4;
        },
        async execute(step, ctx) {
            if (ctx.dryRun) return { status: 'dry', detail: `would save the last ${step.seconds} s of the game as ${step.label}` };
            const r = await store.saveExamples(ctx.profile.id, step.label, step.seconds);
            if (!r.ok) {
                const why = { no_frames: 'no game pictures from the last seconds: is the Game watcher open in OBS?', full: 'the examples are full (800 pictures or 100 MB)', bad_label: 'bad name' }[r.error] || r.error;
                return { status: 'skipped', detail: why };
            }
            return { status: 'ok', detail: `saved ${r.saved} ${r.saved === 1 ? 'picture' : 'pictures'} as ${step.label}` };
        },
    }];
}

export function registerWatchActions(actionsMod, { store }) {
    let n = 0;
    for (const d of watchActionDefs({ store })) if (actionsMod.registerActionType(d)) n++;
    return n;
}
