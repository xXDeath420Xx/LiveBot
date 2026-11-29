/*
 * Wave E: the automation steps and triggers, registered by ai-chat/index.js (actions.js registerActionType, events.js
 * registerEventType). Both steps run on the server.
 *
 *   ai.ask     "Ask the AI helper": a question (a template, {message} by default) answered by the persona with the same model
 *              chain, knowledge, output gate and hourly cap as chat (the per-viewer and channel cooldowns do not apply to an
 *              automation the streamer built). The answer goes to chat, or only into {args.ai_answer} for later steps.
 *   ai.pause   "Pause or switch off the AI": pause for N minutes, resume, off, on (the same switch as the mods' !ai command)
 * Triggers:
 *   ai.answered  "The AI helper answered" (not kept in the event log: the question is the viewer's own words)
 *   ai.guard     "The AI chat guard acted" (message: what it was, spoilers / backseating / harassment; metadata action, confidence)
 */
const f = (name, kind, label, extra = {}) => ({ name, kind, label, ...extra });

/** deps: { ai(): the Wave E service } */
export function aiSteps(deps) {
    const svc = () => deps.ai();
    return [
        { type: 'ai.ask', label: 'Ask the AI helper', target: 'server', group: 'Chat', platforms: ['twitch', 'kick', 'youtube', 'bot'],
            fields: [
                f('question', 'template', 'Question (such as {message} or {args.1})', { default: '{message}' }),
                f('send', 'select', 'The answer', { options: ['chat', 'variable'], default: 'chat', optionLabels: { chat: 'Post it in chat (and keep it in {args.ai_answer})', variable: 'Only keep it in {args.ai_answer}' } }),
            ],
            templates: ['question'],
            help: 'Uses the AI helper set up on Studio Web, AI replies: its persona, channel facts and safety checks. Off until AI replies are switched on there.',
            validate(s, out, err) {
                out.question = String(s.question ?? '').slice(0, 500).trim();
                if (!out.question) err('enter the question.');
                out.send = s.send === 'variable' ? 'variable' : 'chat';
            },
            async execute(step, ctx) {
                const a = svc();
                if (!a) return { status: 'failed', detail: 'AI replies are not loaded' };
                const question = (await ctx.render(step.question)).trim().slice(0, 300);
                if (!question) return { status: 'skipped', detail: 'the question was empty' };
                if (ctx.dryRun) return { status: 'dry', detail: `would ask the AI helper "${question.slice(0, 60)}"` };
                const r = await a.answer(ctx.profile, { platform: ctx.ev?.platform || 'bot', channelId: ctx.ev?.channelId || null, user: ctx.ev?.user || null, question,
                    source: 'step', send: step.send === 'chat' });
                const vars = { 'args.ai_answer': r.text || '' };
                if (!r.ok) return { status: 'skipped', detail: r.why || 'no answer', vars };
                return { status: 'ok', detail: `${r.sent ? 'answered in chat' : 'answered'} (${r.model || 'model'})`, vars };
            } },
        { type: 'ai.pause', label: 'Pause or switch off the AI', target: 'server', group: 'Chat', platforms: ['twitch', 'kick', 'youtube', 'bot'],
            fields: [
                f('what', 'select', 'Do', { options: ['pause', 'resume', 'off', 'on'], default: 'pause',
                    optionLabels: { pause: 'Pause replies and the guard for a while', resume: 'Resume now', off: 'Switch the AI off (until switched on)', on: 'Switch the AI on again' } }),
                f('minutes', 'number', 'Minutes', { min: 1, max: 240, default: 15, showWhen: { what: ['pause'] } }),
            ],
            validate(s, out) {
                out.what = ['pause', 'resume', 'off', 'on'].includes(s.what) ? s.what : 'pause';
                const n = Math.round(Number(s.minutes ?? 15));
                out.minutes = Number.isFinite(n) ? Math.min(240, Math.max(1, n)) : 15;
            },
            async execute(step, ctx) {
                const a = svc();
                if (!a) return { status: 'failed', detail: 'AI replies are not loaded' };
                if (ctx.dryRun) return { status: 'dry', detail: `would ${step.what} the AI` };
                const r = await a.setState(ctx.profile, step.what, { minutes: step.minutes, by: 'an automation' });
                return { status: 'ok', detail: r.detail };
            } },
    ];
}

export const AI_EVENT_TYPES = Object.freeze([
    { type: 'ai.answered', label: 'The AI helper answered', group: 'Chat', platforms: ['twitch', 'kick', 'youtube', 'bot'], fields: ['user', 'message'],
        sample: { platform: 'twitch', type: 'ai.answered', message: 'The next stream is on Friday at 18:00 UTC.', user: { id: '1', login: 'viewer', name: 'Viewer', roles: [] },
            metadata: { model: 'qwen2.5:7b', provider: 'ollama' } } },
    { type: 'ai.guard', label: 'The AI chat guard acted', group: 'Moderation', platforms: ['twitch', 'kick', 'youtube'], fields: ['user', 'message'],
        sample: { platform: 'twitch', type: 'ai.guard', message: 'spoilers', user: { id: '1', login: 'viewer', name: 'Viewer', roles: [] },
            metadata: { kind: 'spoilers', action: 'delete', confidence: 0.92 } } },
]);

export default { aiSteps, AI_EVENT_TYPES };
