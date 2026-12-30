import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import './fixtures/stream-bot-steps.js';
import { validateActions } from '../core/stream-bot/actions.js';
import { isEventType } from '../core/stream-bot/events.js';
import { parseStreamerbot, SB_TRIGGERS } from '../core/stream-bot/import/streamerbot.js';
import { SB_SUBACTION_NAMES } from '../core/stream-bot/import/streamerbot-types.js';
import { convertEffects, parseFirebot } from '../core/stream-bot/import/firebot.js';
import { buildPlan } from '../core/stream-bot/import/mapper.js';
import { applyPlan } from '../core/stream-bot/import/apply.js';

/*
 * Import, SBOT-9: actions of Streamer.bot that run or switch other actions, its triggers, and the Firebot effects and events that
 * gained a match. Whole (made-up) export files through the parser, the mapper and applyPlan, on stores kept in memory.
 */
const code = (name) => Number(Object.keys(SB_SUBACTION_NAMES).find((k) => SB_SUBACTION_NAMES[k] === name));
const sub = (name, fields = {}) => ({ id: 'x', index: 0, enabled: true, weight: 0, type: code(name), ...fields });
const msg = (text) => sub('Message', { text, useBot: true });
const action = (id, name, subs, triggers = [], more = {}) => ({ id, name, enabled: true, group: '', subActions: subs.map((s, index) => ({ ...s, index })), triggers, ...more });
const planOf = (data, over = {}) => buildPlan([parseStreamerbot({ exported: { data } })], {
    channels: [{ platform: 'twitch', platformUserId: '900000001' }], channelBots: [{ id: 12, platform: 'twitch', channelId: '900000001' }], builtins: new Set(), ...over,
});
const named = (plan, name) => plan.items.find((i) => i.name === name);

const PARTY = () => ({
    commands: [{ id: 'c1', command: '!party', enabled: true, sources: 1 }, { id: 'c2', command: '!rules', enabled: true, sources: 1 }],
    actions: [
        action('a1', 'Party', [sub('Action', { actionId: 'a2', runImmedately: true }), sub('LogicIf', { input: '%rawInput%', operation: 0, value: 'rules', subActions: [
            { type: 99901, subActions: [sub('Action', { actionId: 'a3' })] }, { type: 99902, subActions: [sub('Action', { actionId: 'a4' }), sub('SetActionState', { actionId: 'a2', state: 1 })] }] })],
        [{ id: 't1', type: 401, commandId: 'c1', enabled: true }]),
        action('a2', 'Confetti', [sub('CreateStreamMarker', { description: 'party' })]),
        action('a3', 'Rules', [msg('Be kind')], [{ id: 't2', type: 401, commandId: 'c2', enabled: true }]),
        action('a4', 'Code only', [sub('ExecuteCode', {})]),
        action('a5', 'By hand', [msg('hi')]),
    ],
});

test('"Run action" is linked to whatever the action became, inside an if too; an action only others run becomes an automation', () => {
    const plan = planOf(PARTY());
    const confetti = named(plan, 'Confetti');
    assert.equal(confetti.target.system, 'automation');
    assert.equal(confetti.target.draft.trigger_type, 'webhook.in');
    assert.match(confetti.target.draft.trigger_config.hook.key, /^[A-Za-z0-9_-]{24,64}$/, 'an address of its own');
    assert.equal(named(plan, 'By hand').status, 'skipped', 'nothing runs it');
    assert.equal(named(plan, '!rules').target.system, 'channel_command');
    const party = named(plan, '!party').target.draft.actions;
    assert.deepEqual(party[0], { type: 'automation.run', automationId: null, _ref: { source: 'streamerbot', kind: 'action', sourceId: 'a2' } });
    assert.deepEqual(party[2].then, [{ type: 'chat.send', platform: 'twitch', text: 'Be kind' }], 'a channel command cannot be run, so its reply is sent');
    assert.deepEqual(party[2].else, [{ type: 'automation.state', automationId: null, state: 'off', _ref: { source: 'streamerbot', kind: 'action', sourceId: 'a2' } }]);
    assert.match(named(plan, '!party').why.join(' '), /"Run action" step \("Code only"\) was left out, because that action was not brought over/);
});

