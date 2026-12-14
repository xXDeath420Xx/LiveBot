/*
 * Game watcher overlay (2026-12-13, Member72's "count every time I get hit by the cart" in R.E.P.O.): its settings (pure).
 * The page (dashboard/public/js/stream-bot-overlay-watch.js) runs in OBS as a browser source, asks the streamer's own OBS
 * (OBS WebSocket on 127.0.0.1) for a picture of one source every `everyMs`, cuts out the area (x, y, w, h in % of the picture),
 * shrinks it to `width` pixels and sends it to CertiFried (frames.js). It draws nothing on stream. The OBS WebSocket password
 * never comes here: it stays in the part of the browser source's address after #, which browsers never send to a server.
 *
 *   WATCH_DEFAULTS()        { source, x, y, w, h, everyMs, width, obsPort, detect, threshold, cooldownSec }
 *     2026-12-14 (detector.js): detect = count moments by itself (off: shadow log only), threshold = how much closer to the
 *     moment's examples than to ordinary play a picture must be (0.01-0.30), cooldownSec = one moment per this many seconds
 *   cleanWatch(raw, d)      a save from the dashboard: out-of-range numbers are clamped, the area always fits inside
 */
export const WATCH_LIMITS = Object.freeze({ everyMs: [500, 5000], width: [160, 640], source: 256, threshold: [0.01, 0.3], cooldownSec: [2, 120] });

export const WATCH_DEFAULTS = () => ({ source: '', x: 0, y: 0, w: 100, h: 100, everyMs: 1000, width: 384, obsPort: 4455, detect: false, threshold: 0.05, cooldownSec: 8 });

const num = (v, lo, hi, d) => { const n = Number(v); return v === '' || v == null || !Number.isFinite(n) ? d : Math.min(hi, Math.max(lo, n)); };
const r1 = (n) => Math.round(n * 10) / 10;

export function cleanWatch(raw = {}, d = WATCH_DEFAULTS()) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const source = String(r.source ?? d.source).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, WATCH_LIMITS.source);
    const x = r1(num(r.x, 0, 99, d.x));
    const y = r1(num(r.y, 0, 99, d.y));
    const w = r1(num(r.w, 1, 100 - x, Math.min(d.w, 100 - x)));
    const h = r1(num(r.h, 1, 100 - y, Math.min(d.h, 100 - y)));
    return {
        source, x, y, w, h,
        everyMs: Math.round(num(r.everyMs, ...WATCH_LIMITS.everyMs, d.everyMs)),
        width: Math.round(num(r.width, ...WATCH_LIMITS.width, d.width)),
        obsPort: Math.round(num(r.obsPort, 1, 65535, d.obsPort)),
        detect: r.detect === undefined ? d.detect : r.detect === true || r.detect === 'true' || r.detect === 1 || r.detect === 'on',
        threshold: Math.round(num(r.threshold, ...WATCH_LIMITS.threshold, d.threshold) * 1000) / 1000,
        cooldownSec: Math.round(num(r.cooldownSec, ...WATCH_LIMITS.cooldownSec, d.cooldownSec)),
    };
}
