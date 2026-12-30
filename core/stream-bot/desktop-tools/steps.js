/*
 * Stream bot Wave F, desktop half (CertiFried Studio 0.2.23): the automation steps Studio carries out on the streamer's PC.
 * Registered by desktop-tools/index.js through actions.js registerActionType(). Studio announces each capability, so an
 * older Studio never receives these steps. Everything on the Studio side is off until the streamer turns it on there (Tools
 * tab); a step sent to a Studio where it is off fails with "… is off in Studio (Tools tab)".
 *
 * Carried out by Studio (target 'studio'):
 *   obs.tween       OBS: move, scale, rotate, crop, fade or animate a filter setting, with easing (gap #57)   'obsmotion'
 *   app.window      App: focus, minimise, restore or close a program's window (close never forces)  (gap #58) 'appcontrol'
 *   app.volume      App: per-app volume and mute, as in Windows' Volume mixer                    (gap #58)    'appcontrol'
 *   printer.print   Print on a receipt printer saved in Studio (ESC/POS, network or COM port)    (gap #43)    'printer'
 *   serial.send     Send text or bytes to a serial device saved in Studio                         (gap #43)    'printer'
 * Carried out here, waiting for Studio's answer, which goes into {args.<name>} (the way "OBS: read a value" works):
 *   studio.prompt   Ask me on my PC: yes or no, a choice, or some text                           (gap #58)    'prompt'
 *   obs.ocr         OBS: read the text in a source (Windows' own OCR, on the PC)                  (gap #62)    'ocr'
 * Only the text answer comes back; the screenshot for OCR never leaves the PC.
 */
