'use strict';
/*
 * Local triggers (Studio 0.2.15, W3.1-W3.3): a MIDI message, a controller button, a mouse button, a file change, a new line in
 * a file, or a program starting or stopping, each bound to what a hotkey can do (run an automation through automations.run,
 * or one of Studio's own actions). Kept in settings.triggers; nothing is sent to CertiFried until a trigger runs an automation,
 * and then only the automation's id, exactly as a hotkey does.
 *
 *   SOURCES                      midi gamepad mouse file process
 *   validateTrigger(t)           → { ok, value, error }
 *     t = { id, label, source, match, action, enabled, cooldownSec (0-3600, default 1) }
 *     match by source:
 *       midi     { device ('' any), kind: note_on | note_off | cc | program, channel (0 any, 1-16), number (-1 any, 0-127),
 *                  min (cc: runs when the value rises to min or above; default 64) }
 *       gamepad  { pad ('' any, or xinput:N / joy:N), control, on: press | release }
 *       mouse    { button, mods }   (mouse.js validMouseMatch)
 *       file     { folder, file (name or * ? pattern), event: changed | line, contains ('' any; for lines) }
 *       process  { name (an .exe file name), event: started | stopped }
 *       audio    0.2.23: { input (an OBS audio source), direction: above | below, db (-60..0), holdMs (0..10000) }
 *                (audio-levels.js; Studio asks OBS for level meters only while an audio trigger is on)
 *   describeTrigger(t)           a short sentence for the list
 *   createTriggerRunner({ getList, run, now, logger })
 *     handle(source, ev)         runs every matching, enabled trigger (each at most once per cooldown; 20 runs in 10 s overall)
 *     → number run
 *   watchedNames(list)  process names to poll        fileWatches(list)  [{ folder, file, event }] for createFileWatch
 *   triggerValues(source, ev)    0.2.18: what the trigger saw, sent with automations.run as `args` only when the trigger's
 *                                "Send what it saw to the automation" (sendValues) is ticked ({args.note}, {args.line} …):
 *     midi     device, kind, channel, note / number, velocity / value     gamepad  pad, control
 *     mouse    button                                                   file     folder, file, line (the new line, up to 500)
 *     process  program                                                  audio    input, level_db
 */
const { validateAction } = require('./hotkeys');
const { validMouseMatch } = require('./mouse');
const { validProcessName } = require('./processes');
const { cleanRel, matchName } = require('./files');
const { noteName } = require('./midi');
const { validAudioMatch, checkLevel } = require('./audio-levels');

const SOURCES = Object.freeze(['midi', 'gamepad', 'mouse', 'file', 'process', 'audio']);
const MAX_TRIGGERS = 200;
const MIDI_KINDS = ['note_on', 'note_off', 'cc', 'program'];
const intIn = (v, lo, hi, d) => { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : d; };

function validateMatch(source, m = {}) {
    switch (source) {
        case 'midi': {
            const kind = MIDI_KINDS.includes(m.kind) ? m.kind : null;
            if (!kind) return { ok: false, error: 'Pick the kind of MIDI message.' };
            const device = String(m.device ?? '').trim().slice(0, 64);
            const out = { device, kind, channel: intIn(m.channel, 0, 16, 0), number: intIn(m.number, -1, 127, -1) };
            if (kind === 'cc') out.min = intIn(m.min, 1, 127, 64);
            return { ok: true, value: out };
        }
        case 'gamepad': {
            const control = String(m.control ?? '').trim();
            if (!/^[A-Za-z0-9_+-]{1,20}$/.test(control)) return { ok: false, error: 'Press the button on the controller, or type its name, such as A or B3.' };
            const pad = String(m.pad ?? '').trim();
            if (pad && !/^(xinput|joy):\d{1,2}$/.test(pad)) return { ok: false, error: 'Pick a controller.' };
            return { ok: true, value: { pad, control, on: m.on === 'release' ? 'release' : 'press' } };
        }
        case 'mouse': return validMouseMatch(m);
        case 'file': {
            const folder = String(m.folder ?? '').replace(/\s+/g, ' ').trim();
            if (!/^[\w .()-]{1,60}$/.test(folder)) return { ok: false, error: 'Pick one of your folders.' };
            const pattern = String(m.file ?? '').trim();
            try { cleanRel(pattern.replace(/[*?]/g, 'x')); } catch (e) { return { ok: false, error: `File: ${e.message}.` }; }
            const event = m.event === 'line' ? 'line' : 'changed';
            return { ok: true, value: { folder, file: pattern, event, contains: event === 'line' ? String(m.contains ?? '').slice(0, 100) : '' } };
        }
        case 'process': {
            const name = validProcessName(m.name);
            if (!name) return { ok: false, error: 'Type the program file name, such as eldenring.exe.' };
            return { ok: true, value: { name, event: m.event === 'stopped' ? 'stopped' : 'started' } };
        }
        case 'audio': return validAudioMatch(m);
        default: return { ok: false, error: 'Pick what starts it.' };
    }
}

