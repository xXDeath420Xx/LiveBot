/*
 * This stream's numbers as values (SBOT-45): what one stream is when a connection drops, a "live" or "offline" is lost or several channels
 * stream at once; the numbers after a restart in the middle; "Stream is over" once; the values in automations and chat commands.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { streamsOf } from '../core/stream-bot/session.js';
import { createStreamNumbers, attachStreamNumbers, sessionValues, summaryLine, SESSION_VARS } from '../core/stream-bot/stream-numbers.js';
import { createOverlayStore } from '../core/stream-bot/overlays/store.js';
import { createRenderer, templateWarnings, STREAM_VARS } from '../core/stream-bot/render.js';
import { createVars2, VARS2 } from '../services/certifried-bot/vars2.js';
import { eventType, describeEvent } from '../core/stream-bot/events.js';
import { studioPage } from './fixtures/studio-page.js';

const T = (hhmm, day = 1) => Date.parse(`2026-12-0${day}T${hhmm}:00Z`);
const on = (at, platform = 'twitch') => ({ type: 'stream.online', platform, channelId: '9', at });
const off = (at, platform = 'twitch') => ({ type: 'stream.offline', platform, channelId: '9', at });
const spans = (marks, now) => streamsOf(marks, { now }).map((s) => [new Date(s.start).toISOString().slice(8, 16), s.end && new Date(s.end).toISOString().slice(8, 16), s.live]);

test('one stream: a drop of a few minutes does not split it, a real break does', () => {
    assert.deepEqual(spans([on(T('01:01')), off(T('06:20')), on(T('06:22')), off(T('07:13'))], T('08:00')), [['01T01:01', '01T07:13', false]]);
    assert.deepEqual(spans([on(T('01:00')), off(T('02:00')), on(T('02:30'))], T('03:00')), [['01T01:00', '01T02:00', false], ['01T02:30', null, true]]);
});

test('one stream over several channels: from the first to go live to the last to end', () => {
    const marks = [on(T('20:00')), on(T('20:01'), 'kick'), off(T('23:00'), 'kick')];
    assert.deepEqual(spans(marks, T('23:30')), [['01T20:00', null, true]], 'Kick ended, Twitch goes on');
    assert.deepEqual(spans([...marks, off(T('23:40'))], T('23:59')), [['01T20:00', '01T23:40', false]]);
});

test('events that never arrived: a lost offline ends with the next start or after two days, a lone offline is nothing', () => {
    assert.deepEqual(spans([on(T('20:00')), on(T('19:00', 2)), off(T('22:00', 2))], T('23:00', 2)), [['01T20:00', '02T19:00', false], ['02T19:00', '02T22:00', false]]);
    assert.deepEqual(spans([on(T('20:00', 1))], T('21:00', 4)), [['01T20:00', null, false]], 'nobody streams for three days');
    assert.deepEqual(spans([off(T('14:34'))], T('15:00')), []);
});

test('labels, credits and the Live page ask the same question: when did this stream begin', async () => {
    const ago = (minutes) => Math.floor(Date.now() / 1000) * 1000 - minutes * 60_000;
    let marks = [on(ago(600)), off(ago(301)), on(ago(299))];
    const db = { query: async () => [[...marks].reverse().map((m) => ({ type: m.type, platform: m.platform, channel_id: m.channelId, occurred_at: new Date(m.at) }))] };
    const ostore = createOverlayStore({ db });
    assert.equal((await ostore.lastStreamStart(7, new Date(ago(360)))).getTime(), ago(600), 'still live: also when it began before the time asked for');
    marks = [...marks, off(ago(250))];
    assert.equal(await ostore.lastStreamStart(7, new Date(ago(120))), null, 'that stream is long over');
    assert.equal((await ostore.lastStreamStart(7)).getTime(), ago(600));
});

/** A stream bot with an event log, channels as their platforms show them, and a settings column that outlives a "restart". */
function world() {
    const w = { now: T('20:00'), marks: [], events: [], first: [], live: {}, settings: {}, raised: [], asked: 0 };
    w.start = () => createStreamNumbers({ now: () => w.now, raise: (pid, ev) => w.raised.push(ev), profiles: async () => [7],
        store: { listChannels: async () => [{ platform: 'twitch', platform_user_id: '9' }, { platform: 'kick', platform_user_id: '9' }, { platform: 'youtube', platform_user_id: '9' }],
            getProfile: async () => ({ settings: JSON.parse(JSON.stringify(w.settings)) }), setSettingsKey: async (pid, k, v) => { w.settings[k] = JSON.parse(JSON.stringify(v)); } },
        ostore: { streamMarks: async () => w.marks, eventsSince: async (pid, since) => w.events.filter((e) => e.at >= since.getTime()), countSince: async (pid, since, until) => w.first.filter((at) => at >= since.getTime() && at <= until.getTime()).length },
        streamInfo: { get: async ({ platform }) => { w.asked++; const l = w.live[platform]; return l ? { live: true, viewers: l.viewers, startedAt: l.startedAt ? new Date(l.startedAt).toISOString() : null } : { live: false, viewers: 0, startedAt: null }; } } });
    w.minutes = async (n, numbers) => { for (let i = 0; i < n; i++) { w.now += 60_000; await numbers.tick(); } };
    return w;
}

