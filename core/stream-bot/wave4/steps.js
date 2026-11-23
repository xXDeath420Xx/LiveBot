/*
 * Stream bot wave 4: server steps (registered through actions.js registerActionType).
 *
 *   variable.set_timed   "Set a value that expires"      a channel or viewer value that is deleted after N minutes (Firebot custom
 *                                                         variables with a time limit; L18). Sets expires_at (migration 484); the
 *                                                         sweep (scheduler.js) deletes it and raises "A value that expires ran out".
 *                                                         0 minutes keeps it until changed. A later plain "Set a variable" keeps
 *                                                         the time limit.
 *   chat.pin             "Pin the message that triggered this"   Twitch Pin Chat Message (PUT /helix/chat/pins, GA 2026-05-29),
 *                                                         moderator:manage:chat_messages (already granted); 30 s to 30 min, or
 *                                                         until the stream ends
 *   chat.unpin           "Unpin the pinned message"       GET then DELETE /helix/chat/pins
 *   obs.read             "OBS: read a value into an argument"   O18: sends obs.read to CertiFried Studio (capability obsread,
 *                                                         0.2.18 and later) and waits up to 8 s for the answer, then sets
 *                                                         {args.<name>}. Older Studios never receive it ("skipped").
 *   points.award_active  "Give points to everyone chatting"   V6 / Streamer.bot 1.1 "award to all": every Twitch and Kick viewer
 *                                                         who chatted in the last N minutes (YouTube earns nothing)
 *
 * Variables: {stream.followers} (Twitch, GET /helix/channels/followers total, moderator:read:followers, already granted) and
 * {stream.subs} (GET /helix/subscriptions total, channel:read:subscriptions, already granted; the count only, never who or
 * revenue), cached 2 minutes per profile.
 * Tested in tests/stream-bot-wave4.test.js.
 */
const f = (name, kind, label, extra = {}) => ({ name, kind, label, ...extra });
const ARG = /^[a-z0-9_]{1,32}$/;
const KEY = /^[a-z0-9_.-]{1,64}$/;
export const OBS_READ = Object.freeze(['scene', 'preview_scene', 'streaming', 'recording', 'stream_time', 'record_time', 'source_visible', 'input_muted', 'input_volume',
    'text', 'filter_enabled', 'virtualcam', 'replay_buffer', 'studio_mode']);
const OBS_READ_LABEL = Object.freeze({
    scene: 'The scene on air', preview_scene: 'The preview scene (Studio Mode)', streaming: 'Streaming: yes or no', recording: 'Recording: yes, paused or no',
    stream_time: 'How long it has streamed (h:mm:ss)', record_time: 'How long it has recorded (h:mm:ss)', source_visible: 'A source is shown: yes or no',
    input_muted: 'An audio source is muted: yes or no', input_volume: 'An audio source\'s volume (0-100)', text: 'A text source\'s text',
    filter_enabled: 'A filter is on: yes or no', virtualcam: 'Virtual camera: yes or no', replay_buffer: 'Replay buffer: yes or no', studio_mode: 'Studio Mode: yes or no',
});
const NEEDS = Object.freeze({ source_visible: ['scene', 'source'], input_muted: ['input'], input_volume: ['input'], text: ['input'], filter_enabled: ['source', 'filter'] });
export const OBS_READ_WAIT_MS = 8000;
export const PIN_SCOPE = 'moderator:manage:chat_messages';

async function twitchFail(err) {
    const { friendlyError } = await import('../control/platform.js');
    return friendlyError(err);
}

