/*
 * Goal overlays that show a real number (SBOT-44): what each platform says and why not, the total growing with new followers between two
 * reads, tiers that run once, the streamer's own goal on Twitch, and the goal's page, which says where the number comes from and when.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createChannelTotals } from '../core/stream-bot/channel-totals.js';
import { createKickApi } from '../core/stream-bot/kick-api.js';
import { createYouTubeApi } from '../core/stream-bot/youtube/api.js';
import { createOverlayService } from '../core/stream-bot/overlays/service.js';
import { createGoalNumbers } from '../core/stream-bot/overlays/goal-numbers.js';
import { GOAL_CHOICES, defaultConfig, validateConfig } from '../core/stream-bot/overlays/config.js';
import { overlayPage, studioPage } from './fixtures/studio-page.js';

const MIN = 60_000;

test('totals: read once in two minutes, a failed read keeps the last number and says why, a platform that is not linked is no error', async () => {
    let t = 1e12; let asked = 0; let answer = async () => ({ data: { total: 990 } });
    const store = { listChannels: async () => [{ platform: 'twitch', platform_user_id: '9' }, { platform: 'youtube', platform_user_id: '9' }] };
    let yt = { count: 1230 };
    const totals = createChannelTotals({ store, now: () => t, helix: { call: (...a) => { asked++; return answer(...a); } }, youtube: async () => { asked++; return yt; } });
    assert.deepEqual([(await totals.get(7, 'twitch.followers')).value, (await totals.get(7, 'twitch.followers', { fresh: true })).value, asked], [990, 990, 1]);
    t += 11_000; await totals.get(7, 'twitch.followers'); assert.equal(asked, 1);
    await totals.get(7, 'twitch.followers', { fresh: true }); assert.equal(asked, 2, '"Read again" asks, but not more than every ten seconds');
    const at = t; t += 3 * MIN;
    answer = async () => { throw Object.assign(new Error('scope moderator:read:followers'), { code: 'missing_scope' }); };
    const kept = await totals.get(7, 'twitch.followers');
    assert.deepEqual([kept.value, kept.at, kept.why], [990, at, 'CertiFried is not allowed to read this yet. Approve Twitch again under Connections.']);
    const kick = await totals.get(7, 'kick.subs');
    assert.deepEqual([kick.value, kick.off, kick.why], [null, true, 'Kick is not linked. Link it under Connections.']);
    asked = 0; await totals.get(7, 'youtube.subs'); t += 14 * MIN; await totals.get(7, 'youtube.subs'); assert.equal(asked, 1);
    t += MIN; yt = { error: 'Your YouTube channel does not show how many subscribers it has.' };
    assert.deepEqual([(await totals.get(7, 'youtube.subs')).why, asked], [yt.error, 2]);
});

test('Kick: the subs with gifts, as the streamer when they signed in; left out by Kick is not zero. YouTube: one unit, hidden is not zero', async () => {
    const as = []; let scopes = ['channel:read']; let subs = { 'Bearer own': 12, 'Bearer app': 10 };
    const kick = createKickApi({ resolveChannel: async () => ({ token: 'own', scopes }), appToken: async () => 'app',
        fetchImpl: async (url, { headers }) => { as.push(headers.Authorization); return { ok: true, status: 200, json: async () => ({ data: [{ slug: 'x', active_subscribers_count: subs[headers.Authorization] }] }) }; } });
    assert.equal(await kick.subscribers('5'), 12);
    scopes = ['chat:write']; assert.equal(await kick.subscribers('5'), 10);
    subs = {}; scopes = ['channel:read']; assert.equal(await kick.subscribers('5'), null);
    assert.deepEqual(as, ['Bearer own', 'Bearer app', 'Bearer own', 'Bearer app']);
    const spent = []; let statistics = { subscriberCount: '1230', hiddenSubscriberCount: false };
    const yt = createYouTubeApi({ quota: { spend: (m) => { spent.push(m); return { ok: true }; } }, fetchImpl: async (url) => { assert.match(url, /\/channels\?part=statistics&id=UCx$/); return { ok: true, status: 200, json: async () => ({ items: [{ statistics }] }) }; } });
    assert.deepEqual(await yt.subscriberCount('tok', 'UCx', 7), { count: 1230 });
    statistics = { subscriberCount: '0', hiddenSubscriberCount: true }; assert.deepEqual(await yt.subscriberCount('tok', 'UCx', 7), { hidden: true });
    assert.deepEqual(spent, ['channels.list', 'channels.list']);
});

/** One Goal overlay of profile 7, open in OBS. numbers: what each total says now; goals: what runs on Twitch. */
function world(config) {
    const w = { t: 1e12, numbers: {}, goals: [], tiers: [], frames: [], row: { id: 3, profileId: 7, type: 'goal', name: 'Goal', state: { current: 41 }, config: validateConfig('goal', { ...defaultConfig('goal'), target: 2000, ...config }).value } };
    const copy = () => JSON.parse(JSON.stringify(w.row));
    w.start = () => {
        w.service?.close();
        w.service = createOverlayService({ timers: false, now: () => w.t, limits: { goalWriteMs: 0 }, store: {}, ostore: { list: async () => [copy()], get: async () => copy(), touch: async () => {}, setState: async (p, id, s) => { w.row.state = JSON.parse(JSON.stringify(s)); } } });
        w.reader = createGoalNumbers({ service: w.service, now: () => w.t, helix: { call: async (pid, m, path) => { assert.equal(path, '/goals'); if (w.goals instanceof Error) throw w.goals; return { data: { data: w.goals } }; } },
            totals: { get: async (pid, key) => ({ key, name: key, value: w.numbers[key] ?? null, at: w.t, why: null, off: !(key in w.numbers) }) } });
        w.service.use(w.reader.plugin);
        w.service.use({ onGoal: (pid, g, before) => { for (const x of g.config.tiers) if (before < x.at && g.current >= x.at) w.tiers.push(x.at); } });
    };
    w.settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); await new Promise((r) => setTimeout(r, 3)); };
    w.open = async () => { w.start(); await w.service.attach(copy(), { send: (event, data) => w.frames.push([event, data]), close() {} }); await w.settle(); };
    w.later = async (ms) => { w.t += ms; w.reader.plugin.tick(); await w.settle(); };
    w.event = async (ev) => { await w.service.onEvent(7, ev); await w.settle(); };
    w.shown = () => { const d = w.frames.at(-1)[1]; return (d.state || d).current; };
    w.target = () => { const d = w.frames.at(-1)[1]; return (d.state || d).target; };
    return w;
}
const follow = { type: 'follow', platform: 'twitch' };

