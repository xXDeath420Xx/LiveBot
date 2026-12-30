/*
 * "Channel points redemption" for one reward: only that reward's automations start, so other redemptions write no run and take
 * nothing from the runs-per-minute limit. Automations saved before the choice existed start for every reward, as they did.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../core/stream-bot/engine.js';
import { validateTrigger } from '../core/stream-bot/conditions.js';
import { normaliseTwitch, registerEventType, isEventType } from '../core/stream-bot/events.js';
import { CONTROL_EVENT_TYPES } from '../core/stream-bot/control/events.js';
import { recreateReward } from '../core/stream-bot/import/apply.js';
import { catalog } from '../dashboard/services/stream-bot-view.js';
import { studioPage } from './fixtures/studio-page.js';

const FIRST = { id: '910b55c8-22b2-4c0e-81f3-000000000001', title: 'First!' };
const SONG = { id: '910b55c8-22b2-4c0e-81f3-000000000002', title: 'Song' };
const redeem = (reward, i = 1) => normaliseTwitch('channel.channel_points_custom_reward_redemption.add', { id: `r${i}`, broadcaster_user_id: '900000001', user_id: `10${i}`, user_login: 'pip', user_name: 'Pip', status: 'unfulfilled', reward: { ...reward, cost: 100 } });
const automation = (id, trigger_config, conditions = []) => ({ id, name: `a${id}`, enabled: true, trigger_type: 'redemption', trigger_config, conditions, actions: [{ type: 'chat.send', platform: 'event', text: `ran ${id}` }] });

function engine(automations) {
    const runs = []; const said = [];
    const store = { enabledAutomationsFor: async (p, type) => automations.filter((a) => a.trigger_type === type),
        createRun: async (r) => { runs.push(r); return runs.length; }, finishRun: async () => {}, touchAutomation: async () => {} };
    const io = { channelsFor: async () => [{ platform: 'twitch', platform_user_id: '900000001', login: 'maple' }], sendChat: async (m) => { said.push(m.text); return { ok: true }; } };
    return { said, runs, engine: createEngine({ store, io, render: async (t) => t }) };
}

test('one redemption starts the automations of its reward only; a redemption nobody listens to starts nothing', async () => {
    const list = [1, 2, 3, 4, 5].map((i) => automation(i, { reward: { id: `910b55c8-22b2-4c0e-81f3-00000000010${i}`, title: `R${i}` } })).concat(automation(9, { reward: FIRST }));
    const { engine: e, said } = engine(list);
    const results = await e.handleEvent({ id: 3, enabled: true }, redeem(FIRST));
    assert.deepEqual([results.length, said], [1, ['ran 9']]);
    assert.equal((await e.handleEvent({ id: 3, enabled: true }, redeem(SONG, 2))).length, 0);
    for (let i = 0; i < 80; i++) await e.handleEvent({ id: 3, enabled: true }, redeem(SONG, i + 3));
    assert.equal(e._state.recent.get(3).length, 1, 'only the run that happened counts towards the limit per minute');
    assert.equal((await e.handleEvent({ id: 3, enabled: true }, redeem({ ...FIRST, title: 'First one here' }, 99))).length, 1, 'a renamed reward is the same reward');
});

test('an automation without the choice starts for every reward and its conditions decide, as before', async () => {
    const { engine: e, said } = engine([automation(1, {}, [{ type: 'text', mode: 'exact', text: 'First!', field: 'reward', caseSensitive: false }]), automation(2, {})]);
    assert.deepEqual((await e.handleEvent({ id: 3, enabled: true }, redeem(SONG))).map((r) => r.status), ['skipped', 'ok']);
    assert.deepEqual((await e.handleEvent({ id: 3, enabled: true }, redeem(FIRST, 2))).map((r) => r.status), ['ok', 'ok']);
    assert.deepEqual(said, ['ran 2', 'ran 1', 'ran 2']);
});

test('what is saved: the reward\'s id and name, nothing else; both channel points triggers have the choice, on Twitch and Kick', () => {
    for (const t of CONTROL_EVENT_TYPES) if (!isEventType(t.type)) registerEventType(t);
    for (const type of ['redemption', 'redemption.updated']) {
        assert.deepEqual(validateTrigger(type, { platforms: ['kick'], reward: { ...FIRST, x: 1 } }).value, { platforms: ['kick'], reward: FIRST }, type);
        for (const none of [undefined, null, '', {}, { id: '' }, { id: '"><script>' }, 'abc']) assert.deepEqual(validateTrigger(type, { reward: none }), { ok: true, errors: [], value: {} });
        assert.equal(catalog().events.find((e) => e.type === type).config[0].kind, 'reward');
    }
});

async function editor(trigger_config, rewards) {
    const saved = [];
    const a = { ...automation(7, trigger_config), id: 7 };
    const p = await studioPage('stream-bot/automation-edit', { locals: { active: 'automations', pageTitle: a.name, profile: { id: 3 }, automation: a,
        editorData: { automation: a, catalog: catalog(), automations: [{ id: 7, name: a.name }], guilds: [], guildChannels: {}, linkedPlatforms: ['twitch'], atLimit: false, max: 200, studio: null } },
    scripts: ['stream-bot.js'], api: { 'GET /stream/bot/api/automations/rewards': rewards, 'PUT /stream/bot/api/automations/7': (url, body) => { saved.push(body); return { ok: true, warnings: [] }; } } });
    const select = () => p.all('#sb-trigger select').find((s) => [...s.options || s.querySelectorAll('option')].some((o) => o.textContent === 'Any reward'));
    return { p, saved, select, labels: () => [...select().querySelectorAll('option')].map((o) => o.textContent) };
}

test('the editor lists the channel\'s rewards and saves the one that was picked; the saved one stays when it cannot be found', async () => {
    const list = { ok: true, rewards: [{ platform: 'twitch', ...FIRST }, { platform: 'twitch', ...SONG }], problem: null };
    const e = await editor({}, list);
    assert.deepEqual(e.labels(), ['Any reward', 'First!', 'Song']);
    e.select().value = SONG.id; e.select().onchange();
    await e.p.submit(e.p.document.querySelector('form'));
    assert.deepEqual(e.saved[0].trigger_config, { reward: SONG });
    e.select().value = ''; e.select().onchange();
    await e.p.submit(e.p.document.querySelector('form'));
    assert.deepEqual(e.saved[1].trigger_config, {}, 'back to any reward');
    const gone = await editor({ reward: { id: 'old', title: 'Old one' } }, list);
    assert.deepEqual([gone.labels().at(-1), gone.select().value], ['Old one (no longer on your channel)', 'old']);
    const down = await editor({ reward: FIRST }, { status: 500 });
    assert.deepEqual([down.labels(), down.select().value], [['Any reward', 'First!'], FIRST.id]);
    assert.match(down.p.document.getElementById('sb-trigger').textContent, /Your rewards could not be read/);
    await down.p.submit(down.p.document.querySelector('form'));
    assert.deepEqual(down.saved[0].trigger_config, { reward: FIRST }, 'saving without the list keeps the choice');
});

test('"Recreate under CertiFried" moves the automations that wait for the old reward, however they were bound', async () => {
    const updated = [];
    const automations = [automation(1, { reward: FIRST }), automation(2, {}, [{ type: 'metadata', path: 'rewardId', op: 'eq', value: FIRST.id }]), automation(3, { reward: SONG })];
    const r = await recreateReward({ profileId: 3, itemId: 1, store: { listAutomations: async () => automations, updateAutomation: async (p, id, a) => { updated.push([id, a.trigger_config, a.conditions]); } },
        importStore: { getItemById: async () => ({ id: 1, kind: 'reward', data: { definition: { kind: 'channel_points', title: 'First!', cost: 1, twitchId: FIRST.id } } }), setItemData: async () => {} },
        deps: { clientId: 'c', token: 't', grant: { twitch_user_id: '900000001', scopes: ['channel:manage:redemptions'] }, fetch: async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: 'new' }] }) }) } });
    assert.deepEqual([r.ok, r.automationsUpdated], [true, 2]);
    assert.deepEqual(updated, [[1, { reward: { id: 'new', title: 'First!' } }, []], [2, {}, [{ type: 'metadata', path: 'rewardId', op: 'eq', value: 'new' }]]]);
});
