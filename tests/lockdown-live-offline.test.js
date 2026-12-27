import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLockdown, twitchChanges, LIVE_CACHE_GRACE_MS } from '../core/stream-bot/moderation/lockdown.js';
import { cleanModeration, settingsOf, DEFAULT_OFFLINE_NOTICE, DEFAULT_LIVE_NOTICE } from '../core/stream-bot/moderation/settings.js';

/*
 * Lockdown, live and offline (2026-12-27; core/stream-bot/moderation/lockdown.js): open chat when the stream goes live, lock it
 * when the stream ends (after a wait, and only once the last platform has ended), the offline lockdown's own protections, the
 * missed go-live safety net, "Start by itself" limited to live / offline time, the big-raid trigger, "End by itself" off, and the
 * extra Twitch modes. Twitch, chat, the live check and the store are fakes: nothing real is changed and nothing is sent.
 */
let clock = 50_000_000;
const now = () => clock;
const MIN = 60_000;

function fakeTwitch({ current = {} } = {}) {
    const calls = [];
    return {
        calls,
        chatSettingsNow: async () => ({ ...current }),
        chatSettings: async (pid, body) => { calls.push(['chat', body]); },
        shieldNow: async () => false,
        shield: async (pid, on) => { calls.push(['shield', on]); },
        automodLevelNow: async () => 1,
        setAutomodLevel: async (pid, n) => { calls.push(['automod', n]); },
    };
}
const BOTH = [{ platform: 'twitch', platform_user_id: '900', login: 'maple' }, { platform: 'kick', platform_user_id: '700', login: 'maple' }];

function setup({ settings = {}, chans = BOTH, twitch = fakeTwitch(), liveOn = new Set() } = {}) {
    const profile = { id: 7, settings: { moderation: cleanModeration(settings).value } };
    const sent = [];
    const logged = [];
    const raised = [];
    const store = { setSettingsKey: async (pid, k, v) => { profile.settings[k] = v; } };
    // liveOn: the platforms the fake live check reports live right now.
    const liveNow = async (p, { except = null } = {}) => [...liveOn].some((pl) => pl !== except && chans.some((c) => c.platform === pl));
    const lock = createLockdown({ store, control: twitch, channelsOf: async () => chans, settingsOf, liveNow, now,
        sendChat: async (m) => { sent.push(m); return { ok: true }; }, raise: (pid, e) => raised.push(e),
        log: { add: async (pid, row) => { logged.push(row); return logged.length; } }, words: (e) => e.message });
    const reconfigure = (s) => { profile.settings.moderation = cleanModeration(s).value; };
    return { profile, sent, logged, raised, lock, twitch, store, liveOn, liveNow, reconfigure };
}
const offlineOn = (extra = {}) => ({ lockdown: { offline: { liftOnLive: true, lockOnEnd: true, delayMinutes: 0, ...extra } } });

test('defaults: live and offline switches are off, auto may fire any time, it ends by itself, no raid trigger, no new modes', () => {
    const l = cleanModeration({}).value.lockdown;
    assert.equal(l.autoWhen, 'always');
    assert.equal(l.autoEnd, true);
    assert.deepEqual(l.triggers.raid, { on: false, minViewers: 100 });
    assert.equal(l.offline.liftOnLive, false);
    assert.equal(l.offline.lockOnEnd, false);
    assert.equal(l.offline.delayMinutes, 5);
    assert.equal(l.offline.liveNoticeText, DEFAULT_LIVE_NOTICE);
    assert.equal(l.offline.do.noticeText, DEFAULT_OFFLINE_NOTICE);
    assert.equal(l.offline.do.followers, true);
    assert.equal(l.offline.do.slow, false, 'the offline set has its own defaults');
    for (const d of [l.do, l.offline.do]) {
        assert.equal(d.subOnly, false);
        assert.equal(d.uniqueChat, false);
        assert.equal(d.chatDelay, false);
        assert.equal(d.chatDelaySeconds, 2);
    }
});

test('settings are checked: odd chat delays fall back to 2 s, the wait and raid size are clamped, autoWhen is one of three', () => {
    const l = cleanModeration({ lockdown: { autoWhen: 'sometimes', triggers: { raid: { on: '1', minViewers: -5 } },
        do: { chatDelaySeconds: 3 }, offline: { delayMinutes: 9999, do: { chatDelaySeconds: '6', subOnly: 'on' } } } }).value.lockdown;
    assert.equal(l.autoWhen, 'always');
    assert.deepEqual(l.triggers.raid, { on: true, minViewers: 1 });
    assert.equal(l.do.chatDelaySeconds, 2);
    assert.equal(l.offline.delayMinutes, 120);
    assert.equal(l.offline.do.chatDelaySeconds, 6);
    assert.equal(l.offline.do.subOnly, true);
});

