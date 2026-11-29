import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gateDecision, createViewerRules, isTrusted, bannedFrom } from '../core/stream-bot/moderation/viewer-rules.js';
import { parseModCommand, mayRun } from '../core/stream-bot/moderation/commands.js';
import { cleanModeration, featureOfStep } from '../core/stream-bot/moderation/settings.js';
import { trustedFor, gateFor, _setStreamBotForTests } from '../core/stream-bot/moderation/chat-hooks.js';

/*
 * Wave B per-viewer rules (gaps #48, #49, #50): the participation gate, trusted viewers and their commands, feature bans, the chat
 * commands (!lockdown !sweep !ping !timeout) and what the channel bot asks (chat-hooks.js). Fakes only.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const S = (o) => cleanModeration(o).value;
const settings = S({
    gate: { on: true, minAccountDays: 7, minWatchMinutes: 30 },
    trusted: [{ platform: 'twitch', login: 'Helper', commands: ['permit', 'title', 'sweep'], liveOnly: true }, { platform: 'kick', login: 'kickpal', commands: ['ping'], liveOnly: false }],
    bans: [{ platform: 'twitch', login: 'loudone', features: ['tts', 'songs'] }],
});

test('settings: lists are checked, unknown commands and features dropped, limits enforced', () => {
    const v = cleanModeration({ trusted: [{ platform: 'twitch', login: '@Bob', commands: ['permit', 'nuke'] }, { platform: 'mars', login: 'x' }], bans: [{ platform: 'kick', login: 'y', features: ['tts', 'flying'] }] });
    assert.equal(v.ok, false);
    assert.deepEqual(v.value.trusted[0].commands, ['permit']);
    assert.equal(v.value.trusted[0].login, 'bob');
    assert.deepEqual(v.value.bans[0].features, ['tts']);
    assert.equal(cleanModeration({ trusted: Array.from({ length: 60 }, (_, i) => ({ platform: 'twitch', login: `u${i}` })) }).errors.length, 1);
    assert.equal(S({}).gate.on, false, 'the gate is off by default');
    assert.equal(S({}).history.on, false, 'the chat history is off by default');
});

test('the gate: moderators, the broadcaster and the exempt groups pass; too new or too little watch time is held back', () => {
    const g = settings.gate;
    assert.equal(gateDecision({ gate: g, platform: 'twitch', roles: ['moderator'], accountDays: 0, watchMinutes: 0 }).blocked, false);
    assert.equal(gateDecision({ gate: g, platform: 'twitch', roles: ['subscriber'], accountDays: 0, watchMinutes: 0 }).blocked, false);
    assert.equal(gateDecision({ gate: g, platform: 'twitch', roles: [], trusted: true, accountDays: 0 }).blocked, false);
    const r = gateDecision({ gate: g, platform: 'twitch', roles: [], accountDays: 2, watchMinutes: 10 });
    assert.equal(r.blocked, true);
    assert.equal(r.reason, 'Commands need an account at least 7 days old and 30 minutes of watch time here.');
    assert.equal(gateDecision({ gate: g, platform: 'kick', roles: [], accountDays: 2, watchMinutes: 60 }).blocked, false, 'Kick has no account age: only watch time counts');
    assert.equal(gateDecision({ gate: g, platform: 'twitch', roles: [], accountDays: null, watchMinutes: null }).blocked, false, 'unknown data never blocks');
    assert.equal(gateDecision({ gate: { ...g, platforms: ['kick'] }, platform: 'twitch', roles: [], accountDays: 0, watchMinutes: 0 }).blocked, false);
});

test('the live gate reads the account age once a day and the watch time; a lookup error never blocks', async () => {
    let asked = 0;
    let clock = 10 * 86_400_000;
    const rules = createViewerRules({ now: () => clock, accountCreated: async () => { asked++; return new Date(clock - 2 * 86_400_000).toISOString(); }, watchMinutesOf: async () => 45 });
    const p = { id: 1 };
    const user = { id: '55', login: 'newbie', roles: [] };
    const r1 = await rules.gate(p, settings, { platform: 'twitch', user });
    assert.equal(r1.blocked, true);
    assert.deepEqual(r1.need, { accountDays: 7 });
    await rules.gate(p, settings, { platform: 'twitch', user });
    assert.equal(asked, 1, 'cached');
    const broken = createViewerRules({ accountCreated: async () => { throw new Error('Twitch down'); }, watchMinutesOf: async () => { throw new Error('db down'); } });
    assert.equal((await broken.gate(p, settings, { platform: 'twitch', user })).blocked, false);
    clock += 1;
});

test('the run gate: a feature ban skips that feature\'s automations; the gate holds back command-started ones only', async () => {
    const rules = createViewerRules({ accountCreated: async () => '2026-11-22T00:00:00Z', watchMinutesOf: async () => 0, now: () => Date.parse('2026-11-23T00:00:00Z') });
    const tts = { id: 1, actions: [{ type: 'tts.say' }] };
    const reply = { id: 2, actions: [{ type: 'chat.send' }] };
    const ev = (login, message, roles = []) => ({ type: 'chat', platform: 'twitch', user: { id: '9', login, roles }, message });
    assert.equal(featureOfStep('music.command'), 'songs');
    assert.match(await rules.runGate({ id: 1 }, settings, tts, ev('loudone', 'hello')), /feature ban: tts/);
    assert.equal(await rules.runGate({ id: 1 }, settings, reply, ev('loudone', 'hello')), null, 'only the banned feature');
    assert.match(await rules.runGate({ id: 1 }, settings, reply, ev('someone', '!hug')), /participation gate/);
    assert.equal(await rules.runGate({ id: 1 }, settings, reply, ev('someone', 'just chatting')), null, 'plain chat is not a command');
    assert.equal(await rules.runGate({ id: 1 }, settings, reply, { type: 'follow', platform: 'twitch', user: { id: '9' } }), null);
    assert.equal(bannedFrom(settings, 'kick', { login: 'loudone' }, 'tts'), false, 'per platform');
});

test('trusted viewers: per command, live-only honoured, by login or id', () => {
    assert.equal(isTrusted(settings, 'twitch', { login: 'helper' }, 'permit', { live: true }), true);
    assert.equal(isTrusted(settings, 'twitch', { login: 'helper' }, 'permit', { live: false }), false, 'live only');
    assert.equal(isTrusted(settings, 'twitch', { login: 'helper' }, 'lockdown'), false, 'not that command');
    assert.equal(isTrusted(settings, 'kick', { login: 'kickpal' }, 'ping', { live: false }), true);
    assert.equal(isTrusted(settings, 'twitch', { login: 'kickpal' }, 'ping'), false);
});

test('chat commands: parsing, and who may run them', () => {
    assert.deepEqual(parseModCommand('!lockdown'), { cmd: 'lockdown', permission: 'lockdown', args: {} });
    assert.equal(parseModCommand('!lockdown off').cmd, 'unlock');
    assert.deepEqual(parseModCommand('!sweep free followers'), { cmd: 'sweep', permission: 'sweep', args: { phrase: 'free followers' } });
    assert.equal(parseModCommand('!sweep undo').cmd, 'sweep_undo');
    assert.equal(parseModCommand('!sweep x'), null, 'too short');
    assert.deepEqual(parseModCommand('!timeout @Bad_Guy 30'), { cmd: 'timeout', permission: 'timeout', args: { login: 'bad_guy', seconds: 30 } });
    assert.equal(parseModCommand('!ping raid incoming').args.text, 'raid incoming');
    assert.equal(parseModCommand('hello'), null);
    assert.equal(mayRun(settings, 'twitch', { roles: ['moderator'] }, 'lockdown'), true);
    assert.equal(mayRun(settings, 'twitch', { roles: [] , login: 'helper' }, 'sweep', { live: true }), true);
    assert.equal(mayRun(settings, 'twitch', { roles: [], login: 'helper' }, 'lockdown', { live: true }), false);
    assert.equal(mayRun(settings, 'twitch', { roles: [], login: 'random' }, 'ping'), false);
    assert.equal(mayRun(S({ ping: { mods: false } }), 'twitch', { roles: ['moderator'] }, 'ping'), false, 'mod pings can be switched off');
});

test('the channel bot asks: trusted !title / !permit and the gate, with a fake stream bot; errors never block', async () => {
    const profile = { id: 3, enabled: true, settings: { moderation: settings } };
    _setStreamBotForTests(async () => ({
        store: { profilesForChannel: async (pl, id) => (id === '900' ? [{ profileId: 3 }] : []), getProfile: async () => profile },
        io: { streamInfo: async () => ({ live: true }) },
        moderation: { rules: createViewerRules({ accountCreated: async () => new Date().toISOString(), watchMinutesOf: async () => 0 }) },
    }));
    assert.equal(await trustedFor({ platform: 'twitch', channelId: '900', login: 'Helper', command: 'title' }), true);
    assert.equal(await trustedFor({ platform: 'twitch', channelId: '900', login: 'Helper', command: 'game' }), false);
    assert.equal(await trustedFor({ platform: 'twitch', channelId: '111', login: 'Helper', command: 'title' }), false, 'another channel');
    assert.equal((await gateFor({ platform: 'twitch', channelId: '900', userId: '77', login: 'fresh', roles: [] })).blocked, true);
    assert.equal((await gateFor({ platform: 'twitch', channelId: '900', userId: '77', login: 'fresh', roles: ['vip'] })).blocked, false);
    _setStreamBotForTests(async () => { throw new Error('not loaded'); });
    assert.equal(await trustedFor({ platform: 'twitch', channelId: '901', login: 'x', command: 'title' }), false);
    assert.equal((await gateFor({ platform: 'twitch', channelId: '901', login: 'x' })).blocked, false);
});

test('the channel bot is wired: the gate before commands, trusted counts as a moderator for !title / !game only', () => {
    const src = fs.readFileSync(path.join(root, 'services/certifried-bot/command-handler.js'), 'utf8');
    assert.match(src, /const g = await gateFor\(\{ platform, channelId, userId, login: username, roles \}\);\n\s+if \(g\?\.blocked\) return;/);
    assert.match(src, /\['title', 'game'\]\.includes\(command\.key\)/);
    assert.match(src, /isMod: isMod \|\| trusted,/);
    assert.ok(src.indexOf('gateFor(') < src.indexOf('resolveDefenderCommand(commandName)'), 'the gate runs before any command');
    const engine = fs.readFileSync(path.join(root, 'core/stream-bot/engine.js'), 'utf8');
    assert.match(engine, /runGate\(profile, a, go, ev\)/);
});
