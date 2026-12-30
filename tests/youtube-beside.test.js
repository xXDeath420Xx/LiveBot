/*
 * No sum with YouTube in it (YouTube's developer policies, III.E.4.h; core/stream-bot/youtube/policy.js): a goal, a tip jar and the viewer
 * count show YouTube's number beside the others, with its sign. Where YouTube is the only platform linked they show one number as ever.
 * From the event to the overlay in OBS and the settings page. No database, nothing leaves this process.
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { fileURLToPath } from 'node:url';
import { createOverlayService } from '../core/stream-bot/overlays/service.js';
import { defaultConfig, validateConfig } from '../core/stream-bot/overlays/config.js';
import { creditsFrom, goalLine, labelText, sessionLine } from '../core/stream-bot/overlays/widgets.js';
import { viewerCounts } from '../core/stream-bot/overlays/index.js';
import { summarise, daily, streamsFrom } from '../core/stream-bot/session.js';
import { createStreamNumbers, sessionValues } from '../core/stream-bot/stream-numbers.js';
import { createViewerStore } from '../core/stream-bot/viewers/store.js';
import { personView } from '../dashboard/services/stream-bot-viewers-view.js';
import { YT_BESIDE_NOTE, youtubeAmong } from '../core/stream-bot/youtube/policy.js';
import { overlayPage, studioPage } from './fixtures/studio-page.js';

process.env.NODE_ENV = 'test';
const { default: pool } = await import('../utils/db.js');
const { default: pages, formFor } = await import('../dashboard/routes/stream-bot-overlays.js');
const { getStreamBot } = await import('../core/stream-bot/index.js');

const ALL = ['twitch', 'kick', 'youtube'];
const follow = (platform) => ({ type: 'follow', platform });
const superChat = (amount) => ({ type: 'tip', platform: 'youtube', amount, currency: 'USD', metadata: { kind: 'super_chat' } });
const tip = (amount) => ({ type: 'tip', platform: 'streamelements', amount, currency: 'USD' });

/** One overlay of profile 7, open in OBS. linked: its platforms, which a test may change. */
async function open(type, config, linked = ALL, limits = { goalWriteMs: 0 }) {
    const w = { linked, tiers: [], frames: [], row: { id: 3, profileId: 7, type, name: 'x', state: {}, config: validateConfig(type, { ...defaultConfig(type), ...config }).value } };
    const copy = () => structuredClone(w.row);
    w.service = createOverlayService({ timers: false, limits, store: { listChannels: async () => w.linked.map((platform) => ({ platform })) },
        ostore: { list: async () => [copy()], get: async () => copy(), touch: async () => {}, setState: async (p, id, s) => { w.row.state = structuredClone(s); } } });
    w.service.use({ onGoal: (pid, g, before) => { for (const t of g.config.tiers) if (before < t.at && g.current >= t.at) w.tiers.push(t.at); } });
    await w.service.attach(copy(), { send: (event, data) => w.frames.push(data), close() {} });
    const settle = () => new Promise((r) => setTimeout(r, 5));
    w.on = async (...events) => { for (const e of events) await w.service.onEvent(7, e); await settle(); };
    w.link = async (...platforms) => { w.linked = platforms; await w.service.invalidate(3); };
    w.shown = () => { const d = w.frames.at(-1); const { current, total, youtube = null } = d.state || d; return [current ?? total, youtube]; };
    return w;
}

test('a follower goal counts Twitch and Kick; YouTube subscribers stand beside it and reach no tier', async () => {
    const g = await open('goal', { metric: 'followers', target: 10, tiers: [{ at: 2, automationId: '' }, { at: 3, automationId: '' }] });
    await g.on(follow('twitch'), follow('youtube'), follow('kick'), follow('youtube'), { ...follow('youtube'), test: true });
    assert.deepEqual(g.shown(), [2, 2]);
    assert.deepEqual(g.tiers, [2]);
    assert.deepEqual([g.row.state.current, g.row.state.youtube], [2, 2], 'kept through a restart');
    assert.equal(goalLine((await g.service.goalsOf(7))[0]).name, '2 / 10', 'the label too');
});