test('turning a command on or off follows what the command became', () => {
    const toggle = (commandId) => sub('SetCommandState', { commandId, state: 1 });
    const plan = planOf({
        commands: [{ id: 'c1', command: '!rules\n!law', sources: 1 }, { id: 'c2', command: '!roll', sources: 1 }, { id: 'c3', command: '!off', sources: 1 }],
        actions: [action('a1', 'Rules', [msg('Be kind')], [{ id: 't1', type: 401, commandId: 'c1' }]),
            action('a2', 'Roll', [sub('GetRandomNumber', { randomType: 0, min: 1, max: 6 }), msg('%randomNumber%')], [{ id: 't2', type: 401, commandId: 'c2' }]),
            action('a3', 'Off', [toggle('c1'), toggle('c2')], [{ id: 't3', type: 401, commandId: 'c3' }])],
    });
    assert.deepEqual(named(plan, '!off').target.draft.actions, [
        { type: 'command.state', command: 'rules', platform: 'all', state: 'off' },
        { type: 'automation.state', automationId: null, state: 'off', _ref: { source: 'streamerbot', kind: 'command', sourceId: 'c2' } },
    ]);
    assert.match(named(plan, '!off').why.join(' '), /changes !rules only/);
});

/** The automation store and the import store applyPlan writes to, in memory. */
function memory() {
    const autos = new Map();
    const rows = new Map();
    let n = 0;
    const store = {
        countAutomations: async () => autos.size, listAutomations: async () => [...autos.values()],
        getAutomation: async (pid, id) => autos.get(Number(id)) || null,
        createAutomation: async (pid, a) => { autos.set(++n, { ...a, id: n, enabled: false }); return n; },
        updateAutomation: async (pid, id, a) => { autos.set(id, { ...autos.get(id), ...a, id }); },
    };
    const importStore = {
        createImport: async () => 1, finishImport: async () => {},
        listItems: async () => [...rows.values()], getItem: async (pid, source, kind, sourceId) => rows.get(`${source}|${kind}|${sourceId}`) || null,
        upsertItem: async (pid, it) => { const k = `${it.source}|${it.kind}|${it.sourceId}`; rows.set(k, { id: rows.get(k)?.id || rows.size + 1, source: it.source, kind: it.kind, source_id: String(it.sourceId), target_kind: it.targetKind, target_ref: it.targetRef, data: it.data || null, import_id: it.importId }); },
        setItemData: async (pid, id, data) => { for (const r of rows.values()) if (r.id === id) r.data = data; },
        channelCommandByName: async () => null, insertChannelCommand: async () => 77, channelCommandExists: async () => true,
    };
    return { store, importStore, autos, byName: (s) => [...autos.values()].find((a) => a.name === s) };
}

test('saved: the steps point at the automations made in the same import, also inside an if; the address stays on a second import', async () => {
    const m = memory();
    const run = () => applyPlan({ ...m, profileId: 1, plan: planOf(PARTY()), categories: ['commands', 'automations'] });
    await run();
    const confetti = m.byName('Streamer.bot: Confetti');
    const party = m.byName('Streamer.bot: !party');
    assert.deepEqual(party.actions[0], { type: 'automation.run', automationId: confetti.id });
    assert.deepEqual(party.actions[2].else, [{ type: 'automation.state', automationId: confetti.id, state: 'off' }]);
    assert.equal(party.enabled, false);
    const key = confetti.trigger_config.hook.key;
    const again = await run();
    assert.deepEqual([...new Set(again.results.map((r) => r.result))], ['already'], 'the same file again changes nothing');
    assert.equal(m.byName('Streamer.bot: Confetti').trigger_config.hook.key, key);
});

