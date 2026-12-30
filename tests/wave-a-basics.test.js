import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideAd, snoozeUsed, createAutoAds, SNOOZE_HOLD_MS } from '../core/stream-bot/channel-basics/auto-ads.js';
import { createAutoShoutouts, shoutoutText } from '../core/stream-bot/channel-basics/auto-shoutouts.js';
import { createFirstWave } from '../core/stream-bot/channel-basics/first-wave.js';
import { cleanTags, cleanSegment, createChannelTools } from '../core/stream-bot/channel-basics/channel-tools.js';
import { createBasicsSteps, hms } from '../core/stream-bot/channel-basics/steps.js';
import { cleanGroup, pickMember, runDueGroups } from '../core/stream-bot/channel-basics/timer-groups.js';
import { createSocialChat, socialLine } from '../core/stream-bot/channel-basics/social-chat.js';
import { cleanAutoAds, cleanAutoShoutouts, cleanPublicPage, cleanFirstWave, cleanSocialChat } from '../core/stream-bot/channel-basics/settings.js';
import { buildPublicView } from '../core/stream-bot/channel-basics/public-page.js';
import { STREAM_BOT_SCOPES, REAPPROVE, FORBIDDEN_SCOPES } from '../core/stream-bot/scopes.js';

/*
 * Wave A channel basics with fakes only: no database, no chat, no Twitch; no ad is ever started.
 *   auto ads        the whole policy: off, not live, start of stream, every N minutes, Twitch's own break soon, a snooze someone used,
 *                   hype trains and raids (wait or snooze), the one-minute warning; the tick runs, warns, runs and records
 *   auto shoutouts  once per stream, first chat and raids, Twitch's 2-minute native shoutout queue, Kick chat only
 *   first-wave VIP  the first N non-VIP chatters while live, removed again at offline
 *   tags / schedule Twitch's tag rules, schedule segments and the Helix calls with their scopes; whispers
 *   steps           Whisper a viewer, Set the stream tags, Stopwatch on stream (count up, pause, lap, restore)
 *   timer groups    one member per interval in turn, the group's settings, skipped members
 *   social posts    one chat line per post even when several feeds see it; only while live
 */
const MIN = 60_000;
const NOW = Date.parse('2026-11-23T20:00:00Z');
const cfg = (o = {}) => ({ ...cleanAutoAds({ enabled: true, everyMin: 30, length: 90, warn: false, startAfterMin: 10, ...o }).value });

test('scopes: wave A adds schedule, whispers and channel:bot, each with a re-approve label; never a forbidden one', () => {
    for (const s of ['channel:manage:schedule', 'user:manage:whispers', 'channel:bot']) {
        assert.ok(STREAM_BOT_SCOPES.includes(s), s);
        assert.ok(REAPPROVE.some((r) => r.scope === s), `re-approve ${s}`);
    }
    for (const s of FORBIDDEN_SCOPES) assert.ok(!STREAM_BOT_SCOPES.includes(s));
});

