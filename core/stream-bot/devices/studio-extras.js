/*
 * Stream bot: the CertiFried Studio 0.2.15 actions (Wave 2 W2.13 and Wave 3 W3.1, W3.3, W3.6, W3.10). Pure catalogue entries,
 * registered with actions.js registerActionType() by devices/index.js. Every one is carried out by Studio on the streamer's PC
 * (target 'studio'); `capability` is what Studio 0.2.15 announces in its hello, so an older Studio never receives them.
 *
 *   STUDIO_EXTRA_ACTIONS   obs.media, obs.media_file, obs.transform, obs.random_source, obs.color, obs.record_chapter, obs.raw (obsextra)
 *                          midi.send (midi), file.write, file.read_line (files)
 *                          vts.*, voicemod.*, wavelink.*, lumia.*, tits.*, obsbot.* (one capability per app)
 *
 * Files: a step names one of the folders the streamer allowed in Studio and a file inside it, never a full path; Studio
 * refuses anything outside the folder. obs.raw runs only when the streamer turned it on in Studio, and only for the requests in
 * RAW_ALLOWED; its variables are filled in inside the JSON's strings only (../safe-fill.js).
 * Tested in tests/stream-bot-studio-extras.test.js and tests/stream-bot-safe-fill.test.js.
 */
import { jsonProblem } from '../safe-fill.js';

const f = (name, kind, label, extra = {}) => ({ name, kind, label, ...extra });
const num = (v) => (v === '' || v == null ? NaN : Number(v));
const txt = (v, max) => String(v ?? '').slice(0, max);
const pick = (v, list, d) => (list.includes(v) ? v : d);
const noop = async () => ({ status: 'failed', detail: 'carried out by CertiFried Studio' });
const opt = (options, d, labels) => ({ options, default: d, ...(labels ? { optionLabels: labels } : {}) });
const NAME = (s) => txt(s, 200).trim();
const FOLDER = /^[\w .()-]{1,60}$/;
const COLOR = /^#[0-9a-f]{6}$/i;

const def = (type, label, capability, group, fields, validate, extra = {}) => ({ type, label, target: 'studio', capability, group, phase: 2, fields, validate, execute: noop, ...extra });

function need(out, key, s, err, what, max = 200) {
    out[key] = NAME(s[key]).slice(0, max);
    if (!out[key]) err(`enter the ${what}.`);
}
function optNum(s, out, key, lo, hi, err, what) {
    const v = s[key];
    if (v === '' || v == null) return;
    const n = num(v);
    if (!Number.isFinite(n) || n < lo || n > hi) { err(`${what} is ${lo} to ${hi}.`); return; }
    out[key] = n;
}
function fileFields(s, out, err) {
    out.folder = txt(s.folder, 60).replace(/\s+/g, ' ').trim();
    if (!FOLDER.test(out.folder)) err('enter the name of one of the folders you allowed in Studio (Triggers, Folders Studio may use).');
    out.file = txt(s.file, 200).trim();
    if (!out.file) err('enter the file name in that folder.');
    else if (/^[a-z]:|^[\\/]|\.\.|:/i.test(out.file) && !out.file.includes('{')) err('use a file name inside the folder, not a full path.');
}

/**
 * The raw OBS requests an automation may send. Everything else is refused: what takes a settings object or a file path, and what adds,
 * renames or removes things in OBS. The same list is in CertiFried Studio (desktop/studio/src/main/obs-actions.js), which checks again
 * before it sends one; tests/stream-bot-safe-fill.test.js compares the two.
 */
export const RAW_ALLOWED = new Set([
    // reading status
    'GetVersion', 'GetStats', 'GetStreamStatus', 'GetRecordStatus', 'GetVirtualCamStatus', 'GetReplayBufferStatus', 'GetOutputStatus', 'GetStudioModeEnabled', 'GetSourceActive', 'GetInputList', 'GetSpecialInputs',
    // scenes
    'GetSceneList', 'GetGroupList', 'GetCurrentProgramScene', 'SetCurrentProgramScene', 'GetCurrentPreviewScene', 'SetCurrentPreviewScene', 'SetStudioModeEnabled',
    // transitions
    'GetTransitionKindList', 'GetSceneTransitionList', 'GetCurrentSceneTransitionCursor', 'SetCurrentSceneTransition', 'SetCurrentSceneTransitionDuration', 'TriggerStudioModeTransition', 'SetTBarPosition',
    'GetSceneSceneTransitionOverride', 'SetSceneSceneTransitionOverride',
    // mute, volume, filters on or off
    'GetInputMute', 'SetInputMute', 'ToggleInputMute', 'GetInputVolume', 'SetInputVolume', 'SetSourceFilterEnabled',
    // whether a source shows, and where
    'GetSceneItemList', 'GetGroupSceneItemList', 'GetSceneItemId', 'GetSceneItemSource', 'GetSceneItemEnabled', 'SetSceneItemEnabled', 'GetSceneItemTransform', 'SetSceneItemTransform', 'GetSceneItemIndex', 'SetSceneItemIndex',
    // media
    'GetMediaInputStatus', 'SetMediaInputCursor', 'OffsetMediaInputCursor', 'TriggerMediaInputAction',
]);
/** Said about every automation with a raw request that comes from an import or a pack (it arrives switched off, like the others). */
export const RAW_NOTE = 'It sends a raw request to OBS: look at what it does before you turn it on';

