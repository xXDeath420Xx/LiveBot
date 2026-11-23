/*
 * Wave A automation steps (registered through actions.js registerActionType):
 *
 *   chat.whisper      "Whisper a viewer"          POST /helix/whispers from the streamer's account (user:manage:whispers, new in wave A).
 *                                                 For mod notices and handing out a code. Twitch needs a verified phone number on the
 *                                                 sending account and limits how many whispers it takes; a refusal is the step's detail.
 *   stream.tags       "Set the stream tags"       PATCH /helix/channels { tags } (channel:manage:broadcast, already granted); replace the
 *                                                 list, or add / remove some
 *   overlay.stopwatch "Stopwatch on stream"       count up: start, pause, carry on, lap, reset, take it off. Drawn by the countdown code of
 *                                                 the Text and media / alert box overlays (public/js/stream-bot-overlay-fx.js, frame
 *                                                 overlay.countdown with up: true). Kept in the profile settings ('stopwatches') so a restart
 *                                                 carries on; a page that opens or reloads gets it again (framesFor).
 * Variables: {stopwatch.time} (the stopwatch changed last, such as 1:02:05) and {stopwatch.lap} (its last lap time).
 * Tested in tests/wave-a-basics.test.js.
 */
import { POSITIONS, POSITION_LABEL } from '../overlays/config.js';
import { cleanTags } from './channel-tools.js';

const f = (name, kind, label, extra = {}) => ({ name, kind, label, ...extra });
const NAME = /^[a-z0-9][a-z0-9 _.-]{0,29}$/;
export const STOPWATCH_MAX = 10;