test('auto ads: the policy', () => {
    const live = { live: true, startedAt: new Date(NOW - 120 * MIN).toISOString() };
    const sched = (o = {}) => ({ nextAdAt: null, lastAdAt: new Date(NOW - 45 * MIN).toISOString(), length: 90, snoozes: 3, ...o });
    assert.equal(decideAd({ now: NOW, cfg: cfg({ enabled: false }), ...live, schedule: sched() }).action, 'none');
    assert.equal(decideAd({ now: NOW, cfg: cfg(), live: false, schedule: sched() }).reason, 'not live');
    assert.equal(decideAd({ now: NOW, cfg: cfg(), ...live, schedule: null }).action, 'none', 'no schedule read: never guess');
    assert.equal(decideAd({ now: NOW, cfg: cfg(), live: true, startedAt: new Date(NOW - 5 * MIN).toISOString(), schedule: sched({ lastAdAt: null }) }).reason, 'the stream started a moment ago');
    assert.equal(decideAd({ now: NOW, cfg: cfg(), ...live, schedule: sched({ lastAdAt: new Date(NOW - 20 * MIN).toISOString() }) }).reason, 'the last break was recent', 'Twitch\'s last break counts');
    assert.equal(decideAd({ now: NOW, cfg: cfg(), ...live, schedule: sched(), state: { lastRunAt: NOW - 10 * MIN } }).reason, 'the last break was recent', 'our own last break counts');
    assert.equal(decideAd({ now: NOW, cfg: cfg(), ...live, schedule: sched({ nextAdAt: new Date(NOW + 3 * MIN).toISOString() }) }).reason, 'Twitch\'s own break is coming up');
    assert.equal(decideAd({ now: NOW, cfg: cfg(), ...live, schedule: sched({ nextAdAt: new Date(NOW + 20 * MIN).toISOString() }) }).action, 'run', 'Twitch\'s break far away: ours runs');
    assert.equal(decideAd({ now: NOW, cfg: cfg(), ...live, schedule: sched() }).action, 'run');
    // a snooze someone used holds ours for 10 minutes
    assert.equal(decideAd({ now: NOW, cfg: cfg(), ...live, schedule: sched(), state: { snoozeSeenAt: NOW - 2 * MIN } }).reason, 'the ad break was snoozed');
    assert.equal(decideAd({ now: NOW, cfg: cfg(), ...live, schedule: sched(), state: { snoozeSeenAt: NOW - SNOOZE_HOLD_MS - 1 } }).action, 'run');
    assert.equal(snoozeUsed(3, 2), true); assert.equal(snoozeUsed(2, 3), false); assert.equal(snoozeUsed(null, 2), false);
    // hype trains and raids
    assert.equal(decideAd({ now: NOW, cfg: cfg(), ...live, schedule: sched(), busyUntil: NOW + MIN }).reason, 'paused for a hype train or raid');
    assert.equal(decideAd({ now: NOW, cfg: cfg({ pauseForHype: false }), ...live, schedule: sched(), busyUntil: NOW + MIN }).action, 'run');
    assert.equal(decideAd({ now: NOW, cfg: cfg({ snoozeForHype: true }), ...live, schedule: sched({ nextAdAt: new Date(NOW + MIN).toISOString() }), busyUntil: NOW + MIN }).action, 'snooze');
    assert.notEqual(decideAd({ now: NOW, cfg: cfg({ snoozeForHype: true }), ...live, schedule: sched({ nextAdAt: new Date(NOW + MIN).toISOString(), snoozes: 0 }), busyUntil: NOW + MIN }).action, 'snooze', 'no snooze left');
    // the warning comes first, the break a minute later
    const w = cfg({ warn: true });
    assert.equal(decideAd({ now: NOW, cfg: w, ...live, schedule: sched() }).action, 'warn');
    assert.equal(decideAd({ now: NOW, cfg: w, ...live, schedule: sched(), state: { warnedAt: NOW - 20_000 } }).action, 'none');
    assert.equal(decideAd({ now: NOW, cfg: w, ...live, schedule: sched(), state: { warnedAt: NOW - 61_000 } }).action, 'run');
});

test('auto ads: the tick warns, runs a fake ad, records it, notices a snooze, and pauses after a raid', async () => {
    let t = NOW;
    const calls = [];
    let schedule = { nextAdAt: null, lastAdAt: NOW - 60 * MIN, length: 90, snoozes: 3, snoozeRefreshAt: null };
    const store = { getProfile: async () => ({ id: 7, settings: { autoAds: cfg({ warn: true }) } }) };
    const io = { channelsFor: async () => [{ platform: 'twitch', platform_user_id: '900000001', login: 'maplehollow_tv' }], sendChat: async (m) => { calls.push(['chat', m.text]); return { ok: true }; } };
    const streamInfo = { get: async () => ({ live: true, startedAt: new Date(NOW - 120 * MIN).toISOString() }) };
    const helix = { startAd: async (pid, len) => { calls.push(['ad', pid, len]); return { length: len }; } };
    const twitch = { adSchedule: async () => ({ ...schedule }), snoozeAd: async () => { calls.push(['snooze']); return { snoozes: 2 }; } };
    const ads = createAutoAds({ store, helix, twitch, io, streamInfo, now: () => t });
    assert.equal((await ads.one(7)).action, 'warn');
    assert.match(calls.shift()[1], /ad break starts in about a minute/);
    t += 30_000;
    assert.equal((await ads.one(7)).action, 'none');
    t += 31_000;
    assert.equal((await ads.one(7)).action, 'run');
    assert.deepEqual(calls.shift(), ['ad', 7, 90]);
    t += 5 * MIN;
    assert.equal((await ads.one(7)).reason, 'the last break was recent');
    schedule = { ...schedule, snoozes: 2 };   // someone pressed snooze on Twitch
    t += 40 * MIN;
    assert.equal((await ads.one(7)).reason, 'the ad break was snoozed');
    t += 11 * MIN;
    ads.onPublish(7, { platform: 'twitch', type: 'raid' });
    assert.equal((await ads.one(7)).reason, 'paused for a hype train or raid');
    assert.equal(calls.filter((c) => c[0] === 'ad').length, 0, 'no second ad');
    assert.ok(ads.status(7).at);
    // a grant without the scope: nothing runs, the reason says reconnect
    const noScope = createAutoAds({ store, helix, twitch: { adSchedule: async () => { throw Object.assign(new Error('x'), { code: 'missing_scope' }); } }, io, streamInfo, now: () => t });
    assert.match((await noScope.one(7)).reason, /Reconnect Twitch/);
});