test('subscribers-only, unique chat and chat delay: switched on only when off, and put back exactly', () => {
    const cfg = { subOnly: true, uniqueChat: true, chatDelay: true, chatDelaySeconds: 4 };
    let t = twitchChanges({}, cfg);
    assert.deepEqual(t.patch, { subscriber_mode: true, unique_chat_mode: true, non_moderator_chat_delay: true, non_moderator_chat_delay_duration: 4 });
    assert.deepEqual(t.restore, { subscriber_mode: false, unique_chat_mode: false, non_moderator_chat_delay: false });
    t = twitchChanges({ subscriber_mode: true, unique_chat_mode: true, non_moderator_chat_delay: true, non_moderator_chat_delay_duration: 6 }, cfg);
    assert.deepEqual(t.restore, { non_moderator_chat_delay: true, non_moderator_chat_delay_duration: 6 }, 'modes already on stay on');
});

test('the stream ends: the offline lockdown starts with its own protections and notice, and quiet or the longest time never ends it', async () => {
    clock = 51_000_000;
    const s = setup({ settings: offlineOn({ do: { followers: false, subOnly: true, notice: true } }) });
    const r = await s.lock.onEvent(s.profile, { type: 'stream.offline', platform: 'twitch' });
    assert.equal(r.ok, true);
    const st = s.lock.state(7);
    assert.equal(st.on, true);
    assert.equal(st.mode, 'offline');
    assert.equal(st.reason, 'offline');
    assert.deepEqual(s.twitch.calls, [['chat', { subscriber_mode: true }]], 'the offline set, not the wave set');
    assert.deepEqual(s.sent.map((m) => [m.platform, m.text]), [['twitch', DEFAULT_OFFLINE_NOTICE], ['kick', DEFAULT_OFFLINE_NOTICE]]);
    assert.equal(s.raised[0].mode, 'offline');
    for (let h = 0; h < 20; h++) { clock += 60 * MIN; assert.equal(await s.lock.tick(s.profile), null); }
    assert.equal(s.lock.state(7).on, true, 'still on 20 hours later');
});

test('going live opens chat: everything is put back and the go-live notice is said instead of the usual "over" line', async () => {
    clock = 52_000_000;
    const s = setup({ settings: offlineOn({ do: { subOnly: true } }) });
    await s.lock.onEvent(s.profile, { type: 'stream.offline', platform: 'twitch' });
    s.twitch.calls.length = 0;
    s.sent.length = 0;
    clock += 3 * 60 * MIN;
    const e = await s.lock.onEvent(s.profile, { type: 'stream.online', platform: 'twitch' });
    assert.equal(e.ok, true);
    assert.equal(s.lock.state(7).on, false);
    assert.deepEqual(s.twitch.calls, [['chat', { follower_mode: false, subscriber_mode: false }]]);
    assert.deepEqual(s.sent.map((m) => m.text), [DEFAULT_LIVE_NOTICE, DEFAULT_LIVE_NOTICE]);
    assert.equal(s.logged.at(-1).detail.reason, 'went live');
    assert.equal(s.profile.settings.lockdownState, null);
});

test('"Open chat when you go live" also ends a wave or hand-started lockdown; switched off, going live leaves it alone', async () => {
    const s = setup({ settings: { lockdown: { offline: { liftOnLive: true } } } });
    await s.lock.start(s.profile, { reason: 'manual', by: 'mod1' });
    await s.lock.onEvent(s.profile, { type: 'stream.online', platform: 'kick' });
    assert.equal(s.lock.state(7).on, false);
    const off = setup();
    await off.lock.start(off.profile, { reason: 'manual', by: 'mod1' });
    assert.equal(await off.lock.onEvent(off.profile, { type: 'stream.online', platform: 'twitch' }), null);
    assert.equal(off.lock.state(7).on, true);
});

