import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHelix } from '../core/stream-bot/helix.js';
import { createTwitchControl, createKickControl } from '../core/stream-bot/control/platform.js';
import { cleanReward, twitchRewardBody, kickRewardBody, parseRewardsCommand, rewardError, createRewardManager, REWARD_LIMITS } from '../core/stream-bot/effects/rewards.js';
import { cleanRules, ruleWants } from '../core/stream-bot/effects/settings.js';
import { reconnectPrompt } from '../core/stream-bot/scope-plan.js';

/*
 * Wave C channel point rewards (core/stream-bot/effects/rewards.js, control/platform.js): create and delete on Twitch and Kick
 * against fake fetches (nothing reaches a real channel), the form limits, the reconnect prompt, and the rules that switch rewards.
 */
const SCOPES = ['channel:manage:redemptions', 'channel:read:redemptions'];

function twitchFake({ scopes = SCOPES, answer = null } = {}) {
    const seen = [];
    const auth = {
        async token(pid, { need = [] } = {}) {
            const missing = need.filter((s) => !scopes.includes(s));
            if (missing.length) throw Object.assign(new Error('missing scope'), { code: 'missing_scope', missing });
            return { token: 'tok', userId: '900000001', login: 'maplehollow_tv', scopes };
        },
    };
    const fetchImpl = async (url, o) => {
        const u = new URL(url);
        const rec = { method: o.method, path: u.pathname.replace('/helix', ''), query: Object.fromEntries(u.searchParams), body: o.body ? JSON.parse(o.body) : null };
        seen.push(rec);
        const a = answer ? answer(rec) : null;
        if (a) return { ok: a.status < 400, status: a.status, json: async () => a.body };
        if (rec.method === 'POST') return { ok: true, status: 200, json: async () => ({ data: [{ id: 'new-reward-1', title: rec.body.title, cost: rec.body.cost, prompt: rec.body.prompt, is_enabled: rec.body.is_enabled,
            global_cooldown_setting: { is_enabled: !!rec.body.is_global_cooldown_enabled, global_cooldown_seconds: rec.body.global_cooldown_seconds || 0 } }] }) };
        if (rec.method === 'DELETE') return { ok: true, status: 204, json: async () => null };
        if (rec.method === 'GET' && rec.query.only_manageable_rewards) return { ok: true, status: 200, json: async () => ({ data: [{ id: 'ours', title: 'Ours' }] }) };
        if (rec.method === 'GET') return { ok: true, status: 200, json: async () => ({ data: [{ id: 'ours', title: 'Ours', cost: 50, is_enabled: true }, { id: 'theirs', title: 'From another app', cost: 500, is_enabled: true }] }) };
        return { ok: true, status: 200, json: async () => ({ data: [] }) };
    };
    const helix = createHelix({ auth, fetchImpl, clientId: 'client-x' });
    return { twitch: createTwitchControl({ helix }), seen };
}
function kickFake({ scopes = 'channel:rewards:write chat:write', status = 200 } = {}) {
    const seen = [];
    const kick = createKickControl({
        resolveChannel: async () => ({ token: 'ktok', scopes }),
        fetchImpl: async (url, o) => {
            seen.push({ method: o.method, url, body: o.body ? JSON.parse(o.body) : null });
            if (status !== 200) return { ok: false, status, json: async () => ({ message: 'nope' }) };
            if (o.method === 'POST') return { ok: true, status: 200, json: async () => ({ data: { id: '01HKICKREWARD', title: 'x', cost: 10, is_enabled: true }, message: 'OK' }) };
            if (o.method === 'DELETE') return { ok: true, status: 204, json: async () => null };
            return { ok: true, status: 200, json: async () => ({ data: [{ id: '01HKICKREWARD', title: 'Hydrate', cost: 10, description: 'Drink', is_enabled: true }] }) };
        },
    });
    return { kick, seen };
}
const profile = { id: 7, settings: {} };
const chans = [{ platform: 'twitch', platform_user_id: '900000001', login: 'maplehollow_tv' }, { platform: 'kick', platform_user_id: '700', login: 'maplehollow' }];