test('auto shoutouts: once per stream, first chat and raids, the 2-minute native queue, Kick chat only', async () => {
    const t = NOW;
    const sent = [];
    const native = [];
    const list = [{ login: 'wren', platform: 'twitch', message: '' }, { login: 'birchbark', platform: 'kick', message: 'Go see {name} at {url}!' }];
    const store = { getProfile: async () => ({ id: 7, settings: { autoShoutouts: cleanAutoShoutouts({ enabled: true, list, native: true }).value } }) };
    const io = { channelsFor: async () => [{ platform: 'twitch', platform_user_id: '9', login: 'maple' }, { platform: 'kick', platform_user_id: '44', login: 'maple' }], sendChat: async (m) => { sent.push([m.platform, m.login, m.text]); return { ok: true }; } };
    const helix = { shoutout: async (pid, login) => { native.push([login, t]); return {}; } };
    const so = createAutoShoutouts({ store, io, helix, isLive: async () => true, gapMs: 50 });
    const chat = (login, platform = 'twitch', channelId = '9') => ({ platform, type: 'chat', channelId, user: { login, name: login[0].toUpperCase() + login.slice(1) } });
    assert.equal(await so.onPublish(7, chat('someone')), null, 'not on the list');
    const r = await so.onPublish(7, chat('wren'));
    assert.equal(r.text, 'Go give Wren a follow: https://twitch.tv/wren');
    assert.deepEqual(sent.pop(), ['twitch', 'maple', 'Go give Wren a follow: https://twitch.tv/wren']);
    assert.equal(await so.onPublish(7, chat('wren')), null, 'once per stream');
    assert.equal(await so.onPublish(7, { ...chat('wren'), type: 'raid' }), null, 'a raid later in the same stream too');
    await so.drain();
    assert.equal(native.length, 1);
    const k = await so.onPublish(7, chat('birchbark', 'kick', '44'));
    assert.equal(k.text, 'Go see Birchbark at https://kick.com/birchbark!');
    assert.equal(k.native, false, 'Kick has no native shoutout');
    await so.onPublish(7, { platform: 'twitch', type: 'stream.online', channelId: '9' });
    assert.ok(await so.onPublish(7, chat('wren')), 'a new stream starts a new list');
    await so.drain();
    // the native queue keeps the gap between shoutouts
    const so2 = createAutoShoutouts({ store: { getProfile: async () => ({ settings: { autoShoutouts: cleanAutoShoutouts({ enabled: true, native: true, list: [{ login: 'a1' }, { login: 'b2' }] }).value } }) },
        io, helix: { shoutout: async (pid, login) => { native.push([login, Date.now()]); } }, isLive: async () => true, gapMs: 40 });
    native.length = 0;
    await so2.onPublish(8, chat('a1')); await so2.onPublish(8, chat('b2'));
    await so2.drain();
    assert.equal(native.length, 2);
    assert.ok(native[1][1] - native[0][1] >= 35, 'the second waited for the gap');
    assert.equal(shoutoutText(null, { login: 'x' }, 'kick'), 'Go give x a follow: https://kick.com/x');
});

