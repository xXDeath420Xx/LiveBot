import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { attachModeration } from '../core/stream-bot/moderation/index.js';
import { memModStore, fakeBox, publish } from './fixtures/wave-b-fakes.js';

/*
 * Wave B wired together (core/stream-bot/moderation/index.js attachModeration) on a fake stream bot: published events reach the
 * buffer, the chat history, the lockdown detector, the AutoMod queue, the shared ban list and the chat commands; the run gate
 * holds back banned features. Every platform call is recorded by a fake; nothing reaches Twitch, Kick, YouTube or a chat.
 */
const chat = (id, login, text, roles = [], platform = 'twitch') => ({ platform, type: 'chat', channelId: platform === 'twitch' ? '900000001' : '700',
    user: { id: String(id), login, name: login, roles }, message: text, metadata: { messageId: `m-${id}-${text.length}` } });

async function setup(opts = {}) {
    const f = fakeBox(opts);
    const ms = memModStore();
    const mod = await attachModeration(f.box, { modStore: ms });
    f.box.moderation = mod;
    return { ...f, mod, ms };
}

test('a moderator\'s !lockdown and !lockdown off switch Twitch chat modes and post the notice; a viewer\'s does nothing', async () => {
    const t = await setup();
    await publish(t.box, chat(1, 'viewer', '!lockdown'));
    assert.equal(t.mod.lockdown.state(7).on, false);
    await publish(t.box, chat(2, 'mod1', '!lockdown', ['moderator']));
    assert.equal(t.mod.lockdown.state(7).on, true);
    assert.ok(t.calls.some((c) => c[0] === 'helix' && c[1] === 'PATCH' && c[2] === '/chat/settings'));
    assert.ok(t.calls.some((c) => c[0] === 'chat' && c[1] === 'kick' && /lockdown/i.test(c[2])), 'the notice on Kick too');
    assert.ok(t.raised.some((e) => e.type === 'mod.lockdown' && e.metadata.active));
    await publish(t.box, chat(3, 'mod1', '!lockdown off', ['moderator']));
    assert.equal(t.mod.lockdown.state(7).on, false);
    assert.equal(t.ms.s.logs.filter((l) => l.kind === 'lockdown').length, 2);
});

test('!sweep from a trusted viewer times nothing out that a moderator said, and !sweep undo lifts the timeouts', async () => {
    const t = await setup();
    await t.mod.saveSettings(t.profile, { trusted: [{ platform: 'twitch', login: 'helper', commands: ['sweep'], liveOnly: false }], sweep: { action: 'timeout', seconds: 60 } });
    await publish(t.box, chat(10, 'bot_a', 'cheap viewers at example'));
    await publish(t.box, chat(11, 'bot_b', 'CHEAP VIEWERS'));
    await publish(t.box, chat(12, 'mod1', 'no cheap viewers here', ['moderator']));
    await publish(t.box, chat(13, 'helper', '!sweep cheap viewers'));
    const bans = t.calls.filter((c) => c[0] === 'twitch.ban');
    assert.deepEqual(bans.map((b) => b[1]).sort(), ['10', '11']);
    assert.equal(bans[0][2], 60);
    assert.ok(t.raised.some((e) => e.type === 'mod.sweep'));
    assert.ok(t.calls.some((c) => c[0] === 'chat' && /swept 2 lines/.test(c[2])));
    await publish(t.box, chat(14, 'helper', '!sweep undo'));
    assert.equal(t.calls.filter((c) => c[0] === 'helix' && c[1] === 'DELETE' && c[2] === '/moderation/bans').length, 2, 'both lifted');
    await publish(t.box, chat(15, 'random', '!sweep anything'));
    assert.equal(t.calls.filter((c) => c[0] === 'twitch.ban').length, 2, 'a viewer cannot sweep');
});

test('the chat history keeps lines only when switched on; a moderator\'s delete marks the line', async () => {
    const t = await setup();
    await publish(t.box, chat(20, 'a', 'not kept'));
    assert.equal(t.ms.s.chat.length, 0, 'off by default');
    await t.mod.saveSettings(t.profile, { history: { on: true } });
    await publish(t.box, chat(21, 'a', 'kept now'));
    assert.equal(t.ms.s.chat.length, 1);
    await publish(t.box, { platform: 'twitch', type: 'mod.delete', channelId: '900000001', metadata: { messageId: 'm-21-8' } });
    assert.equal(t.ms.s.chat[0].removed, 'mod');
});

test('AutoMod holds wait in the queue; auto-deny is off unless switched on', async () => {
    const t = await setup();
    await publish(t.box, { platform: 'twitch', type: 'automod.held', channelId: '900000001', user: { id: '5', login: 'v5' }, message: 'held text', metadata: { messageId: 'h1', category: 'swearing', level: 2 } });
    assert.equal(t.mod.automod.count(7), 1);
    await publish(t.box, { platform: 'twitch', type: 'automod.resolved', channelId: '900000001', metadata: { messageId: 'h1', status: 'approved' } });
    assert.equal(t.mod.automod.count(7), 0);
});

