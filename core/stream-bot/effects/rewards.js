/*
 * Stream bot Wave C: channel point rewards from Studio Web (gap #9 and its refinement). Twitch already had list and change
 * (control/actions.js reward.update); this adds create and delete on Twitch and Kick, a full list with which ones CertiFried may
 * change, and rules that switch rewards on and off by themselves (live, offline, category, title word, or a group toggled
 * from chat with !rewards on|off <group>).
 *
 *   cleanReward(input, platform)    → { ok, value, errors }   the form, checked against each platform's limits
 *   twitchRewardBody(v) / kickRewardBody(v)                    the request bodies (pure)
 *   createRewardManager({ twitch, kick, channelsOf, now })
 *     list(profile)                 → { twitch: { ok, rewards[] } | { ok: false, error }, kick: {...} }
 *     create(profile, platform, input) / update(profile, platform, id, input) / remove(profile, platform, id)
 *     copy(profile, platform, id)   a reward another app made, made again by CertiFried: same settings, switched off, "<name> (copy)"
 *                                   (a channel cannot have two rewards with one name)
 *     applyRules(profile, rules, ctx)    switch rewards to what the rules want (only changes, remembered per reward)
 *   followReward(store, profileId, from, to, { also })   automations that wait for one reward wait for another (also: for either) → { changed, tied }
 *   parseRewardsCommand(text)       → { on, group } | null       "!rewards on boss" (pure)
 *
 * Twitch: POST / PATCH / DELETE /channel_points/custom_rewards, scope channel:manage:redemptions (in the Stream bot grant; a grant
 * without it gets "Reconnect Twitch to enable channel point rewards"). Only rewards CertiFried's client created can be changed or
 * deleted; the others are listed read-only. Title 45 characters, prompt 200, at most 50 rewards per channel.
 * Kick: POST / PATCH / DELETE /public/v1/channels/rewards, scope channel:rewards:write (in the Kick channel bot sign-in). Title 50
 * characters, description 200, at most 50 rewards; Kick rewards have no cooldown or per-stream limits (docs.kick.com, 2026-11-23).
 * Tested in tests/wave-c-rewards.test.js with fake fetches; nothing is ever created on a real channel by the tests.
 */
import { ruleWants } from './settings.js';
import { friendlyError } from '../control/platform.js';
import { copyName } from '../copy-name.js';

export const REWARD_LIMITS = Object.freeze({
    twitch: { title: 45, prompt: 200, maxRewards: 50, cooldownMax: 604_800 },
    kick: { title: 50, prompt: 200, maxRewards: 50 },
});
const COLOR = /^#[0-9a-f]{6}$/i;
const txt = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
const bool = (v, d = false) => (v === undefined ? d : v === true || v === 'true' || v === 1 || v === '1' || v === 'on');
const whole = (v, lo, hi) => { if (v === '' || v == null) return 0; const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : NaN; };

export function cleanReward(input = {}, platform = 'twitch') {
    const L = REWARD_LIMITS[platform === 'kick' ? 'kick' : 'twitch'];
    const i = input && typeof input === 'object' ? input : {};
    const errors = [];
    const v = {};
    v.title = txt(i.title, 200);
    if (!v.title) errors.push('Enter the reward name.');
    else if (v.title.length > L.title) errors.push(`The name is at most ${L.title} characters on ${platform === 'kick' ? 'Kick' : 'Twitch'}.`);
    const cost = Number(i.cost);
    if (!Number.isInteger(cost) || cost < 1 || cost > 1_000_000_000) errors.push('The cost is a whole number of channel points, 1 or more.');
    v.cost = Number.isInteger(cost) && cost >= 1 ? cost : 1;
    v.prompt = txt(i.prompt, 400);
    if (v.prompt.length > L.prompt) errors.push(`The description is at most ${L.prompt} characters.`);
    v.enabled = bool(i.enabled, true);
    v.userInput = bool(i.userInput);
    v.skipQueue = bool(i.skipQueue);
    v.color = COLOR.test(String(i.color || '')) ? String(i.color).toUpperCase() : null;
    if (platform !== 'kick') {
        v.maxPerStream = whole(i.maxPerStream, 0, 1_000_000);
        v.maxPerUserPerStream = whole(i.maxPerUserPerStream, 0, 1_000_000);
        v.cooldownSeconds = whole(i.cooldownSeconds, 0, L.cooldownMax);
        if (Number.isNaN(v.maxPerStream) || Number.isNaN(v.maxPerUserPerStream)) errors.push('The limits per stream are whole numbers (0 for none).');
        if (Number.isNaN(v.cooldownSeconds)) errors.push('The cooldown is 0 to 604800 seconds (7 days).');
    }
    return { ok: !errors.length, value: v, errors };
}