test('sounds of Streamer.bot actions are listed as files to upload; queues come along', () => {
    const b = parseStreamerbot({ exported: { data: { queues: [{ id: 'q1', name: 'Alerts', blocking: true }], commands: [],
        actions: [action('a1', 'Horn', [sub('PlaySound', { soundFile: 'C:\\Sounds\\horn.mp3', volume: 1 })], [{ id: 't1', type: 101, enabled: true }], { queue: 'q1' })] } } });
    assert.deepEqual(b.media, [{ path: 'C:\\Sounds\\horn.mp3', kind: 'sound', usedBy: 'Horn' }]);
    assert.deepEqual(b.automations[0].trigger.config.queue, { name: 'Alerts', blocking: true });
    assert.deepEqual(named(buildPlan([b], {}), 'Horn').target.draft.trigger_config.queue, { name: 'Alerts', blocking: true });
});

test('Streamer.bot triggers: every mapped one exists here, and first words is the first message of the stream', () => {
    const own = new Set(['command', 'timer']);
    assert.deepEqual(Object.values(SB_TRIGGERS).map((t) => t[1]).filter((t) => t && !own.has(t) && !isEventType(t)), []);
    const plan = planOf({ commands: [], actions: [action('a1', 'Hello', [msg('Welcome %user%')], [{ id: 't1', type: 120 }]), action('a2', 'Prime', [msg('Thanks')], [{ id: 't2', type: 477 }])] });
    assert.equal(named(plan, 'Hello').target.draft.trigger_type, 'chat.arrived');
    assert.deepEqual(named(plan, 'Prime').target.draft.conditions, [{ type: 'metadata', path: 'from', op: 'eq', value: 'prime' }]);
});

test('Firebot: whispers, moderation, speech, a list of effects, and the events that have a trigger here', () => {
    const c = convertEffects([
        { type: 'firebot:chat', message: 'Your code: 1', whisper: '$user' }, { type: 'firebot:modTimeout', username: '$user', time: 60, reason: 'caps' }, { type: 'firebot:modban', action: 'Unban', username: 'maplefan' },
        { type: 'firebot:modmod', action: 'Unmod', username: '$target' }, { type: 'firebot:modpurge', username: '' }, { type: 'firebot:text-to-speech', text: '$user is here' },
        { type: 'firebot:run-effect-list', listType: 'custom', effectList: { list: [{ type: 'firebot:clip' }] } }, { type: 'firebot:run-effect-list', listType: 'preset', presetListId: 'p1' },
    ], { counters: new Map() });
    assert.deepEqual(c.actions, [
        { type: 'chat.whisper', to: '', message: 'Your code: 1' },
        { type: 'mod.timeout', platform: 'event', who: 'event', viewer: '', seconds: 60, reason: 'caps' },
        { type: 'mod.unban', platform: 'event', who: 'named', viewer: 'maplefan' },
        { type: 'mod.moderator', platform: 'event', who: 'named', viewer: '{arg1}', change: 'remove' },
        { type: 'tts.say', text: '{user.name} is here', voice: '', dropCommand: 'yes' },
        { type: 'stream.clip' },
    ]);
    assert.deepEqual(validateActions(c.actions, {}).errors, []);
    assert.deepEqual(c.gaps.map((g) => g.gap), ['mod.timeout', 'flow.list']);
    const ev = (eventId, i) => ({ id: `e${i}`, name: eventId, sourceId: 'twitch', eventId, active: true, effects: { list: [{ type: 'firebot:clip' }] } });
    const files = new Map([['events/events.json', Buffer.from(JSON.stringify({ mainEvents: ['viewer-arrived', 'first-time-chat', 'whisper', 'gift-sub-upgraded', 'title-changed'].map(ev), groups: {} }))]]);
    const b = parseFirebot({ files });
    assert.deepEqual(b.dropped, []);
    assert.deepEqual(b.automations.map((a) => a.trigger.type), ['chat.arrived', 'chat.first_words', 'whisper', 'sub.upgrade', 'stream.updated']);
    assert.deepEqual(b.automations[3].trigger.conditions, [{ type: 'metadata', path: 'from', op: 'eq', value: 'gift' }]);
    assert.equal(b.automations[4].trigger.config.what, 'title');
});