test('subs have the YouTube members beside them, tips the Super Chats; Jewels are not money', async () => {
    const subs = await open('goal', { metric: 'subs' });
    await subs.on({ type: 'gift_sub', platform: 'twitch', amount: 5 }, { type: 'gift_sub', platform: 'youtube', amount: 10 }, { type: 'membership', platform: 'youtube', metadata: { kind: 'new' } },
        { type: 'membership', platform: 'youtube', metadata: { kind: 'milestone' } }, { type: 'sub', platform: 'kick', metadata: {} });
    assert.deepEqual(subs.shown(), [6, 11]);
    const tips = await open('goal', { metric: 'tips' });
    await tips.on(tip(5), superChat(2.5), { type: 'tip', platform: 'youtube', amount: 500, currency: 'jewels', metadata: { kind: 'jewels' } });
    assert.deepEqual(tips.shown(), [5, 2.5]);
    const members = await open('goal', { metric: 'members' });
    await members.on({ type: 'membership', platform: 'youtube', metadata: { kind: 'new' } });
    assert.deepEqual(members.shown(), [1, null], 'a goal that is YouTube\'s alone');
});

test('only YouTube linked: one number as ever, tiers too; with another platform from then on it stands beside', async () => {
    const g = await open('goal', { metric: 'followers', target: 10, tiers: [{ at: 2, automationId: '' }] }, ['youtube']);
    await g.on(follow('youtube'), follow('youtube'), follow('youtube'));
    assert.deepEqual([g.shown(), g.tiers], [[3, null], [2]]);
    await g.link('youtube', 'twitch');
    assert.deepEqual(g.shown(), [0, 3], 'nothing of it stays in the number that Twitch fills now');
    await g.on(follow('twitch'));
    assert.deepEqual(g.shown(), [1, 3]);
    const jar = await open('tipjar', {}, ['youtube']);
    await jar.on(tip(5), superChat(2));
    assert.deepEqual(jar.shown(), [7, null]);
});

test('set by hand: the number is the streamer\'s, YouTube\'s stays; 0 starts both again', async () => {
    const g = await open('goal', { metric: 'followers' });
    await g.on(follow('youtube'));
    assert.deepEqual(await g.service.changeGoal(7, 3, 'set', 40), { ok: true, current: 40, target: 100, youtube: 1 });
    await g.service.changeGoal(7, 3, 'add', 2);
    assert.deepEqual(g.shown(), [42, 1]);
    await g.service.changeGoal(7, 3, 'set', 0);
    assert.deepEqual(g.shown(), [0, null]);
    const alone = await open('goal', { metric: 'followers' }, ['youtube']);
    await alone.on(follow('youtube'), follow('youtube'));
    await alone.service.changeGoal(7, 3, 'add', 5);
    assert.deepEqual(alone.shown(), [7, null]);
    await alone.service.changeGoal(7, 3, 'set', 1);
    assert.deepEqual(alone.shown(), [1, null]);
});

test('the tip jar: Super Chats beside the total, together in a jar for nothing else; going live and "Empty the jar" empty both', async () => {
    const jar = await open('tipjar', { symbol: '$' });
    await jar.on(tip(5), superChat(2), { type: 'cheer', platform: 'twitch', amount: 300 });
    assert.deepEqual(jar.shown(), [8, '$2']);
    assert.deepEqual([jar.row.state.total, jar.row.state.youtube], [8, 2]);
    await jar.on(superChat(3));
    assert.deepEqual([jar.shown(), jar.frames.at(-1).add.label], [[8, '$5'], '$3'], 'its coin drops all the same');
    await jar.on({ type: 'stream.online', platform: 'twitch' });
    assert.deepEqual(jar.shown(), [0, null]);
    await jar.on(superChat(4), { type: 'stream.online', platform: 'youtube' });
    assert.deepEqual(jar.shown(), [0, null], 'with nothing but a Super Chat in it');
    await jar.on(superChat(4));
    await jar.service.resetJar(7, 3); await jar.on();
    assert.deepEqual([jar.shown(), jar.row.state.youtube], [[0, null], 0]);
    const slow = await open('tipjar', { symbol: '$' }, ALL, { goalWriteMs: 60_000, goalCacheMs: 0 });
    await slow.on(tip(5), superChat(2), tip(1));
    assert.deepEqual(slow.shown(), [6, '$2'], 'read again before it was written');
    slow.service.close();
    const only = await open('tipjar', { sources: ['superchats'], symbol: '$' });
    await only.on(superChat(4), tip(9));
    assert.deepEqual(only.shown(), [4, null]);
});