export function wave4Steps({ db, prefix = 'stream_bot_', hub, helix, tracker, viewersRef, now = () => Date.now(), waitMs = OBS_READ_WAIT_MS }) {
    const T = (n) => `\`${prefix}${n}\``;
    return [
        {
            type: 'variable.set_timed', label: 'Set a value that expires', target: 'server', group: 'Variables',
            fields: [f('scope', 'select', 'For', { options: ['channel', 'user'], default: 'channel', optionLabels: { channel: 'The channel', user: 'The viewer of this event' } }),
                f('key', 'key', 'Name'), f('value', 'template', 'Value'),
                f('minutes', 'number', 'Expires after (minutes; 0 keeps it)', { min: 0, max: 10080, default: 60 })],
            templates: ['value'],
            help: 'Read it with {sdb:get:name} (channel) or {db:get:name} (viewer). When the time is up it is deleted and "A value that expires ran out" runs. At most 7 days.',
            validate(s, out, err) {
                out.scope = s.scope === 'user' ? 'user' : 'channel';
                out.key = String(s.key || '').trim().toLowerCase();
                if (!KEY.test(out.key)) err('the name may use 1 to 64 letters, numbers, _ . or -.');
                out.value = String(s.value ?? '').slice(0, 1000);
                const m = Math.round(Number(s.minutes ?? 60));
                out.minutes = Number.isFinite(m) ? Math.max(0, Math.min(10080, m)) : 60;
            },
            async execute(step, ctx) {
                const owner = step.scope === 'user' ? (ctx.ev.user?.id ? `${ctx.ev.platform}:${ctx.ev.user.id}` : null) : 'server';
                if (!owner) return { status: 'skipped', detail: 'this event has no viewer to store a value for' };
                const value = (await ctx.render(step.value)).slice(0, 1000);
                const when = step.minutes ? new Date(now() + step.minutes * 60_000) : null;
                if (ctx.dryRun) return { status: 'dry', detail: `would set ${step.key} = ${value.slice(0, 100)}${when ? ` until ${when.toISOString().slice(0, 16)}Z` : ''}` };
                const r = await ctx.store.variableStore.set(ctx.profile.id, owner, step.key, value, step.scope === 'user' ? 100 : 1000);
                if (r?.full) return { status: 'failed', detail: 'storage full' };
                try {
                    await db.query(`UPDATE ${T('variables')} SET expires_at = ? WHERE profile_id = ? AND owner = ? AND key_name = ?`, [when, ctx.profile.id, owner, step.key]);
                } catch (err) {
                    if (/expires_at/.test(String(err?.message))) return { status: 'partial', detail: `${step.key} set, but values that expire start after the next CertiFried update (migration 484)` };
                    throw err;
                }
                return { status: 'ok', detail: `${step.key} = ${value.slice(0, 100)}${when ? `, for ${step.minutes} min` : ', kept until changed'}` };
            },
        },
        {
            type: 'chat.pin', label: 'Pin the message that triggered this', target: 'server', group: 'Chat', platforms: ['twitch'],
            fields: [f('seconds', 'number', 'Keep it pinned for (seconds; 0 until the stream ends)', { min: 0, max: 1800, default: 120 })],
            help: 'Twitch chat messages. Twitch keeps a pin for 30 seconds to 30 minutes, or until the stream ends.',
            validate(s, out) {
                const n = Math.round(Number(s.seconds ?? 120));
                out.seconds = !Number.isFinite(n) || n <= 0 ? 0 : Math.max(30, Math.min(1800, n));
            },
            async execute(step, ctx) {
                const id = ctx.ev?.metadata?.messageId;
                if (ctx.ev?.platform !== 'twitch' || !id) return { status: 'skipped', detail: 'only a Twitch chat message can be pinned' };
                if (ctx.dryRun) return { status: 'dry', detail: `would pin the message${step.seconds ? ` for ${step.seconds} s` : ' until the stream ends'}` };
                try {
                    await helix.call(ctx.profile.id, 'PUT', '/chat/pins', { query: (me) => ({ broadcaster_id: me.userId, moderator_id: me.userId, message_id: String(id), ...(step.seconds ? { duration_seconds: step.seconds } : {}) }), need: [PIN_SCOPE] });
                    return { status: 'ok', detail: `pinned${step.seconds ? ` for ${step.seconds} s` : ' until the stream ends'}` };
                } catch (err) {
                    if (err?.status === 409) return { status: 'ok', detail: 'it was already pinned' };
                    return twitchFail(err);
                }
            },
        },
        {
            type: 'chat.unpin', label: 'Unpin the pinned message', target: 'server', group: 'Chat', platforms: ['twitch'], fields: [],
            help: 'Twitch: takes down whatever is pinned in your chat now.',
            validate() {},
            async execute(step, ctx) {
                if (ctx.dryRun) return { status: 'dry', detail: 'would unpin the pinned message' };
                try {
                    const { data } = await helix.call(ctx.profile.id, 'GET', '/chat/pins', { query: (me) => ({ broadcaster_id: me.userId, moderator_id: me.userId }), need: [PIN_SCOPE] });
                    const pin = data?.data?.[0];
                    if (!pin?.message_id) return { status: 'skipped', detail: 'nothing is pinned' };
                    await helix.call(ctx.profile.id, 'DELETE', '/chat/pins', { query: (me) => ({ broadcaster_id: me.userId, moderator_id: me.userId, message_id: String(pin.message_id) }), need: [PIN_SCOPE] });
                    return { status: 'ok', detail: `unpinned ${String(pin.sender_user_name || '')}'s message`.replace(" 's", ' the') };
                } catch (err) { return twitchFail(err); }
            },
        },
        {
            type: 'obs.read', label: 'OBS: read a value into an argument', target: 'server', group: 'OBS',
            fields: [f('what', 'select', 'Read', { options: [...OBS_READ], optionLabels: { ...OBS_READ_LABEL }, default: 'scene', rerender: true }),
                f('scene', 'text', 'Scene (empty: the one on air)', { optional: true, suggest: 'scenes', showWhen: { what: ['source_visible'] } }),
                f('source', 'text', 'Source', { suggest: 'sources', showWhen: { what: ['source_visible', 'filter_enabled'] } }),
                f('input', 'text', 'Source (audio or text)', { suggest: 'inputs', showWhen: { what: ['input_muted', 'input_volume', 'text'] } }),
                f('filter', 'text', 'Filter', { suggest: 'filters', showWhen: { what: ['filter_enabled'] } }),
                f('into', 'key', 'Argument name (use it as {args.name})', { default: 'obs' })],
            templates: ['scene', 'source', 'input', 'filter'], outputs: ['args.obs'],
            help: 'Needs CertiFried Studio 0.2.18 or later, connected to OBS. The value is in {args.<name>} for the next steps, such as an If step.',
            validate(s, out, err) {
                out.what = OBS_READ.includes(s.what) ? s.what : 'scene';
                for (const k of ['scene', 'source', 'input', 'filter']) out[k] = String(s[k] ?? '').slice(0, 200).trim();
                for (const k of NEEDS[out.what] || []) if (k !== 'scene' && !out[k]) err(`enter the ${k}.`);
                out.into = String(s.into ?? 'obs').trim().toLowerCase() || 'obs';
                if (!ARG.test(out.into)) err('the argument name may use 1 to 32 letters, numbers or _.');
            },
            async execute(step, ctx) {
                const params = { what: step.what };
                for (const k of NEEDS[step.what] || []) params[k] = (await ctx.render(step[k] || '')).slice(0, 200);
                if (ctx.dryRun) return { status: 'dry', detail: `would read ${step.what} from OBS into {args.${step.into}}` };
                if (!hub?.hasDevice?.(ctx.profile.id, 'studio', 'obsread')) return { status: 'skipped', detail: 'CertiFried Studio 0.2.18 or later is not connected' };
                const d = await hub.dispatch({ profileId: ctx.profile.id, runId: ctx.runId ?? null, target: 'studio', capability: 'obsread', actionType: 'obs.read', params, queueSeconds: 0 });
                if (!d?.id || d.status !== 'sent') return { status: 'skipped', detail: 'CertiFried Studio did not take it' };
                const answer = await new Promise((resolve) => {
                    let off = () => {};
                    const timer = setTimeout(() => { off(); resolve(null); }, waitMs);
                    timer.unref?.();
                    let done = false;
                    const finish = (a) => { if (done) return; done = true; clearTimeout(timer); off(); resolve(a); };
                    off = hub.onAck(d.id, finish);
                    // an answer that came back before we started listening is already written down
                    Promise.resolve(ctx.store?.getDispatch?.(d.id)).then((row) => {
                        if (row && ['acked', 'failed', 'expired'].includes(row.status)) finish({ status: row.status, result: row.result ?? null, error: row.error ?? null });
                    }).catch(() => {});
                });
                if (!answer) return { status: 'failed', detail: `no answer from CertiFried Studio in ${Math.round(waitMs / 1000)} s` };
                if (answer.status !== 'acked') return { status: 'failed', detail: String(answer.error || 'OBS could not read it').slice(0, 200) };
                const value = String(answer.result?.value ?? '').slice(0, 1000);
                ctx.vars[`args.${step.into}`] = value;
                return { status: 'ok', detail: `{args.${step.into}} = ${value.slice(0, 100)}`, dispatchId: d.id };
            },
        },
        {
            type: 'points.award_active', label: 'Give points to everyone chatting', target: 'server', group: 'Viewers',
            fields: [f('amount', 'template', 'Points each, such as 100'), f('minutes', 'number', 'Who chatted in the last (minutes)', { min: 1, max: 60, default: 10 })],
            templates: ['amount'], outputs: ['args.count'],
            help: 'Twitch and Kick viewers (YouTube earns no points). The broadcaster and bots are left out. {args.count} is how many got them. At most 500 people.',
            validate(s, out, err) {
                out.amount = String(s.amount ?? '').slice(0, 200).trim();
                if (!out.amount) err('enter the points each.');
                const m = Math.round(Number(s.minutes ?? 10));
                out.minutes = Number.isFinite(m) ? Math.max(1, Math.min(60, m)) : 10;
            },
            async execute(step, ctx) {
                const viewers = viewersRef();
                if (!viewers?.service) return { status: 'failed', detail: 'viewer records are not running' };
                const n = Math.trunc(Number(String(await ctx.render(step.amount)).replace(/[, ]/g, '')));
                if (!Number.isFinite(n) || n === 0 || Math.abs(n) > 1_000_000) return { status: 'failed', detail: 'the amount is not a whole number from 1 to 1,000,000' };
                const people = tracker.active(ctx.profile.id, step.minutes, ['twitch', 'kick'])
                    .filter((p) => !p.channelId || String(p.user.id) !== String(p.channelId)).slice(0, 500);
                if (ctx.dryRun) return { status: 'dry', detail: `would give ${n} to ${people.length} people` };
                let count = 0;
                for (const p of people) {
                    try {
                        const row = await viewers.service.ensureViewer(ctx.profile.id, { platform: p.platform, channelId: p.channelId, user: p.user });
                        if (!row) continue;
                        const r = await viewers.service.changePoints(ctx.profile.id, row.id, n, { kind: 'bonus', note: `Everyone chatting (${ctx.automation?.name || 'automation'})`.slice(0, 120), actor: 'stream bot' });
                        if (r?.ok) count++;
                    } catch { /* one viewer never stops the rest */ }
                }
                ctx.vars['args.count'] = String(count);
                return { status: count ? 'ok' : 'skipped', detail: `${n} points to ${count} of ${people.length} people` };
            },
        },
    ];
}