test('the wait: nothing locks before it is over, going live again cancels it, and a restart keeps the wait', async () => {
    clock = 53_000_000;
    const s = setup({ settings: offlineOn({ delayMinutes: 5 }) });
    const r = await s.lock.onEvent(s.profile, { type: 'stream.offline', platform: 'twitch' });
    assert.equal(r.pending, true);
    assert.equal(s.lock.state(7).on, false);
    assert.equal(s.lock.state(7).pendingAt, new Date(53_000_000 + 5 * MIN).toISOString());
    assert.equal(s.profile.settings.lockdownPending.at, 53_000_000 + 5 * MIN, 'kept for a restart');
    assert.deepEqual(s.lock.tickProfiles(), [7], 'the tick visits a waiting profile');
    clock += 4 * MIN;
    assert.equal(await s.lock.tick(s.profile), null);
    // The stream dropped and came back before the wait was over.
    await s.lock.onEvent(s.profile, { type: 'stream.online', platform: 'twitch' });
    assert.equal(s.lock.state(7).pendingAt, undefined);
    assert.equal(s.profile.settings.lockdownPending, null);
    clock += 10 * MIN;
    assert.equal(await s.lock.tick(s.profile), null);
    assert.equal(s.lock.state(7).on, false, 'never locked');
    // A real end; then a restart while it waits; the fresh process locks once the wait is over.
    await s.lock.onEvent(s.profile, { type: 'stream.offline', platform: 'twitch' });
    const fresh = createLockdown({ store: s.store, control: fakeTwitch(), channelsOf: async () => BOTH, settingsOf, liveNow: s.liveNow, now });
    fresh.restore(s.profile);
    assert.ok(fresh.state(7).pendingAt);
    clock += 6 * MIN;
    const st = await fresh.tick(s.profile);
    assert.equal(st.ok, true);
    assert.equal(fresh.state(7).mode, 'offline');
});

test('the wait never trusts a "live" answer older than the stream end; switched off while waiting, nothing locks', async () => {
    clock = 54_000_000;
    const s = setup({ settings: offlineOn({ delayMinutes: 1 }) });
    await s.lock.onEvent(s.profile, { type: 'stream.offline', platform: 'twitch' });
    clock += MIN;
    assert.equal(await s.lock.tick(s.profile), null, 'inside the live-cache grace');
    clock = 54_000_000 + LIVE_CACHE_GRACE_MS;
    assert.equal((await s.lock.tick(s.profile)).ok, true);
    const t = setup({ settings: offlineOn({ delayMinutes: 2 }) });
    await t.lock.onEvent(t.profile, { type: 'stream.offline', platform: 'twitch' });
    t.reconfigure({ lockdown: { offline: { lockOnEnd: false } } });
    clock += 5 * MIN;
    assert.equal(await t.lock.tick(t.profile), null);
    assert.equal(t.lock.state(7).on, false);
});

test('several platforms: chat locks only once the last live one has ended', async () => {
    clock = 55_000_000;
    const s = setup({ settings: offlineOn(), liveOn: new Set(['twitch']) });
    assert.equal(await s.lock.onEvent(s.profile, { type: 'stream.offline', platform: 'kick' }), null, 'Twitch is still live');
    assert.equal(s.lock.state(7).on, false);
    s.liveOn.clear();
    assert.equal((await s.lock.onEvent(s.profile, { type: 'stream.offline', platform: 'twitch' })).ok, true);
});

test('a missed go-live event: the tick sees the stream is live and opens chat, but not on a stale answer right after the end', async () => {
    clock = 56_000_000;
    const s = setup({ settings: offlineOn() });
    await s.lock.onEvent(s.profile, { type: 'stream.offline', platform: 'twitch' });
    s.liveOn.add('twitch');   // the cache still says live just after the end
    clock += 30_000;
    assert.equal(await s.lock.tick(s.profile), null);
    assert.equal(s.lock.state(7).on, true);
    clock += LIVE_CACHE_GRACE_MS;
    const e = await s.lock.tick(s.profile);
    assert.equal(e.ok, true);
    assert.equal(s.logged.at(-1).detail.reason, 'went live');
    // Without "open chat when you go live" the tick leaves it on.
    const k = setup({ settings: { lockdown: { offline: { lockOnEnd: true, delayMinutes: 0 } } } });
    await k.lock.onEvent(k.profile, { type: 'stream.offline', platform: 'twitch' });
    k.liveOn.add('twitch');
    clock += 10 * MIN;
    assert.equal(await k.lock.tick(k.profile), null);
    assert.equal(k.lock.state(7).on, true);
});

