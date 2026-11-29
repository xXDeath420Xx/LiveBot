/*
 * Re-announcement cooldown for go-live posts (stream-manager), 2026-11-23.
 *
 * After a go-live post is cleaned up (deleted or edited to "stream ended" after OFFLINE_GRACE_PERIOD offline checks,
 * or kept with tracking removed), no new post is made for the same guild/platform/streamer/channel key for
 * RE_ANNOUNCE_COOLDOWN_MS. That stops a stream whose API status flickers from being announced again and again.
 *
 * Restart exception (GoLiveSlow 2026-11-23, gaminggravel): a streamer whose post was REMOVED by the offline cleanup and
 * who is live again with a NEW broadcast (a different started_at) gets the new post at once, the first time. The
 * cooldown held that post back for up to 10 minutes. A further flap within RESTART_BYPASS_WINDOW_MS of that immediate
 * post waits out the cooldown as before, so a flapping stream still cannot spam the channel. Not covered by the
 * exception: the same broadcast coming back (an API flicker), a post that was kept in the channel (deleteOnEnd off and
 * no edit: the old LIVE message is still there), and an unknown started_at.
 *
 * A post that the cooldown did hold back and that went out later is reported by takeHeld() so the latency ledger can
 * mark the row note='cooldown': the delay is the cooldown, not the pipeline, and the GoLiveSlow p95 leaves it out.
 *
 * State is in memory, as before (a restart clears it, the same as the old Map of timestamps).
 */
import { toMs } from './latency-ledger.js';

export const RE_ANNOUNCE_COOLDOWN_MS = 10 * 60_000;
export const RESTART_BYPASS_WINDOW_MS = 30 * 60_000;
/** Without the old broadcast's started_at, a new one must have started after the cleanup (this much clock skew allowed). */
const START_SKEW_MS = 60_000;
const MAX_KEYS = 5000;

/** Cleanup kinds: 'removed' (post deleted or edited to stream ended) qualifies for the restart exception, 'kept' does not. */
export function createReannounceCooldowns({ cooldownMs = RE_ANNOUNCE_COOLDOWN_MS, bypassWindowMs = RESTART_BYPASS_WINDOW_MS } = {}) {
    const entries = new Map();  // key -> { at, kind, startedAtMs }
    const bypassAt = new Map(); // key -> when the last immediate restart post was allowed
    const held = new Map();     // key -> started_at (ms) of a broadcast the cooldown held back

    const cap = (m) => { if (m.size > MAX_KEYS) m.clear(); };

    return {
        /** A post was cleaned up: start the cooldown. startedAt is the broadcast the post was for (if known). */
        start(key, { kind = 'removed', startedAt = null, now = Date.now() } = {}) {
            cap(entries);
            entries.set(key, { at: now, kind, startedAtMs: toMs(startedAt) });
        },

        /**
         * May a NEW post be made now for this key and broadcast?
         * @returns {{allow: true, bypass?: boolean} | {allow: false, remainingMs: number}}
         */
        check(key, { startedAt = null, now = Date.now() } = {}) {
            const e = entries.get(key);
            if (!e) return { allow: true };
            const age = now - e.at;
            if (age >= cooldownMs) { entries.delete(key); return { allow: true }; }
            const startedAtMs = toMs(startedAt);
            // started_at has whole seconds (the database copy too): within 2 s is the same broadcast.
            const newSession = startedAtMs != null && (e.startedAtMs != null
                ? Math.abs(startedAtMs - e.startedAtMs) >= 2000
                : startedAtMs >= e.at - START_SKEW_MS);
            const last = bypassAt.get(key);
            const bypassUsed = last != null && now - last < bypassWindowMs;
            if (e.kind === 'removed' && newSession && !bypassUsed) {
                entries.delete(key);
                cap(bypassAt);
                bypassAt.set(key, now);
                held.delete(key);
                return { allow: true, bypass: true };
            }
            if (startedAtMs != null) { cap(held); held.set(key, startedAtMs); }
            return { allow: false, remainingMs: cooldownMs - age };
        },

        /** True (once) when this broadcast's post for this key was held back by the cooldown earlier. */
        takeHeld(key, startedAt) {
            const h = held.get(key);
            if (h == null) return false;
            held.delete(key);
            const s = toMs(startedAt);
            return s != null && Math.abs(h - s) < 2000;
        },

        has(key) { return entries.has(key); },
        clear() { entries.clear(); bypassAt.clear(); held.clear(); },
    };
}
