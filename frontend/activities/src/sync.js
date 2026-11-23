// Watch Together's clock maths and input rules (pure; tests/activities-watch-control.test.js). The server sends the playback clock as
// { paused, position, at }: the position in seconds at server time `at` (ms). Viewers estimate the server's clock from
// timed requests and steer their player towards the shared position.

/** Where everyone should be, in seconds. */
export function targetPosition(playback, serverNowMs, runtimeSec = Infinity) {
    if (!playback) return 0;
    const pos = playback.paused ? playback.position : playback.position + (serverNowMs - playback.at) / 1000;
    return Math.max(0, Math.min(runtimeSec || Infinity, pos));
}

/**
 * The server clock offset (server - local, ms) from timed samples [{ serverNow, at, rtt }]: the sample with the
 * shortest round trip wins (its midpoint is the best guess of when the server answered).
 */
export function clockOffset(samples) {
    const good = samples.filter((s) => Number.isFinite(s.serverNow) && Number.isFinite(s.at) && Number.isFinite(s.rtt) && s.rtt >= 0 && s.rtt < 10_000);
    if (!good.length) return 0;
    const best = good.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    return best.serverNow - best.at;
}

/**
 * Is `next` an older copy of the session than the one the page shows? States reach the page by three roads (the event
 * stream, the answer to a control, polled reads) and can arrive out of order; applying an older one would undo the
 * host's pause or jump on that screen. `rev` counts every change of one session in one server process (`boot`): a
 * restart starts again at 0 with a new boot, and a new session has a new id, so only the same id and boot compare.
 */
export function isStale(next, current) {
    if (!next || !current) return false;
    if (!next.boot || next.id !== current.id || next.boot !== current.boot) return false; // no boot: a server before this rule
    return Number.isFinite(next.rev) && Number.isFinite(current.rev) && next.rev < current.rev;
}

/**
 * Keys the whole page uses for the player (Space/K play-pause, arrows jump). Typing places keep their keys; the
 * player's own sliders keep their arrows (volume, fine seeking) but not Space or K, which mean nothing to a slider:
 * after someone touched the volume, Space still pauses the film.
 */
export function playerKey(key, target = {}) {
    const tag = String(target.tagName || '').toUpperCase();
    const type = String(target.type || '').toLowerCase();
    const isPlayPause = key === ' ' || key === 'Spacebar' || key === 'k' || key === 'K';
    const isJump = key === 'ArrowRight' || key === 'ArrowLeft';
    if (!isPlayPause && !isJump) return null;
    if (tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return null;
    if (tag === 'INPUT') {
        if (type !== 'range') return null;
        return isPlayPause ? 'toggle' : null;
    }
    if (isPlayPause) return 'toggle';
    return key === 'ArrowRight' ? 'forward' : 'back';
}

export const DRIFT =Object.freeze({ seekAbove: 2.0, nudgeAbove: 0.25, settleBelow: 0.1, nudge: 0.05, pausedSeekAbove: 0.4 });

/**
 * What to do with the player: { seek: seconds | null, rate }. Small drift: play 5 % faster or slower until within
 * settleBelow (no visible jump); large drift (a join, a stall, a seek): jump.
 * `nudging` is whether the player is currently being nudged (hysteresis between nudgeAbove and settleBelow).
 */
export function correction({ current, target, paused, nudging = false }) {
    const d = current - target;
    const ad = Math.abs(d);
    if (paused) return { seek: ad > DRIFT.pausedSeekAbove ? target : null, rate: 1 };
    if (ad > DRIFT.seekAbove) return { seek: target, rate: 1 };
    if (ad > DRIFT.nudgeAbove || (nudging && ad > DRIFT.settleBelow)) return { seek: null, rate: d > 0 ? 1 - DRIFT.nudge : 1 + DRIFT.nudge };
    return { seek: null, rate: 1 };
}