test('all followers: read when it opens, a new one at once, a tier once; the first number runs no tiers', async () => {
    const w = world({ metric: 'all_followers', tiers: [{ at: 500, automationId: '' }, { at: 1000, automationId: '' }] });
    w.numbers['twitch.followers'] = 998; await w.open();
    assert.deepEqual([w.frames[0][1].state.current, w.shown(), w.tiers], [null, 998, []], 'nothing is shown before the number is known, and 500 was passed long ago');
    await w.event(follow); await w.event({ ...follow, platform: 'kick' }); await w.event({ ...follow, test: true });
    assert.equal(w.shown(), 999, 'a Kick follower and a test are not Twitch followers');
    await w.later(2 * MIN); assert.equal(w.shown(), 999, 'Twitch is still two minutes behind');
    await w.event(follow); assert.deepEqual([w.shown(), w.tiers], [1000, [1000]]);
    w.numbers['twitch.followers'] = 997; await w.later(4 * MIN); assert.equal(w.shown(), 997, 'people left');
    w.numbers['twitch.followers'] = 1003; await w.later(2 * MIN); assert.deepEqual([w.shown(), w.tiers], [1003, [1000]], 'the tier does not run again');
    await w.open(); assert.deepEqual([w.frames.at(-1)[1].current ?? w.frames.at(-1)[1].state.current, w.tiers], [1003, [1000]], 'a restart changes nothing');
    w.service.close();
});

