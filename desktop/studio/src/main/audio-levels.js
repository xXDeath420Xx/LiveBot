'use strict';
/*
 * Studio 0.2.23 (Wave F, gap #38): OBS audio levels for the "An OBS audio source gets loud or quiet" trigger (triggers.js
 * source 'audio'). OBS sends InputVolumeMeters about 20 times a second, but only to a client that asked for it
 * (EventSubscription.InputVolumeMeters, a high-volume event); obs.js asks only while such a trigger is on.
 *
 *   mulToDb(mul) → dB             a linear multiplier (OBS's inputLevelsMul) → decibels; 0 and below → FLOOR_DB
 *   levelOf(inputLevelsMul) → dB  the loudest channel's peak (each channel is [magnitude, peak, input peak])
 *   metersToLevels(data) → [{ input, db }]   an InputVolumeMeters event → one level per source
 *   validAudioMatch(m) → { ok, value, error }
 *   checkLevel(id, match, ev, state) → true   the threshold logic, per trigger (pure; used by triggers.js matches()):
 *       true when the source has been past the line for the hold time; once per crossing
 *       match = { input, direction: 'above' | 'below', db (-60..0), holdMs (0..10000) }
 *       ev    = { input, db, at }
 *     The trigger fires once when the level has stayed past the line for holdMs, then not again until it has come back
 *     over the line (with 2 dB of slack, so a level hovering at the line does not fire over and over). The trigger's own
 *     cooldown applies on top.
 */
const FLOOR_DB = -100;
const HYSTERESIS_DB = 2;

function mulToDb(mul) {
    const m = Number(mul);
    if (!Number.isFinite(m) || m <= 0) return FLOOR_DB;
    return Math.max(FLOOR_DB, 20 * Math.log10(m));
}

function levelOf(levels) {
    let best = 0;
    for (const ch of Array.isArray(levels) ? levels : []) {
        const peak = Array.isArray(ch) ? Number(ch[1]) : Number(ch);
        if (Number.isFinite(peak) && peak > best) best = peak;
    }
    return mulToDb(best);
}

function metersToLevels(data) {
    const out = [];
    for (const i of Array.isArray(data?.inputs) ? data.inputs.slice(0, 200) : []) {
        const input = String(i?.inputName ?? '').slice(0, 200);
        if (input) out.push({ input, db: Math.round(levelOf(i.inputLevelsMul) * 10) / 10 });
    }
    return out;
}

function validAudioMatch(m = {}) {
    const input = String(m.input ?? '').trim().slice(0, 200);
    if (!input) return { ok: false, error: 'Pick the OBS audio source.' };
    const db = m.db === '' || m.db == null ? NaN : Number(m.db);
    if (!Number.isFinite(db) || db < -60 || db > 0) return { ok: false, error: 'The level is -60 to 0 dB.' };
    const hold = m.holdMs === '' || m.holdMs == null ? 200 : Number(m.holdMs);
    if (!Number.isFinite(hold) || hold < 0 || hold > 10000) return { ok: false, error: 'Hold it for 0 to 10000 ms.' };
    return { ok: true, value: { input, direction: m.direction === 'below' ? 'below' : 'above', db: Math.round(db * 10) / 10, holdMs: Math.round(hold) } };
}

/** state: a Map per trigger id → { since, fired }. */
function checkLevel(id, m, ev, state) {
    if (String(ev?.input) !== m.input) return false;
    const db = Number(ev.db);
    const at = Number(ev.at) || 0;
    const past = m.direction === 'below' ? db <= m.db : db >= m.db;
    const back = m.direction === 'below' ? db > m.db + HYSTERESIS_DB : db < m.db - HYSTERESIS_DB;
    let s = state.get(id);
    if (!s) { s = { since: null, fired: false }; state.set(id, s); }
    if (past) {
        if (s.since === null) s.since = at;
        if (!s.fired && at - s.since >= m.holdMs) { s.fired = true; return true; }
        return false;
    }
    s.since = null;
    if (back) s.fired = false;
    return false;
}

module.exports = { FLOOR_DB, HYSTERESIS_DB, mulToDb, levelOf, metersToLevels, validAudioMatch, checkLevel };