test('auto shoutouts: not in an offline chat; the first line once the stream is on still counts', async () => {
    const store = { getProfile: async () => ({ id: 7, settings: { autoShoutouts: cleanAutoShoutouts({ enabled: true, native: false, list: [{ login: 'wren' }, { login: 'finch' }, { login: 'jay' }] }).value } }) };
    let live = false; const asked = [];
    const so = createAutoShoutouts({ store, io: { channelsFor: async () => [], sendChat: async () => ({ ok: true }) }, helix: {}, isLive: async (...a) => { asked.push(a); if (live instanceof Error) throw live; return live; } });
    const ev = (login, type = 'chat') => ({ platform: 'twitch', type, channelId: '9', user: { login, name: login } });
    assert.equal(await so.onPublish(7, ev('wren')), null); assert.equal(await so.onPublish(7, ev('finch', 'raid')), null);
    assert.equal(await so.onPublish(7, ev('nobody')), null); assert.deepEqual(asked, [[7, 'twitch', '9'], [7, 'twitch', '9']], 'the platform is asked for listed channels only');
    live = true;
    assert.equal((await so.onPublish(7, ev('wren'))).sent, true, 'the offline line did not use it up');
    assert.equal(await so.onPublish(7, ev('wren')), null);
    await so.onPublish(7, { platform: 'twitch', type: 'stream.online', channelId: '9' });
    assert.equal((await Promise.all([so.onPublish(7, ev('wren')), so.onPublish(7, ev('wren'))])).filter(Boolean).length, 1, 'two lines at the same moment are one shoutout');
    live = new Error('Twitch did not answer');
    assert.equal(await so.onPublish(7, ev('jay')), null, 'not known: a chat line waits for the next one');
    assert.equal((await so.onPublish(7, ev('jay', 'raid'))).sent, true, 'a raid comes once, so it is not lost');
});

test('first-wave VIPs: the first N viewers while live (not mods or VIPs), removed at offline; nothing when offline', async () => {
    let settings = { firstWaveVip: { ...cleanFirstWave({ enabled: true, count: 2 }).value, added: [] } };
    const vip = [];
    const store = { getProfile: async () => ({ id: 7, settings }), setSettingsKey: async (pid, k, v) => { settings = { ...settings, [k]: v }; } };
    const twitch = { vip: async (pid, uid, add) => { vip.push([uid, add]); } };
    const io = { channelsFor: async () => [{ platform: 'twitch', platform_user_id: '9', login: 'maple' }], sendChat: async () => ({ ok: true }) };
    let live = true;
    const fw = createFirstWave({ store, twitch, io, isLive: async () => live });
    const chat = (id, roles = []) => ({ platform: 'twitch', type: 'chat', channelId: '9', user: { id, login: `u${id}`, name: `U${id}`, roles } });
    await fw.onPublish(7, chat('1', ['moderator']));
    await fw.onPublish(7, chat('2', ['vip']));
    await fw.onPublish(7, chat('3'));
    await fw.onPublish(7, chat('3'));
    await fw.onPublish(7, chat('4'));
    await fw.onPublish(7, chat('5'));
    assert.deepEqual(vip, [['3', true], ['4', true]]);
    assert.equal(settings.firstWaveVip.added.length, 2);
    const off = await fw.onPublish(7, { platform: 'twitch', type: 'stream.offline', channelId: '9' });
    assert.deepEqual(off, { removed: 2, left: 0 });
    assert.deepEqual(vip.slice(2), [['3', false], ['4', false]]);
    live = false;
    await fw.onPublish(7, chat('6'));
    assert.equal(vip.length, 4, 'offline chat adds nobody');
});