const text = (n) => n.textContent.replace(/\s+/g, ' ').trim();
const signs = (n) => [...n.querySelectorAll('svg')].map((s) => s.getAttribute('aria-label'));

test('in OBS: the goal and the jar show YouTube\'s number with its sign, and not when the numbers are off', async () => {
    const goal = await overlayPage('goal', {}, { title: 'Road', current: 45, target: 100, youtube: 3 });
    const nums = goal.all('.sbo-goal-nums')[0];
    assert.deepEqual([text(nums), signs(nums), goal.all('.sbo-goal-fill')[0].style.width], ['45 / 1003', ['YouTube'], '45.00%']);
    await goal.send('goal', { title: 'Road', current: 46, target: 100 });
    assert.deepEqual([text(nums), signs(nums)], ['46 / 100', []]);
    const quiet = await overlayPage('goal', { showNumbers: false }, { title: 'Road', current: 45, target: 100, youtube: 3 });
    assert.equal(text(quiet.all('.sbo-goal-nums')[0]), '');
    const jar = await overlayPage('tipjar', { title: 'Tips' }, { total: 8, target: 100, label: '$8', targetLabel: '$100', youtube: '$2' });
    assert.deepEqual([text(jar.all('.sbo-jar-total')[0]), signs(jar.all('.sbo-jar-total')[0])], ['$8 of $100$2', ['YouTube']]);
});

test('in OBS: the viewer count adds up Twitch and Kick, and YouTube stands beside them while it is live', async () => {
    const on = (viewers) => ({ live: true, viewers }), off = { live: false, viewers: 0 };
    const draw = async (config, platforms) => {
        const p = await overlayPage('viewers', { ...defaultConfig('viewers'), ...config }, { counts: { live: Object.values(platforms).some((x) => x.live), platforms } });
        return p.all('.sbo-viewers > *').map((n) => [...signs(n), text(n)].join(' '));
    };
    assert.deepEqual(await draw({}, { twitch: on(96), kick: on(21), youtube: on(11) }), ['Viewers', 'Twitch Kick 117', 'YouTube 11']);
    assert.deepEqual(await draw({}, { twitch: off, kick: off, youtube: on(11) }), ['Viewers', 'YouTube 11'], 'no 0 for the two that are off');
    assert.deepEqual(await draw({}, { twitch: on(96), kick: on(21), youtube: off }), ['Viewers', '117'], 'as ever');
    assert.deepEqual(await draw({}, { twitch: on(96), kick: off }), ['Viewers', '96'], 'as ever');
    assert.deepEqual(await draw({}, { youtube: on(11) }), ['Viewers', '11'], 'as ever: one platform, one number');
    assert.deepEqual(await draw({ platforms: ['twitch', 'youtube'] }, { twitch: on(96), kick: on(21), youtube: on(11) }), ['Viewers', 'Twitch 96', 'YouTube 11'], 'only what was chosen');
    assert.deepEqual(await draw({ mode: 'each' }, { twitch: on(96), kick: off, youtube: on(11) }), ['Twitch 96', 'Kick 0', 'YouTube 11'], 'as ever');
    assert.deepEqual(await viewerCounts({ profileId: 7, store: { listChannels: async () => [{ platform: 'twitch', platform_user_id: '1' }, { platform: 'youtube', platform_user_id: '2' }] }, streamInfo: { get: async () => ({ live: true, viewers: 5 }) } }),
        { live: true, platforms: { twitch: on(5), youtube: on(5) } }, 'nobody is handed a total to show');
});

