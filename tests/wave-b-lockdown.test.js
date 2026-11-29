import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDetector, createLockdown, kindOf, twitchChanges } from '../core/stream-bot/moderation/lockdown.js';
import { cleanModeration, settingsOf } from '../core/stream-bot/moderation/settings.js';

/*
 * Wave B Lockdown (gap #5; core/stream-bot/moderation/lockdown.js): the detector's triggers, the Twitch chat-mode changes and
 * their exact restore, auto start, the quiet and longest-time ends, Kick / YouTube holding back first-time chatters, a restart.
 * Twitch, chat and the store are fakes: no real chat mode, Shield Mode or AutoMod level changes and nothing is sent to chat.
 */
let clock = 1_000_000;
const now = () => clock;

function fakeTwitch({ current = {}, shieldOn = false, level = 1, refuse = [] } = {}) {
    const calls = [];
    const no = (what) => { if (refuse.includes(what)) throw Object.assign(new Error('missing'), { code: 'missing_scope', missing: [what] }); };
    return {
        calls,
        chatSettingsNow: async () => ({ ...current }),
        chatSettings: async (pid, body) => { no('chat'); calls.push(['chat', body]); },
        shieldNow: async () => shieldOn,
        shield: async (pid, on) => { no('shield'); calls.push(['shield', on]); },
        automodLevelNow: async () => level,
        setAutomodLevel: async (pid, n) => { no('automod'); calls.push(['automod', n]); },
    };
}
function setup({ settings = {}, chans = [{ platform: 'twitch', platform_user_id: '900', login: 'maple' }, { platform: 'kick', platform_user_id: '700', login: 'maple' }], twitch = fakeTwitch() } = {}) {
    const profile = { id: 4, settings: { moderation: cleanModeration(settings).value } };
    const sent = [];
    const raised = [];
    const logged = [];
    const store = { setSettingsKey: async (pid, k, v) => { profile.settings[k] = v; } };
    const lock = createLockdown({ store, control: twitch, channelsOf: async () => chans, settingsOf, now, sendChat: async (m) => { sent.push(m); return { ok: true }; },
        raise: (pid, e) => raised.push(e), log: { add: async (pid, row) => { logged.push(row); return logged.length; } }, words: (e) => e.message });
    return { profile, sent, raised, logged, lock, twitch, store };
}

test('which events feed which window', () => {
    assert.equal(kindOf({ type: 'chat.first_words' }), 'firstChatters');
    assert.equal(kindOf({ type: 'mod.filter' }), 'actions');
    assert.equal(kindOf({ type: 'follow', platform: 'twitch' }), 'follows');
    assert.equal(kindOf({ type: 'follow', platform: 'youtube' }), null);
    assert.equal(kindOf({ type: 'chat' }), 'rate');
    assert.equal(kindOf({ type: 'sub' }), null);
});

test('the detector fires at the count inside the window and is "noisy" from half of it', () => {
    clock = 2_000_000;
    const d = createDetector({ now });
    const triggers = cleanModeration({ lockdown: { triggers: { firstChatters: { on: true, count: 4, seconds: 10 } } } }).value.lockdown.triggers;
    for (let i = 0; i < 2; i++) d.note(1, 'firstChatters');
    let c = d.check(1, triggers);
    assert.equal(c.fire, null);
    assert.equal(c.noisy, true);
    clock += 11_000;
    assert.equal(d.check(1, triggers).counts.firstChatters, 0, 'outside the window');
    for (let i = 0; i < 4; i++) d.note(1, 'firstChatters');
    c = d.check(1, triggers);
    assert.equal(c.fire, 'firstChatters');
});

test('Twitch changes turn on only what was off, and the restore puts back exactly what was there', () => {
    const cfg = { followers: true, followersMinutes: 10, slow: true, slowSeconds: 15, emoteOnly: false };
    let t = twitchChanges({ follower_mode: false, slow_mode: false }, cfg);
    assert.deepEqual(t.patch, { follower_mode: true, follower_mode_duration: 10, slow_mode: true, slow_mode_wait_time: 15 });
    assert.deepEqual(t.restore, { follower_mode: false, slow_mode: false });
    t = twitchChanges({ follower_mode: true, follower_mode_duration: 60, slow_mode: true, slow_mode_wait_time: 5 }, cfg);
    assert.deepEqual(t.restore, { follower_mode: true, follower_mode_duration: 60, slow_mode: true, slow_mode_wait_time: 5 });
});