/** {stream.followers} and {stream.subs}: Twitch totals, cached 2 minutes per profile. */
export function countVars({ helix, now = () => Date.now(), ttlMs = 120_000 }) {
    const cache = new Map();   // 'pid:kind' -> { at, value }
    async function total(pid, kind) {
        const k = `${pid}:${kind}`;
        const hit = cache.get(k);
        if (hit && now() - hit.at < ttlMs) return hit.value;
        let value = '';
        try {
            const path = kind === 'followers' ? '/channels/followers' : '/subscriptions';
            const need = kind === 'followers' ? ['moderator:read:followers'] : ['channel:read:subscriptions'];
            const { data } = await helix.call(pid, 'GET', path, { query: (me) => ({ broadcaster_id: me.userId, first: 1 }), need });
            if (Number.isFinite(Number(data?.total))) value = String(Number(data.total));
        } catch { value = hit?.value ?? ''; }
        cache.set(k, { at: now(), value });
        if (cache.size > 5000) cache.delete(cache.keys().next().value);
        return value;
    }
    return {
        names: ['stream.followers', 'stream.subs'],
        vars: [{ token: '{stream.followers}', description: 'Your Twitch follower count (at most 2 minutes old)' },
            { token: '{stream.subs}', description: 'How many Twitch subscribers you have, including gifted (at most 2 minutes old)' }],
        async values({ profileId, template }) {
            const t = String(template || '');
            const out = {};
            if (/\{stream\.followers\}/i.test(t)) out['stream.followers'] = await total(profileId, 'followers');
            if (/\{stream\.subs\}/i.test(t)) out['stream.subs'] = await total(profileId, 'subs');
            return out;
        },
    };
}

export default { wave4Steps, countVars, OBS_READ, OBS_READ_WAIT_MS, PIN_SCOPE };
