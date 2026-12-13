'use strict';
/*
 * Studio 0.2.31, cleanup L1 (Ruling R49): the PC voice commands' master volume (volume.master*) through Voicemeeter.
 * With Voicemeeter running, the Windows volume of its virtual input is put back to 100 about a second after it is changed,
 * so when the Windows default playback device is a Voicemeeter virtual input, these commands drive the Voicemeeter input
 * strip that device feeds instead (the same audio Windows' master volume would affect). Otherwise pc-audio's Windows path
 * runs exactly as before.
 *
 *   createVmMaster({ audio, voicemeeter, logger, sleep })
 *     audio        pc-audio.js: defaultPlayback() → { name, iface } | null, master(op, value)
 *     voicemeeter  voicemeeter.js (or a function that returns it, or null): its session() logs in for the call even while
 *                  the integration is turned off, then out again; Voicemeeter is never started from here
 *     sleep(ms)    waits between read-backs (tests)
 *     master(op: get|set|up|down|mute|unmute, value?) → as pc-audio master, { volume, muted }, plus
 *                  via: 'voicemeeter' (and strip: its index, gain: its dB, both read back) or via: 'windows'
 *
 *   Which strip: the device's own name (PKEY_Device_DeviceDesc) from the VB-Audio Voicemeeter driver: "Voicemeeter Input"
 *   = the first virtual input, "Voicemeeter AUX Input" the second, "Voicemeeter VAIO3 Input" the third; that one of the
 *   strips Voicemeeter lists as virtual (session().strips, as detect() lists them: the virtual strips follow the running
 *   type's hardware ones, so Potato 5, 6, 7; Banana 3, 4; Basic 2). The strip's label is the owner's own ("Desktop Audio")
 *   and says nothing about the device, so it is reported, never matched. Any other device (speakers, a headset,
 *   "Voicemeeter In 1-5", a cable), or a virtual input the running type does not have: the Windows path.
 *
 *   Mapping (R49): set N% → Strip.Gain = max(-60, 40·log10(N/100)) dB, rounded to 0.1 (100% = 0 dB, 50% = -12,
 *   30% = -20.9, 0 = -60). up / down: the strip's gain read now, as a percentage by the inverse (above 0 dB counts as 100),
 *   ± 10, held inside 0-100, set; up never lowers a strip that is above 0 dB (it is left as it is), and down from a strip
 *   above 0 dB goes straight to 90% (-1.8 dB). mute / unmute: Strip.Mute.
 *   The answer is read back from the strip (waited for up to SETTLE_TRIES × SETTLE_MS while Voicemeeter applies it); a strip
 *   that never shows the change is failed. Only that one strip is ever touched.
 *
 *   Calls run one at a time, in order (fix 1): "up, up" said together is two steps, and a call never interleaves with
 *   another's read-back.
 *   Errors: a bad op or value is bad_params before anything is read. The device read failing (the Windows audio helper
 *   is down) is failed at once (fix 5). Voicemeeter not running, or its DLL not found: the Windows path. Any other
 *   Voicemeeter error, a DLL that is there but will not load included (fix 4), is failed (never a Windows change
 *   instead: Voicemeeter would put it back).
 */
const { MASTER_OPS, cleanVolume } = require('./pc-audio');

const GAIN_MIN = -60;
const STEP = 10;
const SETTLE_TRIES = 25;
const SETTLE_MS = 40;
const FALLBACK = new Set(['voicemeeter_not_running', 'voicemeeter_not_installed', 'no_strip']);   // not loadFailed (fix 4)
const PASS = new Set(['bad_params', 'failed']);

const err = (code, message) => Object.assign(new Error(message || code), { code });
const round1 = (n) => Math.round(n * 10) / 10;
const clampPct = (n) => Math.max(0, Math.min(100, n));

/** N% (0-100) → dB: max(-60, 40·log10(N/100)), rounded to 0.1. */
function percentToGain(n) {
    if (!(n > 0)) return GAIN_MIN;
    return round1(Math.max(GAIN_MIN, 40 * Math.log10(Math.min(100, n) / 100)));
}
/** dB → a whole percentage 0-100 (the inverse; -60 and below is 0, above 0 dB is 100). */
function gainToPercent(g) {
    if (!Number.isFinite(g) || g <= GAIN_MIN) return 0;
    return clampPct(Math.round(100 * 10 ** (g / 40)));
}

