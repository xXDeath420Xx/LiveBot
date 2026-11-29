/*
 * Wave D: the new automation steps and triggers. Registered by media/index.js through actions.js registerActionType() and
 * events.js registerEventType(). All are carried out on the server; overlays are reached through their open pages.
 *
 *   media.clip           "Play a clip on the clip player": a channel's clip (top, newest, random top 10) or a clip by link or id;
 *                        a shoutout clip goes to players with shoutouts on, a link to players with replays on
 *   media.emote_burst    "Emote explosion on stream": the emotes chat used lately (or named ones) burst on the Emote rain overlay
 *   media.gif            "Show a GIF on stream": a GIPHY search (rated G) on the GIFs overlay
 *   media.words          "Word vote: start, stop or clear" (the Top words overlay)
 *   overlay.widget_call  "Run a function in a custom widget": CertiFried.handle(name, fn) in the widget's own code is called with a
 *                        value (#59, the widget API; see /studio/web/widget-api)
 * Triggers:
 *   clip.auto            "CertiFried made a clip because chat flooded" (metadata clipId, url, count, people)
 *   words.end            "A word vote ended" (message: the top word; metadata words [{ word, count }], voters)
 *   goal.tier            "A goal reached a tier" (message: the tier's label; metadata goalId, goal, at, current, target)
 */
const f = (name, kind, label, extra = {}) => ({ name, kind, label, ...extra });
const txt = (v, max) => String(v ?? '').slice(0, max);
const overlayId = (v) => (v === '' || v == null ? '' : (/^\d{1,15}$/.test(String(v)) ? Number(v) : null));
export const FUNCTION_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;