test('a restart in the middle of a stream: the counts, the highest and the average viewers go on', async () => {
    const w = world();
    w.marks = [on(T('20:00')), on(T('20:00'), 'kick')];
    w.live = { twitch: { viewers: 40 }, kick: { viewers: 10 } };
    w.events = [{ type: 'follow', at: T('19:00') }, { type: 'follow', at: T('20:01') }, { type: 'gift_sub', amount: 5, name: 'Wren', at: T('20:02') }, { type: 'tip', amount: 12.5, currency: 'USD', at: T('20:03') }, { type: 'tip', amount: 5, currency: 'EUR', at: T('20:03') }];
    w.first = [T('19:30'), T('20:05'), T('20:20')];
    const before = w.start();
    await w.minutes(2, before);
    w.live.twitch.viewers = 90; await w.minutes(2, before);
    const after = w.start();   // the bot was restarted
    w.live.twitch.viewers = 20; w.events.push({ type: 'follow', at: T('20:10') }); w.now = T('21:20');
    await w.minutes(1, after);
    const n = await after.of(7);
    assert.deepEqual([n.live, n.minutes, n.sum.counts.followers, n.sum.counts.gifted, n.newChatters], [true, 81, 2, 5, 2]);
    assert.deepEqual([n.viewers.max, Math.round(n.viewers.avg)], [100, Math.round((50 + 50 + 100 + 100 + 30) / 5)], 'both channels together, before and after the restart');
    const v = sessionValues(n);
    assert.deepEqual([v.followers, v.tips, v['tips.eur'], v.length, v['viewers.max']], ['2', '12.50 USD + 5.00 EUR', '5.00', '1h 21m', '100']);
});

test('after the end the values stay those of that stream; a new stream starts at zero', async () => {
    const w = world(); const numbers = w.start();
    w.marks = [on(T('20:00'))]; w.live = { twitch: { viewers: 30 } }; w.events = [{ type: 'follow', at: T('20:30') }, { type: 'follow', at: T('22:30') }];
    await w.minutes(3, numbers);
    w.live = {}; w.marks.push(off(T('22:00'))); w.now = T('23:00');
    let n = await numbers.of(7);
    assert.deepEqual([n.live, n.minutes, n.sum.counts.followers, n.viewers.max], [false, 120, 1, 30], 'a follow after the stream is not part of it');
    w.marks.push(on(T('23:30'))); w.now = T('23:31'); numbers.forget(7);
    n = await numbers.of(7);
    assert.deepEqual([n.live, n.sum.counts.followers, n.viewers], [true, 0, null], 'the platform does not show the new stream yet');
});

test('a "live" that never arrived is taken from the platform, and a lost "offline" is noticed', async () => {
    const w = world(); const numbers = w.start();
    w.live = { kick: { viewers: 12, startedAt: T('19:50') } };
    await w.minutes(1, numbers);
    let n = await numbers.of(7);
    assert.deepEqual([n.live, new Date(n.start).toISOString().slice(11, 16), n.viewers.max], [true, '19:50', 12]);
    w.marks = [on(T('20:02'))]; w.live = { twitch: { viewers: 5 } }; await w.minutes(2, numbers);
    w.live = {}; await w.minutes(9, numbers); assert.equal(w.raised.length, 0, 'the platform may just not have noticed yet');
    await w.minutes(3, numbers); n = await numbers.of(7);
    assert.deepEqual([n.live, w.raised.length, w.raised[0]?.type], [false, 1, 'stream.ended']);
});

test('"Stream is over": once, ten minutes after the last channel ended, not for a drop, not again after a restart, not for yesterday', async () => {
    const w = world(); let numbers = w.start();
    w.marks = [on(T('20:00')), on(T('20:00'), 'kick')]; w.live = { twitch: { viewers: 5 }, kick: { viewers: 1 } };
    await w.minutes(5, numbers);
    w.live = { twitch: { viewers: 5 } }; w.marks.push(off(w.now, 'kick')); await w.minutes(20, numbers); assert.equal(w.raised.length, 0, 'Twitch is still live');
    w.live = {}; w.marks.push(off(w.now)); await w.minutes(8, numbers); w.live = { twitch: { viewers: 5 } }; w.marks.push(on(w.now)); await w.minutes(20, numbers); assert.equal(w.raised.length, 0, 'back after 8 minutes');
    w.live = {}; const end = w.now; w.marks.push(off(end)); await w.minutes(9, numbers); assert.equal(w.raised.length, 0);
    await w.minutes(10, numbers);
    assert.deepEqual(w.raised.map((e) => [e.type, e.platform, e.internal, e.dedupeKey]), [['stream.ended', 'bot', true, `stream-ended:${end}`]]);
    numbers = w.start(); await w.minutes(2, numbers);
    assert.equal(new Set(w.raised.map((e) => e.dedupeKey)).size, 1, 'the event log takes that key once');
    w.now += 5 * 3600_000; w.raised = []; await w.minutes(2, w.start()); assert.equal(w.raised.length, 0);
});