test('the form: each platform\'s name limit, a whole cost of 1 or more, Twitch-only limits', () => {
    assert.equal(cleanReward({ title: 'x'.repeat(45), cost: 10 }, 'twitch').ok, true);
    assert.match(cleanReward({ title: 'x'.repeat(46), cost: 10 }, 'twitch').errors[0], /45 characters/);
    assert.equal(cleanReward({ title: 'x'.repeat(50), cost: 10 }, 'kick').ok, true);
    assert.match(cleanReward({ title: 'Hi', cost: 0 }).errors[0], /1 or more/);
    assert.match(cleanReward({ title: 'Hi', cost: 2.5 }).errors[0], /whole number/);
    assert.match(cleanReward({ title: 'Hi', cost: 5, cooldownSeconds: 999999 }).errors[0], /604800/);
    assert.equal(cleanReward({ title: 'Hi', cost: 5, cooldownSeconds: 999999 }, 'kick').ok, true, 'Kick has no cooldown field');
    assert.equal(REWARD_LIMITS.twitch.maxRewards, 50);
});

test('request bodies: Twitch limits switch on only when set (and off on change); Kick uses description', () => {
    const v = cleanReward({ title: 'Hydrate', cost: 100, prompt: 'Drink water', cooldownSeconds: 60, maxPerStream: 5, skipQueue: false, color: '#00ff00' }).value;
    const b = twitchRewardBody(v);
    assert.deepEqual(b, { title: 'Hydrate', cost: 100, prompt: 'Drink water', is_enabled: true, is_user_input_required: false, should_redemptions_skip_request_queue: false,
        background_color: '#00FF00', is_max_per_stream_enabled: true, max_per_stream: 5, is_global_cooldown_enabled: true, global_cooldown_seconds: 60 });
    const u = twitchRewardBody(cleanReward({ title: 'Hydrate', cost: 100 }).value, { forUpdate: true });
    assert.equal(u.is_global_cooldown_enabled, false);
    assert.equal(u.is_max_per_stream_enabled, false);
    const k = kickRewardBody(cleanReward({ title: 'Hydrate', cost: 100, prompt: 'Drink' }, 'kick').value);
    assert.deepEqual(k, { title: 'Hydrate', cost: 100, description: 'Drink', is_enabled: true, is_user_input_required: false, should_redemptions_skip_request_queue: false });
});

test('Twitch create (mocked): POST /channel_points/custom_rewards for the grant\'s own channel; then delete', async () => {
    const t = twitchFake();
    const m = createRewardManager({ twitch: t.twitch, kick: null, channelsOf: async () => chans });
    const r = await m.create(profile, 'twitch', { title: 'Hydrate', cost: 100, cooldownSeconds: 30 });
    assert.equal(r.ok, true);
    assert.equal(r.reward.id, 'new-reward-1');
    assert.equal(r.reward.cooldownSeconds, 30);
    assert.equal(r.reward.manageable, true);
    assert.deepEqual(t.seen[0], { method: 'POST', path: '/channel_points/custom_rewards', query: { broadcaster_id: '900000001' },
        body: { title: 'Hydrate', cost: 100, prompt: '', is_enabled: true, is_user_input_required: false, should_redemptions_skip_request_queue: false, is_global_cooldown_enabled: true, global_cooldown_seconds: 30 } });
    const d = await m.remove(profile, 'twitch', 'new-reward-1');
    assert.equal(d.ok, true);
    assert.deepEqual(t.seen[1], { method: 'DELETE', path: '/channel_points/custom_rewards', query: { broadcaster_id: '900000001', id: 'new-reward-1' }, body: null });
});