// The VB-Audio Voicemeeter driver's virtual inputs by the device's own name (the same in every Voicemeeter driver).
const VIRTUAL_INPUTS = [[/^voicemeeter input$/i, 1], [/^voicemeeter aux input$/i, 2], [/^voicemeeter vaio3 input$/i, 3]];
/** 1, 2 or 3 for a Voicemeeter virtual input ({ name, iface } from pc-audio defaultPlayback()), else null. */
function virtualInputOf(device) {
    if (!device || typeof device !== 'object') return null;
    const name = String(device.name ?? '').trim().replace(/\s+/g, ' ');
    if (!/\bVB-Audio Voicemeeter\b/i.test(String(device.iface ?? ''))) return null;
    const hit = VIRTUAL_INPUTS.find(([re]) => re.test(name));
    return hit ? hit[1] : null;
}

function createVmMaster({ audio, voicemeeter = null, logger = null, sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }) } = {}) {
    const log = (lvl, m, meta) => { try { logger?.[lvl]?.(`[pc-vm-master] ${m}`, meta); } catch { /* ignore */ } };
    const vmNow = () => { try { return typeof voicemeeter === 'function' ? voicemeeter() : voicemeeter; } catch { return null; } };

    async function windows(op, value) {
        const r = await (op === 'set' ? audio.master(op, value) : audio.master(op));
        return { ...r, via: 'windows' };
    }

    /** The strip's state once it shows `want` (gain and/or muted), read again while Voicemeeter applies it. */
    async function settle(s, target, want) {
        let now = await s.read(target);
        const ok = (r) => (want.gain === undefined || Math.abs(r.gain - want.gain) < 0.05) && (want.muted === undefined || r.muted === want.muted);
        for (let i = 0; i < SETTLE_TRIES && !ok(now); i++) {
            await sleep(SETTLE_MS);
            now = await s.read(target);
        }
        if (!ok(now)) throw err('failed', 'Voicemeeter did not take the change');
        return now;
    }

    async function onStrip(s, k, op, value) {
        const strip = s.strips.filter((x) => x.isVirtual)[k - 1];
        if (!strip) throw err('no_strip', 'this Voicemeeter has no such virtual input');
        const target = `strip:${strip.index}`;
        const cur = await s.read(target);
        let want = {};
        if (op === 'mute' || op === 'unmute') {
            const r = await s.run('voicemeeter.mute', { target, state: op });
            want = { muted: r.muted };
        } else if (op !== 'get') {
            let gain = null;
            if (op === 'set') gain = percentToGain(value);
            else if (!(op === 'up' && cur.gain > 0)) gain = percentToGain(clampPct(gainToPercent(cur.gain) + (op === 'up' ? STEP : -STEP)));
            if (gain !== null) {
                const r = await s.run('voicemeeter.gain', { target, mode: 'set', gain });
                want = { gain: r.gain };
            }
        }
        const after = await settle(s, target, want);
        return { volume: gainToPercent(after.gain), muted: after.muted, via: 'voicemeeter', strip: strip.index, gain: after.gain };
    }

    async function masterNow(op, value) {
        if (!MASTER_OPS.includes(op)) throw err('bad_params', `Pick one of: ${MASTER_OPS.join(', ')}`);
        let v;
        if (op === 'set') {
            v = cleanVolume(value);
            if (v === null) throw err('bad_params', 'The volume is a whole number from 0 to 100');
        }
        let device = null;
        try {
            device = await audio.defaultPlayback();
        } catch (e) {
            // the helper is down: asking it again through windows() would only wait for the same failure (fix 5)
            if (e?.code === 'failed') throw err('failed', String(e.message || 'failed').slice(0, 160));
            device = null;
        }
        const k = virtualInputOf(device);
        const vm = k ? vmNow() : null;
        if (!k || !vm || typeof vm.session !== 'function') return windows(op, v);
        try {
            const r = await vm.session((s) => onStrip(s, k, op, v));
            log('info', 'master volume through Voicemeeter', { op, strip: r.strip });
            return r;
        } catch (e) {
            if (FALLBACK.has(e?.code) && !e.loadFailed) {
                log('info', 'master volume through Windows', { op, reason: e.code });
                return windows(op, v);
            }
            log('info', 'Voicemeeter refused the master volume', { op, code: e?.code || 'failed' });
            throw err(PASS.has(e?.code) ? e.code : 'failed', String(e?.message || e || 'failed').slice(0, 160));
        }
    }

    // one at a time, in order (fix 1); a failed call never stops the next
    let chain = Promise.resolve();
    function master(op, value) {
        const run = chain.then(() => masterNow(op, value));
        chain = run.catch(() => {});
        return run;
    }

    return { master };
}

module.exports = { createVmMaster, percentToGain, gainToPercent, virtualInputOf, SETTLE_TRIES, SETTLE_MS };
