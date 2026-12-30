import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import './fixtures/stream-bot-steps.js';
import { parseStreamElements } from '../core/stream-bot/import/streamelements.js';
import { parseNightbot } from '../core/stream-bot/import/nightbot.js';
import { buildPlan } from '../core/stream-bot/import/mapper.js';
import { createImportStore } from '../core/stream-bot/import/apply.js';
import { createImportService } from '../core/stream-bot/import/index.js';
import { parseOptions } from '../services/certifried-bot/command-options.js';

/*
 * Import, SBOT-33: how a StreamElements command answers (reply, mention, whisper) and when (only live or offline) become the options
 * channel commands have here, commands for regulars use the group "regulars", messages sent in turn stay in turn, and a cooldown that
 * was for the whole chat is said to count for each viewer now. Made-up commands; no database, no network.
 */
const ctx = (over = {}) => ({
    channels: [{ platform: 'twitch', platformUserId: '900000001' }], channelBots: [{ id: 12, platform: 'twitch', channelId: '900000001' }], builtins: new Set(['lurk']), ...over,
});
const se = (command, over = {}) => ({ _id: command, command, reply: 'Hello there', aliases: [], keywords: [], cooldown: { user: 0, global: 0 }, accessLevel: 100, enabled: true, enabledOnline: true, enabledOffline: true, type: 'say', cost: 0, ...over });
const plan = (list, over) => buildPlan([parseStreamElements(list)], ctx(over));
const named = (p, name) => p.items.find((i) => i.name === name);

test('StreamElements: reply style and live or offline become the options of the channel command, and nothing is reported as changed', () => {
    const p = plan([se('a'), se('b', { type: 'reply' }), se('c', { type: 'mention', enabledOffline: false }), se('d', { type: 'whisper', enabledOnline: false }), se('e', { enabledOnline: false, enabledOffline: false })]);
    assert.equal(named(p, '!a').target.options, null);
    const b = named(p, '!b');
    assert.deepEqual([b.status, b.why, b.target.system, b.target.options.reply, b.target.options.when], ['as_is', [], 'channel_command', 'reply', 'any']);
    assert.deepEqual([named(p, '!c').target.options.reply, named(p, '!c').target.options.when], ['mention', 'live']);
    assert.deepEqual([named(p, '!d').target.options.reply, named(p, '!d').target.options.when], ['whisper', 'offline']);
    assert.equal(named(p, '!e').sourceOn, false, 'off while live and off while offline is off');
    assert.equal(named(p, '!e').target.options, null);
});

test('the same for a command that becomes an automation: its steps answer that way and it has the live condition', () => {
    const vip = { accessLevel: 400 };
    const p = plan([se('r', { ...vip, type: 'reply', enabledOffline: false }), se('w', { ...vip, type: 'whisper' }), se('m', { ...vip, type: 'mention' }), se('n', { ...vip, type: 'mention', reply: 'Hi ${user}' })]);
    const draft = (n) => named(p, n).target.draft;
    assert.deepEqual(draft('!r').actions, [{ type: 'chat.reply', text: 'Hello there' }]);
    assert.deepEqual(draft('!r').conditions, [{ type: 'role', roles: ['vip'], mode: 'any' }, { type: 'stream.live', state: 'live' }]);
    assert.deepEqual(draft('!w').actions, [{ type: 'chat.whisper', to: '', message: 'Hello there' }]);
    assert.ok(named(p, '!w').why.includes('Whispers work on Twitch only'));
    assert.equal(draft('!m').actions[0].text, '@{user.name} Hello there');
    assert.equal(draft('!n').actions[0].text, 'Hi {user.name}', 'the name is not said twice');
});

test('a ready-made command keeps its own way of answering, and the preview says so', () => {
    const p = plan([se('lurk', { type: 'reply' })]);
    assert.equal(named(p, '!lurk').target.system, 'readymade_reply');
    assert.ok(named(p, '!lurk').why.includes('It answered as a reply in StreamElements: set that for !lurk on the Commands page'), named(p, '!lurk').why.join(' | '));
});

test('cooldowns: a channel command\'s cooldown counts per viewer, so one for the whole chat is a change', () => {
    const p = plan([se('g', { cooldown: { global: 30, user: 0 } }), se('u', { cooldown: { global: 0, user: 30 } }), se('x', { cooldown: { global: 5, user: 30 } })]);
    assert.deepEqual(named(p, '!g').why, ['Its cooldown was for the whole chat; here it counts for each viewer']);
    assert.deepEqual([named(p, '!u').status, named(p, '!u').target.cooldown], ['as_is', 30]);
    assert.deepEqual(named(p, '!x').why, ['Its two cooldowns became one for each viewer (the longer)']);
});