test('the settings say in one sentence why, only to whom it concerns, and show both numbers', async () => {
    assert.deepEqual([youtubeAmong([]), youtubeAmong([{ platform: 'twitch' }]), youtubeAmong([{ platform: 'youtube' }]), youtubeAmong(ALL.map((platform) => ({ platform })))], [null, null, 'alone', 'beside']);
    const edit = (type, among, state = {}, config = {}) => studioPage('stream-bot/overlay-edit', { scripts: ['stream-bot-overlays.js'], api: { 'POST /stream/bot/api/overlays/3/goal': (url, body) => ({ current: body.value, target: 100, youtube: 0 }) },
        locals: { profile: { id: 7 }, overlay: { id: 3, type, name: 'x', label: 'x' }, config: { ...defaultConfig(type), ...config }, state, url: null, form: formFor({}, among), media: [], sounds: [], voices: [],
            editData: JSON.stringify({ id: 3, type, config: defaultConfig(type) }), looks: [], hub: null, codeExample: '', watchSummary: null, goalChoices: [], automationChoices: [], waveD: {} } });
    const says = (p) => p.document.body.textContent.split(YT_BESIDE_NOTE).length - 1;
    for (const type of ['goal', 'tipjar', 'viewers']) for (const among of [null, 'alone']) assert.equal(says(await edit(type, among)), 0, `${type}, ${among}`);
    for (const type of ['goal', 'tipjar', 'viewers']) assert.equal(says(await edit(type, 'beside')), 1, type);
    const goal = await edit('goal', 'beside', { current: 45, youtube: 3 });
    assert.match(text(goal.document.body), /Goal: 100\. On YouTube: 3\./);
    assert.match(text(goal.document.querySelector('#sbo-metric option[value="followers"]')), /YouTube subscribers beside them/);
    assert.equal(goal.document.querySelector('#sbo-metric option[value="bits"]').getAttribute('data-note').includes(YT_BESIDE_NOTE), false, 'Bits have nothing to do with it');
    await goal.click('sbo-goal-reset');
    assert.equal(goal.text('sbo-goal-youtube'), '');
    assert.match(text((await edit('tipjar', 'beside', { total: 8, youtube: 2 })).document.body), /Now 8 of 100\. From YouTube, beside it: 2\./);
});

const AT = Date.parse('2026-12-29T18:00:00Z');
const ev = (type, platform, over = {}) => ({ type, platform, name: 'Hazel', amount: null, metadata: {}, at: new Date(AT + 60_000), ...over });
const EVENTS = [ev('follow', 'twitch'), ev('follow', 'youtube'), ev('follow', 'youtube'), ev('gift_sub', 'kick', { amount: 2 }), ev('gift_sub', 'youtube', { amount: 5 }), ev('membership', 'youtube', { metadata: { kind: 'new' } }),
    ev('membership', 'kofi', { metadata: { kind: 'Subscription' } }), ev('tip', 'streamelements', { amount: 5, currency: 'USD' }), ev('tip', 'youtube', { amount: 3, currency: 'USD', metadata: { kind: 'super_chat' } }), ev('tip', 'youtube', { amount: 500, currency: 'jewels', metadata: { kind: 'jewels' } })];

