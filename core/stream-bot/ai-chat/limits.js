/*
 * Wave E: rate limits for AI replies (in memory; a restart starts them fresh, which only ever allows less than a day's worth).
 *
 *   createReplyLimits({ now, processMax })
 *     .check(pid, { platform, viewer, mod, cfg }) → { ok, reason, waitSec }      nothing is counted
 *     .take(pid, { platform, viewer })            → release()                   counts the reply and holds the channel's slot
 *   Rules (cfg = aiOf(profile).reply):
 *     one question at a time per channel, and at most `processMax` (4) at once on this server
 *     globalCooldownSec between two replies in a channel; userCooldownSec per viewer (mods skip it); perHour per channel
 *     YouTube on top (every reply costs quota): youtube.gapSec between YouTube replies, youtube.perHour YouTube replies an hour
 *
 *   createGuardBudget({ now }).take(pid, perMinute) → boolean   model checks per channel per minute (the guard)
 * Tested in tests/wave-e-limits.test.js.
 */
const HOUR = 3_600_000;

export function createReplyLimits({ now = () => Date.now(), processMax = 4 } = {}) {
    const last = new Map();        // pid -> last reply at
    const lastYt = new Map();      // pid -> last YouTube reply at
    const byViewer = new Map();    // `${pid}:${viewer}` -> at
    const hour = new Map();        // pid -> [at]
    const hourYt = new Map();      // pid -> [at]
    const busy = new Set();        // pid
    let inFlight = 0;
    const recent = (m, pid) => (m.get(pid) || []).filter((t) => now() - t < HOUR);
    const wait = (ms) => Math.max(1, Math.ceil(ms / 1000));

    function check(pid, { platform, viewer = null, mod = false, cfg }) {
        const t = now();
        if (busy.has(pid)) return { ok: false, reason: 'busy', waitSec: 2 };
        if (inFlight >= processMax) return { ok: false, reason: 'server_busy', waitSec: 2 };
        const since = (m, k) => (m.has(k) ? t - m.get(k) : Infinity);   // never answered: no wait
        const g = cfg.globalCooldownSec * 1000 - since(last, pid);
        if (g > 0) return { ok: false, reason: 'cooldown', waitSec: wait(g) };
        if (!mod && viewer) {
            const u = cfg.userCooldownSec * 1000 - since(byViewer, `${pid}:${viewer}`);
            if (u > 0) return { ok: false, reason: 'viewer_cooldown', waitSec: wait(u) };
        }
        const h = recent(hour, pid);
        if (h.length >= cfg.perHour) return { ok: false, reason: 'hourly_cap', waitSec: wait(HOUR - (t - h[0])) };
        if (platform === 'youtube') {
            const y = cfg.youtube.gapSec * 1000 - since(lastYt, pid);
            if (y > 0) return { ok: false, reason: 'youtube_gap', waitSec: wait(y) };
            const yh = recent(hourYt, pid);
            if (yh.length >= cfg.youtube.perHour) return { ok: false, reason: 'youtube_hourly_cap', waitSec: wait(HOUR - (t - yh[0])) };
        }
        return { ok: true, reason: null, waitSec: 0 };
    }

    function take(pid, { platform, viewer = null }) {
        const t = now();
        last.set(pid, t);
        if (viewer) byViewer.set(`${pid}:${viewer}`, t);
        hour.set(pid, [...recent(hour, pid), t]);
        if (platform === 'youtube') { lastYt.set(pid, t); hourYt.set(pid, [...recent(hourYt, pid), t]); }
        if (byViewer.size > 20_000) byViewer.clear();
        busy.add(pid);
        inFlight++;
        let done = false;
        return () => { if (done) return; done = true; busy.delete(pid); inFlight = Math.max(0, inFlight - 1); };
    }

    const counts = (pid) => ({ lastHour: recent(hour, pid).length, youtubeLastHour: recent(hourYt, pid).length });
    return { check, take, counts };
}

export function createGuardBudget({ now = () => Date.now() } = {}) {
    const used = new Map();   // pid -> [at]
    return {
        take(pid, perMinute) {
            const list = (used.get(pid) || []).filter((t) => now() - t < 60_000);
            if (list.length >= perMinute) { used.set(pid, list); return false; }
            list.push(now());
            used.set(pid, list);
            return true;
        },
    };
}

export default { createReplyLimits, createGuardBudget };