test('Twitch list marks which rewards CertiFried may change', async () => {
    const t = twitchFake();
    const m = createRewardManager({ twitch: t.twitch, kick: kickFake().kick, channelsOf: async () => chans });
    const l = await m.list(profile);
    assert.deepEqual(l.twitch.rewards.map((r) => [r.id, r.manageable]), [['ours', true], ['theirs', false]]);
    assert.equal(l.kick.rewards[0].prompt, 'Drink');
});

test('a grant without channel:manage:redemptions: nothing is sent, and the answer is "Reconnect Twitch to enable channel point rewards"', async () => {
    const t = twitchFake({ scopes: ['chat:read'] });
    const m = createRewardManager({ twitch: t.twitch, kick: null, channelsOf: async () => chans });
    const r = await m.create(profile, 'twitch', { title: 'Hydrate', cost: 100 });
    assert.equal(r.ok, false);
    assert.equal(r.status, 409);
    assert.equal(r.message, 'Reconnect Twitch to enable channel point rewards (Connections, Re-approve).');
    assert.equal(t.seen.length, 0);
    assert.equal(reconnectPrompt('twitch', 'channel point rewards', 'channel:manage:redemptions', ['chat:read']), 'Reconnect Twitch to enable channel point rewards.');
    assert.equal(reconnectPrompt('twitch', 'channel point rewards', 'channel:manage:redemptions', SCOPES), null);
});

test('Twitch refusals in plain words: another app\'s reward (403), a duplicate name, the 50-reward limit', async () => {
    const forbidden = twitchFake({ answer: (r) => (r.method === 'DELETE' ? { status: 403, body: { message: 'The ID in broadcaster_id must match the user ID in the access token' } } : null) });
    const m = createRewardManager({ twitch: forbidden.twitch, kick: null, channelsOf: async () => chans });
    const d = await m.remove(profile, 'twitch', 'theirs');
    assert.equal(d.ok, false);
    assert.match(d.message, /only lets the app that made a reward change or delete it/);
    const dup = twitchFake({ answer: (r) => (r.method === 'POST' ? { status: 400, body: { message: 'CREATE_CUSTOM_REWARD_DUPLICATE_REWARD' } } : null) });
    const r = await createRewardManager({ twitch: dup.twitch, channelsOf: async () => chans }).create(profile, 'twitch', { title: 'Hydrate', cost: 1 });
    assert.match(r.message, /already exists/);
    assert.equal(rewardError({ status: 400, message: 'maximum number of rewards reached' }, 'twitch').error, 'limit');
});

test('Kick create and delete (mocked): POST and DELETE /public/v1/channels/rewards on the linked channel', async () => {
    const k = kickFake();
    const m = createRewardManager({ twitch: null, kick: k.kick, channelsOf: async () => chans });
    const r = await m.create(profile, 'kick', { title: 'Hydrate', cost: 10, prompt: 'Drink' });
    assert.equal(r.ok, true);
    assert.equal(r.reward.id, '01HKICKREWARD');
    assert.equal(k.seen[0].method, 'POST');
    assert.equal(k.seen[0].url, 'https://api.kick.com/public/v1/channels/rewards');
    assert.deepEqual(k.seen[0].body, { title: 'Hydrate', cost: 10, description: 'Drink', is_enabled: true, is_user_input_required: false, should_redemptions_skip_request_queue: false });
    const d = await m.remove(profile, 'kick', '01HKICKREWARD');
    assert.equal(d.ok, true);
    assert.equal(k.seen[1].method, 'DELETE');
    assert.equal(k.seen[1].url, 'https://api.kick.com/public/v1/channels/rewards/01HKICKREWARD');
});

