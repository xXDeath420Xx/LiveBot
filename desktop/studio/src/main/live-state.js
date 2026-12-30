'use strict';
/*
 * Is the streamer live? One answer for all of Studio, with three values: 'live', 'not_live', and 'unknown' when OBS cannot be
 * asked or did not answer. Whatever must not happen during a stream does not happen on 'unknown' either (mayBeLive). Until
 * 0.2.36 an OBS that could not be reached counted as not live, and so did one that failed to answer. No Electron here.
 *
 *   liveState({ snapshot, host, obsRunning }) → 'live' | 'not_live' | 'unknown'
 *       snapshot()    obs.snapshot(): { connected, streaming } with streaming true, false or null (not read yet)
 *       host          the OBS address of the settings
 *       obsRunning()  obs-running.js running(): whether OBS runs on this PC (true, false, null: not known). Asked only
 *                     while OBS is not connected: an OBS that does not run cannot stream. One on another PC cannot be looked
 *                     at, so without a connection it is unknown.
 *     "Live" is streaming; recording alone is not. Anything that throws or answers nothing: unknown.
 *   mayBeLive(state) → true for 'live' and 'unknown'
 *   outputsNow(call) → Promise<{ streaming, recording, live }>, each true, false or null; never rejects
 *       asks OBS itself (GetStreamStatus, GetRecordStatus). live: one of the two runs; null when neither is known to run and at
 *       least one did not answer. For the parts that change OBS: "not false" is a reason to leave it alone.
 */
const LOOPBACK = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

function liveState({ snapshot, host = '127.0.0.1', obsRunning = () => null } = {}) {
    try {
        const snap = snapshot?.();
        if (snap?.connected) return snap.streaming === true ? 'live' : snap.streaming === false ? 'not_live' : 'unknown';
        if (!LOOPBACK.has(String(host || '127.0.0.1').trim().toLowerCase())) return 'unknown';
        return obsRunning() === false ? 'not_live' : 'unknown';
    } catch { return 'unknown'; }
}

const mayBeLive = (state) => state !== 'not_live';

async function outputsNow(call) {
    const ask = async (type) => {
        try { const r = await call(type); return typeof r?.outputActive === 'boolean' ? r.outputActive : null; } catch { return null; }
    };
    const [streaming, recording] = await Promise.all([ask('GetStreamStatus'), ask('GetRecordStatus')]);
    const live = streaming || recording ? true : streaming === null || recording === null ? null : false;
    return { streaming, recording, live };
}

module.exports = { liveState, mayBeLive, outputsNow };