test('the numbers of a stream: YouTube on its own in totals, days, streams, top supporters, labels and credits; alone as before', () => {
    const s = summarise(EVENTS);
    assert.deepEqual([s.counts.followers, s.counts.subs, s.counts.gifted, s.counts.members, s.tips], [1, 2, 2, 1, [{ currency: 'USD', total: 5 }]]);
    assert.deepEqual(s.youtube, { followers: 2, members: 6, tips: [{ currency: 'USD', total: 3 }] });
    assert.deepEqual([s.top.tipper, s.top.gifter, s.leaders.tippers.map((t) => [t.name, t.amount])], [{ name: 'Hazel', amount: 5, currency: 'USD' }, { name: 'Hazel', count: 5 }, [['Hazel', 5], ['Hazel', 3]]], 'the same name on YouTube is somebody else');
    const one = summarise(EVENTS.filter((e) => e.platform === 'youtube'), { alone: true });
    assert.deepEqual([one.counts.followers, one.counts.subs, one.tips[0].total, one.youtube], [2, 5, 3, null]);
    const [day] = daily(EVENTS, { since: new Date(AT), until: new Date(AT + 1), currency: 'USD' });
    assert.deepEqual(day, { day: '2026-12-29', followers: 1, subs: 2, bits: 0, tips: 5, youtube: { followers: 2, members: 6, tips: 3 } });
    assert.deepEqual(streamsFrom([{ type: 'stream.online', platform: 'twitch', channelId: '1', at: new Date(AT) }], EVENTS, { now: AT + 3600_000 })[0].youtube, s.youtube);
    assert.deepEqual(['session_followers', 'session_subs', 'session_tips'].map((k) => labelText(sessionLine(k, s))), ['1, YouTube: 2', '2, YouTube: 6', '5.00 USD, YouTube: 3.00 USD']);
    assert.equal(labelText(sessionLine('session_followers', one)), '2');
    assert.deepEqual(creditsFrom(EVENTS, [], ['tippers'])[0].names.map((n) => n.note), ['5.00 USD', '3.00 USD']);
});

test('{session.*}: values for YouTube of its own, viewers too', async () => {
    const of = async (channels) => {
        const n = createStreamNumbers({ now: () => AT + 600_000, store: { listChannels: async () => channels.map(([platform], i) => ({ platform, platform_user_id: String(i) })), getProfile: async () => null, setSettingsKey: async () => {} },
            ostore: { streamMarks: async () => [{ type: 'stream.online', platform: channels[0][0], channelId: '0', at: new Date(AT) }], eventsSince: async () => EVENTS.filter((e) => channels.some(([p]) => p === e.platform)), countSince: async () => 0 },
            streamInfo: { get: async ({ platform }) => ({ live: true, viewers: channels.find(([p]) => p === platform)[1], startedAt: new Date(AT) }) } });
        return sessionValues(await n.of(7));
    };
    const v = await of([['twitch', 96], ['kick', 21], ['youtube', 11]]);
    assert.deepEqual(['followers', 'subs', 'viewers.max', 'youtube.followers', 'youtube.members', 'youtube.tips', 'youtube.viewers.max', 'youtube.viewers.avg'].map((k) => v[k]), ['1', '2', '117', '2', '6', '3.00 USD', '11', '11']);
    assert.equal(v.summary, '1 new follower, 2 subs, 1 new YouTube member, 2 new YouTube subscribers, 5 gifted YouTube members and 3.00 USD in Super Chats');
    const alone = await of([['youtube', 11]]);
    assert.deepEqual([alone.followers, alone['viewers.max'], alone['youtube.followers'], alone['youtube.viewers.max']], ['2', '11', '0', '?']);
});

test('a sub train carries two counts, and either can start it', async () => {
    const t = await open('train', { subTrainMin: 2, showSubTrain: true });
    const member = { type: 'membership', platform: 'youtube', metadata: { kind: 'new' } }, sub = { type: 'sub', platform: 'twitch', metadata: {} };
    await t.on(member, sub);
    assert.equal(t.frames.length, 1, 'one of each is no train of two');
    await t.on(member);
    assert.deepEqual([t.frames.at(-1).sub.count, t.frames.at(-1).sub.youtube], [1, 2]);
    const p = await overlayPage('train', defaultConfig('train'), { sub: { count: 1, youtube: 2, endsAt: new Date(Date.now() + 60_000).toISOString() } });
    assert.match(text(p.document.body), /1 sub2/);
    const alone = await open('train', { subTrainMin: 2 }, ['youtube']);
    await alone.on(member, member);
    assert.deepEqual([alone.frames.at(-1).sub.count, alone.frames.at(-1).sub.youtube], [2, undefined]);
});

