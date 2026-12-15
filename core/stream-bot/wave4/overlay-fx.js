/*
 * Stream bot wave 4: overlay effects on the "Text and media" overlay (or the alert box when there is none), drawn by
 * dashboard/public/js/stream-bot-overlay-fx.js. Parity W24, C6, W25, W20, W26 (Firebot Celebration and shoutout, Streamlabs
 * chat highlight and spin wheel, Firebot countdown widget).
 *
 *   overlay.highlight  "Show a chat message on stream"   client action: a card with the name and the message
 *   overlay.confetti   "Celebrate on stream (confetti)"  client action
 *   overlay.shoutout   "Show a shoutout card"            server: looks up the channel (Twitch: GET /helix/users and
 *                                                        /helix/channels, no scope; the picture through this server's image
 *                                                        route), then sends the card
 *   overlay.countdown  "Countdown on stream"             server: start, add or take time, pause, resume, clear, by name; the
 *                                                        server keeps the end time and raises "Countdown on stream reached
 *                                                        zero". Wave 4b: kept in stream_bot_countdowns (migration 486) through
 *                                                        `persist`, so a restart resumes it (restore()) and a page that opens or
 *                                                        reloads gets it again (framesFor()); optional subathon rules add time for
 *                                                        each sub, 100 Bits, 1.00 tipped and 100 Kicks (onEvent(); Twitch, Kick and
 *                                                        the tip services only, never YouTube)
 *   overlay.wheel      "Spin a wheel on stream"          server: picks the segment (weights allowed) at once, so {args.result}
 *                                                        and {args.index} work in the next steps; the page spins to it and
 *                                                        "Wheel on stream stopped" runs when it stops
 *
 *   createFx({ hub, helix, raise, persist?, rng?, now?, setTimer? })
 *     → { actions(), vars, countdowns(pid), framesFor(pid, overlay), onEvent(pid, ev), restore(), stop() }
 *   persist = { save(pid, record), remove(pid, name), load() → [{ profileId, record }] }   (wave4b/countdowns.js)
 * Tested in tests/stream-bot-wave4.test.js.
 */
import { POSITIONS, POSITION_LABEL } from '../overlays/config.js';
import { botEvent } from './events.js';

export const FX_LIMITS = Object.freeze({ segments: 24, countdowns: 10, countdownMax: 24 * 3600, confetti: [20, 400], durationMs: [1000, 60000], spinSec: [2, 15],
    ruleSeconds: [0, 3600], endedGraceMs: 10 * 60_000 });
/** Subathon rules: seconds added per sub (or each gifted sub), per 100 Bits, per 1.00 tipped, per 100 Kicks. */
export const RULE_KEYS = Object.freeze(['perSub', 'perBits', 'perTip', 'perKicks']);
const RULE_PLATFORMS = new Set(['twitch', 'kick', 'streamelements', 'streamlabs', 'kofi', 'bmac', 'throne', 'fourthwall', 'tipeee', 'patreon', 'shopify', 'donordrive']);

/** How many seconds an event adds to a countdown under its rules (0: none). YouTube and test events never add. */
export function ruleSeconds(rules, ev) {
    if (!rules || !ev || ev.test || !RULE_PLATFORMS.has(ev.platform)) return 0;
    const n = (v) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : 0; };
    const m = ev.metadata || {};
    const amt = n(ev.amount);
    switch (ev.type) {
        case 'sub': return m.isGift ? 0 : n(rules.perSub);   // gifted ones count from the gift event
        case 'resub': return n(rules.perSub);
        case 'gift_sub': return n(rules.perSub) * Math.max(1, Math.round(n(m.count) || amt || 1));
        case 'cheer': return Math.round((amt / 100) * n(rules.perBits));
        case 'bits.used': return m.kind === 'cheer' ? 0 : Math.round((amt / 100) * n(rules.perBits));
        case 'kicks.gifted': return Math.round((amt / 100) * n(rules.perKicks));
        case 'tip': return ev.platform === 'twitch' || ev.platform === 'kick' ? 0 : Math.round(amt * n(rules.perTip));
        default: return 0;
    }
}
const f = (name, kind, label, extra = {}) => ({ name, kind, label, ...extra });
const posField = (d = 'center') => f('position', 'select', 'Where on screen', { options: [...POSITIONS], optionLabels: { ...POSITION_LABEL }, default: d });
const overlayField = () => f('overlay', 'overlay', 'Overlay', { optional: true, overlayTypes: ['canvas', 'alerts'] });
const overlayId = (v) => (v === '' || v == null ? '' : (/^\d{1,15}$/.test(String(v)) ? Number(v) : null));
const intIn = (v, lo, hi, d) => { const n = Math.round(Number(v)); return v === '' || v == null || !Number.isFinite(n) ? d : Math.min(hi, Math.max(lo, n)); };
const NAME = /^[a-z0-9][a-z0-9 _.-]{0,29}$/;
const cleanName = (v, d) => { const n = String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 30); return n || d; };
const HEX = /^#[0-9a-f]{6}$/i;
const AVATAR = /^https:\/\/static-cdn\.jtvnw\.net\/jtv_user_pictures\/([A-Za-z0-9_.-]{1,160}\.(?:png|jpe?g|gif|webp))$/;
const LOGIN = /^[a-z0-9_]{1,25}$/;