function validateTrigger(t) {
    if (!t || typeof t !== 'object') return { ok: false, error: 'invalid' };
    if (!SOURCES.includes(t.source)) return { ok: false, error: 'Pick what starts it.' };
    const m = validateMatch(t.source, t.match);
    if (!m.ok) return m;
    const a = validateAction(t.action, 'Pick what it does.');
    if (!a.ok) return a;
    const id = /^[a-z0-9_-]{1,40}$/i.test(String(t.id || '')) ? String(t.id) : `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const cd = Number(t.cooldownSec);
    return { ok: true, value: { id, label: String(t.label || '').trim().slice(0, 80), source: t.source, match: m.value, action: a.value,
        enabled: t.enabled !== false, cooldownSec: Number.isFinite(cd) && cd >= 0 && cd <= 3600 ? Math.round(cd * 10) / 10 : 1,
        // 0.2.18: off unless ticked, so a trigger still sends only the automation's id
        sendValues: t.sendValues === true && a.value?.kind === 'automation' } };
}

const MIDI_TEXT = { note_on: 'note pressed', note_off: 'note released', cc: 'control', program: 'program change' };
function describeTrigger(t) {
    const m = t.match || {};
    switch (t.source) {
        case 'midi': {
            const what = m.kind === 'cc' ? `CC ${m.number < 0 ? 'any' : m.number} at ${m.min} or more`
                : m.kind === 'program' ? `program ${m.number < 0 ? 'any' : m.number + 1}`
                    : `${m.number < 0 ? 'any note' : `${noteName(m.number)} (${m.number})`} ${MIDI_TEXT[m.kind].split(' ')[1]}`;
            return `MIDI ${what}${m.channel ? `, channel ${m.channel}` : ''}${m.device ? `, ${m.device}` : ''}`;
        }
        case 'gamepad': return `Controller ${m.control} ${m.on === 'release' ? 'released' : 'pressed'}${m.pad ? ` (${m.pad})` : ''}`;
        case 'mouse': return `Mouse ${[...(m.mods || []).map((x) => x[0].toUpperCase() + x.slice(1)), m.button].join('+')} button`;
        case 'file': return m.event === 'line' ? `New line in ${m.folder}\\${m.file}${m.contains ? ` containing "${m.contains}"` : ''}` : `${m.folder}\\${m.file} changed`;
        case 'process': return `${m.name} ${m.event}`;
        case 'audio': return `${m.input} ${m.direction === 'below' ? 'quieter than' : 'louder than'} ${m.db} dB for ${m.holdMs} ms`;
        default: return t.source;
    }
}

function matches(t, source, ev, state) {
    const m = t.match || {};
    switch (source) {
        case 'midi': {
            if (m.device && m.device.toLowerCase() !== String(ev.device || '').toLowerCase()) return false;
            if (m.channel && m.channel !== ev.channel) return false;
            if (m.kind === 'cc') {
                if (ev.kind !== 'cc' || (m.number >= 0 && m.number !== ev.number)) return false;
                const key = `${t.id}:${ev.device}:${ev.channel}:${ev.number}`;
                const before = state.cc.get(key);
                state.cc.set(key, ev.value);
                return ev.value >= m.min && (before === undefined || before < m.min);   // rising past the line
            }
            return ev.kind === m.kind && (m.number < 0 || m.number === ev.number);
        }
        case 'gamepad': return (!m.pad || m.pad === ev.pad) && m.control.toLowerCase() === String(ev.control).toLowerCase() && (m.on === 'release' ? !ev.down : !!ev.down);
        case 'mouse': {
            const want = [...(m.mods || [])].sort().join('+');
            return m.button === ev.button && want === [...(ev.mods || [])].sort().join('+');
        }
        case 'file': {
            if (String(m.folder).toLowerCase() !== String(ev.folder).toLowerCase() || !matchName(m.file, ev.file)) return false;
            if (m.event === 'line') return ev.type === 'file.line' && (!m.contains || String(ev.line).toLowerCase().includes(m.contains.toLowerCase()));
            return ev.type === 'file.changed';
        }
        case 'process': return ev.name === m.name && ev.type === `process.${m.event}`;
        case 'audio': return checkLevel(t.id, m, ev, state.audio);
        default: return false;
    }
}

function createTriggerRunner({ getList = () => [], run = async () => {}, now = () => Date.now(), logger = null } = {}) {
    const lastRun = new Map();
    const state = { cc: new Map(), audio: new Map() };
    let recent = [];
    return {
        handle(source, ev) {
            let n = 0;
            for (const t of (getList() || []).slice(0, MAX_TRIGGERS)) {
                if (t.enabled === false || t.source !== source || !matches(t, source, ev, state)) continue;
                const at = now();
                if (at - (lastRun.get(t.id) ?? -Infinity) < (t.cooldownSec ?? 1) * 1000) continue;
                recent = recent.filter((x) => at - x < 10_000);
                if (recent.length >= 20) { try { logger?.warn?.('[triggers] too many runs; skipped', { id: t.id }); } catch { /* ignore */ } continue; }
                recent.push(at);
                lastRun.set(t.id, at);
                n++;
                Promise.resolve().then(() => run(t, ev)).catch((e) => { try { logger?.warn?.('[triggers] run failed', { id: t.id, error: e?.message }); } catch { /* ignore */ } });
            }
            return n;
        },
    };
}

/** 0.2.18: the values a trigger passes to its automation (only when sendValues is on). Text only, short. */
function triggerValues(source, ev = {}) {
    const s = (v, n = 100) => (v == null ? undefined : String(v).replace(/[\u0000-\u001f]/g, ' ').slice(0, n));
    const out = {};
    const put = (k, v, n) => { const x = s(v, n); if (x !== undefined && x !== '') out[k] = x; };
    switch (source) {
        case 'midi': put('device', ev.device, 64); put('kind', ev.kind); put('channel', ev.channel); put('number', ev.number);
            if (ev.kind === 'note_on' || ev.kind === 'note_off') { put('note', ev.number); put('velocity', ev.velocity ?? ev.value); } else put('value', ev.value);
            break;
        case 'gamepad': put('pad', ev.pad); put('control', ev.control); break;
        case 'mouse': put('button', ev.button); break;
        case 'file': put('folder', ev.folder, 60); put('file', ev.file, 120); if (ev.type === 'file.line') put('line', ev.line, 500); break;
        case 'process': put('program', ev.name, 120); break;
        case 'audio': put('input', ev.input, 120); put('level_db', ev.db); break;
        default: break;
    }
    return out;
}

const watchedNames = (list) => (list || []).filter((t) => t.enabled !== false && t.source === 'process').map((t) => t.match.name);
const fileWatches = (list) => (list || []).filter((t) => t.enabled !== false && t.source === 'file').map((t) => ({ folder: t.match.folder, file: t.match.file, event: t.match.event }));
const audioInputs = (list) => [...new Set((list || []).filter((t) => t.enabled !== false && t.source === 'audio').map((t) => t.match.input))];
const uses = (list, source) => (list || []).some((t) => t.enabled !== false && t.source === source);

module.exports = { SOURCES, MAX_TRIGGERS, validateTrigger, describeTrigger, createTriggerRunner, watchedNames, fileWatches, uses, triggerValues, audioInputs };
