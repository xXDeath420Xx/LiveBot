'use strict';
/*
 * MIDI in and out (Studio 0.2.15, W3.1), through the input helper (winmm).
 *
 *   parseMidi([status, d1, d2]) → { kind, channel (1-16), number, value } | null
 *     kind: note_on | note_off (a note on with velocity 0 counts as off) | cc | program | pitch (-8192..8191) | aftertouch
 *           (per note; number = the note) | pressure (whole channel)
 *   encodeMidi({ kind, channel, number, value, raw }) → [bytes]   throws Error with .code bad_params
 *     kind note_on | note_off | cc | program | pitch | raw ("90 3C 7F", or a system exclusive "F0 ... F7", up to 1024 bytes)
 *   noteName(n) → 'C4' (middle C is 60)
 *
 *   createMidi({ helper, getSettings, onMessage, logger, now, setTimer })
 *     configure()       follows settings.midi = { enabled, inputs: [device names] }: opens those inputs, or stops
 *     list()            → { inputs: [{ name }], outputs: [{ name }] }
 *     send(params)      the midi.send action: { device, kind, channel, number, value, durationMs, raw } → { device, sent }
 *                       kind 'note' sends note on, then note off after durationMs (default 200 ms)
 *     recent()          the last 20 messages received, for the "what did I just press" list
 *     status()          { enabled, inputs, open: [names], missing: [names], error }
 * Sending is capped at 100 messages a second. Nothing is sent anywhere but the named MIDI output on this PC.
 */
const KINDS = ['note_on', 'note_off', 'cc', 'program', 'pitch', 'aftertouch', 'pressure'];
const SEND_KINDS = ['note', 'note_on', 'note_off', 'cc', 'program', 'pitch', 'raw'];
const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const DEVICE = /^[^\x00-\x1f]{1,64}$/;

function fail(code, message) { const e = new Error(message || code); e.code = code; return e; }
const int = (v, lo, hi, field) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < lo || n > hi) throw fail('bad_params', `${field} must be a whole number from ${lo} to ${hi}`);
    return n;
};

function noteName(n) { return Number.isInteger(n) && n >= 0 && n <= 127 ? `${NAMES[n % 12]}${Math.floor(n / 12) - 1}` : ''; }

function parseMidi(bytes) {
    if (!Array.isArray(bytes) || bytes.length < 2) return null;
    const [status, d1 = 0, d2 = 0] = bytes.map((b) => Number(b) & 0xff);
    if (status < 0x80 || status >= 0xf0) return null;
    const type = status & 0xf0;
    const channel = (status & 0x0f) + 1;
    switch (type) {
        case 0x90: return d2 > 0 ? { kind: 'note_on', channel, number: d1 & 0x7f, value: d2 & 0x7f } : { kind: 'note_off', channel, number: d1 & 0x7f, value: 0 };
        case 0x80: return { kind: 'note_off', channel, number: d1 & 0x7f, value: d2 & 0x7f };
        case 0xb0: return { kind: 'cc', channel, number: d1 & 0x7f, value: d2 & 0x7f };
        case 0xc0: return { kind: 'program', channel, number: d1 & 0x7f, value: d1 & 0x7f };
        case 0xe0: return { kind: 'pitch', channel, number: 0, value: (((d2 & 0x7f) << 7) | (d1 & 0x7f)) - 8192 };
        case 0xa0: return { kind: 'aftertouch', channel, number: d1 & 0x7f, value: d2 & 0x7f };
        case 0xd0: return { kind: 'pressure', channel, number: 0, value: d1 & 0x7f };
        default: return null;
    }
}

function parseRaw(raw) {
    const parts = String(raw ?? '').trim().split(/[\s,]+/).filter(Boolean);
    if (!parts.length || parts.length > 1024) throw fail('bad_params', 'write the bytes in hex, such as 90 3C 7F');
    const bytes = parts.map((p) => {
        if (!/^(0x)?[0-9a-f]{1,2}$/i.test(p)) throw fail('bad_params', `"${p.slice(0, 8)}" is not a hex byte`);
        return parseInt(p.replace(/^0x/i, ''), 16);
    });
    if (bytes[0] === 0xf0) {
        if (bytes[bytes.length - 1] !== 0xf7) throw fail('bad_params', 'a system exclusive message ends with F7');
        if (bytes.slice(1, -1).some((b) => b > 0x7f)) throw fail('bad_params', 'system exclusive data bytes are 00 to 7F');
        return bytes;
    }
    if (bytes[0] < 0x80 || bytes[0] >= 0xf0 || bytes.length > 3 || bytes.slice(1).some((b) => b > 0x7f)) throw fail('bad_params', 'a short message is a status byte 80-EF and up to two data bytes 00-7F');
    return bytes;
}