/** "Prize | 3" lines → [{ label, weight }]. */
export function parseSegments(text) {
    const out = [];
    for (const raw of String(text ?? '').split(/\r?\n|;/)) {
        const line = raw.trim();
        if (!line) continue;
        const m = line.match(/^(.*?)\s*\|\s*(\d+(?:\.\d+)?)\s*$/);
        const label = (m ? m[1] : line).trim().slice(0, 60);
        const weight = m ? Math.max(0, Math.min(1000, Number(m[2]))) : 1;
        if (label) out.push({ label, weight });
    }
    return out.slice(0, FX_LIMITS.segments);
}

export function pickWeighted(segments, rng = Math.random) {
    const total = segments.reduce((n, s) => n + s.weight, 0);
    if (!(total > 0)) return 0;
    let r = rng() * total;
    for (let i = 0; i < segments.length; i++) { r -= segments[i].weight; if (r < 0) return i; }
    return segments.length - 1;
}

/** "#ff0000, #00ff00" → up to 6 colours. */
export function parseColors(text) {
    return String(text ?? '').split(/[\s,]+/).filter((c) => HEX.test(c)).slice(0, 6).map((c) => c.toLowerCase());
}

/** The avatar path for the overlay's image route, or null for a default or unknown picture. */
export function avatarPath(url) {
    const m = String(url || '').match(AVATAR);
    return m ? `img/tw-pic/${m[1]}` : null;
}

