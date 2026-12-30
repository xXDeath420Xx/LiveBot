import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openPage } from './fixtures/page-script.js';
import { followReward, createRewardManager } from '../core/stream-bot/effects/rewards.js';
import { copyName } from '../core/stream-bot/copy-name.js';

/*
 * "Make a CertiFried copy" (SBOT-20): Twitch and Kick only let the app that made a reward change it, and the texts sent people to the
 * Import page, which only knows rewards from an import file. Now a locked reward can be made again from the Rewards page. No network.
 */
const profile = { id: 7, settings: {} };
const theirs = { id: 'theirs', title: 'Hydrate', cost: 500, prompt: 'Drink water', enabled: true, paused: false, color: '#00FF00', userInput: true, skipQueue: false, maxPerStream: 5, maxPerUserPerStream: 0, cooldownSeconds: 60, manageable: false };
const ours = { ...theirs, id: 'ours', title: 'Ours', manageable: true };

function manager(rewards, { channel = 'twitch' } = {}) {
    const made = [];
    const api = { allRewards: async () => rewards, createReward: async (_who, body) => { made.push(body); return { id: 'new-1', title: body.title, manageable: true }; } };
    return { made, m: createRewardManager({ twitch: api, kick: api, channelsOf: async () => [{ platform: channel, platform_user_id: '900000001' }] }) };
}

test('a copy has the same settings, another name, and is switched off', async () => {
    const { m, made } = manager([theirs, ours]);
    const r = await m.copy(profile, 'twitch', 'theirs');
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(made, [{ title: 'Hydrate (copy)', cost: 500, prompt: 'Drink water', is_enabled: false, is_user_input_required: true, should_redemptions_skip_request_queue: false,
        background_color: '#00FF00', is_max_per_stream_enabled: true, max_per_stream: 5, is_global_cooldown_enabled: true, global_cooldown_seconds: 60 }]);
    assert.match((await m.copy(profile, 'twitch', 'ours')).message, /needs no copy/);
    assert.equal((await m.copy(profile, 'twitch', 'gone')).status, 404);
    assert.match((await m.copy(profile, 'kick', 'theirs')).message, /Link a Kick channel/);
    assert.equal(made.length, 1);
});

test('the name fits the platform and is not taken yet', async () => {
    assert.equal(copyName('Hydrate', ['hydrate', 'HYDRATE (COPY)'], 45), 'Hydrate (copy 2)');
    assert.equal(copyName('Hydrate (copy)', ['Hydrate', 'Hydrate (copy)'], 45), 'Hydrate (copy 2)', 'a copy of a copy');
    const { m, made } = manager([{ ...theirs, title: 'A reward name that uses all of the 45 letters' }]);
    await m.copy(profile, 'twitch', 'theirs');
    assert.ok(made[0].title.length <= 45 && made[0].title.endsWith(' (copy)'), made[0].title);
});

test('automations that waited for the first reward answer to both; an imported reward that is made again takes over', async () => {
    const wait = (id, value, op = 'eq') => ({ id, trigger_type: 'redemption', conditions: [{ type: 'metadata', path: 'rewardId', op, value }, { type: 'cooldown', seconds: 5 }] });
    const rows = [wait(1, 'theirs'), wait(2, 'other'), { id: 3, trigger_type: 'chat', conditions: [{ type: 'metadata', path: 'rewardId', op: 'eq', value: 'theirs' }] }, wait(4, 'a|theirs', 'in')];
    const store = { listAutomations: async () => rows, updateAutomation: async (pid, id, a) => { rows[rows.findIndex((x) => x.id === id)] = a; } };
    const cond = (id) => { const c = rows.find((x) => x.id === id).conditions[0]; return [c.op, c.value]; };
    rows.push({ id: 5, trigger_type: 'redemption', trigger_config: { reward: { id: 'theirs', title: 'Hydrate' } }, conditions: [] });
    assert.deepEqual(await followReward(store, 7, 'theirs', 'new-1', { also: true }), { changed: 2, tied: 1 });
    assert.equal(rows[4].trigger_config.reward.id, 'theirs', 'a trigger holds one reward: it stays with the first');
    assert.deepEqual([cond(1), cond(2), cond(3), cond(4)], [['in', 'theirs|new-1'], ['eq', 'other'], ['eq', 'theirs'], ['in', 'a|theirs|new-1']]);
    assert.equal(rows[0].conditions[1].type, 'cooldown', 'the other conditions stay');
    assert.equal((await followReward(store, 7, 'theirs', 'new-1', { also: true })).changed, 0, 'nothing is added twice');
    assert.equal((await followReward(store, 7, 'other', 'new-2')).changed, 1);
    assert.deepEqual(cond(2), ['eq', 'new-2']);
    await followReward(store, 7, 'theirs', 'new-3');
    assert.deepEqual(rows[4].trigger_config.reward, { id: 'new-3', title: 'Hydrate' }, 'made again: the trigger goes with it');
});

test('the page: a locked reward has the copy button instead of a rule it could not follow, and says what to do next', async () => {
    const page = await openPage({ view: 'studio-web-rewards', scripts: ['studio-web/common.js', 'studio-web/rewards.js'], routes: {
        'GET /stream/bot/api/rewards': { ok: true, twitch: { ok: true, rewards: [ours, theirs] }, kick: null, rules: { rules: [], groups: {}, chatToggle: true }, abilities: { twitch: { ok: true }, kick: null } },
        'POST /stream/bot/api/rewards/twitch/theirs/copy': { ok: true, reward: { id: 'new-1', title: 'Hydrate (copy)' }, automations: 1, tied: 2 } } });
    const row = (name) => page.$$('#rw-tw .cf-row').find((r) => r.querySelector('.cf-row-label').textContent === name);
    const buttons = (name) => [...row(name).querySelectorAll('button')].map((b) => b.textContent);
    assert.deepEqual(buttons('Ours'), ['Switch off', 'Edit', 'Delete', 'Add a rule']);
    assert.deepEqual(buttons('Hydrate'), ['Make a CertiFried copy']);
    page.answer(false);
    await page.click(row('Hydrate').querySelector('button'));
    assert.equal(page.fetched.filter((f) => f.method === 'POST').length, 0, 'nothing happens without a yes');
    page.answer(true);
    await page.click(row('Hydrate').querySelector('button'));
    assert.match(page.confirms.at(-1), /switched off until you switch it on/);
    const said = page.document.body.textContent;
    assert.match(said, /Made "Hydrate \(copy\)", switched off\. 1 automation that waited for the first one answers to both\. To swap them: delete or rename the first one on Twitch.*2 automations have the first one in the trigger/);
});
