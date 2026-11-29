/*
 * Text to speech 2 (Wave F): the automation steps and trigger it adds. Registered by tts/index.js through actions.js
 * registerActionType() and events.js registerEventType(). Carried out here (target 'server').
 *
 *   tts.control       pause, resume, skip, mute, unmute, clear, replay, or set the volume of text to speech (gap #69)
 *   overlay.control   hide, show, switch or reload an overlay page open in OBS (gap #69)
 *   Trigger tts.review   "A text to speech message waits for a moderator" (gap #67). Not stored in the event log (the
 *                        message is the viewer's own words); {message} is the text, {user.name} who sent it.
 */
import { TTS_ACTIONS, TTS_ACTION_LABEL, OVERLAY_ACTIONS, OVERLAY_ACTION_LABEL } from './remote.js';

const f = (name, kind, label, extra = {}) => ({ name, kind, label, ...extra });

export function ttsSteps({ service }) {
    return [
        {
            type: 'tts.control', label: 'Text to speech: pause, skip, mute or volume', target: 'server', group: 'Sound and speech',
            fields: [
                f('action', 'select', 'Do', { options: [...TTS_ACTIONS], default: 'skip', optionLabels: TTS_ACTION_LABEL, rerender: true }),
                f('value', 'number', 'Volume (0 to 100)', { min: 0, max: 100, optional: true, showWhen: { action: ['volume'] } }),
            ],
            validate(s, out, err) {
                out.action = TTS_ACTIONS.includes(s.action) ? s.action : null;
                if (!out.action) err('pick what to do.');
                if (out.action === 'volume') {
                    const v = Math.round(Number(s.value));
                    if (!(v >= 0 && v <= 100)) err('the volume is a number from 0 to 100.');
                    else out.value = v;
                }
            },
            async execute(step, ctx) {
                if (ctx.dryRun) return { status: 'dry', detail: `would ${TTS_ACTION_LABEL[step.action].toLowerCase()}${step.action === 'volume' ? ` to ${step.value}` : ''}` };
                const svc = service();
                if (!svc) return { status: 'failed', detail: 'text to speech is not running yet (restart needed)' };
                const r = await svc.control(ctx.profile, step.action, { value: step.value, by: 'an automation' });
                return r.ok ? { status: 'ok', detail: r.detail || step.action } : { status: 'failed', detail: r.error || 'failed' };
            },
        },
        {
            type: 'overlay.control', label: 'Overlay: hide, show or reload', target: 'server', group: 'Overlays',
            fields: [
                f('overlay', 'overlay', 'Overlay'),
                f('action', 'select', 'Do', { options: [...OVERLAY_ACTIONS], default: 'toggle', optionLabels: OVERLAY_ACTION_LABEL }),
            ],
            validate(s, out, err) {
                out.overlay = /^\d{1,15}$/.test(String(s.overlay ?? '')) ? Number(s.overlay) : null;
                if (!out.overlay) err('pick an overlay.');
                out.action = OVERLAY_ACTIONS.includes(s.action) ? s.action : null;
                if (!out.action) err('pick what to do.');
            },
            async execute(step, ctx) {
                if (ctx.dryRun) return { status: 'dry', detail: `would ${OVERLAY_ACTION_LABEL[step.action].toLowerCase()} overlay ${step.overlay}` };
                const svc = service();
                if (!svc) return { status: 'failed', detail: 'overlay controls are not running yet (restart needed)' };
                const r = await svc.overlayControl(ctx.profile, step.overlay, step.action);
                return r.ok ? { status: 'ok', detail: `${r.name || `overlay ${step.overlay}`}: ${r.hidden ? 'hidden' : r.action === 'reload' ? 'reloaded' : 'shown'} (${r.pages} page${r.pages === 1 ? '' : 's'} open)` }
                    : { status: 'failed', detail: r.error || 'failed' };
            },
        },
    ];
}

export const TTS_EVENT_TYPES = Object.freeze([
    { type: 'tts.review', label: 'A text to speech message waits for a moderator', group: 'Sound and speech', platforms: ['bot'], fields: ['user', 'message'],
        sample: Object.freeze({ platform: 'bot', type: 'tts.review', user: { id: '100000001', login: 'maplefan_88', name: 'MapleFan_88', roles: [] }, message: 'amy: hello from the test', metadata: { source: 'chat', id: 't1' } }) },
]);

export default { ttsSteps, TTS_EVENT_TYPES };