test('messages StreamElements sent in turn stay in turn', () => {
    const t = { _id: 't', name: 'Socials', enabled: true, chatLines: 5, messages: ['One', 'Two'], interval: { online: 15, offline: 30 }, onlineEnabled: true, offlineEnabled: false };
    const it = plan([t]).items.find((i) => i.category === 'timers');
    assert.deepEqual([it.target.timer.rotation, it.target.timer.messages], ['rotate', ['One', 'Two']]);
    assert.ok(!it.why.some((w) => /random/i.test(w)));
});

test('commands for regulars use the group "regulars" when there is one; without it they stay with moderators and VIPs', () => {
    const nb = (regulars) => parseNightbot({ nightbot: { commands: [{ _id: '1', name: '!fan', message: 'Thanks $(user)', coolDown: 5, userLevel: 'regular' }], timers: [], regulars } });
    const fan = [{ _id: 'r', name: 'maplefan_88', displayName: 'MapleFan_88', provider: 'twitch' }];
    const group = [{ type: 'group', group: 'regulars', op: 'in' }, { type: 'cooldown', scope: 'global', seconds: 5 }];
    const conds = (bundles, over) => named(buildPlan(bundles, ctx(over)), '!fan').target.draft.conditions;
    assert.deepEqual(conds([nb(fan)]), group, 'the list is in this import');
    assert.deepEqual(conds([nb([])], { regulars: true }), group, 'or the group has people in it already');
    assert.deepEqual(conds([nb([])])[0], { type: 'role', roles: ['moderator', 'vip'], mode: 'any' }, 'an empty group would shut everyone out');
    assert.deepEqual(conds([nb([{ ...fan[0], provider: 'youtube' }])])[0].type, 'role', 'YouTube names go into no group');
    assert.deepEqual(conds([nb(fan)], { withoutRegulars: true })[0].type, 'role', 'nor when the streamer leaves Regulars unticked');
    assert.match(named(buildPlan([nb(fan)], ctx()), '!fan').why.join(' '), /Put your moderators and VIPs in it too/);
    const both = buildPlan([nb(fan), parseStreamElements([se('se', { accessLevel: 300 })])], ctx());
    assert.deepEqual(named(both, '!se').target.draft.conditions, [group[0]], 'StreamElements regulars share the group');
});

test('saving: the options go into the command\'s own column, and a command without any is written as before', async () => {
    const sent = [];
    const db = { query: async (sql, params) => { sent.push([sql.replace(/\s+/g, ' '), params]); return [{ insertId: 5 }]; } };
    const store = createImportStore({ db });
    const cmd = { channelId: 12, name: 'b', response: 'Hello', cooldown: 0, modOnly: false, broadcasterOnly: false, createdBy: 'Imported from StreamElements' };
    await store.insertChannelCommand({ ...cmd, options: named(plan([se('b', { type: 'reply', enabledOffline: false })]), '!b').target.options });
    assert.match(sent[0][0], /created_by, cmd_options\) VALUES/);
    const o = parseOptions(sent[0][1].at(-1));
    assert.deepEqual([o.reply, o.when], ['reply', 'live']);
    await store.insertChannelCommand(cmd);
    assert.doesNotMatch(sent[1][0], /cmd_options/);
    assert.equal(sent[1][1].length, 7);
});

test('the service tells the mapper whether the group exists, and whether Regulars is ticked', async () => {
    const importStore = {
        channelBotsFor: async () => [{ id: 12, platform: 'twitch', channelId: '900000001' }], hasGroup: async (pid, g) => g === 'regulars', createImport: async () => 1, finishImport: async () => {},
        listItems: async () => [], getItem: async () => null, upsertItem: async () => {}, setItemData: async () => {},
    };
    const made = [];
    const store = { listChannels: async () => [{ platform: 'twitch', platform_user_id: '900000001', login: 'maplehollow_tv' }], countAutomations: async () => 0, getAutomation: async () => null,
        createAutomation: async (pid, a) => { made.push(a); return made.length; } };
    const svc = createImportService({ store, importStore, db: { query: async () => [[]] }, activity: async () => {} });
    await svc.upload(1, { name: 'nightbot.json', buffer: Buffer.from(JSON.stringify({ _total: 1, status: 200, commands: [{ _id: '1', name: '!fan', message: 'Hi', coolDown: 0, userLevel: 'regular' }] })) });
    await svc.run(1, { categories: ['commands'] });
    assert.deepEqual(made[0].conditions, [{ type: 'group', group: 'regulars', op: 'in' }]);
});