test('a real number leaves the counted progress alone and cannot be set by hand', async () => {
    const w = world({ metric: 'all_followers', tiers: [{ at: 40, automationId: '' }] });
    w.numbers['twitch.followers'] = 500; await w.open();
    assert.match((await w.service.changeGoal(7, 3, 'set', 5)).error, /shows your real number/);
    assert.equal(w.row.state.current, 41);
    w.row.config.metric = 'followers'; await w.service.invalidate(3, { profileId: 7 });
    assert.equal(w.shown(), 41, 'back to counting: where it was');
    await w.event(follow); assert.equal(w.shown(), 42);
    w.row.config.metric = 'all_subs'; w.numbers = { 'twitch.subs': 30 }; await w.service.invalidate(3, { profileId: 7 });
    assert.equal(w.shown(), null, 'the follower number is not shown as subs'); await w.later(5000); assert.equal(w.shown(), 30);
    w.numbers = { 'twitch.subs': 45 }; await w.later(2 * MIN); assert.deepEqual(w.tiers, [40], 'the 500 followers before do not count as reached');
    w.service.close();
});

test('all subs: Twitch and Kick added up; one that does not answer counts with its last number; YouTube subscribers alone and never stored', async () => {
    const w = world({ metric: 'all_subs' });
    w.numbers = { 'twitch.subs': 100, 'kick.subs': 20 }; await w.open(); assert.equal(w.shown(), 120);
    await w.event({ type: 'gift_sub', platform: 'kick', amount: 5 }); await w.event({ type: 'sub', platform: 'twitch', metadata: { isGift: true } }); await w.event({ type: 'resub', platform: 'twitch' });
    assert.equal(w.shown(), 125, 'gifts once; a renewed sub was there before');
    w.numbers = { 'twitch.subs': 110, 'kick.subs': null }; await w.later(4 * MIN); assert.equal(w.shown(), 130, 'Kick did not answer');
    const y = world({ metric: 'all_youtube' }); y.numbers['youtube.subs'] = 1230; await y.open(); await y.event({ type: 'follow', platform: 'youtube' });
    assert.deepEqual([y.shown(), JSON.stringify(y.row.state).includes('1230')], [1230, false], 'its rules: not stored, nothing added to it');
    w.service.close(); y.service.close();
});

test('your goal on Twitch: its number and target, moving with it, gone when it ends', async () => {
    const goal = (o) => ({ id: 'g1', type: 'follower', description: 'Road to 1,500', current_amount: 1400, target_amount: 1500, created_at: '2026-12-01T00:00:00Z', ...o });
    const w = world({ metric: 'twitch_followers', tiers: [{ at: 1450, automationId: '' }, { at: 3000, automationId: '' }] });
    w.goals = [goal(), goal({ id: 's', type: 'subscription_count', current_amount: 5, target_amount: 10, created_at: '2026-12-02T00:00:00Z' })];
    await w.open(); assert.deepEqual([w.shown(), w.target()], [1400, 1500]);
    assert.deepEqual(w.frames.at(-1)[1].tiers.map((x) => x.at), [1450], 'a mark above Twitch\'s target is not on the bar');
    await w.event({ type: 'goal.progress', platform: 'twitch', amount: 1450, currency: 'followers', metadata: { goalId: 'g1', target: 1500 } });
    assert.deepEqual([w.shown(), w.tiers], [1450, [1450]]);
    await w.event({ type: 'goal.end', platform: 'twitch', amount: 1450, currency: 'followers', metadata: { goalId: 'g1', target: 1500 } });
    assert.equal(w.shown(), null);
    await w.event({ type: 'goal.begin', platform: 'twitch', amount: 1450, currency: 'followers', metadata: { goalId: 'g2', target: 2000 } });
    assert.deepEqual([w.shown(), w.target(), w.tiers], [1450, 2000, [1450]], 'a new goal starts without running what was passed');
    w.goals = new Error('down'); await w.later(3 * MIN); assert.equal(w.shown(), 1450, 'Twitch did not answer');
    w.goals = []; await w.later(3 * MIN); assert.equal(w.shown(), null);
    assert.match((await w.reader.view(7, 3)).parts[0].why, /No such goal is running on Twitch now/);
    w.service.close();
});