/** Twitch's body. `forUpdate` sends the switches off explicitly, so a limit that was removed is turned off. */
export function twitchRewardBody(v, { forUpdate = false } = {}) {
    const b = {
        title: v.title, cost: v.cost, prompt: v.prompt, is_enabled: !!v.enabled,
        is_user_input_required: !!v.userInput, should_redemptions_skip_request_queue: !!v.skipQueue,
    };
    if (v.color) b.background_color = v.color;
    if (v.maxPerStream > 0) Object.assign(b, { is_max_per_stream_enabled: true, max_per_stream: v.maxPerStream });
    else if (forUpdate) b.is_max_per_stream_enabled = false;
    if (v.maxPerUserPerStream > 0) Object.assign(b, { is_max_per_user_per_stream_enabled: true, max_per_user_per_stream: v.maxPerUserPerStream });
    else if (forUpdate) b.is_max_per_user_per_stream_enabled = false;
    if (v.cooldownSeconds > 0) Object.assign(b, { is_global_cooldown_enabled: true, global_cooldown_seconds: v.cooldownSeconds });
    else if (forUpdate) b.is_global_cooldown_enabled = false;
    return b;
}

export function kickRewardBody(v) {
    const b = { title: v.title, cost: v.cost, description: v.prompt, is_enabled: !!v.enabled, is_user_input_required: !!v.userInput, should_redemptions_skip_request_queue: !!v.skipQueue };
    if (v.color) b.background_color = v.color;
    return b;
}

/** "!rewards on boss" / "!rewards off boss" → { on, group }. */
export function parseRewardsCommand(text) {
    const m = String(text || '').trim().match(/^!rewards\s+(on|off|enable|disable)\s+([a-z0-9_-]{1,30})\s*$/i);
    if (!m) return null;
    return { on: /^(on|enable)$/i.test(m[1]), group: m[2].toLowerCase() };
}

/**
 * Automations that wait for one reward wait for another one instead: by their trigger (trigger_config.reward, { id, title }) or by the
 * condition "Event detail: rewardId". With `also` a condition answers to both; a trigger holds one reward, so it keeps the first one.
 * Used when an imported reward is made again and when another app's reward is copied.
 * → { changed, tied }: how many automations changed, and how many stayed with the first one because of their trigger
 */
export async function followReward(store, profileId, from, to, { also = false } = {}) {
    let changed = 0;
    let tied = 0;
    for (const a of await store.listAutomations(profileId)) {
        if (a.trigger_type !== 'redemption' && a.trigger_type !== 'redemption.updated') continue;
        const own = a.trigger_config?.reward?.id === from;
        if (own && also) { tied++; continue; }
        let hit = own;
        const conditions = (a.conditions || []).map((c) => {
            if (c.type !== 'metadata' || c.path !== 'rewardId' || !['eq', 'in'].includes(c.op)) return c;
            const ids = String(c.value).split('|').map((x) => x.trim()).filter(Boolean);
            if (!ids.includes(from) || ids.includes(to)) return c;
            hit = true;
            const next = also ? [...ids, to] : ids.map((x) => (x === from ? to : x));
            return { ...c, op: next.length > 1 ? 'in' : 'eq', value: next.join('|') };
        });
        if (!hit) continue;
        await store.updateAutomation(profileId, a.id, { ...a, conditions, ...(own ? { trigger_config: { ...a.trigger_config, reward: { ...a.trigger_config.reward, id: to } } } : {}) });
        changed++;
    }
    return { changed, tied };
}

/** Plain words for a failed call, with "Reconnect … to enable channel point rewards" for a missing permission. */
export function rewardError(err, platform) {
    if (err?.code === 'missing_scope' || err?.code === 'no_grant') return { status: 409, error: 'scope_missing', message: 'Reconnect Twitch to enable channel point rewards (Connections, Re-approve).', reconnectHref: '/stream/bot/connections' };
    if (err?.scope && err?.href) return { status: 409, error: 'scope_missing', message: `Reconnect Kick to enable channel point rewards. ${String(err.message || '').slice(0, 200)}`, reconnectHref: err.href };
    const status = Number(err?.status) || 0;
    const msg = String(err?.message || '');
    if (status === 403) return { status: 403, error: 'not_ours', message: `${platform === 'kick' ? 'Kick' : 'Twitch'} only lets the app that made a reward change or delete it. Change this one where it was made, or make a CertiFried copy of it.` };
    if (/DUPLICATE/i.test(msg) || /already exists/i.test(msg)) return { status: 409, error: 'duplicate', message: 'A reward with that name already exists on your channel.' };
    if (/maximum|limit/i.test(msg) && status === 400) return { status: 409, error: 'limit', message: 'Your channel already has the most rewards allowed (50).' };
    const f = friendlyError(err);
    return { status: status >= 400 && status < 500 ? 400 : 502, error: 'failed', message: f.detail || 'The platform did not accept it. Try again.' };
}