test('the stream ends during a wave lockdown: it is swapped for the offline one without an "over" line', async () => {
    clock = 57_000_000;
    const s = setup({ settings: { lockdown: { do: { slow: true, followers: false, notice: false }, offline: { liftOnLive: true, lockOnEnd: true, delayMinutes: 0, do: { followers: true, notice: false } } } } });
    await s.lock.start(s.profile, { reason: 'firstChatters', by: 'CertiFried' });
    assert.equal(s.lock.state(7).mode, 'wave');
    await s.lock.onEvent(s.profile, { type: 'stream.offline', platform: 'twitch' });
    const st = s.lock.state(7);
    assert.equal(st.mode, 'offline');
    assert.deepEqual(st.applied.filter((a) => !a.startsWith('first-time')), ['followers-only']);
    assert.deepEqual(s.twitch.calls.map((c) => c[1]), [{ slow_mode: true, slow_mode_wait_time: 10 }, { slow_mode: false }, { follower_mode: true, follower_mode_duration: 10 }]);
    assert.equal(s.sent.length, 0, 'no notices were switched on, and the swap itself says nothing');
    // A second platform ending later does not start it again.
    assert.equal(await s.lock.onEvent(s.profile, { type: 'stream.offline', platform: 'kick' }), null);
});

test('"Start by itself" can be limited to live or offline time', async () => {
    const wave = (s) => (async () => { for (let i = 0; i < 3; i++) await s.lock.onEvent(s.profile, { type: 'chat.first_words' }); })();
    const cfg = (when) => ({ lockdown: { auto: true, autoWhen: when, triggers: { firstChatters: { on: true, count: 3, seconds: 30 } } } });
    const liveOnly = setup({ settings: cfg('live') });
    await wave(liveOnly);
    assert.equal(liveOnly.lock.state(7).on, false, 'offline, so a live-only lockdown does not start');
    liveOnly.liveOn.add('twitch');
    await wave(liveOnly);
    assert.equal(liveOnly.lock.state(7).on, true);
    const offOnly = setup({ settings: cfg('offline'), liveOn: new Set(['kick']) });
    await wave(offOnly);
    assert.equal(offOnly.lock.state(7).on, false, 'live, so an offline-only lockdown does not start');
    offOnly.liveOn.clear();
    await wave(offOnly);
    assert.equal(offOnly.lock.state(7).on, true);
});

test('a big raid starts a lockdown only when switched on and at the viewer count; never with "Start by itself" off', async () => {
    const s = setup({ settings: { lockdown: { auto: true, triggers: { raid: { on: true, minViewers: 100 } } } } });
    assert.equal(await s.lock.onEvent(s.profile, { type: 'raid', platform: 'twitch', amount: 40 }), null);
    const r = await s.lock.onEvent(s.profile, { type: 'raid', platform: 'twitch', amount: 150 });
    assert.equal(r.ok, true);
    assert.equal(s.lock.state(7).reason, 'raid');
    assert.equal(s.logged[0].detail.reasonText, 'a big raid');
    const off = setup({ settings: { lockdown: { auto: true } } });
    assert.equal(await off.lock.onEvent(off.profile, { type: 'raid', platform: 'twitch', amount: 5000 }), null, 'raid trigger off by default');
    const manualOnly = setup({ settings: { lockdown: { auto: false, triggers: { raid: { on: true, minViewers: 1 } } } } });
    assert.equal(await manualOnly.lock.onEvent(manualOnly.profile, { type: 'raid', platform: 'twitch', amount: 5000 }), null);
});

test('"End by itself" off: a wave lockdown stays on through quiet and past the longest time', async () => {
    clock = 58_000_000;
    const s = setup({ settings: { lockdown: { autoEnd: false, quietMinutes: 1, maxMinutes: 5 } } });
    await s.lock.start(s.profile, { reason: 'manual', by: 'mod1' });
    for (let m = 0; m < 30; m++) { clock += MIN; assert.equal(await s.lock.tick(s.profile), null); }
    assert.equal(s.lock.state(7).on, true);
    assert.equal((await s.lock.end(s.profile, { by: 'mod1' })).ok, true);
});

test('test events and the old behaviour: switches off, the stream ending or starting changes nothing', async () => {
    const s = setup();
    assert.equal(await s.lock.onEvent(s.profile, { type: 'stream.offline', platform: 'twitch' }), null);
    assert.equal(await s.lock.onEvent(s.profile, { type: 'stream.online', platform: 'twitch' }), null);
    assert.equal(s.lock.state(7).on, false);
    assert.equal(s.lock.state(7).pendingAt, undefined);
    assert.deepEqual(s.lock.tickProfiles(), []);
});