test('the Stats and Live pages and a label in OBS show both numbers', async () => {
    const s = summarise(EVENTS);
    const days = daily(EVENTS, { since: new Date(AT), until: new Date(AT + 1), currency: 'USD' });
    const at = async (d) => { const p = await studioPage('studio-web-stats', { scripts: ['studio-web/common.js', 'studio-web/stats.js'], api: { 'GET /stream/bot/api/stats': d } }); return p; };
    const p = await at({ ...s, days, dayCurrency: 'USD', streams: [{ start: new Date(AT).toISOString(), end: null, counts: s.counts, tips: s.tips, youtube: s.youtube }] });
    const kpi = (page, k) => text(page.document.querySelector(`[data-kpi="${k}"]`));
    assert.deepEqual([kpi(p, 'followers'), kpi(p, 'subs')], ['1YouTube 2', '2YouTube 6']);
    assert.match(text(p.$('sws-day-rows')), /1YouTube 22YouTube 6/);
    assert.match(text(p.$('sws-streams')), /1YouTube 22YouTube 6/);
    assert.deepEqual([p.$('sws-youtube').hidden, p.$('sws-metric-youtube').hidden], [false, false]);
    const plain = await at({ ...summarise(EVENTS.filter((e) => e.platform === 'twitch')), days: [], streams: [] });
    assert.deepEqual([kpi(plain, 'followers'), plain.$('sws-youtube').hidden], ['1', true]);
    const label = await overlayPage('labels', { ...defaultConfig('labels'), items: ['session_followers'] }, { values: { session_followers: { name: '1', detail: '', youtube: '2' } } });
    assert.deepEqual(signs(label.all('.sbo-label-value')[0]), ['YouTube']);
});

test('a viewer whose YouTube account is linked: its watch time, messages and tips are beside, not added', async () => {
    const row = (id, platform, over) => ({ id, profile_id: 7, platform, platform_user_id: `u${id}`, login: 'hazel', person_id: null, points: 0, watch_minutes: 0, messages: 0, tips: 0, subs: 0, tip_amounts: null, ...over });
    const all = [row(1, 'twitch', { watch_minutes: 60, messages: 10, tips: 1, tip_amounts: '{"USD":5}', points: 9 }), row(2, 'youtube', { person_id: 1, watch_minutes: 30, messages: 4, tips: 1, tip_amounts: '{"USD":3}' })];
    const sql = [];
    const store = (rows) => createViewerStore({ db: { query: async (s, p) => { sql.push(s); return [/SELECT/.test(s) ? (/OR person_id/.test(s) ? rows : rows.filter((r) => p.includes(r.id))) : []]; } } });
    const p = await store(all).person(7, 1);
    assert.deepEqual([p.totals.watchMinutes, p.totals.messages, p.totals.tips, p.totals.tipAmounts, p.youtube.watchMinutes], [60, 10, 1, { USD: 5 }, 30]);
    const view = personView(p, { currency: 'points', ranks: [] });
    assert.deepEqual(view.support.at(-1), ['On YouTube', 'tips: 1 (3 USD)']);
    assert.deepEqual(view.accounts.map((a) => a.messages), ['10', '4']);
    const only = await store([row(3, 'youtube', { watch_minutes: 30, messages: 4 })]).person(7, 3);
    assert.deepEqual([only.totals.watchMinutes, only.youtube], [30, null]);
    // The lists by watch time and the ranks: the linked YouTube row is not part of the person's sum
    const s = store([]); sql.length = 0;
    await s.top(7, { by: 'watch' }); await s.personTotals(7, [1]);
    assert.match(sql[0], /WHEN v\.platform = 'youtube' THEN v\.id ELSE COALESCE\(v\.person_id, v\.id\)/);
    assert.match(sql[1], /SUM\(CASE WHEN platform = 'youtube' AND person_id IS NOT NULL THEN 0 ELSE watch_minutes END\)/);
    assert.equal(personView(only, { currency: 'points', ranks: [] }).support.some(([k]) => k === 'On YouTube'), false);
});