/** deps: { media(): the Wave D service } */
export function mediaSteps(deps) {
    const svc = () => deps.media();
    return [
        { type: 'media.clip', label: 'Play a clip on the clip player', target: 'server', group: 'Overlay', platforms: ['twitch', 'kick', 'youtube', 'bot'],
            fields: [
                f('overlay', 'overlay', 'Clip player (empty: every open one)', { optional: true, overlayTypes: ['clips'] }),
                f('source', 'select', 'Play', { options: ['channel', 'link'], default: 'channel', rerender: true, optionLabels: { channel: 'A clip of a Twitch channel', link: 'A clip by its link or id' } }),
                f('channel', 'template', 'Twitch channel (such as {user.login} or {args.1})', { default: '{user.login}', showWhen: { source: ['channel'] } }),
                f('pick', 'select', 'Which clip', { options: ['top', 'recent', 'random'], default: 'top', showWhen: { source: ['channel'] },
                    optionLabels: { top: 'Their most watched', recent: 'Their newest', random: 'One of their ten most watched' } }),
                f('link', 'template', 'Clip link or id', { optional: true, showWhen: { source: ['link'] } }),
                f('line', 'template', 'Line under the clip (empty: the player\'s own)', { optional: true }),
            ],
            templates: ['channel', 'link', 'line'],
            help: 'Needs a Clip player overlay open in OBS. Twitch clips only; Twitch\'s own clip player plays it.',
            validate(s, out, err) {
                out.overlay = overlayId(s.overlay);
                if (out.overlay === null) { err('pick a clip player from the list.'); out.overlay = ''; }
                out.source = s.source === 'link' ? 'link' : 'channel';
                out.channel = txt(s.channel, 80).trim();
                out.pick = ['top', 'recent', 'random'].includes(s.pick) ? s.pick : 'top';
                out.link = txt(s.link, 300).trim();
                out.line = txt(s.line, 120).trim();
                if (out.source === 'channel' && !out.channel) err('enter the channel.');
                if (out.source === 'link' && !out.link) err('enter the clip link or id.');
            },
            async execute(step, ctx) {
                const m = svc();
                if (!m) return { status: 'failed', detail: 'clips are not loaded' };
                const line = step.line ? (await ctx.render(step.line)).slice(0, 120) : null;
                if (step.source === 'link') {
                    const link = (await ctx.render(step.link)).trim();
                    if (ctx.dryRun) return { status: 'dry', detail: `would play the clip ${link.slice(0, 80)}` };
                    const r = await m.playLink(ctx.profile, link, { line, overlayId: step.overlay || null });
                    return r.ok ? { status: 'ok', detail: r.detail } : { status: 'failed', detail: r.error };
                }
                const login = (await ctx.render(step.channel)).trim().replace(/^@/, '').toLowerCase();
                if (ctx.dryRun) return { status: 'dry', detail: `would play a clip of ${login.slice(0, 40)}` };
                const r = await m.playChannel(ctx.profile, login, { pick: step.pick, line, overlayId: step.overlay || null, reason: 'manual' });
                return r.ok ? { status: 'ok', detail: r.detail } : { status: r.skipped ? 'skipped' : 'failed', detail: r.error };
            } },
        { type: 'media.emote_burst', label: 'Emote explosion on stream', target: 'server', group: 'Overlay', platforms: ['twitch', 'kick', 'youtube', 'bot'],
            fields: [
                f('overlay', 'overlay', 'Emote rain overlay (empty: every open one)', { optional: true, overlayTypes: ['emoterain'] }),
                f('emotes', 'template', 'Emotes (names, separated by spaces; empty: the ones chat used lately)', { optional: true }),
                f('count', 'number', 'How many', { min: 5, max: 120, default: 40 }),
            ],
            templates: ['emotes'],
            help: 'Bursts emotes from chat on the Emote rain overlay. Use it on a sub, a raid or a channel point reward.',
            validate(s, out, err) {
                out.overlay = overlayId(s.overlay);
                if (out.overlay === null) { err('pick an overlay from the list.'); out.overlay = ''; }
                out.emotes = txt(s.emotes, 300).trim();
                const n = Math.round(Number(s.count ?? 40));
                out.count = Number.isFinite(n) ? Math.min(120, Math.max(5, n)) : 40;
            },
            async execute(step, ctx) {
                const m = svc();
                if (!m) return { status: 'failed', detail: 'emote rain is not loaded' };
                const names = step.emotes ? (await ctx.render(step.emotes)).split(/\s+/).filter(Boolean).slice(0, 20) : [];
                if (ctx.dryRun) return { status: 'dry', detail: `would burst ${step.count} emotes` };
                const n = m.overlays.burst(ctx.profile.id, { names, count: step.count, overlayId: step.overlay || null });
                return n ? { status: 'ok', detail: `emote explosion on ${n} overlay page(s)` } : { status: 'skipped', detail: 'no Emote rain overlay is open' };
            } },
        { type: 'media.gif', label: 'Show a GIF on stream', target: 'server', group: 'Overlay', platforms: ['twitch', 'kick', 'youtube', 'bot'],
            fields: [f('words', 'template', 'Search for (such as {message} or happy dance)'), f('name', 'template', 'Name shown with it (empty: {user.name})', { optional: true })],
            templates: ['words', 'name'],
            help: 'Finds a GIF on GIPHY (rated G only) and shows it on the GIFs overlay.',
            validate(s, out, err) {
                out.words = txt(s.words, 200).trim();
                if (!out.words) err('enter what to search for.');
                out.name = txt(s.name, 80).trim();
            },
            async execute(step, ctx) {
                const m = svc();
                if (!m) return { status: 'failed', detail: 'GIFs are not loaded' };
                const words = (await ctx.render(step.words)).trim().slice(0, 60);
                const name = step.name ? (await ctx.render(step.name)).trim().slice(0, 40) : (ctx.ev?.user?.name || '');
                if (ctx.dryRun) return { status: 'dry', detail: `would show a GIF for "${words}"` };
                const r = await m.gif(ctx.profile, { words, name });
                return r.ok ? { status: 'ok', detail: r.detail } : { status: 'skipped', detail: r.error };
            } },
        { type: 'media.words', label: 'Word vote: start, stop or clear', target: 'server', group: 'Overlay', platforms: ['twitch', 'kick', 'youtube', 'bot'],
            fields: [f('what', 'select', 'Do', { options: ['start', 'stop', 'clear'], default: 'start', optionLabels: { start: 'Start it (or start again)', stop: 'Stop it and keep the result', clear: 'Clear it from the screen' } }),
                f('seconds', 'number', 'Ends by itself after (seconds, 0: when stopped)', { min: 0, max: 3600, default: 0, showWhen: { what: ['start'] } })],
            validate(s, out) {
                out.what = ['start', 'stop', 'clear'].includes(s.what) ? s.what : 'start';
                const n = Math.round(Number(s.seconds ?? 0));
                out.seconds = Number.isFinite(n) ? Math.min(3600, Math.max(0, n)) : 0;
            },
            async execute(step, ctx) {
                const m = svc();
                if (!m) return { status: 'failed', detail: 'the word vote is not loaded' };
                if (ctx.dryRun) return { status: 'dry', detail: `would ${step.what} the word vote` };
                const r = await m.words(ctx.profile, step.what, { seconds: step.seconds, by: 'an automation' });
                return r.ok ? { status: 'ok', detail: r.detail } : { status: 'skipped', detail: r.error };
            } },
        { type: 'overlay.widget_call', label: 'Run a function in a custom widget', target: 'server', group: 'Overlay',
            fields: [
                f('overlay', 'overlay', 'Custom widget', { overlayTypes: ['widget'] }),
                f('name', 'text', 'Function name (CertiFried.handle in the widget\'s code)'),
                f('value', 'template', 'Value passed to it (text; may use variables)', { optional: true }),
            ],
            templates: ['value'],
            help: 'Calls the function your widget registered with CertiFried.handle(\'name\', function (value) { … }). See Studio Web, Widget API.',
            validate(s, out, err) {
                out.overlay = overlayId(s.overlay);
                if (!out.overlay) { err('pick a custom widget.'); out.overlay = ''; }
                out.name = txt(s.name, 40).trim();
                if (!FUNCTION_NAME.test(out.name)) err('the function name is letters, numbers and _, starting with a letter or _.');
                out.value = txt(s.value, 500);
            },
            async execute(step, ctx) {
                const m = svc();
                if (!m) return { status: 'failed', detail: 'the widget API is not loaded' };
                const value = step.value ? (await ctx.render(step.value)).slice(0, 500) : '';
                if (ctx.dryRun) return { status: 'dry', detail: `would call ${step.name}() in the widget` };
                const r = m.widgetCall(ctx.profile.id, step.overlay, step.name, value);
                return r.ok ? { status: 'ok', detail: r.detail } : { status: 'skipped', detail: r.error };
            } },
    ];
}