const f = (name, kind, label, extra = {}) => ({ name, kind, label, ...extra });
const txt = (v, max) => String(v ?? '').slice(0, max);
const noop = async () => ({ status: 'failed', detail: 'carried out by CertiFried Studio' });
const DEVICE = /^[\w .()-]{1,40}$/;
const PROGRAM = /^[^\\/:*?"<>|\u0000-\u001f]{1,100}\.exe$/i;
const ARG = /^[a-z0-9_]{1,32}$/;
const NUM = /^-?\d+(\.\d+)?$/;

export const EASINGS = Object.freeze({
    linear: 'Even', sine_in_out: 'Smooth (sine, in and out)', sine_in: 'Smooth start', sine_out: 'Smooth stop',
    quad_in: 'Speed up (gentle)', quad_out: 'Slow down (gentle)', quad_in_out: 'Speed up, slow down (gentle)',
    cubic_in: 'Speed up', cubic_out: 'Slow down', cubic_in_out: 'Speed up, slow down',
    back_in: 'Pull back, then go', back_out: 'Overshoot, then settle', back_in_out: 'Pull back and overshoot',
    bounce_out: 'Bounce at the end', bounce_in: 'Bounce at the start', bounce_in_out: 'Bounce at both ends',
    elastic_out: 'Spring at the end', elastic_in: 'Spring at the start', elastic_in_out: 'Spring at both ends',
});
export const TRANSFORM_FIELDS = Object.freeze({
    positionX: 'Position X (pixels)', positionY: 'Position Y (pixels)', scaleX: 'Scale X (1 = 100 %)', scaleY: 'Scale Y (1 = 100 %)', rotation: 'Rotation (degrees)',
    cropLeft: 'Crop left', cropRight: 'Crop right', cropTop: 'Crop top', cropBottom: 'Crop bottom',
});
export const PROMPT_WAIT_EXTRA_MS = 8000;
export const OCR_WAIT_MS = 40_000;

function numOrEmpty(v) { const s = txt(v, 30).trim().replace(',', '.'); return s === '' ? '' : (NUM.test(s) ? s : null); }

export const STUDIO_TOOL_ACTIONS = Object.freeze([
    { type: 'obs.tween', label: 'OBS: move, scale, fade or animate a source', target: 'studio', capability: 'obsmotion', group: 'OBS', phase: 2, execute: noop,
        fields: [
            f('what', 'select', 'Animate', { options: ['transform', 'opacity', 'filter'], default: 'transform', rerender: true,
                optionLabels: { transform: 'Position, size, rotation or crop', opacity: 'Fade (a Colour Correction filter\'s opacity)', filter: 'A number setting of a filter' } }),
            f('scene', 'text', 'Scene (empty: the one on air)', { optional: true, suggest: 'scenes', showWhen: { what: ['transform'] } }),
            f('source', 'text', 'Source', { suggest: 'sources' }),
            ...Object.entries(TRANSFORM_FIELDS).map(([k, l]) => f(k, 'text', `${l} (empty: leave it)`, { optional: true, showWhen: { what: ['transform'] } })),
            f('mode', 'select', 'The numbers are', { options: ['to', 'by'], default: 'to', optionLabels: { to: 'Where it ends up', by: 'How much to change by' } }),
            f('filter', 'text', 'Filter on that source', { suggest: 'filters', optional: true, showWhen: { what: ['opacity', 'filter'] } }),
            f('setting', 'text', 'Filter setting (such as opacity or radius)', { optional: true, showWhen: { what: ['filter'] } }),
            f('from', 'text', 'Start from (empty: its value now)', { optional: true, showWhen: { what: ['opacity', 'filter'] } }),
            f('to', 'text', 'End on (opacity: 0 to 100 %)', { optional: true, showWhen: { what: ['opacity', 'filter'] } }),
            f('durationMs', 'number', 'How long (ms, up to 30000)', { min: 0, max: 30000, default: 1000 }),
            f('easing', 'select', 'Movement', { options: Object.keys(EASINGS), default: 'sine_in_out', optionLabels: EASINGS }),
        ],
        templates: ['scene', 'source', 'filter'],
        help: 'Needs CertiFried Studio 0.2.23 or later and OBS connected. A fade needs a Colour Correction filter on the source; the step changes its opacity. A new animation of the same thing stops the one running.',
        validate(s, out, err) {
            out.what = ['transform', 'opacity', 'filter'].includes(s.what) ? s.what : 'transform';
            out.scene = txt(s.scene, 200).trim();
            out.source = txt(s.source, 200).trim();
            if (!out.source) err('enter the source.');
            out.mode = s.mode === 'by' ? 'by' : 'to';
            const d = Math.round(Number(s.durationMs ?? 1000));
            out.durationMs = Number.isFinite(d) ? Math.min(30000, Math.max(0, d)) : 1000;
            out.easing = Object.hasOwn(EASINGS, s.easing) ? s.easing : 'sine_in_out';
            if (out.what === 'transform') {
                let any = false;
                for (const k of Object.keys(TRANSFORM_FIELDS)) {
                    const v = numOrEmpty(s[k]);
                    if (v === null) { err(`${TRANSFORM_FIELDS[k].split(' (')[0]} is not a number.`); continue; }
                    if (v !== '') { out[k] = v; any = true; }
                }
                if (!any) err('enter at least one value to animate.');
                return;
            }
            out.filter = txt(s.filter, 200).trim();
            if (!out.filter) err('enter the filter.');
            if (out.what === 'filter') {
                out.setting = txt(s.setting, 100).trim();
                if (!/^[A-Za-z0-9_.-]{1,100}$/.test(out.setting)) err('enter the filter setting, such as opacity.');
            }
            const to = numOrEmpty(s.to);
            if (to === null || to === '') err('enter the value to end on.'); else out.to = to;
            if (out.what === 'opacity' && out.mode === 'to' && to && (Number(to) < 0 || Number(to) > 100)) err('the opacity is 0 to 100 %.');
            const from = numOrEmpty(s.from);
            if (from === null) err('the start value is not a number.'); else if (from !== '') out.from = from;
        } },
    { type: 'app.window', label: 'App: focus, minimise or close a window', target: 'studio', capability: 'appcontrol', group: 'Studio', phase: 2, execute: noop,
        fields: [f('program', 'text', 'Program file, such as spotify.exe'),
            f('action', 'select', 'Do', { options: ['focus', 'minimise', 'restore', 'close'], default: 'focus', optionLabels: { focus: 'Bring to the front', minimise: 'Minimise', restore: 'Restore', close: 'Ask it to close' } })],
        templates: ['program'],
        help: 'Needs CertiFried Studio 0.2.23 or later with "Let automations control app windows and app volume" on (Tools tab). Closing asks the program to close, like clicking its X; it is never forced. Windows itself, Studio and OBS are never closed.',
        validate(s, out, err) {
            out.program = txt(s.program, 104).trim();
            if (!out.program.includes('{') && !PROGRAM.test(out.program)) err('enter the program file name, such as spotify.exe.');
            out.action = ['focus', 'minimise', 'restore', 'close'].includes(s.action) ? s.action : 'focus';
        } },
    { type: 'app.volume', label: 'App: volume or mute', target: 'studio', capability: 'appcontrol', group: 'Sound', phase: 2, execute: noop,
        fields: [f('program', 'text', 'Program file, such as spotify.exe'),
            f('action', 'select', 'Do', { options: ['set', 'mute', 'unmute', 'toggle_mute'], default: 'set', rerender: true, optionLabels: { set: 'Set its volume', mute: 'Mute', unmute: 'Unmute', toggle_mute: 'Mute or unmute' } }),
            f('volume', 'number', 'Volume (0 to 100)', { min: 0, max: 100, default: 50, showWhen: { action: ['set'] } })],
        templates: ['program'],
        help: 'The same setting as Windows\' Volume mixer, for every window of that program. Needs CertiFried Studio 0.2.23 or later with app control on (Tools tab). The program must be playing sound for Windows to list it.',
        validate(s, out, err) {
            out.program = txt(s.program, 104).trim();
            if (!out.program.includes('{') && !PROGRAM.test(out.program)) err('enter the program file name, such as spotify.exe.');
            out.action = ['set', 'mute', 'unmute', 'toggle_mute'].includes(s.action) ? s.action : 'set';
            if (out.action === 'set') {
                const v = Math.round(Number(s.volume));
                if (!Number.isFinite(v) || v < 0 || v > 100) err('the volume is 0 to 100.');
                out.volume = Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 50;
            }
        } },
    { type: 'printer.print', label: 'Print on a receipt printer', target: 'studio', capability: 'printer', group: 'Studio', phase: 2, execute: noop,
        fields: [f('printer', 'text', 'Printer (its name in Studio, Tools tab)'), f('text', 'template', 'What to print, such as Thanks for the follow, {user.name}'),
            f('align', 'select', 'Line up', { options: ['left', 'center', 'right'], default: 'center', optionLabels: { left: 'Left', center: 'Centre', right: 'Right' } }),
            f('size', 'select', 'Size', { options: ['normal', 'tall', 'wide', 'double'], default: 'normal', optionLabels: { normal: 'Normal', tall: 'Tall', wide: 'Wide', double: 'Double' } }),
            f('bold', 'select', 'Bold', { options: ['no', 'yes'], default: 'no', optionLabels: { no: 'No', yes: 'Yes' } }),
            f('feed', 'number', 'Blank lines after it (0 to 10)', { min: 0, max: 10, default: 3 }),
            f('cut', 'select', 'Cut the paper', { options: ['yes', 'no'], default: 'yes', optionLabels: { yes: 'Yes', no: 'No' } })],
        templates: ['text'],
        help: 'ESC/POS receipt printers on your network or a COM port, added by name in CertiFried Studio 0.2.23 or later (Tools tab). Letters a basic printer font cannot print come out as ?.',
        validate(s, out, err) {
            out.printer = txt(s.printer, 40).trim();
            if (!DEVICE.test(out.printer)) err('enter the printer\'s name as it is in Studio (Tools tab).');
            out.text = txt(s.text, 2000).trim();
            if (!out.text) err('enter what to print.');
            out.align = ['left', 'center', 'right'].includes(s.align) ? s.align : 'center';
            out.size = ['normal', 'tall', 'wide', 'double'].includes(s.size) ? s.size : 'normal';
            out.bold = s.bold === 'yes' ? 'yes' : 'no';
            const n = Math.round(Number(s.feed ?? 3));
            out.feed = Number.isFinite(n) ? Math.min(10, Math.max(0, n)) : 3;
            out.cut = s.cut === 'no' ? 'no' : 'yes';
        } },
    { type: 'serial.send', label: 'Send to a serial device', target: 'studio', capability: 'printer', group: 'Studio', phase: 2, execute: noop,
        fields: [f('device', 'text', 'Device (its name in Studio, Tools tab)'), f('text', 'template', 'Text, or hex bytes such as 01 FF 0A', { fill: 'line' }),
            f('mode', 'select', 'Send as', { options: ['text', 'hex'], default: 'text', rerender: true, optionLabels: { text: 'Text', hex: 'Hex bytes' } }),
            f('ending', 'select', 'Line ending', { options: ['lf', 'crlf', 'cr', 'none'], default: 'lf', showWhen: { mode: ['text'] }, optionLabels: { lf: 'New line (\\n)', crlf: 'Carriage return + new line (\\r\\n)', cr: 'Carriage return (\\r)', none: 'None' } })],
        templates: ['text'],
        help: 'An Arduino, an LED sign or a relay board on a COM port, added by name in CertiFried Studio 0.2.23 or later (Tools tab).',
        validate(s, out, err) {
            out.device = txt(s.device, 40).trim();
            if (!DEVICE.test(out.device)) err('enter the device\'s name as it is in Studio (Tools tab).');
            out.mode = s.mode === 'hex' ? 'hex' : 'text';
            out.text = txt(s.text, 2000);
            if (!out.text.trim()) err('enter what to send.');
            if (out.mode === 'hex' && !out.text.includes('{') && !/^((0x)?[0-9a-f]{2}[\s,]*){1,1024}$/i.test(out.text.trim())) err('hex bytes are pairs such as 01 FF 0A.');
            out.ending = ['lf', 'crlf', 'cr', 'none'].includes(s.ending) ? s.ending : 'lf';
        } },
]);

/** Dispatch a step to Studio and wait for its ack (the "OBS: read a value" pattern). → { status, result, error } | null */
async function askStudio(hub, ctx, { capability, actionType, params, waitMs }) {
    const d = await hub.dispatch({ profileId: ctx.profile.id, runId: ctx.runId ?? null, target: 'studio', capability, actionType, params, queueSeconds: 0 });
    if (!d?.id || d.status !== 'sent') return { skipped: true };
    const answer = await new Promise((resolve) => {
        let off = () => {};
        let done = false;
        const timer = setTimeout(() => { off(); resolve(null); }, waitMs);
        timer.unref?.();
        const finish = (a) => { if (done) return; done = true; clearTimeout(timer); off(); resolve(a); };
        off = hub.onAck(d.id, finish);
        Promise.resolve(ctx.store?.getDispatch?.(d.id)).then((row) => {
            if (row && ['acked', 'failed', 'expired'].includes(row.status)) finish({ status: row.status, result: row.result ?? null, error: row.error ?? null });
        }).catch(() => {});
    });
    return answer ? { ...answer, dispatchId: d.id } : null;
}

export function serverToolSteps({ hub, ocrWaitMs = OCR_WAIT_MS, promptExtraMs = PROMPT_WAIT_EXTRA_MS }) {
    return [
        { type: 'studio.prompt', label: 'Ask me on my PC', target: 'server', group: 'Studio',
            fields: [
                f('kind', 'select', 'Ask for', { options: ['yesno', 'choice', 'text'], default: 'yesno', rerender: true, optionLabels: { yesno: 'Yes or no', choice: 'One of some choices', text: 'Some text' } }),
                f('message', 'template', 'The question, such as Give {user.name} VIP?'),
                f('choices', 'template', 'Choices, one per line or split with |', { optional: true, showWhen: { kind: ['choice'] } }),
                f('timeoutSec', 'number', 'Wait for an answer (seconds, 5 to 120)', { min: 5, max: 120, default: 30 }),
                f('fallback', 'text', 'Answer when nobody answers (yes or no for yes / no questions)', { optional: true }),
                f('into', 'key', 'Argument name (use it as {args.name})', { default: 'answer' }),
            ],
            templates: ['message', 'choices'], outputs: ['args.answer', 'args.answer_given'],
            help: 'A window pops up on your PC (CertiFried Studio 0.2.23 or later, with "Let automations ask me questions" on in the Tools tab) and the automation waits. The answer is in {args.<name>}, and {args.<name>_given} is yes or no. Use an If step to act on it.',
            validate(s, out, err) {
                out.kind = ['yesno', 'choice', 'text'].includes(s.kind) ? s.kind : 'yesno';
                out.message = txt(s.message, 500).trim();
                if (!out.message) err('write the question.');
                out.choices = txt(s.choices, 600).trim();
                if (out.kind === 'choice' && !out.choices.includes('{') && out.choices.split(/[\n|]+/).map((x) => x.trim()).filter(Boolean).length < 2) err('give at least 2 choices.');
                const t = Math.round(Number(s.timeoutSec ?? 30));
                out.timeoutSec = Number.isFinite(t) ? Math.min(120, Math.max(5, t)) : 30;
                out.fallback = txt(s.fallback, 200).trim();
                out.into = String(s.into ?? 'answer').trim().toLowerCase() || 'answer';
                if (!ARG.test(out.into) || out.into.length > 25) err('the argument name may use 1 to 25 letters, numbers or _.');
            },
            async execute(step, ctx) {
                const params = { kind: step.kind, message: (await ctx.render(step.message)).slice(0, 500), timeoutSec: step.timeoutSec, fallback: step.fallback };
                if (step.kind === 'choice') params.choices = (await ctx.render(step.choices || '')).split(/[\n|]+/).map((x) => x.trim()).filter(Boolean).slice(0, 6);
                if (ctx.dryRun) return { status: 'dry', detail: `would ask on your PC: ${params.message.slice(0, 120)}` };
                if (!hub?.hasDevice?.(ctx.profile.id, 'studio', 'prompt')) return { status: 'skipped', detail: 'CertiFried Studio 0.2.23 or later is not connected' };
                const a = await askStudio(hub, ctx, { capability: 'prompt', actionType: 'studio.prompt', params, waitMs: step.timeoutSec * 1000 + promptExtraMs });
                if (a?.skipped) return { status: 'skipped', detail: 'CertiFried Studio did not take it' };
                if (!a) return { status: 'failed', detail: 'no answer from CertiFried Studio' };
                if (a.status !== 'acked') return { status: 'failed', detail: String(a.error || 'Studio could not ask').slice(0, 200) };
                const value = String(a.result?.value ?? '').slice(0, 200);
                ctx.vars[`args.${step.into}`] = value;
                ctx.vars[`args.${step.into}_given`] = a.result?.answered ? 'yes' : 'no';
                return { status: 'ok', detail: `{args.${step.into}} = ${value.slice(0, 80)}${a.result?.answered ? '' : ' (no answer: the fallback)'}`, dispatchId: a.dispatchId };
            } },
        { type: 'obs.ocr', label: 'OBS: read the text in a source', target: 'server', group: 'OBS',
            fields: [
                f('source', 'text', 'Source or scene', { suggest: 'scenesAndSources' }),
                f('language', 'text', 'Language (empty: Windows\' own; or a tag such as en-US)', { optional: true }),
                f('into', 'key', 'Argument name (use it as {args.name})', { default: 'text' }),
            ],
            templates: ['source'], outputs: ['args.text'],
            help: 'CertiFried Studio 0.2.23 or later takes a picture of the source in OBS and reads it with Windows\' own text recognition, on your PC, with "Let automations read text from OBS sources" on (Tools tab). Only the text comes back, into {args.<name>}; the picture never leaves your PC.',
            validate(s, out, err) {
                out.source = txt(s.source, 200).trim();
                if (!out.source) err('enter the source.');
                out.language = txt(s.language, 20).trim();
                if (out.language && !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/.test(out.language)) err('the language is a tag such as en-US, or empty.');
                out.into = String(s.into ?? 'text').trim().toLowerCase() || 'text';
                if (!ARG.test(out.into)) err('the argument name may use 1 to 32 letters, numbers or _.');
            },
            async execute(step, ctx) {
                const params = { source: (await ctx.render(step.source)).slice(0, 200), language: step.language || '' };
                if (ctx.dryRun) return { status: 'dry', detail: `would read the text in ${params.source} into {args.${step.into}}` };
                if (!hub?.hasDevice?.(ctx.profile.id, 'studio', 'ocr')) return { status: 'skipped', detail: 'CertiFried Studio 0.2.23 or later is not connected' };
                const a = await askStudio(hub, ctx, { capability: 'ocr', actionType: 'obs.ocr', params, waitMs: ocrWaitMs });
                if (a?.skipped) return { status: 'skipped', detail: 'CertiFried Studio did not take it' };
                if (!a) return { status: 'failed', detail: `no answer from CertiFried Studio in ${Math.round(ocrWaitMs / 1000)} s` };
                if (a.status !== 'acked') return { status: 'failed', detail: String(a.error || 'Studio could not read it').slice(0, 200) };
                const value = String(a.result?.value ?? '').slice(0, 2000);
                ctx.vars[`args.${step.into}`] = value;
                return { status: 'ok', detail: `{args.${step.into}} = ${value.slice(0, 100).replace(/\n/g, ' / ') || '(no text found)'}`, dispatchId: a.dispatchId };
            } },
    ];
}

export default { STUDIO_TOOL_ACTIONS, serverToolSteps, EASINGS, TRANSFORM_FIELDS };