export function createRewardManager({ twitch, kick, channelsOf, logger = null } = {}) {
    const applied = new Map();   // `${profileId}:${platform}:${rewardId}` -> last enabled state CertiFried set
    const log = (msg, meta) => { try { logger?.info?.(`[StreamBotRewards] ${msg}`, meta); } catch { /* ignore */ } };

    async function kickChannel(profile) {
        const c = (await channelsOf(profile.id)).find((x) => x.platform === 'kick');
        if (!c) throw Object.assign(new Error('Link a Kick channel on Connections first.'), { status: 400 });
        return String(c.platform_user_id);
    }
    async function hasTwitch(profile) { return (await channelsOf(profile.id)).some((x) => x.platform === 'twitch'); }

    async function list(profile) {
        const out = { twitch: null, kick: null };
        if (await hasTwitch(profile)) {
            try { out.twitch = { ok: true, rewards: await twitch.allRewards(profile.id) }; } catch (err) { out.twitch = { ok: false, ...rewardError(err, 'twitch') }; }
        }
        let kickId = null;
        try { kickId = await kickChannel(profile); } catch { kickId = null; }
        if (kickId) {
            try { out.kick = { ok: true, rewards: await kick.allRewards(kickId) }; } catch (err) { out.kick = { ok: false, ...rewardError(err, 'kick') }; }
        }
        return out;
    }

    async function create(profile, platform, input) {
        const v = cleanReward(input, platform);
        if (!v.ok) return { ok: false, status: 400, error: 'invalid', message: v.errors[0], errors: v.errors };
        try {
            if (platform === 'kick') {
                const r = await kick.createReward(await kickChannel(profile), kickRewardBody(v.value));
                log('kick reward created', { profileId: profile.id });
                return { ok: true, reward: r };
            }
            const r = await twitch.createReward(profile.id, twitchRewardBody(v.value));
            log('twitch reward created', { profileId: profile.id });
            return { ok: true, reward: r };
        } catch (err) { return { ok: false, ...rewardError(err, platform) }; }
    }

    async function copy(profile, platform, id) {
        const all = (await list(profile))[platform];
        if (!all?.ok) return { ok: false, status: all?.status || 409, error: all?.error || 'no_channel', message: all?.message || `Link a ${platform === 'kick' ? 'Kick' : 'Twitch'} channel on Connections first.`, reconnectHref: all?.reconnectHref };
        const r = all.rewards.find((x) => x.id === String(id));
        if (!r) return { ok: false, status: 404, error: 'not_found', message: 'That reward does not exist any more.' };
        if (r.manageable !== false) return { ok: false, status: 409, error: 'ours', message: 'CertiFried can change this reward already, so it needs no copy.' };
        return create(profile, platform, { ...r, title: copyName(r.title, all.rewards.map((x) => x.title), REWARD_LIMITS[platform].title), enabled: false });
    }

    async function update(profile, platform, id, input) {
        const v = cleanReward(input, platform);
        if (!v.ok) return { ok: false, status: 400, error: 'invalid', message: v.errors[0], errors: v.errors };
        try {
            if (platform === 'kick') await kick.updateReward(await kickChannel(profile), id, kickRewardBody(v.value));
            else await twitch.updateReward(profile.id, id, twitchRewardBody(v.value, { forUpdate: true }));
            applied.delete(`${profile.id}:${platform}:${id}`);
            return { ok: true };
        } catch (err) { return { ok: false, ...rewardError(err, platform) }; }
    }

    async function remove(profile, platform, id) {
        try {
            if (platform === 'kick') await kick.deleteReward(await kickChannel(profile), id);
            else await twitch.deleteReward(profile.id, id);
            applied.delete(`${profile.id}:${platform}:${id}`);
            log('reward deleted', { profileId: profile.id, platform });
            return { ok: true };
        } catch (err) { return { ok: false, ...rewardError(err, platform) }; }
    }

    async function setEnabled(profile, platform, id, on) {
        if (platform === 'kick') await kick.updateReward(await kickChannel(profile), id, { is_enabled: !!on });
        else await twitch.updateReward(profile.id, id, { is_enabled: !!on });
    }

    /**
     * Switch rewards to what their rules want. ctx: { platform?, live, category, title, groups, force }. A reward is changed only
     * when the wanted state differs from what CertiFried last set (or `force`), so the streamer can still switch one by hand
     * between two rule changes. Returns [{ rewardId, platform, on, ok, error? }].
     */
    async function applyRules(profile, rules, ctx = {}) {
        const out = [];
        for (const rule of rules?.rules || []) {
            if (ctx.platform && rule.platform !== ctx.platform) continue;
            const want = ruleWants(rule, { ...ctx, groups: rules.groups || {} });
            if (want == null) continue;
            const k = `${profile.id}:${rule.platform}:${rule.rewardId}`;
            if (!ctx.force && applied.get(k) === want) continue;
            try {
                await setEnabled(profile, rule.platform, rule.rewardId, want);
                applied.set(k, want);
                out.push({ rewardId: rule.rewardId, platform: rule.platform, title: rule.title, on: want, ok: true });
            } catch (err) {
                out.push({ rewardId: rule.rewardId, platform: rule.platform, title: rule.title, on: want, ok: false, error: rewardError(err, rule.platform).message });
            }
        }
        return out;
    }

    return { list, create, copy, update, remove, setEnabled, applyRules, _applied: applied };
}

export default { cleanReward, twitchRewardBody, kickRewardBody, followReward, parseRewardsCommand, rewardError, createRewardManager, REWARD_LIMITS };