export function hms(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const x = s % 60;
    return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(x).padStart(2, '0')}`;
}

async function failOf(err) {
    const { friendlyError } = await import('../control/platform.js');
    return friendlyError(err);
}

/**
 * @param {object} deps { tools (channel-tools.js), hub, store, helix, now }
 * @returns {{ steps: object[], vars: object, framesFor(pid, overlay, opts), restore(), stopwatches: Map }}
 */
export function createBasicsSteps({ tools, hub, store, helix, now = () => Date.now() }) {
    const watches = new Map();     // 'pid:name' -> { name, label, startedAt, elapsedMs, running, laps[], overlay, position, size }
    const lastChanged = new Map(); // pid -> name
    const elapsed = (w) => (w.running ? w.elapsedMs + (now() - w.startedAt) : w.elapsedMs);
    const frameOf = (w, state) => ({ name: `sw-${w.name}`, up: true, label: w.label, state, left: Math.round(elapsed(w) / 1000),
        startedAt: new Date(now() - elapsed(w)).toISOString(), lap: w.laps.length ? hms(w.laps[w.laps.length - 1] / 1000) : '', position: w.position, size: w.size,
        ...(w.overlay ? { overlay: w.overlay } : {}) });
    const send = (pid, runId, params) => hub.dispatch({ profileId: pid, runId: runId ?? null, target: 'overlay', capability: 'show', actionType: 'overlay.countdown', params, queueSeconds: 0 });
    async function persist(pid) {
        const list = [...watches.entries()].filter(([k]) => k.startsWith(`${pid}:`)).map(([, w]) => ({ name: w.name, label: w.label, elapsedMs: elapsed(w), running: w.running, at: now(), laps: w.laps.slice(-10), overlay: w.overlay || '', position: w.position, size: w.size }));
        await store.setSettingsKey(pid, 'stopwatches', list.length ? list : null).catch(() => {});
    }

    const steps = [
        {
            type: 'chat.whisper', label: 'Whisper a viewer', target: 'server', group: 'Chat', platforms: ['twitch'],
            fields: [f('to', 'template', 'To (a Twitch name; empty: the viewer of this event)', { optional: true }), f('message', 'template', 'Message')],
            templates: ['to', 'message'],
            help: 'Sent from your own Twitch account. Twitch needs a verified phone number on it, limits how many whispers it takes, and may drop whispers to people who never talked to you. Needs Re-approve on Connections (Whispers).',
            validate(s, out, err) {
                out.to = String(s.to ?? '').slice(0, 200).trim();
                out.message = String(s.message ?? '').slice(0, 500);
                if (!out.message.trim()) err('enter the message.');
            },
            async execute(step, ctx) {
                const text = (await ctx.render(step.message)).trim().slice(0, 500);
                if (!text) return { status: 'skipped', detail: 'the message came out empty' };
                let toId = null; let toName = '';
                const named = step.to ? (await ctx.render(step.to)).trim().replace(/^@/, '').toLowerCase() : '';
                try {
                    if (named) { const u = await helix.userByLogin(ctx.profile.id, named); toId = u.id; toName = u.name; }
                    else if (ctx.ev?.platform === 'twitch' && ctx.ev.user?.id) { toId = String(ctx.ev.user.id); toName = ctx.ev.user.name || ctx.ev.user.login || toId; }
                } catch (err) { return failOf(err); }
                if (!toId) return { status: 'skipped', detail: 'no Twitch viewer to whisper (name one in "To")' };
                if (ctx.dryRun) return { status: 'dry', detail: `would whisper ${toName}: ${text.slice(0, 80)}` };
                try { await tools.whisper(ctx.profile.id, toId, text); } catch (err) { return failOf(err); }
                return { status: 'ok', detail: `whispered ${toName}` };
            },
        },
        {
            type: 'stream.tags', label: 'Set the stream tags', target: 'server', group: 'Stream', platforms: ['twitch'],
            fields: [f('mode', 'select', 'Do', { options: ['set', 'add', 'remove'], default: 'set', optionLabels: { set: 'Replace the tags', add: 'Add tags', remove: 'Remove tags' } }),
                f('tags', 'template', 'Tags, separated by spaces or commas (letters and numbers, up to 25 each, at most 10)')],
            templates: ['tags'],
            help: 'Twitch tags under the stream title. Replace with nothing to clear them.',
            validate(s, out, err) {
                out.mode = ['set', 'add', 'remove'].includes(s.mode) ? s.mode : 'set';
                out.tags = String(s.tags ?? '').slice(0, 400);
                if (out.mode !== 'set' && !out.tags.trim()) err('enter at least one tag.');
                if (!out.tags.includes('{')) { const v = cleanTags(out.tags); if (!v.ok) err(v.errors[0].replace(/^./, (c) => c.toLowerCase())); }
            },
            async execute(step, ctx) {
                const v = cleanTags(await ctx.render(step.tags));
                if (!v.ok) return { status: 'failed', detail: v.errors[0] };
                try {
                    let next = v.value;
                    if (step.mode !== 'set') {
                        const cur = (await tools.getTags(ctx.profile.id)).tags;
                        const lower = new Set(v.value.map((t) => t.toLowerCase()));
                        next = step.mode === 'add' ? [...cur, ...v.value.filter((t) => !cur.some((c) => c.toLowerCase() === t.toLowerCase()))] : cur.filter((c) => !lower.has(c.toLowerCase()));
                        if (next.length > 10) return { status: 'failed', detail: 'Twitch allows at most 10 tags' };
                    }
                    if (ctx.dryRun) return { status: 'dry', detail: `would set the tags to ${next.join(', ') || '(none)'}` };
                    await tools.setTags(ctx.profile.id, next);
                    return { status: 'ok', detail: `tags: ${next.join(', ') || '(none)'}` };
                } catch (err) { return failOf(err); }
            },
        },
        {
            type: 'overlay.stopwatch', label: 'Stopwatch on stream', target: 'server', group: 'Overlay',
            fields: [f('overlay', 'overlay', 'Overlay', { optional: true, overlayTypes: ['canvas', 'alerts'] }),
                f('mode', 'select', 'Do', { options: ['start', 'pause', 'resume', 'lap', 'reset', 'clear'], default: 'start', rerender: true,
                    optionLabels: { start: 'Start it (from zero)', pause: 'Pause it', resume: 'Carry on', lap: 'Mark a lap', reset: 'Back to zero (keeps running if it was)', clear: 'Take it off the screen' } }),
                f('name', 'text', 'Name (to change it later), such as run', { default: 'stopwatch' }),
                f('label', 'template', 'Line above the time', { optional: true, showWhen: { mode: ['start'] } }),
                f('position', 'select', 'Where on screen', { options: [...POSITIONS], optionLabels: { ...POSITION_LABEL }, default: 'top' }),
                f('size', 'select', 'Size', { options: ['small', 'medium', 'large'], default: 'medium', showWhen: { mode: ['start'] } })],
            templates: ['label'],
            help: 'Counts up, for speedruns, "how long until we beat this boss" or a stream-length clock. It keeps going through a CertiFried restart. {stopwatch.time} is its time and {stopwatch.lap} the last lap.',
            validate(s, out, err) {
                out.overlay = s.overlay === '' || s.overlay == null ? '' : (/^\d{1,15}$/.test(String(s.overlay)) ? Number(s.overlay) : null);
                if (out.overlay === null) { err('pick an overlay from the list.'); out.overlay = ''; }
                out.mode = ['start', 'pause', 'resume', 'lap', 'reset', 'clear'].includes(s.mode) ? s.mode : 'start';
                out.name = String(s.name ?? 'stopwatch').trim().toLowerCase().slice(0, 30) || 'stopwatch';
                if (!NAME.test(out.name)) err('the name may use letters, numbers, spaces, _ . or -, up to 30.');
                out.label = String(s.label ?? '').slice(0, 200);
                out.position = POSITIONS.includes(s.position) ? s.position : 'top';
                out.size = ['small', 'medium', 'large'].includes(s.size) ? s.size : 'medium';
            },
            async execute(step, ctx) {
                const pid = ctx.profile.id;
                const key = `${pid}:${step.name}`;
                let w = watches.get(key);
                if (step.mode === 'start') {
                    if (!w && [...watches.keys()].filter((k) => k.startsWith(`${pid}:`)).length >= STOPWATCH_MAX) return { status: 'failed', detail: `at most ${STOPWATCH_MAX} stopwatches at once` };
                    if (ctx.dryRun) return { status: 'dry', detail: `would start ${step.name}` };
                    w = { name: step.name, label: (await ctx.render(step.label)).slice(0, 120), startedAt: now(), elapsedMs: 0, running: true, laps: [], overlay: step.overlay || '', position: step.position, size: step.size };
                    watches.set(key, w);
                } else {
                    if (!w) return { status: 'skipped', detail: `no stopwatch called ${step.name} is on` };
                    if (ctx.dryRun) return { status: 'dry', detail: `would ${step.mode} ${step.name}` };
                    if (step.mode === 'pause' && w.running) { w.elapsedMs = elapsed(w); w.running = false; }
                    else if (step.mode === 'resume' && !w.running) { w.startedAt = now(); w.running = true; }
                    else if (step.mode === 'lap') { w.laps.push(elapsed(w)); w.laps = w.laps.slice(-10); }
                    else if (step.mode === 'reset') { w.elapsedMs = 0; w.startedAt = now(); w.laps = []; }
                    else if (step.mode === 'clear') {
                        watches.delete(key);
                        await persist(pid);
                        const r = await send(pid, ctx.runId, { ...frameOf(w, 'cleared'), position: step.position || w.position });
                        return r?.status === 'sent' ? { status: 'ok', detail: `${step.name} taken off the screen`, dispatchId: r.id } : { status: 'skipped', detail: `${step.name} removed, but no overlay is open in OBS` };
                    }
                    if (step.position) w.position = step.position;
                }
                lastChanged.set(pid, step.name);
                await persist(pid);
                const r = await send(pid, ctx.runId, frameOf(w, w.running ? 'running' : 'paused'));
                const what = `${step.name}: ${hms(elapsed(w) / 1000)}${w.running ? '' : ' (paused)'}`;
                return r?.status === 'sent' ? { status: 'ok', detail: what, dispatchId: r.id } : { status: 'skipped', detail: `${what}, but no Text and media or alert box overlay is open in OBS`, dispatchId: r?.id || null };
            },
        },
    ];

    const vars = {
        names: ['stopwatch.time', 'stopwatch.lap'],
        vars: [{ token: '{stopwatch.time}', description: 'Time on the stopwatch changed last, such as 1:02:05' }, { token: '{stopwatch.lap}', description: 'That stopwatch\'s last lap time' }],
        values({ profileId, template }) {
            if (!/\{stopwatch\./i.test(String(template || ''))) return {};
            const w = watches.get(`${profileId}:${lastChanged.get(Number(profileId)) || ''}`);
            if (!w) return { 'stopwatch.time': '', 'stopwatch.lap': '' };
            return { 'stopwatch.time': hms(elapsed(w) / 1000), 'stopwatch.lap': w.laps.length ? hms(w.laps[w.laps.length - 1] / 1000) : '' };
        },
    };

    function framesFor(pid, overlay, { onlyChosen = false } = {}) {
        const out = [];
        for (const [k, w] of watches) {
            if (!k.startsWith(`${pid}:`)) continue;
            const mine = w.overlay ? Number(w.overlay) === Number(overlay?.id) : !onlyChosen;
            if (!mine) continue;
            const params = frameOf(w, w.running ? 'running' : 'paused');
            delete params.overlay;
            out.push({ id: null, action: 'overlay.countdown', params });
        }
        return out;
    }

    /** After a restart: stopwatches saved in the profile settings carry on (a running one counts the time CertiFried was down). */
    async function restore(db, prefix = 'stream_bot_') {
        if (!db) return 0;
        let n = 0;
        try {
            const [rows] = await db.query(`SELECT id, JSON_EXTRACT(settings, '$.stopwatches') AS sw FROM \`${prefix}profiles\` WHERE enabled = 1 AND JSON_EXTRACT(settings, '$.stopwatches') IS NOT NULL LIMIT 2000`);
            for (const r of rows) {
                let list = r.sw;
                try { list = typeof list === 'string' ? JSON.parse(list) : list; } catch { list = null; }
                for (const x of Array.isArray(list) ? list.slice(0, STOPWATCH_MAX) : []) {
                    if (!x || !NAME.test(String(x.name || ''))) continue;
                    const base = Math.max(0, Number(x.elapsedMs) || 0) + (x.running ? Math.max(0, now() - (Number(x.at) || now())) : 0);
                    watches.set(`${r.id}:${x.name}`, { name: x.name, label: String(x.label || '').slice(0, 120), startedAt: now(), elapsedMs: x.running ? 0 : base, running: !!x.running,
                        laps: (Array.isArray(x.laps) ? x.laps : []).map(Number).filter(Number.isFinite).slice(-10), overlay: x.overlay || '', position: POSITIONS.includes(x.position) ? x.position : 'top', size: x.size || 'medium' });
                    if (x.running) watches.get(`${r.id}:${x.name}`).startedAt = now() - base;
                    n++;
                }
            }
        } catch { /* before the profiles table has settings: nothing to restore */ }
        return n;
    }

    return { steps, vars, framesFor, restore, stopwatches: watches };
}

export default { createBasicsSteps, hms, STOPWATCH_MAX };