test('in OBS: nothing while the number is not known, then the bar', async () => {
    const p = await overlayPage('goal', { title: 'Road' }, { title: 'Road', current: null, target: 100 });
    assert.equal(p.all('.sbo-goal')[0].hidden, true);
    await p.send('goal', { title: 'Road', current: 0, target: 1500 });
    assert.deepEqual([p.all('.sbo-goal')[0].hidden, p.all('.sbo-goal-nums')[0].textContent], [false, '0 / 1,500']);
});

test('the page: where the number comes from, when it was read, and no field to set it by hand', async () => {
    const editPage = async (metric, answer) => {
        const config = validateConfig('goal', { ...defaultConfig('goal'), metric }).value;
        const { formFor } = await import('../dashboard/routes/stream-bot-overlays.js');
        return studioPage('stream-bot/overlay-edit', { scripts: ['stream-bot-overlays.js'], api: { 'GET /stream/bot/api/overlays/3/goal': answer, 'PUT /stream/bot/api/overlays/3': {} }, locals: { profile: { id: 7 }, overlay: { id: 3, type: 'goal', name: 'Goal', label: 'Goal' }, config, state: { current: 41 }, url: 'https://site.example/o', form: formFor(), media: [], sounds: [], voices: [],
            editData: JSON.stringify({ id: 3, type: 'goal', config }), looks: [], hub: null, codeExample: '', watchSummary: null, goalChoices: [], automationChoices: [], waveD: {} } });
    };
    const p = await editPage('all_subs', { current: 120, target: 200, parts: [{ name: 'Twitch subs', value: 100, at: Date.parse('2026-12-01T14:05:00Z'), why: null }, { name: 'Kick subs', value: 20, at: Date.parse('2026-12-01T13:00:00Z'), why: 'Kick did not give this number.' }, { name: 'New', value: null, at: null, why: 'Never read.' }] });
    assert.match(p.text('sbo-goal-parts'), /On the overlay120 of 200Twitch subsRead .*2026.*100Kick subsKick did not give this number\. Last read .*2026.*20NewNever read\.Not known/);
    assert.match(p.text('sbo-goal-note'), /added up, gifted subs included/);
    assert.deepEqual([p.$('sbo-goal-count').hidden, p.$('sbo-goal-again').hidden, p.$('sbo-target-row').hidden], [true, false, false]);
    await p.click('sbo-goal-again'); assert.ok(p.calls.at(-1).url.endsWith('/goal?fresh=1'));
    await p.set('sbo-metric', 'twitch_subs'); assert.equal(p.$('sbo-target-row').hidden, true, 'Twitch sets that target');
    const c = await editPage('followers', { current: 5, target: 100, parts: [] });
    assert.deepEqual([c.$('sbo-goal-count').hidden, c.$('sbo-goal-parts').hidden, c.calls.filter((x) => /goal/.test(x.url)).length], [false, true, 0]);
    assert.equal(c.all('#sbo-metric option').length, GOAL_CHOICES.length);
    await c.set('sbo-metric', 'all_followers'); await c.submit('sbo-form');
    assert.deepEqual([c.$('sbo-goal-count').hidden, c.$('sbo-goal-parts').hidden, c.text('sbo-goal-parts')], [true, false, 'On the overlay5 of 100'], 'after a save');
});