export function createFx({ hub, helix, raise, persist = null, logger = null, rng = Math.random, now = () => Date.now(), setTimer = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; }, clearTimer = (t) => clearTimeout(t) } = {}) {
    const countdowns = new Map();   // 'pid:name' -> { name, label, endText, endsAt, left, paused, overlay, position, size, rules, added, timer }
    const wheelTimers = new Set();
    const lastLeft = new Map();     // pid -> name of the countdown last changed

    const send = (pid, runId, actionType, params) => hub.dispatch({ profileId: pid, runId: runId ?? null, target: 'overlay', capability: 'show', actionType, params, queueSeconds: 0 });
    const sentDetail = (r, what) => (r?.status === 'sent' ? { status: 'ok', detail: what, dispatchId: r.id } : { status: 'skipped', detail: `${what}, but no Text and media or alert box overlay is open in OBS`, dispatchId: r?.id || null });

    const log = (msg, meta) => { try { logger?.warn?.(`[StreamBotWave4] ${msg}`, meta); } catch { /* ignore */ } };
    /** What is stored (no timer): enough to resume after a restart. */
    const recordOf = (c) => ({ name: c.name, label: c.label, endText: c.endText, endsAt: c.endsAt, left: c.left, paused: c.paused, overlay: c.overlay || '',
        position: c.position, size: c.size, rules: c.rules || null, added: c.added || 0 });
    function save(pid, c) { if (persist) Promise.resolve().then(() => persist.save(pid, recordOf(c))).catch((err) => log('countdown save failed', { error: err?.message })); }
    function drop(pid, name) { if (persist) Promise.resolve().then(() => persist.remove(pid, name)).catch((err) => log('countdown remove failed', { error: err?.message })); }

    function leftOf(c) { return c.paused ? c.left : Math.max(0, Math.round((c.endsAt - now()) / 1000)); }
    function frameOf(c, state) {
        return { name: c.name, label: c.label, endText: c.endText, state, left: leftOf(c), endsAt: c.paused ? null : new Date(c.endsAt).toISOString(), position: c.position, size: c.size, ...(c.overlay ? { overlay: c.overlay } : {}) };
    }
    function arm(pid, c) {
        if (c.timer) clearTimer(c.timer);
        c.timer = null;
        if (c.paused) return;
        const ms = Math.max(0, c.endsAt - now());
        c.timer = setTimer(() => {
            c.timer = null;
            countdowns.delete(`${pid}:${c.name}`);
            drop(pid, c.name);
            raise(pid, botEvent('countdown.ended', { message: c.label || c.name, metadata: { name: c.name }, now: now() }));
        }, ms);
    }

    function actions() {
        return [
            {
                type: 'overlay.highlight', label: 'Show a chat message on stream', target: 'overlay', capability: 'show', group: 'Overlay',
                fields: [overlayField(), f('name', 'template', 'Name', { default: '{user.name}' }), f('text', 'template', 'Message', { default: '{message}' }), posField('bottom-left'),
                    f('durationMs', 'number', 'Show for (ms)', { min: 1000, max: 60000, default: 8000 })],
                templates: ['name', 'text'],
                help: 'Puts a chat line on screen as a card: use it on a chat command such as !highlight, or on Channel points.',
                validate(s, out, err) {
                    out.overlay = overlayId(s.overlay);
                    if (out.overlay === null) { err('pick an overlay from the list.'); out.overlay = ''; }
                    out.name = String(s.name ?? '{user.name}').slice(0, 200);
                    out.text = String(s.text ?? '{message}').slice(0, 1000).trim();
                    if (!out.text) err('enter the message, such as {message}.');
                    out.position = POSITIONS.includes(s.position) ? s.position : 'bottom-left';
                    out.durationMs = intIn(s.durationMs, 1000, 60000, 8000);
                },
                execute: async () => ({ status: 'failed', detail: 'overlay actions are sent to an overlay' }),
            },
            {
                type: 'overlay.confetti', label: 'Celebrate on stream (confetti)', target: 'overlay', capability: 'show', group: 'Overlay',
                fields: [overlayField(), f('style', 'select', 'Style', { options: ['burst', 'rain'], optionLabels: { burst: 'A burst from the middle', rain: 'Falling from the top' }, default: 'burst' }),
                    f('count', 'number', 'Pieces', { min: 20, max: 400, default: 160 }),
                    f('durationMs', 'number', 'For (ms)', { min: 1000, max: 20000, default: 4000 }),
                    f('colors', 'text', 'Colours (empty: a mix), such as #b4e04f, #ffffff', { optional: true })],
                validate(s, out, err) {
                    out.overlay = overlayId(s.overlay);
                    if (out.overlay === null) { err('pick an overlay from the list.'); out.overlay = ''; }
                    out.style = s.style === 'rain' ? 'rain' : 'burst';
                    out.count = intIn(s.count, 20, 400, 160);
                    out.durationMs = intIn(s.durationMs, 1000, 20000, 4000);
                    out.colors = parseColors(s.colors).join(', ');
                },
                execute: async () => ({ status: 'failed', detail: 'overlay actions are sent to an overlay' }),
            },
            {
                type: 'overlay.shoutout', label: 'Show a shoutout card', target: 'server', group: 'Overlay',
                fields: [overlayField(), f('channel', 'template', 'Channel name, such as {arg1} or {user.tag}', { default: '{user.tag}' }),
                    f('line', 'template', 'Line under the name (empty: their last category)', { optional: true }), posField('center'),
                    f('durationMs', 'number', 'Show for (ms)', { min: 3000, max: 60000, default: 10000 })],
                templates: ['channel', 'line'],
                help: 'Twitch: their picture, name and what they last streamed. Pair it with a Shoutout step on !so or on Raid. {args.game} is their last category.',
                outputs: ['args.game'],
                validate(s, out, err) {
                    out.overlay = overlayId(s.overlay);
                    if (out.overlay === null) { err('pick an overlay from the list.'); out.overlay = ''; }
                    out.channel = String(s.channel ?? '{user.tag}').slice(0, 200).trim();
                    if (!out.channel) err('enter the channel name or a variable such as {arg1}.');
                    out.line = String(s.line ?? '').slice(0, 300);
                    out.position = POSITIONS.includes(s.position) ? s.position : 'center';
                    out.durationMs = intIn(s.durationMs, 3000, 60000, 10000);
                },
                async execute(step, ctx) {
                    const login = String(await ctx.render(step.channel)).trim().replace(/^@/, '').toLowerCase().slice(0, 40);
                    if (!login) return { status: 'skipped', detail: 'no channel name' };
                    const platform = ctx.ev?.platform === 'kick' ? 'kick' : 'twitch';
                    let card = { platform, name: login, login, avatar: null, game: '', title: '' };
                    if (platform === 'twitch') {
                        if (!LOGIN.test(login)) return { status: 'failed', detail: `"${login.slice(0, 40)}" is not a Twitch user name` };
                        try {
                            const { data } = await helix.call(ctx.profile.id, 'GET', '/users', { query: { login } });
                            const u = data?.data?.[0];
                            if (!u) return { status: 'skipped', detail: `there is no Twitch user called ${login}` };
                            card = { ...card, name: String(u.display_name || u.login).slice(0, 40), login: u.login, avatar: avatarPath(u.profile_image_url) };
                            const ch = await helix.call(ctx.profile.id, 'GET', '/channels', { query: { broadcaster_id: String(u.id) } });
                            const c = ch.data?.data?.[0];
                            card.game = String(c?.game_name || '').slice(0, 80);
                            card.title = String(c?.title || '').slice(0, 140);
                        } catch (err) { return { status: 'failed', detail: String(err?.message || 'Twitch lookup failed').slice(0, 200) }; }
                    } else {
                        card.name = String(ctx.ev?.user?.login === login ? ctx.ev.user.name : login).slice(0, 40);
                    }
                    ctx.vars['args.game'] = card.game;
                    const line = step.line ? (await ctx.render(step.line)).slice(0, 300) : (card.game ? `Last seen playing ${card.game}` : '');
                    const params = { ...card, line, url: platform === 'kick' ? `kick.com/${card.login}` : `twitch.tv/${card.login}`, position: step.position, durationMs: step.durationMs, ...(step.overlay ? { overlay: step.overlay } : {}) };
                    if (ctx.dryRun) return { status: 'dry', detail: `would show a card for ${card.name}${card.game ? ` (${card.game})` : ''}` };
                    return sentDetail(await send(ctx.profile.id, ctx.runId, 'overlay.shoutout', params), `shoutout card for ${card.name}`);
                },
            },
            {
                type: 'overlay.countdown', label: 'Countdown on stream', target: 'server', group: 'Overlay',
                fields: [overlayField(),
                    f('mode', 'select', 'Do', { options: ['start', 'add', 'pause', 'resume', 'clear'], default: 'start', rerender: true,
                        optionLabels: { start: 'Start it (or start again)', add: 'Add or take away time', pause: 'Pause it', resume: 'Carry on', clear: 'Take it off the screen' } }),
                    f('name', 'text', 'Name (to change it later), such as break', { default: 'countdown' }),
                    f('seconds', 'template', 'Seconds (for Add, negative takes time away), such as 300 or {amount}', { showWhen: { mode: ['start', 'add'] } }),
                    f('label', 'template', 'Line above the time', { optional: true, showWhen: { mode: ['start'] } }),
                    f('endText', 'template', 'Text at zero (empty: it disappears)', { optional: true, showWhen: { mode: ['start'] } }),
                    posField('top'), f('size', 'select', 'Size', { options: ['small', 'medium', 'large'], default: 'medium', showWhen: { mode: ['start'] } }),
                    f('perSub', 'number', 'Subathon: seconds added for each sub or gifted sub (0: none)', { min: 0, max: 3600, default: 0, optional: true, showWhen: { mode: ['start'] } }),
                    f('perBits', 'number', 'Subathon: seconds for every 100 Bits', { min: 0, max: 3600, default: 0, optional: true, showWhen: { mode: ['start'] } }),
                    f('perTip', 'number', 'Subathon: seconds for every 1.00 tipped (tip services)', { min: 0, max: 3600, default: 0, optional: true, showWhen: { mode: ['start'] } }),
                    f('perKicks', 'number', 'Subathon: seconds for every 100 Kicks', { min: 0, max: 3600, default: 0, optional: true, showWhen: { mode: ['start'] } })],
                templates: ['seconds', 'label', 'endText'],
                help: 'A subathon timer: Start it at 3600 and set the seconds each sub, 100 Bits, 1.00 tipped or 100 Kicks adds (Twitch, Kick and tip services; YouTube does not add time), or Add time from your own automations. It keeps running through a CertiFried restart and comes back when the overlay reloads. "Countdown on stream reached zero" runs at the end. {countdown.left} is the time left.',
                validate(s, out, err) {
                    out.overlay = overlayId(s.overlay);
                    if (out.overlay === null) { err('pick an overlay from the list.'); out.overlay = ''; }
                    out.mode = ['start', 'add', 'pause', 'resume', 'clear'].includes(s.mode) ? s.mode : 'start';
                    out.name = cleanName(s.name, 'countdown');
                    if (!NAME.test(out.name)) err('the name may use letters, numbers, spaces, _ . or -, up to 30.');
                    out.seconds = String(s.seconds ?? '').slice(0, 200).trim();
                    if (['start', 'add'].includes(out.mode) && !out.seconds) err('enter the seconds.');
                    out.label = String(s.label ?? '').slice(0, 200);
                    out.endText = String(s.endText ?? '').slice(0, 200);
                    out.position = POSITIONS.includes(s.position) ? s.position : 'top';
                    out.size = ['small', 'medium', 'large'].includes(s.size) ? s.size : 'medium';
                    for (const k of RULE_KEYS) out[k] = intIn(s[k], ...FX_LIMITS.ruleSeconds, 0);
                },
                async execute(step, ctx) {
                    const pid = ctx.profile.id;
                    const key = `${pid}:${step.name}`;
                    let c = countdowns.get(key);
                    let secs = 0;
                    if (['start', 'add'].includes(step.mode)) {
                        secs = Math.round(Number(String(await ctx.render(step.seconds)).replace(/[, ]/g, '')));
                        if (!Number.isFinite(secs)) return { status: 'failed', detail: 'the seconds are not a number' };
                    }
                    if (step.mode === 'start') {
                        if (secs <= 0 || secs > FX_LIMITS.countdownMax) return { status: 'failed', detail: `start it at 1 to ${FX_LIMITS.countdownMax} seconds` };
                        if (!c && [...countdowns.keys()].filter((k) => k.startsWith(`${pid}:`)).length >= FX_LIMITS.countdowns) return { status: 'failed', detail: `at most ${FX_LIMITS.countdowns} countdowns at once` };
                        if (ctx.dryRun) return { status: 'dry', detail: `would start ${step.name} at ${secs} s` };
                        if (c?.timer) clearTimer(c.timer);
                        const rules = Object.fromEntries(RULE_KEYS.map((k) => [k, intIn(step[k], ...FX_LIMITS.ruleSeconds, 0)]));
                        c = { name: step.name, label: (await ctx.render(step.label)).slice(0, 120), endText: (await ctx.render(step.endText)).slice(0, 120), endsAt: now() + secs * 1000,
                            left: secs, paused: false, overlay: step.overlay || '', position: step.position, size: step.size, rules: RULE_KEYS.some((k) => rules[k]) ? rules : null, added: 0, timer: null };
                        countdowns.set(key, c);
                    } else {
                        // A countdown with text at zero stays on the page after the server has forgotten it (at zero, or after a
                        // restart or deploy), so "Take it off the screen" always tells every overlay to remove that name.
                        if (!c && step.mode === 'clear') {
                            if (ctx.dryRun) return { status: 'dry', detail: `would take ${step.name} off the screen` };
                            const r = await send(pid, ctx.runId, 'overlay.countdown', { name: step.name, state: 'cleared' });
                            return sentDetail(r, `${step.name} was not running; any of it still on screen was taken off`);
                        }
                        if (!c) return { status: 'skipped', detail: `no countdown called ${step.name} is running` };
                        if (ctx.dryRun) return { status: 'dry', detail: `would ${step.mode} ${step.name}` };
                        if (step.mode === 'add') {
                            const left = Math.max(0, Math.min(FX_LIMITS.countdownMax, leftOf(c) + secs));
                            if (c.paused) c.left = left; else c.endsAt = now() + left * 1000;
                        } else if (step.mode === 'pause' && !c.paused) { c.left = leftOf(c); c.paused = true; }
                        else if (step.mode === 'resume' && c.paused) { c.paused = false; c.endsAt = now() + c.left * 1000; }
                        else if (step.mode === 'clear') {
                            if (c.timer) clearTimer(c.timer);
                            countdowns.delete(key);
                            drop(pid, c.name);
                            const r = await send(pid, ctx.runId, 'overlay.countdown', { ...frameOf(c, 'cleared'), position: step.position || c.position });
                            return sentDetail(r, `${step.name} taken off the screen`);
                        }
                    }
                    arm(pid, c);
                    lastLeft.set(pid, step.name);
                    save(pid, c);
                    const r = await send(pid, ctx.runId, 'overlay.countdown', frameOf(c, c.paused ? 'paused' : 'running'));
                    return sentDetail(r, `${step.name}: ${leftOf(c)} s left${c.paused ? ' (paused)' : ''}`);
                },
            },
            {
                type: 'overlay.wheel', label: 'Spin a wheel on stream', target: 'server', group: 'Overlay',
                fields: [overlayField(), f('name', 'text', 'Name, such as challenge', { default: 'wheel' }),
                    f('segments', 'template', 'Segments, one per line; add | and a number to make one more likely, such as Play a horror game | 2'),
                    f('title', 'template', 'Title above the wheel', { optional: true }),
                    f('spinSec', 'number', 'Spin for (seconds)', { min: 2, max: 15, default: 6 }), posField('center')],
                templates: ['segments', 'title'], outputs: ['args.result', 'args.index'],
                help: `Up to ${FX_LIMITS.segments} segments. {args.result} is where it lands, ready for the next steps; "Wheel on stream stopped" runs when it stops.`,
                validate(s, out, err) {
                    out.overlay = overlayId(s.overlay);
                    if (out.overlay === null) { err('pick an overlay from the list.'); out.overlay = ''; }
                    out.name = cleanName(s.name, 'wheel');
                    if (!NAME.test(out.name)) err('the name may use letters, numbers, spaces, _ . or -, up to 30.');
                    out.segments = String(s.segments ?? '').slice(0, 3000);
                    if (!out.segments.includes('{') && parseSegments(out.segments).length < 2) err('enter at least two segments.');
                    out.title = String(s.title ?? '').slice(0, 200);
                    out.spinSec = intIn(s.spinSec, 2, 15, 6);
                    out.position = POSITIONS.includes(s.position) ? s.position : 'center';
                },
                async execute(step, ctx) {
                    const segments = parseSegments(await ctx.render(step.segments));
                    if (segments.length < 2) return { status: 'failed', detail: 'the wheel needs at least two segments' };
                    if (!segments.some((x) => x.weight > 0)) return { status: 'failed', detail: 'every segment has weight 0' };
                    const index = pickWeighted(segments, rng);
                    const result = segments[index].label;
                    ctx.vars['args.result'] = result;
                    ctx.vars['args.index'] = String(index + 1);
                    if (ctx.dryRun) return { status: 'dry', detail: `would spin and land on ${result}` };
                    const spinMs = step.spinSec * 1000;
                    const r = await send(ctx.profile.id, ctx.runId, 'overlay.wheel', { name: step.name, title: (await ctx.render(step.title)).slice(0, 120), segments: segments.map((x) => x.label), index, spinMs, position: step.position, ...(step.overlay ? { overlay: step.overlay } : {}) });
                    if (!ctx.test) {
                        const pid = ctx.profile.id;
                        const user = ctx.ev?.user || null;
                        const t = setTimer(() => {
                            wheelTimers.delete(t);
                            raise(pid, botEvent('wheel.landed', { user, platform: 'bot', message: result, metadata: { name: step.name, index: index + 1, result }, now: now() }));
                        }, spinMs + 500);
                        wheelTimers.add(t);
                    }
                    return { ...sentDetail(r, `spun ${step.name}: ${result}`), status: r?.status === 'sent' ? 'ok' : 'partial' };
                },
            },
        ];
    }

    const vars = {
        names: ['countdown.left'],
        vars: [{ token: '{countdown.left}', description: 'Time left on the countdown changed last, such as 12:05' }],
        values({ profileId, template }) {
            if (!/\{countdown\.left\}/i.test(String(template || ''))) return {};
            const c = countdowns.get(`${profileId}:${lastLeft.get(Number(profileId)) || ''}`);
            if (!c) return { 'countdown.left': '' };
            const s = leftOf(c);
            const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const x = s % 60;
            return { 'countdown.left': `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(x).padStart(2, '0')}` };
        },
    };

    /** Subathon rules: a sub, Bits, a tip or Kicks add time to every running countdown of the profile that has rules. */
    async function onEvent(pid, ev) {
        if (!ev || ev.test) return 0;
        let n = 0;
        for (const [k, c] of countdowns) {
            if (!k.startsWith(`${pid}:`) || !c.rules) continue;
            const secs = ruleSeconds(c.rules, ev);
            if (!secs) continue;
            const left = Math.max(0, Math.min(FX_LIMITS.countdownMax, leftOf(c) + secs));
            if (c.paused) c.left = left; else c.endsAt = now() + left * 1000;
            c.added = (c.added || 0) + secs;
            arm(pid, c);
            lastLeft.set(Number(pid), c.name);
            save(pid, c);
            n++;
            try { await send(pid, null, 'overlay.countdown', { ...frameOf(c, c.paused ? 'paused' : 'running'), addedSec: secs }); } catch { /* the page catches up on reconnect */ }
        }
        return n;
    }

    /** The frames a page that just opened (or reloaded) needs: the countdowns meant for it (its own, or any without a chosen overlay). */
    function framesFor(pid, overlay, { onlyChosen = false } = {}) {
        const out = [];
        for (const [k, c] of countdowns) {
            if (!k.startsWith(`${pid}:`)) continue;
            const mine = c.overlay ? Number(c.overlay) === Number(overlay?.id) : !onlyChosen;
            if (!mine) continue;
            const params = frameOf(c, c.paused ? 'paused' : 'running');
            delete params.overlay;
            out.push({ id: null, action: 'overlay.countdown', params });
        }
        return out;
    }

    /** After a restart: running countdowns come back with their end time; one that ran out while the server was down raises its event once. */
    async function restore() {
        if (!persist) return 0;
        let rows = [];
        try { rows = await persist.load(); } catch (err) { log('countdown restore failed', { error: err?.message }); return 0; }
        let n = 0;
        for (const { profileId, record: r } of rows) {
            const pid = Number(profileId);
            if (!r?.name || !NAME.test(String(r.name))) continue;
            const c = { name: String(r.name), label: String(r.label || '').slice(0, 120), endText: String(r.endText || '').slice(0, 120), endsAt: Number(r.endsAt) || 0,
                left: Math.max(0, Math.min(FX_LIMITS.countdownMax, Math.round(Number(r.left) || 0))), paused: !!r.paused, overlay: r.overlay ? String(r.overlay) : '',
                position: POSITIONS.includes(r.position) ? r.position : 'top', size: ['small', 'medium', 'large'].includes(r.size) ? r.size : 'medium',
                rules: r.rules && typeof r.rules === 'object' ? Object.fromEntries(RULE_KEYS.map((k) => [k, intIn(r.rules[k], ...FX_LIMITS.ruleSeconds, 0)])) : null,
                added: Math.max(0, Math.round(Number(r.added) || 0)), timer: null };
            if (!c.paused && c.endsAt <= now()) {
                drop(pid, c.name);
                if (now() - c.endsAt <= FX_LIMITS.endedGraceMs) raise(pid, botEvent('countdown.ended', { message: c.label || c.name, metadata: { name: c.name, whileRestarting: true }, now: now() }));
                continue;
            }
            countdowns.set(`${pid}:${c.name}`, c);
            if (!lastLeft.has(pid)) lastLeft.set(pid, c.name);
            arm(pid, c);
            n++;
        }
        return n;
    }

    return {
        actions, vars, onEvent, framesFor, restore,
        countdowns: (pid) => [...countdowns.entries()].filter(([k]) => k.startsWith(`${pid}:`)).map(([, c]) => frameOf(c, c.paused ? 'paused' : 'running')),
        stop() { for (const c of countdowns.values()) if (c.timer) clearTimer(c.timer); for (const t of wheelTimers) clearTimer(t); countdowns.clear(); wheelTimers.clear(); },
    };
}

export default { createFx, parseSegments, pickWeighted, parseColors, avatarPath, ruleSeconds, FX_LIMITS, RULE_KEYS };