function encodeMidi(p = {}) {
    const kind = String(p.kind || '');
    if (kind === 'raw') return parseRaw(p.raw);
    if (!SEND_KINDS.includes(kind)) throw fail('bad_params', 'kind must be note, note_on, note_off, cc, program, pitch or raw');
    const ch = int(p.channel ?? 1, 1, 16, 'channel') - 1;
    switch (kind) {
        case 'note': case 'note_on': return [0x90 | ch, int(p.number, 0, 127, 'note'), int(p.value ?? 100, 1, 127, 'velocity')];
        case 'note_off': return [0x80 | ch, int(p.number, 0, 127, 'note'), int(p.value ?? 0, 0, 127, 'velocity')];
        case 'cc': return [0xb0 | ch, int(p.number, 0, 127, 'controller'), int(p.value ?? 127, 0, 127, 'value')];
        case 'program': return [0xc0 | ch, int(p.number ?? p.value, 0, 127, 'program')];
        case 'pitch': { const v = int(p.value ?? 0, -8192, 8191, 'pitch') + 8192; return [0xe0 | ch, v & 0x7f, (v >> 7) & 0x7f]; }
        default: throw fail('bad_params', 'unknown kind');
    }
}

function createMidi({ helper, getSettings = () => ({ enabled: false, inputs: [] }), onMessage = () => {}, logger = null, now = () => Date.now(), setTimer = setTimeout } = {}) {
    const log = (lvl, m, meta) => { try { logger?.[lvl]?.(`[midi] ${m}`, meta); } catch { /* ignore */ } };
    let open = [];
    let missing = [];
    let error = null;
    let enabled = false;
    let sent = [];
    const last = [];

    helper.on('midi', (m) => {
        if (!enabled) return;
        const msg = parseMidi(m.bytes);
        if (!msg) return;
        const out = { ...msg, device: String(m.device || '').slice(0, 64), at: now() };
        last.push(out);
        if (last.length > 20) last.shift();
        try { onMessage(out); } catch (e) { log('warn', 'trigger failed', { error: e.message }); }
    });
    helper.on('ready', () => { if (enabled) openInputs().catch(() => {}); });

    async function openInputs() {
        const s = getSettings() || {};
        const names = (Array.isArray(s.inputs) ? s.inputs : []).filter((n) => DEVICE.test(String(n))).slice(0, 16);
        try {
            const r = await helper.request('midi.open', { names });
            open = r.opened || []; missing = r.missing || []; error = null;
        } catch (e) { error = e.code || e.message; }
    }

    const api = {
        async configure() {
            const s = getSettings() || {};
            if (s.enabled) {
                enabled = true;
                helper.acquire('midi');
                await openInputs();
            } else {
                if (enabled) { try { await helper.request('midi.open', { names: [] }, 2000); } catch { /* stopping anyway */ } }
                enabled = false; open = []; missing = [];
                helper.release('midi');
            }
            return api.status();
        },
        async list() {
            if (!enabled) throw fail('midi_off', 'MIDI is turned off in CertiFried Studio (Triggers, MIDI)');
            const r = await helper.request('midi.list');
            return { inputs: (r.inputs || []).map((d) => ({ name: d.name })), outputs: (r.outputs || []).map((d) => ({ name: d.name })) };
        },
        async send(p = {}) {
            if (!enabled) throw fail('midi_off', 'MIDI is turned off in CertiFried Studio (Triggers, MIDI)');
            const device = String(p.device ?? '').trim();
            if (!DEVICE.test(device)) throw fail('bad_params', 'pick the MIDI output');
            const bytes = encodeMidi(p);
            const t = now();
            sent = sent.filter((x) => t - x < 1000);
            if (sent.length >= 100) throw fail('rate', 'Too many MIDI messages in one second');
            sent.push(t);
            await helper.request('midi.send', { device, bytes });
            if (p.kind === 'note') {
                const ms = p.durationMs == null || p.durationMs === '' ? 200 : int(p.durationMs, 10, 10000, 'durationMs');
                setTimer(() => { helper.request('midi.send', { device, bytes: [0x80 | (bytes[0] & 0x0f), bytes[1], 0] }).catch(() => {}); }, ms);
            }
            return { device, sent: bytes.length };
        },
        recent: () => last.slice(),
        status: () => ({ enabled, inputs: (getSettings() || {}).inputs || [], open, missing, error }),
        handlers: () => ({ 'midi.send': (p) => api.send(p || {}) }),
    };
    return api;
}

module.exports = { parseMidi, encodeMidi, parseRaw, noteName, createMidi, KINDS, SEND_KINDS };