const OBS = 'OBS';
export const STUDIO_EXTRA_ACTIONS = Object.freeze([
    // ── W2.13 OBS media ──
    def('obs.media', 'OBS: play, pause or restart a media source', 'obsextra', OBS,
        [f('source', 'text', 'Media source', { suggest: 'inputs' }),
            f('state', 'select', 'Do', opt(['play', 'pause', 'toggle', 'restart', 'stop', 'next', 'previous'], 'restart', { play: 'Play', pause: 'Pause', toggle: 'Play or pause', restart: 'Play from the start', stop: 'Stop', next: 'Next in the playlist', previous: 'Previous in the playlist' }))],
        (s, out, err) => { need(out, 'source', s, err, 'media source'); out.state = pick(s.state, ['play', 'pause', 'toggle', 'restart', 'stop', 'next', 'previous'], 'restart'); },
        { templates: ['source'] }),
    def('obs.media_file', 'OBS: change the file of an image or media source', 'obsextra', OBS,
        [f('source', 'text', 'Image or media source', { suggest: 'inputs' }), f('folder', 'text', 'Folder (its name in Studio)'), f('file', 'template', 'File in that folder, such as clips\\{args.clip}.mp4')],
        (s, out, err) => { need(out, 'source', s, err, 'source'); fileFields(s, out, err); }, { templates: ['source', 'file'] }),
    // ── W3.10 OBS extras ──
    def('obs.transform', 'OBS: move, turn, resize or flip a source', 'obsextra', OBS,
        [f('scene', 'text', 'Scene (empty: current)', { optional: true, suggest: 'scenes' }), f('source', 'text', 'Source', { suggest: 'sources' }),
            f('x', 'number', 'Left edge (pixels, empty: keep)', { optional: true }), f('y', 'number', 'Top edge (pixels, empty: keep)', { optional: true }),
            f('rotation', 'number', 'Rotation (degrees, empty: keep)', { optional: true, min: -360, max: 360 }),
            f('scaleX', 'number', 'Width scale (1 = as is, empty: keep)', { optional: true, min: 0.01, max: 100 }), f('scaleY', 'number', 'Height scale (1 = as is, empty: keep)', { optional: true, min: 0.01, max: 100 }),
            f('flip', 'select', 'Flip', opt(['', 'horizontal', 'vertical', 'both'], '', { '': 'No flip', horizontal: 'Left to right', vertical: 'Upside down', both: 'Both' }))],
        (s, out, err) => {
            out.scene = NAME(s.scene);
            need(out, 'source', s, err, 'source');
            optNum(s, out, 'x', -100000, 100000, err, 'the left edge');
            optNum(s, out, 'y', -100000, 100000, err, 'the top edge');
            optNum(s, out, 'rotation', -360, 360, err, 'the rotation');
            optNum(s, out, 'scaleX', 0.01, 100, err, 'the width scale');
            optNum(s, out, 'scaleY', 0.01, 100, err, 'the height scale');
            out.flip = pick(s.flip, ['', 'horizontal', 'vertical', 'both'], '');
            if (!['x', 'y', 'rotation', 'scaleX', 'scaleY'].some((k) => k in out) && !out.flip) err('set a position, rotation, size or flip.');
        }, { templates: ['scene', 'source'] }),
    def('obs.random_source', 'OBS: show one source at random', 'obsextra', OBS,
        [f('scene', 'text', 'Scene (empty: current)', { optional: true, suggest: 'scenes' }), f('sources', 'text', 'Sources to pick from, separated by commas (empty: every source in the scene)', { optional: true })],
        (s, out) => { out.scene = NAME(s.scene); out.sources = txt(s.sources, 1000).trim(); }, { templates: ['scene'] }),
    def('obs.color', 'OBS: change a colour source', 'obsextra', OBS,
        [f('source', 'text', 'Colour source', { suggest: 'inputs' }), f('color', 'color', 'Colour', { default: '#9146ff' })],
        (s, out, err) => { need(out, 'source', s, err, 'colour source'); out.color = COLOR.test(String(s.color || '')) ? String(s.color).toLowerCase() : ''; if (!out.color) err('pick the colour.'); }),
    def('obs.record_chapter', 'OBS: add a chapter to the recording', 'obsextra', OBS,
        [f('name', 'template', 'Chapter name (optional)', { optional: true })],
        (s, out) => { out.name = txt(s.name, 300); }, { templates: ['name'] }),
    def('obs.raw', 'OBS: raw request (advanced)', 'obsextra', OBS,
        [f('request', 'text', 'Request name, such as SetCurrentSceneTransition'), f('data', 'template', 'Request data as JSON (optional); variables go inside the quotes', { optional: true, fill: 'json' })],
        (s, out, err) => {
            out.request = txt(s.request, 80).trim();
            if (!/^[A-Z][A-Za-z]{2,79}$/.test(out.request)) err('enter an obs-websocket request name, such as SetCurrentSceneTransition.');
            else if (!RAW_ALLOWED.has(out.request)) err(`${out.request} cannot be sent from an automation. Allowed are requests for scenes, transitions, mute, volume, filters on or off, where a source is and whether it shows, media control, and reading the status.`);
            out.data = txt(s.data, 20000).trim();
            const bad = jsonProblem(out.data);
            if (bad) err(bad);
        }, { templates: ['data'] }),

    // ── W3.1 MIDI out ──
    def('midi.send', 'Send MIDI', 'midi', 'MIDI',
        [f('device', 'text', 'MIDI output (its name, as Studio lists it)'),
            f('kind', 'select', 'Message', opt(['note', 'note_on', 'note_off', 'cc', 'program', 'pitch', 'raw'], 'note', { note: 'Note (on, then off)', note_on: 'Note on', note_off: 'Note off', cc: 'Control change', program: 'Program change', pitch: 'Pitch bend', raw: 'Raw bytes (hex)' })),
            f('channel', 'number', 'Channel (1-16)', { min: 1, max: 16, default: 1 }), f('number', 'number', 'Note, controller or program (0-127)', { min: 0, max: 127, default: 60, optional: true }),
            f('value', 'number', 'Velocity or value', { optional: true }), f('durationMs', 'number', 'Note length (ms)', { min: 10, max: 10000, default: 200, optional: true }),
            f('raw', 'text', 'Raw bytes, such as 90 3C 7F or F0 ... F7', { optional: true })],
        (s, out, err) => {
            need(out, 'device', s, err, 'MIDI output', 64);
            out.kind = pick(s.kind, ['note', 'note_on', 'note_off', 'cc', 'program', 'pitch', 'raw'], 'note');
            const ch = num(s.channel ?? 1);
            out.channel = Number.isInteger(ch) && ch >= 1 && ch <= 16 ? ch : 1;
            if (out.kind === 'raw') {
                out.raw = txt(s.raw, 4000).trim();
                if (!/^(?:(?:0x)?[0-9a-f]{1,2}[\s,]+)*(?:0x)?[0-9a-f]{1,2}$/i.test(out.raw)) err('write the bytes in hex, such as 90 3C 7F.');
                return;
            }
            if (out.kind !== 'pitch') { const n = num(s.number); if (!Number.isInteger(n) || n < 0 || n > 127) err('the note, controller or program is 0 to 127.'); else out.number = n; }
            if (s.value !== '' && s.value != null) {
                const v = num(s.value);
                const [lo, hi] = out.kind === 'pitch' ? [-8192, 8191] : [0, 127];
                if (!Number.isInteger(v) || v < lo || v > hi) err(`the value is ${lo} to ${hi}.`); else out.value = v;
            }
            if (out.kind === 'note') { const d = num(s.durationMs ?? 200); out.durationMs = Number.isFinite(d) ? Math.min(10000, Math.max(10, Math.round(d))) : 200; }
        }),

    // ── W3.3 file I/O ──
    def('file.write', 'Write to a file on your PC', 'files', 'Files',
        [f('folder', 'text', 'Folder (its name in Studio)'), f('file', 'template', 'Text file in that folder, such as last-follower.txt'), f('text', 'template', 'Text'),
            f('mode', 'select', 'How', opt(['line', 'append', 'overwrite'], 'line', { line: 'Add it as a new line', append: 'Add it to the end', overwrite: 'Replace the whole file' }))],
        (s, out, err) => { fileFields(s, out, err); out.text = txt(s.text, 2000); out.mode = pick(s.mode, ['line', 'append', 'overwrite'], 'line'); }, { templates: ['file', 'text'] }),
    def('file.read_line', 'Show a line from a file in an OBS text source', 'files', 'Files',
        [f('folder', 'text', 'Folder (its name in Studio)'), f('file', 'template', 'File in that folder, such as quotes.txt'),
            f('line', 'select', 'Which line', opt(['random', 'first', 'last', 'number'], 'random', { random: 'A random line', first: 'The first line', last: 'The last line', number: 'Line number' })),
            f('number', 'number', 'Line number (from 1)', { min: 1, optional: true }), f('textSource', 'text', 'OBS text source to show it in', { suggest: 'textSources' })],
        (s, out, err) => {
            fileFields(s, out, err);
            out.line = pick(s.line, ['random', 'first', 'last', 'number'], 'random');
            if (out.line === 'number') { const n = num(s.number); if (!Number.isInteger(n) || n < 1) err('the line number starts at 1.'); else out.number = n; }
            need(out, 'textSource', s, err, 'OBS text source');
        }, { templates: ['file', 'textSource'] }),

    // ── W3.6 apps on the streamer's PC ──
    def('vts.hotkey', 'VTube Studio: trigger a hotkey', 'vts', 'VTube Studio', [f('hotkey', 'template', 'Hotkey name (as in VTube Studio)')],
        (s, out, err) => need(out, 'hotkey', s, err, 'hotkey name'), { templates: ['hotkey'] }),
    def('vts.model', 'VTube Studio: load a model', 'vts', 'VTube Studio', [f('model', 'template', 'Model name')],
        (s, out, err) => need(out, 'model', s, err, 'model name'), { templates: ['model'] }),
    def('vts.expression', 'VTube Studio: turn an expression on or off', 'vts', 'VTube Studio',
        [f('expression', 'template', 'Expression (its name or .exp3.json file)'), f('state', 'select', 'Make it', opt(['on', 'off', 'toggle'], 'on', { on: 'On', off: 'Off', toggle: 'Switch over' }))],
        (s, out, err) => { need(out, 'expression', s, err, 'expression'); out.state = pick(s.state, ['on', 'off', 'toggle'], 'on'); }, { templates: ['expression'] }),
    def('vts.move', 'VTube Studio: move the model', 'vts', 'VTube Studio',
        [f('x', 'number', 'Across (-1 left edge to 1 right edge; empty: keep)', { optional: true }), f('y', 'number', 'Up and down (-1 to 1; empty: keep)', { optional: true }),
            f('rotation', 'number', 'Rotation (degrees; empty: keep)', { optional: true, min: -360, max: 360 }), f('size', 'number', 'Size (-100 to 100; empty: keep)', { optional: true, min: -100, max: 100 }),
            f('seconds', 'number', 'Over (seconds, 0-2)', { min: 0, max: 2, default: 0.5 }), f('relative', 'select', 'Values are', opt(['', '1'], '', { '': 'Where to go', 1: 'How far to move' }))],
        (s, out, err) => {
            optNum(s, out, 'x', -1000, 1000, err, 'across'); optNum(s, out, 'y', -1000, 1000, err, 'up and down');
            optNum(s, out, 'rotation', -360, 360, err, 'the rotation'); optNum(s, out, 'size', -100, 100, err, 'the size');
            const sec = num(s.seconds ?? 0.5); out.seconds = Number.isFinite(sec) ? Math.min(2, Math.max(0, sec)) : 0.5;
            out.relative = s.relative === '1' || s.relative === true ? '1' : '';
            if (!['x', 'y', 'rotation', 'size'].some((k) => k in out)) err('set where to move, the rotation or the size.');
        }),
    def('voicemod.voice', 'Voicemod: change the voice', 'voicemod', 'Voicemod', [f('voice', 'template', 'Voice name, "none" for no effect, or "random"')],
        (s, out, err) => need(out, 'voice', s, err, 'voice'), { templates: ['voice'] }),
    def('voicemod.toggle', 'Voicemod: turn a switch on or off', 'voicemod', 'Voicemod',
        [f('what', 'select', 'Switch', opt(['voice_changer', 'hear_myself', 'background', 'mute_mic'], 'voice_changer', { voice_changer: 'Voice changer', hear_myself: 'Hear myself', background: 'Background effects', mute_mic: 'Mute the microphone' })),
            f('state', 'select', 'Make it', opt(['on', 'off', 'toggle'], 'toggle', { on: 'On', off: 'Off', toggle: 'Switch over' }))],
        (s, out) => { out.what = pick(s.what, ['voice_changer', 'hear_myself', 'background', 'mute_mic'], 'voice_changer'); out.state = pick(s.state, ['on', 'off', 'toggle'], 'toggle'); }),
    def('voicemod.sound', 'Voicemod: play a soundboard sound', 'voicemod', 'Voicemod', [f('sound', 'template', 'Sound name')],
        (s, out, err) => need(out, 'sound', s, err, 'sound name'), { templates: ['sound'] }),
    def('voicemod.stop_sounds', 'Voicemod: stop all sounds', 'voicemod', 'Voicemod', [], () => {}),
    def('voicemod.beep', 'Voicemod: censor beep', 'voicemod', 'Voicemod', [f('state', 'select', 'Beep', opt(['on', 'off'], 'on', { on: 'Start', off: 'Stop' }))],
        (s, out) => { out.state = pick(s.state, ['on', 'off'], 'on'); }),
    def('wavelink.channel', 'Wave Link: mute or set a channel', 'wavelink', 'Wave Link',
        [f('channel', 'template', 'Channel name (as in Wave Link)'), f('mix', 'text', 'Mix (empty: the channel itself)', { optional: true }),
            f('state', 'select', 'Mute', opt(['', 'mute', 'unmute', 'toggle'], '', { '': 'Leave as it is', mute: 'Mute', unmute: 'Unmute', toggle: 'Switch over' })),
            f('level', 'number', 'Level (0-100; empty: keep)', { optional: true, min: 0, max: 100 })],
        (s, out, err) => {
            need(out, 'channel', s, err, 'channel name'); out.mix = NAME(s.mix);
            out.state = pick(s.state, ['', 'mute', 'unmute', 'toggle'], ''); optNum(s, out, 'level', 0, 100, err, 'the level');
            if (!out.state && !('level' in out)) err('choose mute, unmute, switch over, or a level.');
        }, { templates: ['channel'] }),
    def('wavelink.mix', 'Wave Link: mute or set a mix', 'wavelink', 'Wave Link',
        [f('mix', 'text', 'Mix name, such as Stream Mix'), f('state', 'select', 'Mute', opt(['', 'mute', 'unmute', 'toggle'], '', { '': 'Leave as it is', mute: 'Mute', unmute: 'Unmute', toggle: 'Switch over' })),
            f('level', 'number', 'Level (0-100; empty: keep)', { optional: true, min: 0, max: 100 })],
        (s, out, err) => {
            need(out, 'mix', s, err, 'mix name'); out.state = pick(s.state, ['', 'mute', 'unmute', 'toggle'], ''); optNum(s, out, 'level', 0, 100, err, 'the level');
            if (!out.state && !('level' in out)) err('choose mute, unmute, switch over, or a level.');
        }),
    def('lumia.command', 'Lumia Stream: run a command', 'lumia', 'Lumia Stream', [f('command', 'template', 'Command name (as in Lumia Stream)')],
        (s, out, err) => need(out, 'command', s, err, 'command', 100), { templates: ['command'] }),
    def('lumia.color', 'Lumia Stream: set the lights to a colour', 'lumia', 'Lumia Stream',
        [f('color', 'color', 'Colour', { default: '#9146ff' }), f('brightness', 'number', 'Brightness (0-100)', { min: 0, max: 100, default: 100 }),
            f('durationMs', 'number', 'For (ms, 0 = stay)', { min: 0, max: 600000, default: 0 }), f('transitionMs', 'number', 'Fade (ms)', { min: 0, max: 60000, default: 0 })],
        (s, out, err) => {
            out.color = COLOR.test(String(s.color || '')) ? String(s.color).toLowerCase() : ''; if (!out.color) err('pick the colour.');
            const c = (k, lo, hi, d) => { const n = num(s[k] ?? d); out[k] = Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };
            c('brightness', 0, 100, 100); c('durationMs', 0, 600000, 0); c('transitionMs', 0, 60000, 0);
        }),
    def('lumia.default', 'Lumia Stream: back to the default lights', 'lumia', 'Lumia Stream', [], () => {}),
    def('lumia.tts', 'Lumia Stream: text to speech', 'lumia', 'Lumia Stream', [f('text', 'template', 'Text')],
        (s, out, err) => { out.text = txt(s.text, 500).trim(); if (!out.text) err('enter the text.'); }, { templates: ['text'] }),
    def('tits.throw', 'T.I.T.S.: throw items', 'tits', 'T.I.T.S.',
        [f('item', 'template', 'Item names, separated by commas'), f('count', 'number', 'How many (1-100)', { min: 1, max: 100, default: 5 }), f('delay', 'number', 'Seconds between throws (0.05-5)', { min: 0.05, max: 5, default: 0.1 })],
        (s, out, err) => {
            need(out, 'item', s, err, 'item name', 500);
            const n = num(s.count ?? 5); out.count = Number.isFinite(n) ? Math.min(100, Math.max(1, Math.round(n))) : 5;
            const d = num(s.delay ?? 0.1); out.delay = Number.isFinite(d) ? Math.min(5, Math.max(0.05, d)) : 0.1;
        }, { templates: ['item'] }),
    def('tits.trigger', 'T.I.T.S.: activate a trigger', 'tits', 'T.I.T.S.', [f('trigger', 'template', 'Trigger name (as in T.I.T.S.)')],
        (s, out, err) => need(out, 'trigger', s, err, 'trigger name'), { templates: ['trigger'] }),
    def('obsbot.preset', 'OBSBOT: go to a preset position', 'obsbot', 'OBSBOT',
        [f('preset', 'select', 'Preset', opt(['1', '2', '3'], '1')), f('series', 'select', 'Camera', opt(['tiny', 'tail'], 'tiny', { tiny: 'Tiny', tail: 'Tail' }))],
        (s, out) => { out.preset = Number(pick(String(s.preset), ['1', '2', '3'], '1')); out.series = pick(s.series, ['tiny', 'tail'], 'tiny'); }),
    def('obsbot.zoom', 'OBSBOT: zoom', 'obsbot', 'OBSBOT', [f('zoom', 'number', 'Zoom (0-100)', { min: 0, max: 100, default: 0 })],
        (s, out, err) => { const z = num(s.zoom ?? 0); if (!Number.isFinite(z) || z < 0 || z > 100) err('the zoom is 0 to 100.'); out.zoom = Number.isFinite(z) ? Math.min(100, Math.max(0, Math.round(z))) : 0; }),
    def('obsbot.tracking', 'OBSBOT: AI tracking', 'obsbot', 'OBSBOT',
        [f('mode', 'select', 'Tracking', opt(['off', 'normal', 'upper', 'closeup'], 'normal', { off: 'Off', normal: 'Normal (Meet: group)', upper: 'Upper body', closeup: 'Close-up' })),
            f('series', 'select', 'Camera', opt(['tiny', 'tail', 'meet'], 'tiny', { tiny: 'Tiny', tail: 'Tail', meet: 'Meet (Meet 2, Meet SE, Meet 4K)' }))],
        // 0.2.26: Meet cameras track through Meet/SetAutoFraming, not SetAiMode (Studio integrations/obsbot.js)
        (s, out) => { out.mode = pick(s.mode, ['off', 'normal', 'upper', 'closeup'], 'normal'); out.series = pick(s.series, ['tiny', 'tail', 'meet'], 'tiny'); }),
    def('obsbot.gimbal', 'OBSBOT: move or reset the gimbal', 'obsbot', 'OBSBOT',
        [f('action', 'select', 'Do', opt(['reset', 'up', 'down', 'left', 'right', 'stop'], 'reset', { reset: 'Back to the centre', up: 'Turn up', down: 'Turn down', left: 'Turn left', right: 'Turn right', stop: 'Stop turning' })),
            f('speed', 'number', 'Speed (1-100)', { min: 1, max: 100, default: 50 })],
        (s, out) => { out.action = pick(s.action, ['reset', 'up', 'down', 'left', 'right', 'stop'], 'reset'); const n = num(s.speed ?? 50); out.speed = Number.isFinite(n) ? Math.min(100, Math.max(1, Math.round(n))) : 50; }),
    def('obsbot.power', 'OBSBOT: sleep or wake the camera', 'obsbot', 'OBSBOT', [f('state', 'select', 'Make it', opt(['wake', 'sleep'], 'wake', { wake: 'Wake', sleep: 'Sleep' }))],
        (s, out) => { out.state = pick(s.state, ['wake', 'sleep'], 'wake'); }),
]);

export default { STUDIO_EXTRA_ACTIONS };
