'use strict';
/*
 * 0.2.16 / 0.2.31: "live" means OBS is connected and streaming (recording alone is not live). Kept apart from main.js so it
 * can be tested without Electron. A snapshot() that throws or returns nothing is not live.
 */
function isLiveFrom(getSnapshot) {
    try { const snap = getSnapshot?.(); return !!(snap && snap.connected && snap.streaming); } catch { return false; }
}
module.exports = { isLiveFrom };