// ── the routes ──
let channels = [];
const made = [];
const real = { query: pool.query, execute: pool.execute };
pool.query = pool.execute = async (sql) => {
    if (/FROM\s+`?stream_bot_profiles`?/.test(sql)) return [[{ id: 7, owner_discord_id: '100000000000000001', enabled: 1, settings: '{}', webhook_allow_hosts: '[]' }]];
    if (/FROM\s+`?stream_bot_channels`?/.test(sql)) return [channels.map((platform, i) => ({ id: i + 1, profile_id: 7, platform, platform_user_id: String(i + 1), login: 'maple' }))];
    return [/^\s*(INSERT|UPDATE|DELETE)/.test(sql) ? { affectedRows: 0, insertId: 0 } : []];
};
const rows = [{ id: 1, type: 'goal', config: { ...defaultConfig('goal'), title: 'Followers' }, state: { current: 2, youtube: 3 } }, { id: 2, type: 'tipjar', config: defaultConfig('tipjar'), state: { total: 8, youtube: 2 } }, { id: 4, type: 'viewers', config: defaultConfig('viewers'), state: {} }];
const sb = await getStreamBot();
const before = sb.overlays;
sb.overlays = { service: { status: () => ({}) }, media: { list: async () => [] },
    ostore: { count: async () => 0, list: async () => rows, get: async (pid, id) => rows.find((r) => r.id === id), keyOf: async () => null, create: async (pid, o) => { made.push(o); return { overlay: { id: 9 }, key: 'k' }; } } };
const app = express();
app.set('views', fileURLToPath(new URL('../dashboard/views', import.meta.url)));
app.set('view engine', 'ejs');
app.engine('ejs', (file, given, done) => done(null, JSON.stringify({ state: given.state, summary: given.overlay?.summary, note: given.form?.youtubeBeside })));   // what the page is given
app.use(express.json(), (req, res, next) => { req.isAuthenticated = () => true; req.user = { id: '100000000000000001', username: 'juniper' }; next(); }, pages);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
after(async () => { server.closeAllConnections?.(); server.close(); sb.overlays = before; Object.assign(pool, real); await pool.end().catch(() => {}); });
const at = `http://127.0.0.1:${server.address().port}`;
const ask = async (url, body) => (await fetch(at + url, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();

test('the list and the settings page give the numbers as they show on stream; a new viewer count has one number for each platform', async () => {
    const list = async () => (await ask('/stream/bot/api/overlays')).overlays.map((o) => o.summary);
    channels = ALL;
    assert.deepEqual(await list(), ['Followers: 2 of 100, 3 on YouTube', 'Tip jar: 8 of 100, 2 on YouTube', 'Added up: Twitch and Kick, with YouTube beside']);
    assert.deepEqual(await ask('/stream/bot/overlays/2'), { state: { total: 8, youtube: 2 }, summary: 'Tip jar: 8 of 100, 2 on YouTube', note: YT_BESIDE_NOTE });
    await ask('/stream/bot/api/overlays', { type: 'viewers' }); await ask('/stream/bot/api/overlays', { type: 'goal' });
    channels = ['youtube'];
    assert.deepEqual((await list()).slice(0, 2), ['Followers: 5 of 100', 'Tip jar: 10 of 100']);
    const page = await ask('/stream/bot/overlays/1');
    assert.deepEqual([page.state.current, page.state.youtube, page.note], [5, 0, '']);
    await ask('/stream/bot/api/overlays', { type: 'viewers' });
    channels = ['twitch', 'kick'];
    await ask('/stream/bot/api/overlays', { type: 'viewers' });
    assert.deepEqual(made.map((o) => [o.type, o.config]), [['viewers', { mode: 'each' }], ['goal', null], ['viewers', null], ['viewers', null]]);
});
