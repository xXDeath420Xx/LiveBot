/*
 * Stream bot: an automation run by hand, with Test on its page or Run now in the list (dashboard/routes/stream-bot-automation-tools.js).
 *
 *   testFields(type)                          what the made-up event of a trigger carries, { amount, currency, message, reward, roles }: the
 *                                             editor shows a field for each under Test
 *   cleanTyped(o)                             what the streamer typed there: only the known fields, cleaned
 *   testEvent(automation, channels, typed)    the event Test fires, or null. A field left empty is what the automation waits for where that is
 *                                             known (the chat command, the reward), else the value of the made-up event
 *   handEvent(automation, via)                the event of Run now: nobody and nothing in it, as for the dock, a phone deck and the API
 *
 * Tested in tests/stream-bot-automation-tools.test.js.
 */
import { eventType, sampleEvent, ROLES } from './events.js';

/** A channel points event: its sample names a reward. */
const ofReward = (sample) => !!sample?.metadata?.rewardId;

export function testFields(type) {
    const s = eventType(type)?.sample || {};
    return {
        ...(s.amount != null ? { amount: s.amount, currency: s.currency || null } : {}),
        ...(s.message != null ? { message: s.message } : {}),
        ...(ofReward(s) ? { reward: s.metadata.reward || '' } : {}),
        ...(s.user ? { roles: s.user.roles || [] } : {}),
    };
}

export function cleanTyped(o) {
    const out = {};
    if (!o || typeof o !== 'object') return out;
    if (o.amount !== undefined && o.amount !== '' && Number.isFinite(Number(o.amount))) out.amount = Number(o.amount);
    if (typeof o.message === 'string') out.message = o.message.slice(0, 500);
    if (typeof o.reward === 'string' && o.reward.trim()) out.reward = o.reward.trim().slice(0, 100);
    if (typeof o.userName === 'string' && o.userName.trim()) out.userName = o.userName.trim().slice(0, 50);
    if (Array.isArray(o.roles)) out.roles = o.roles.filter((r) => ROLES.includes(r));
    return out;
}

/** The reward an automation waits for, from its trigger or its conditions: by name, by id, or both. */
function wantedReward(automation) {
    const own = automation.trigger_config?.reward;
    const out = own?.id ? { id: String(own.id), name: own.title || undefined } : {};
    for (const c of automation.conditions || []) {
        if (c.type === 'text' && c.field === 'reward' && c.mode !== 'regex') out.name ??= c.text;
        if (c.type !== 'metadata' || !['eq', 'in', 'contains'].includes(c.op)) continue;
        const value = c.op === 'in' ? String(c.value).split('|')[0].trim() : c.value;
        if (c.path === 'reward') out.name ??= value;
        if (c.path === 'rewardId') out.id ??= value;
    }
    return out;
}

export function testEvent(automation, channels = [], typed = {}) {
    const def = eventType(automation.trigger_type);
    if (!def) return null;
    const listed = automation.trigger_config?.platforms;
    const from = Array.isArray(listed) && listed.length ? listed : def.platforms;
    const hit = from.map((p) => channels.find((c) => c.platform === p)).find(Boolean);
    const overrides = { ...typed };
    const match = automation.trigger_config?.match;
    if (def.type === 'chat' && match?.text && match.mode !== 'regex' && overrides.message === undefined) {
        overrides.message = match.mode === 'command' && !match.text.startsWith('!') ? `!${match.text}` : match.text;
    }
    const ev = sampleEvent(def.type, { platform: hit?.platform || from[0] || null, channelId: hit ? String(hit.platform_user_id) : null, overrides });
    if (ev && ofReward(def.sample)) {
        const want = wantedReward(automation);
        const other = typed.reward && String(typed.reward).toLowerCase() !== String(want.name ?? '').toLowerCase();
        ev.metadata.reward = typed.reward || want.name || ev.metadata.reward;
        if (want.id && !other) ev.metadata.rewardId = want.id;
    }
    return ev;
}

export function handEvent(automation, via, now = new Date()) {
    return { platform: 'studio', type: automation.trigger_type, channelId: null, user: null, amount: null, currency: null, message: null,
        metadata: { via }, raw: null, occurredAt: now, dedupeKey: null };
}