export const MEDIA_EVENT_TYPES = Object.freeze([
    { type: 'clip.auto', label: 'CertiFried made a clip because chat flooded', group: 'Clips', platforms: ['twitch'], fields: ['message', 'amount'],
        sample: { platform: 'twitch', type: 'clip.auto', message: 'https://clips.twitch.tv/ExampleClip', amount: 14, currency: 'messages', user: null,
            metadata: { clipId: 'ExampleClip', url: 'https://clips.twitch.tv/ExampleClip', count: 14, people: 9 } } },
    { type: 'words.end', label: 'A word vote ended', group: 'Overlay', platforms: ['twitch', 'kick', 'youtube', 'bot'], fields: ['message', 'amount'],
        sample: { platform: 'bot', type: 'words.end', message: 'cozy', amount: 25, currency: 'voters', user: null, metadata: { words: [{ word: 'cozy', count: 12 }, { word: 'spooky', count: 9 }], voters: 25 } } },
    { type: 'goal.tier', label: 'A goal reached a tier', group: 'Overlay', platforms: ['bot'], fields: ['message', 'amount'],
        sample: { platform: 'bot', type: 'goal.tier', message: 'Halfway there', amount: 50, currency: null, user: null, metadata: { goalId: 1, goal: 'Follower goal', at: 50, current: 51, target: 100 } } },
]);

export default { mediaSteps, MEDIA_EVENT_TYPES, FUNCTION_NAME };