test('tags, schedule segments, whispers: the rules and the Helix calls', async () => {
    assert.deepEqual(cleanTags('English cozy  #Farming english').value, ['English', 'cozy', 'Farming']);
    assert.equal(cleanTags('two words-here').ok, false);
    assert.equal(cleanTags(Array.from({ length: 11 }, (_, i) => `t${i}`)).ok, false);
    const seg = cleanSegment({ startTime: '2026-12-01T19:00:00Z', timezone: 'Europe/London', durationMin: 180, recurring: true, title: 'Farm', categoryId: '123' });
    assert.deepEqual(seg.value, { start_time: '2026-12-01T19:00:00Z', timezone: 'Europe/London', duration: '180', is_recurring: true, title: 'Farm', category_id: '123' });
    assert.equal(cleanSegment({ startTime: 'x', timezone: 'Nowhere/Land', durationMin: 10 }).errors.length, 3);
    assert.deepEqual(cleanSegment({ canceled: true }, { partial: true }).value, { is_canceled: true });
    const calls = [];
    const helix = { call: async (pid, method, path, o) => {
        const me = { userId: '900000001' };
        calls.push({ method, path, query: typeof o.query === 'function' ? o.query(me) : o.query, body: o.body, need: o.need });
        if (path === '/schedule' && method === 'GET') return { data: { data: { segments: [{ id: 'seg1', start_time: '2026-12-01T19:00:00Z', end_time: '2026-12-01T22:00:00Z', title: 'Farm', is_recurring: true, category: { id: '1', name: 'Stardew' } }], vacation: null } } };
        if (path === '/channels' && method === 'GET') return { data: { data: [{ tags: ['English'] }] } };
        return { data: { data: { segments: [{ id: 'seg2', start_time: '2026-12-02T19:00:00Z' }] } } };
    } };
    const tools = createChannelTools({ helix });
    assert.deepEqual((await tools.getTags(7)).tags, ['English']);
    await tools.setTags(7, ['Cozy', 'English']);
    assert.deepEqual(calls.at(-1), { method: 'PATCH', path: '/channels', query: { broadcaster_id: '900000001' }, body: { tags: ['Cozy', 'English'] }, need: ['channel:manage:broadcast'] });
    assert.equal((await tools.schedule(7)).segments[0].category.name, 'Stardew');
    await tools.addSegment(7, { startTime: '2026-12-02T19:00:00Z', timezone: 'UTC', durationMin: 60 });
    assert.deepEqual(calls.at(-1).need, ['channel:manage:schedule']);
    await tools.editSegment(7, 'seg1', { canceled: true });
    assert.deepEqual(calls.at(-1).query, { broadcaster_id: '900000001', id: 'seg1' });
    await tools.deleteSegment(7, 'seg1');
    assert.equal(calls.at(-1).method, 'DELETE');
    await assert.rejects(tools.editSegment(7, 'bad id!', {}), /not a schedule entry/);
    await tools.whisper(7, '555', 'Your code is 1234');
    assert.deepEqual(calls.at(-1), { method: 'POST', path: '/whispers', query: { from_user_id: '900000001', to_user_id: '555' }, body: { message: 'Your code is 1234' }, need: ['user:manage:whispers'] });
    const notFound = createChannelTools({ helix: { call: async () => { throw Object.assign(new Error('nf'), { status: 404 }); } } });
    assert.deepEqual(await notFound.schedule(7), { segments: [], vacation: null }, 'no schedule yet');
});