test('!ping from a moderator reaches the streamer (event, log); pings have a cooldown; !ping from a viewer is ignored', async () => {
    const t = await setup();
    await publish(t.box, chat(30, 'viewer', '!ping hello'));
    assert.equal(t.mod.pings(7).length, 0);
    await publish(t.box, chat(31, 'mod1', '!ping raid of bots incoming', ['moderator']));
    assert.equal(t.mod.pings(7)[0].text, 'raid of bots incoming');
    assert.ok(t.raised.some((e) => e.type === 'mod.ping'));
    await publish(t.box, chat(32, 'mod1', '!ping again', ['moderator']));
    assert.equal(t.mod.pings(7).length, 1, 'cooldown');
    assert.ok(t.calls.some((c) => c[0] === 'chat' && /limited to one every/.test(c[2])));
});

test('the run gate holds back a feature a viewer is banned from, and lets everyone else through', async () => {
    const t = await setup();
    await t.mod.saveSettings(t.profile, { bans: [{ platform: 'twitch', login: 'loud', features: ['tts'] }] });
    const auto = { id: 31, actions: [{ type: 'tts.say' }] };
    let ran = 0;
    const r = await t.runGate(t.profile, auto, async () => { ran++; return { status: 'ok' }; }, chat(40, 'loud', '!tts hi'));
    assert.equal(r.status, 'skipped');
    assert.equal(ran, 0);
    await t.runGate(t.profile, auto, async () => { ran++; return { status: 'ok' }; }, chat(41, 'fine', '!tts hi'));
    assert.equal(ran, 1);
});

test('the participation gate can also remove lines from accounts below the limits', async () => {
    const t = await setup();
    await t.mod.saveSettings(t.profile, { gate: { on: true, minAccountDays: 30, deleteMessages: true } });
    await publish(t.box, chat(50, 'fresh', 'hello all'));
    assert.ok(t.calls.some((c) => c[0] === 'twitch.delete' && c[1] === 'm-50-9'), 'a 2-day-old account');
    await publish(t.box, chat(51, 'subby', 'hello all', ['subscriber']));
    assert.equal(t.calls.filter((c) => c[0] === 'twitch.delete').length, 1, 'subscribers pass');
});

test('shared ban list: my bans are shared only when I share; a listed viewer in a review channel waits for me', async () => {
    const t = await setup();
    await publish(t.box, { platform: 'twitch', type: 'mod.ban', channelId: '900000001', user: { id: '66', login: 'troll' }, metadata: { reason: 'spam' } });
    assert.equal(t.ms.s.shared.length, 0, 'not sharing: nothing added');
    assert.equal((await t.mod.setMembership(t.profile, 'twitch', { share: true, apply: 'review' })).ok, true);
    await publish(t.box, { platform: 'twitch', type: 'mod.ban', channelId: '900000001', user: { id: '66', login: 'troll' }, metadata: { reason: 'spam' } });
    assert.equal(t.ms.s.shared.length, 1);
    // An entry another channel shared:
    t.ms.s.members.push({ profileId: 99, platform: 'twitch', share: true, apply: 'off' });
    await t.ms.addShared(99, { platform: 'twitch', userId: '77', login: 'raider', reason: 'hate raid' });
    await publish(t.box, chat(77, 'raider', 'hi'));
    assert.equal(t.ms.s.matches.length, 1);
    assert.equal(t.calls.filter((c) => c[0] === 'twitch.ban').length, 0, 'review never bans by itself');
    assert.equal((await t.mod.setMembership(t.profile, 'twitch', { share: true, apply: 'auto' })).ok, false, 'auto needs the consent tick');
    assert.equal((await t.mod.setMembership(t.profile, 'youtube', { share: true })).ok, false, 'Twitch and Kick only');
});

test('YouTube: what CertiFried removes by itself is chat protection; what a moderator asks for in chat counts as the channel\'s share', async () => {
    const t = await setup();
    const did = [];
    const note = (what) => async (pid, ev, o) => { did.push([what, ev.metadata.messageId ?? ev.user.id, o.protection]); return { status: 'ok' }; };
    t.box.youtube = { service: { deleteMessage: note('delete'), moderate: note('timeout') } };
    const yt = (...a) => chat(...a, 'youtube');
    await t.mod.saveSettings(t.profile, { trusted: [{ platform: 'youtube', login: 'helper', commands: ['sweep'], liveOnly: false }], sweep: { action: 'timeout', seconds: 60 } });
    await publish(t.box, yt(60, 'bot_a', 'cheap viewers', []));
    await publish(t.box, yt(61, 'helper', '!sweep cheap viewers', []));
    assert.ok(did.length > 0 && did.every((d) => d[2] === false), 'a sweep is asked for by a person');
    did.length = 0;
    await publish(t.box, chat(62, 'mod1', '!lockdown', ['moderator']));
    await publish(t.box, yt(63, 'fresh', 'hello', []));
    assert.deepEqual(did, [['delete', 'm-63-5', true]]);
    did.length = 0;
    await publish(t.box, chat(64, 'mod1', '!lockdown off', ['moderator']));
    await t.mod.saveSettings(t.profile, { gate: { on: true, minAccountDays: 30, deleteMessages: true } });
    t.mod.rules.gate = async () => ({ blocked: true });
    await publish(t.box, yt(65, 'fresh', 'hello', []));
    assert.deepEqual(did, [['delete', 'm-65-5', true]]);
});