test('in words: only what happened, each currency on its own', () => {
    const n = (counts, tips = [], newChatters = 0) => ({ sum: { counts, tips }, newChatters });
    assert.equal(summaryLine(n({ followers: 12, subs: 3, raids: 2 })), '12 new followers, 3 subs and 2 raids');
    assert.equal(summaryLine(n({ followers: 1, subs: 6, gifted: 5, bits: 1500 }, [{ currency: 'USD', total: 12.5 }, { currency: 'EUR', total: 5 }], 1)), '1 new follower, 6 subs (5 gifted), 1,500 Bits, 12.50 USD + 5.00 EUR in tips and 1 first-time chatter');
    assert.equal(summaryLine(null), 'no new followers this time');
    assert.deepEqual(Object.keys(sessionValues(null)).sort(), SESSION_VARS.map(([k]) => k).sort(), 'every listed value exists, also before the first stream');
    assert.equal(sessionValues(null)['viewers.max'], '?', 'not counted is not zero');
});

test('in automations, timers and Discord posts {session.…}; in chat commands {{session:…}}; read only when a text uses one', async () => {
    let reads = 0; const published = [];
    const box = { store: { table: (n) => `sb_${n}`, listChannels: async () => [], getProfile: async () => ({ settings: {} }), setSettingsKey: async () => {} }, streamInfo: { get: async () => null }, pool: { query: async () => [[]] }, logger: null,
        feed: { publish: (pid, ev) => published.push(ev.type) }, ingest: { allowInternal() {}, internal() {} },
        overlays: { ostore: { streamMarks: async () => { reads++; return [on(Date.now() - 3600_000)]; }, eventsSince: async () => [{ type: 'follow', at: Date.now() - 1000 }, { type: 'tip', amount: 5, currency: 'EUR', at: Date.now() - 900 }], countSince: async () => 0 } } };
    const numbers = await attachStreamNumbers(box);
    const render = createRenderer({});
    const say = (text) => render(text, { ev: { type: 'chat', platform: 'twitch', user: { name: 'Wren' } }, profileId: 7 });
    assert.equal(await say('Hi {user.name}'), 'Hi Wren'); assert.equal(reads, 0);
    assert.equal(await say('{session.followers} {plural:{session.followers}|follower|followers}, {session.tips.eur} EUR, {session.tips.usd} USD, {SESSION.length}'), '1 follower, 5.00 EUR, 0.00 USD, 1h 00m');
    const known = reads; box.feed.publish(7, { type: 'follow' }); await say('{session.followers}'); assert.ok(reads > known, 'a new follower: read again at once');
    assert.deepEqual([templateWarnings('{session.summary} {session.tips.eur}'), templateWarnings('{session.nothing}').length], [[], 1]);
    for (const [k] of SESSION_VARS) assert.ok(STREAM_VARS.some((v) => v.token === `{session.${k}}`), `the editor lists ${k}`);
    assert.ok(eventType('stream.ended')); assert.equal(describeEvent({ type: 'stream.ended', amount: 200 }), 'Stream is over after 3h 20m');
    const asked = [];
    const vars = createVars2({ sessionValue: async (pid, name) => { asked.push([pid, name]); return '12'; } });
    assert.equal(await vars.fillAsync('Tonight: {{session:followers}} new, most {{session:viewers max}}, {{session}}', { profileId: 7, platform: 'kick' }), 'Tonight: 12 new, most 12, 12');
    assert.deepEqual(asked, [[7, 'followers'], [7, 'viewers.max'], [7, 'summary']]);
    assert.ok(VARS2.some(([k]) => k === 'session:followers')); numbers.stop();
});

test('the Live page shows the same numbers', async () => {
    const p = await studioPage('studio-web-live', { scripts: ['studio-web/common.js', 'studio-web/live.js'], locals: { panel: null, page: {} }, api: { 'GET /stream/bot/api/session': { live: true, streamStart: '2026-12-01T20:00:00Z', minutes: 95,
        newChatters: 4, viewers: { max: 40, avg: 21.4 }, counts: { followers: 12, raids: 2, raiders: 84 }, tips: [], top: {} } } });
    assert.equal(p.text('swl-tops'), '84 viewers raided in · Up to 40 viewers at once, 21 on average · 4 in chat for the first time · Live for 1 h 35 min');
});