test('steps: whisper, tags and the stopwatch (count up, pause, lap, frames for a reloaded page, restore)', async () => {
    let t = NOW;
    const frames = [];
    const settings = {};
    const hub = { dispatch: async (d) => { frames.push(d); return { status: 'sent', id: frames.length }; } };
    const store = { setSettingsKey: async (pid, k, v) => { settings[k] = v; } };
    const tools = { whisper: async (pid, to, m) => { frames.push(['whisper', to, m]); }, getTags: async () => ({ tags: ['English'] }), setTags: async (pid, tags) => { frames.push(['tags', tags]); } };
    const helix = { userByLogin: async (pid, l) => ({ id: '555', name: l }) };
    const s = createBasicsSteps({ tools, hub, store, helix, now: () => t });
    const step = (type) => s.steps.find((x) => x.type === type);
    const run = (type, raw, ev = { platform: 'twitch', user: { id: '42', name: 'Wren' } }) => {
        const out = {}; const errs = [];
        step(type).validate(raw, out, (e) => errs.push(e));
        assert.deepEqual(errs, [], `${type} valid`);
        return step(type).execute(out, { profile: { id: 7 }, ev, render: async (x) => x, runId: 1 });
    };
    assert.equal((await run('chat.whisper', { message: 'hi' })).detail, 'whispered Wren');
    assert.deepEqual(frames.pop(), ['whisper', '42', 'hi']);
    assert.equal((await run('chat.whisper', { to: 'birch', message: 'code' })).status, 'ok');
    assert.equal((await run('chat.whisper', { message: 'x' }, { platform: 'kick', user: { id: '1' } })).status, 'skipped', 'no Twitch viewer');
    assert.equal((await run('stream.tags', { mode: 'add', tags: 'Cozy' })).detail, 'tags: English, Cozy');
    assert.equal((await run('stream.tags', { mode: 'remove', tags: 'english' })).detail, 'tags: (none)');
    const errs = []; step('stream.tags').validate({ mode: 'set', tags: 'not valid!' }, {}, (e) => errs.push(e));
    assert.equal(errs.length, 1);
    // stopwatch
    assert.equal((await run('overlay.stopwatch', { mode: 'start', name: 'run', label: 'Any%' })).status, 'ok');
    t += 65_000;
    await run('overlay.stopwatch', { mode: 'lap', name: 'run' });
    const lap = frames.at(-1).params;
    assert.equal(lap.up, true); assert.equal(lap.lap, '1:05'); assert.equal(lap.name, 'sw-run');
    assert.equal(lap.actionType, undefined);
    assert.equal(frames.at(-1).actionType, 'overlay.countdown', 'drawn by the countdown code');
    await run('overlay.stopwatch', { mode: 'pause', name: 'run' });
    t += 600_000;
    const v = await s.vars.values({ profileId: 7, template: '{stopwatch.time}' });
    assert.equal(v['stopwatch.time'], '1:05', 'paused: the time stands still');
    await run('overlay.stopwatch', { mode: 'resume', name: 'run' });
    t += 10_000;
    assert.equal((await s.vars.values({ profileId: 7, template: '{stopwatch.time}' }))['stopwatch.time'], '1:15');
    assert.equal(s.framesFor(7, { id: 3 }).length, 1, 'a page that reloads gets it again');
    assert.equal(settings.stopwatches[0].name, 'run');
    // restore after a restart: the time it was down counts while running
    const s2 = createBasicsSteps({ tools, hub, store, helix, now: () => t + 30_000 });
    const db = { query: async () => [[{ id: 7, sw: JSON.stringify(settings.stopwatches) }]] };
    assert.equal(await s2.restore(db), 1);
    assert.equal((await s2.vars.values({ profileId: 7, template: '{stopwatch.time}' }))['stopwatch.time'], '', 'no stopwatch changed yet after a restart');
    assert.equal(s2.framesFor(7, null)[0].params.left, 75 + 30);
    assert.equal(hms(3725), '1:02:05');
});

test('timer groups: one member per interval in turn, the group\'s settings, switched-off members skipped', async () => {
    const v = cleanGroup({ name: 'Socials', intervalMin: 15, timerIds: [3, 4, 99] }, { ownTimerIds: new Set([3, 4]) });
    assert.equal(v.ok, false);
    assert.equal(cleanGroup({ name: '', intervalMin: 0 }).errors.length, 2);
    const members = [{ id: 3, is_enabled: 1 }, { id: 4, is_enabled: 0 }, { id: 5, is_enabled: 1 }];
    assert.equal(pickMember(members, { next_index: 0 }).member.id, 3);
    assert.equal(pickMember(members, { next_index: 1 }).member.id, 5, 'the switched-off one is skipped');
    assert.equal(pickMember(members, { next_index: 2 }).member.id, 3);
    assert.equal(pickMember([], {}), null);
    // the minute job's part
    const group = { id: 1, profile_id: 7, interval_min: 15, min_chat_lines: 3, only_live: 1, platforms: 'twitch', rotation: 'rotate', next_index: 1, enabled: 1 };
    const writes = [];
    const pool = { query: async (sql, params) => {
        if (/FROM `stream_bot_timer_groups` WHERE enabled = 1/.test(sql)) return [[group]];
        if (/WHERE t.group_id = \?/.test(sql)) return [[{ id: 3, profile_id: 7, is_enabled: 1, message: 'a', only_live: 0, min_chat_lines: 0, platforms: 'all' }, { id: 5, profile_id: 7, is_enabled: 1, message: 'b', only_live: 0, min_chat_lines: 0, platforms: 'all' }]];
        writes.push([sql, params]); return [{ affectedRows: 1 }];
    } };
    const fired = [];
    const r = await runDueGroups({ pool, fireRow: async (row) => { fired.push(row); return { sent: true, nextIndex: 0 }; }, timerStore: { markSent: async (id) => writes.push(['member', id]) } });
    assert.equal(r.sent, 1);
    assert.equal(fired[0].id, 5, 'the next one in turn');
    assert.equal(fired[0].only_live, 1, 'the group\'s live gate');
    assert.equal(fired[0].min_chat_lines, 3);
    assert.equal(fired[0].platforms, 'twitch');
    assert.ok(writes.some((w) => /UPDATE `stream_bot_timer_groups` SET last_sent_at/.test(w[0]) && w[1][0] === 0), 'the group moves on');
    const none = await runDueGroups({ pool, fireRow: async () => ({ sent: false }) });
    assert.equal(none.sent, 0, 'held back (not live, chat lines): the group is checked again next minute');
});