test('a manual lockdown: chat modes, Shield Mode, AutoMod level, a notice on Twitch and Kick (not YouTube); then everything restored', async () => {
    clock = 3_000_000;
    const chans = [{ platform: 'twitch', platform_user_id: '900', login: 'maple' }, { platform: 'kick', platform_user_id: '700', login: 'maple' }, { platform: 'youtube', platform_user_id: 'UCx', login: 'maple' }];
    const s = setup({ chans, settings: { lockdown: { do: { followers: true, slow: true, shield: true, automodLevel: 3, notice: true, noticeText: 'Locked for a bit.' } } } });
    const r = await s.lock.start(s.profile, { reason: 'manual', by: 'mod1' });
    assert.equal(r.ok, true);
    assert.deepEqual(r.applied, ['followers-only', 'slow mode', 'Shield Mode', 'AutoMod level 3', 'first-time chatters held on Kick and YouTube']);
    assert.deepEqual(s.twitch.calls.map((c) => c[0]), ['chat', 'shield', 'automod']);
    assert.deepEqual(s.sent.map((m) => m.platform), ['twitch', 'kick'], 'no YouTube notice');
    assert.equal(s.profile.settings.lockdownState.on, true, 'kept for a restart');
    assert.equal(s.raised[0].active, true);
    assert.equal((await s.lock.start(s.profile)).already, true);
    s.twitch.calls.length = 0;
    const e = await s.lock.end(s.profile, { by: 'mod1' });
    assert.deepEqual(e.restored, ['chat modes', 'Shield Mode off', 'AutoMod level']);
    assert.deepEqual(s.twitch.calls, [['chat', { follower_mode: false, slow_mode: false }], ['shield', false], ['automod', 1]]);
    assert.equal(s.profile.settings.lockdownState, null);
    assert.equal(s.lock.state(4).on, false);
    assert.equal(s.logged.map((l) => l.action).join(','), 'start,end');
});

test('a missing Twitch scope is reported, not silent; the rest still applies', async () => {
    const s = setup({ twitch: fakeTwitch({ refuse: ['shield'] }), settings: { lockdown: { do: { shield: true } } } });
    const r = await s.lock.start(s.profile, {});
    assert.ok(r.applied.includes('followers-only'));
    assert.equal(r.failed[0].what, 'Shield Mode');
    assert.equal(s.logged[0].detail.failed.length, 1);
});

test('auto start on a wave, then it ends once quiet; and at the longest time even when noisy', async () => {
    clock = 4_000_000;
    const s = setup({ settings: { lockdown: { auto: true, quietMinutes: 2, maxMinutes: 5, triggers: { firstChatters: { on: true, count: 3, seconds: 30 } } } } });
    for (let i = 0; i < 2; i++) assert.equal(await s.lock.onEvent(s.profile, { type: 'chat.first_words' }), null);
    const st = await s.lock.onEvent(s.profile, { type: 'chat.first_words' });
    assert.equal(st.ok, true);
    assert.equal(s.lock.state(4).reason, 'firstChatters');
    clock += 60_000;
    assert.equal(await s.lock.tick(s.profile), null, 'not quiet long enough yet');
    clock += 2 * 60_000;
    const e = await s.lock.tick(s.profile);
    assert.equal(e.ok, true);
    assert.equal(s.lock.state(4).on, false);
    // longest time
    await s.lock.start(s.profile, {});
    for (let m = 0; m < 6; m++) { clock += 60_000; s.lock.detector.note(4, 'firstChatters'); s.lock.detector.note(4, 'firstChatters'); await s.lock.tick(s.profile); }
    assert.equal(s.lock.state(4).on, false, 'ended at maxMinutes');
});

test('auto is off by default: a wave does nothing until it is switched on', async () => {
    const s = setup();
    for (let i = 0; i < 20; i++) await s.lock.onEvent(s.profile, { type: 'chat.first_words' });
    assert.equal(s.lock.state(4).on, false);
});

test('Kick and YouTube: first-time chatters are held only while a lockdown with holdNew is on; a restart keeps the lockdown', async () => {
    const s = setup({ settings: { lockdown: { do: { holdNew: true } } } });
    assert.equal(s.lock.holdNew(4, 'kick'), false);
    await s.lock.start(s.profile, {});
    assert.equal(s.lock.holdNew(4, 'kick'), true);
    assert.equal(s.lock.holdNew(4, 'youtube'), true);
    assert.equal(s.lock.holdNew(4, 'twitch'), false, 'Twitch uses real chat modes');
    const fresh = createLockdown({ store: s.store, control: fakeTwitch(), channelsOf: async () => [], settingsOf, now });
    fresh.restore(s.profile);
    assert.equal(fresh.state(4).on, true, 'the saved state came back');
});