test('Kick without channel:rewards:write: "Reconnect Kick to enable channel point rewards", nothing sent; no Kick channel: a clear refusal', async () => {
    const k = kickFake({ scopes: 'chat:write' });
    const m = createRewardManager({ twitch: null, kick: k.kick, channelsOf: async () => chans });
    const r = await m.create(profile, 'kick', { title: 'Hydrate', cost: 10 });
    assert.equal(r.ok, false);
    assert.match(r.message, /^Reconnect Kick to enable channel point rewards/);
    assert.equal(k.seen.length, 0);
    const none = createRewardManager({ twitch: null, kick: k.kick, channelsOf: async () => [chans[0]] });
    assert.match((await none.create(profile, 'kick', { title: 'x', cost: 1 })).message, /Link a Kick channel/);
});

test('rules: live, offline, category, title word and groups decide; only changes are sent; a failure is reported', async () => {
    const r = cleanRules({ rules: [
        { platform: 'twitch', rewardId: 'a', title: 'Live only', mode: 'live' },
        { platform: 'twitch', rewardId: 'b', title: 'Minecraft only', mode: 'category', value: 'Minecraft, Terraria' },
        { platform: 'kick', rewardId: 'c', title: 'Boss', mode: 'group', group: 'Boss Fight' },
        { platform: 'twitch', rewardId: 'd', title: 'Speedrun', mode: 'title', value: 'any%' },
    ], groups: { 'boss-fight': true } }).value;
    assert.equal(r.rules[2].group, 'boss-fight');
    assert.equal(ruleWants(r.rules[0], { live: true }), true);
    assert.equal(ruleWants(r.rules[1], { category: 'terraria' }), true);
    assert.equal(ruleWants(r.rules[1], { category: 'Just Chatting' }), false);
    assert.equal(ruleWants(r.rules[3], { title: 'Any% attempts' }), true);
    assert.equal(ruleWants(r.rules[2], { groups: {} }), null, 'a group never switched is left alone');
    assert.match(cleanRules({ rules: [{ platform: 'twitch', rewardId: 'x', mode: 'category' }] }).errors[0], /needs a category/);

    const t = twitchFake();
    const k = kickFake();
    const m = createRewardManager({ twitch: t.twitch, kick: k.kick, channelsOf: async () => chans });
    let out = await m.applyRules(profile, r, { live: true, category: 'Minecraft', title: 'chill' });
    assert.deepEqual(out.map((x) => [x.rewardId, x.on, x.ok]), [['a', true, true], ['b', true, true], ['c', true, true], ['d', false, true]]);
    assert.deepEqual(t.seen.map((s) => [s.method, s.query.id, s.body.is_enabled]), [['PATCH', 'a', true], ['PATCH', 'b', true], ['PATCH', 'd', false]]);
    assert.deepEqual(k.seen.map((s) => [s.method, s.url.split('/').pop(), s.body.is_enabled]), [['PATCH', 'c', true]]);
    out = await m.applyRules(profile, r, { live: true, category: 'Minecraft', title: 'chill' });
    assert.equal(out.length, 0, 'nothing changed, nothing sent');
    out = await m.applyRules(profile, r, { platform: 'twitch', live: false, category: 'Minecraft', title: 'chill' });
    assert.deepEqual(out.map((x) => [x.rewardId, x.on]), [['a', false]]);
    const bad = createRewardManager({ twitch: twitchFake({ scopes: [] }).twitch, kick: null, channelsOf: async () => chans });
    out = await bad.applyRules(profile, { rules: [r.rules[0]], groups: {} }, { live: true });
    assert.equal(out[0].ok, false);
    assert.match(out[0].error, /Reconnect Twitch/);
});

test('!rewards on|off <group> from chat', () => {
    assert.deepEqual(parseRewardsCommand('!rewards on boss'), { on: true, group: 'boss' });
    assert.deepEqual(parseRewardsCommand('!REWARDS Off Boss'), { on: false, group: 'boss' });
    assert.equal(parseRewardsCommand('!rewards boss'), null);
    assert.equal(parseRewardsCommand('!rewards on two words'), null);
});