test('social posts in chat: matched accounts, one line per post across feeds, only while live', async () => {
    const sent = [];
    let live = true;
    const db = { query: async () => [[{ id: 7, sc: JSON.stringify(cleanSocialChat({ enabled: true, sources: [{ kind: 'bluesky', handle: '@Maple.bsky.social' }], template: 'New: {name} {url}' }).value) }]] };
    const io = { channelsFor: async () => [{ platform: 'twitch', platform_user_id: '9', login: 'maple' }, { platform: 'kick', platform_user_id: '44', login: 'maple' }], sendChat: async (m) => { sent.push([m.platform, m.text]); return { ok: true }; } };
    const sc = createSocialChat({ db, io, streamInfo: { get: async () => ({ live }) } });
    const post = { kind: 'bluesky', handle: 'maple.bsky.social', name: 'Maple', url: 'https://bsky.app/profile/maple/post/1' };
    assert.deepEqual(await sc.announce(post), { sent: 2 });
    assert.deepEqual(sent[0], ['twitch', 'New: Maple https://bsky.app/profile/maple/post/1']);
    assert.deepEqual(await sc.announce(post), { sent: 0 }, 'a second server\'s feed: no second line');
    assert.deepEqual(await sc.announce({ ...post, handle: 'someone.else' }), { sent: 0 });
    live = false;
    assert.deepEqual(await sc.announce({ ...post, url: 'https://bsky.app/profile/maple/post/2' }), { sent: 0 }, 'offline');
    assert.equal(socialLine('{kind}: {title}', { kind: 'youtube', title: 'Ep 1' }), 'YouTube uploads: Ep 1');
});

test('settings cleaners and the public view hold nothing private', () => {
    assert.equal(cleanAutoAds({ everyMin: 5, length: 45 }).errors.length, 2);
    assert.equal(cleanAutoShoutouts({ list: [{ login: 'bad name' }] }).ok, false);
    const pp = cleanPublicPage({ public: true, hidden: '!secret raid', about: 'Hi' }).value;
    assert.match(pp.key, /^[A-Za-z0-9_-]{16}$/);
    assert.deepEqual(pp.hidden, ['secret', 'raid']);
    assert.equal(cleanPublicPage({ public: true }, pp).value.key, pp.key, 'the address stays');
    assert.notEqual(cleanPublicPage({ public: true, newKey: true }, pp).value.key, pp.key, 'New address');
    const view = buildPublicView({ profile: { displayName: 'Maple', settings: { publicPage: pp, tipLinks: { public: false, key: 'x'.repeat(16) } } },
        channels: [{ platform: 'twitch', login: 'maple', display_name: 'Maple' }, { platform: 'youtube', login: null, display_name: 'Maple YT' }],
        commandSets: [{ platform: 'twitch', channel: 'maple', on: true, prefix: '!', commands: [{ name: 'lurk', aliases: [], description: 'x', cooldown: 30 }] }, { platform: 'kick', channel: 'm', on: false, commands: [{ name: 'a' }] }] });
    assert.equal(view.commandSets.length, 1, 'a channel with chat commands off lists nothing');
    assert.equal(view.tipsUrl, null, 'the tip page only when it is public');
    assert.equal(view.youtubeLinked, true);
    assert.ok(!JSON.stringify(view).includes(pp.key), 'the key is not in the view');
});
