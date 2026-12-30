/*
 * Kicks and YouTube members where Bits and subs count (SBOT-26): a Kicks goal, a goal for YouTube members, two Kicks labels and points
 * for Kicks. From the event as the platform sends it to the overlay's number, the label's text and the viewer's points. No database.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOverlayService } from '../core/stream-bot/overlays/service.js';
import { createViewerService } from '../core/stream-bot/viewers/service.js';
import { withDefaults } from '../core/stream-bot/viewers/settings.js';
import { GOAL_CHOICES, LABEL_KEYS, LABEL_TITLE, defaultConfig, goalIncrement, validateConfig } from '../core/stream-bot/overlays/config.js';
import { normaliseControlKick } from '../core/stream-bot/control/events.js';
import { normaliseYouTubeMessage } from '../core/stream-bot/youtube/normalise.js';
import { viewersDemo } from '../scripts/site-shots/stream-bot-viewers-demo.mjs';
import { ROOT } from './fixtures/page-script.js';
import { renderView } from './fixtures/studio-page.js';

const kicks = (amount, name = 'pipsqueak', id = 200000001) => normaliseControlKick('kicks.gifted', { broadcaster: { user_id: 800000001, username: 'maplehollow' }, sender: { user_id: id, username: name },
    gift: { amount, name: 'Rage Quit', type: 'LEVEL_UP', tier: 'basic', message: 'GG' }, created_at: '2026-12-29T18:00:00Z' });
let line = 0;
const youtube = (type, details = {}) => normaliseYouTubeMessage({ id: `m${++line}`, snippet: { type, publishedAt: '2026-12-29T18:00:00Z', ...details }, authorDetails: { channelId: 'UCfan00000000000000000001', displayName: 'Hazel' } }, { channelId: 'UCmaple0000000000000000001' });
const MEMBER = {
    new: (isUpgrade = false) => youtube('newSponsorEvent', { newSponsorDetails: { memberLevelName: 'Leaf', isUpgrade } }),
    milestone: () => youtube('memberMilestoneChatEvent', { memberMilestoneChatDetails: { memberMonth: 7, userComment: 'hi', memberLevelName: 'Leaf' } }),
    gifting: (n) => youtube('membershipGiftingEvent', { membershipGiftingDetails: { giftMembershipsCount: n, giftMembershipsLevelName: 'Leaf' } }),
    received: () => youtube('giftMembershipReceivedEvent', { giftMembershipReceivedDetails: { memberLevelName: 'Leaf', gifterChannelId: 'UCx', associatedMembershipGiftingMessageId: 'm1' } }),
};

/** An overlay service with one goal; recent: the events its store has, newest last. */
function goalOf(metric, { recent = [] } = {}) {
    const row = { id: 1, profileId: 7, type: 'goal', name: 'Goal', config: { ...defaultConfig('goal'), metric, target: 500 }, state: { current: 0 } };
    const ostore = { list: async (pid, { type } = {}) => (type && type !== 'goal' ? [] : [structuredClone(row)]), get: async () => structuredClone(row), touch: async () => {}, setState: async (id, state) => { row.state = structuredClone(state); },
        latestEvent: async (pid, types) => recent.filter((e) => types.includes(e.type)).map((e) => ({ ...e, name: e.user?.name })).at(-1) || null, biggestEvent: async () => null, lastStreamStart: async () => new Date('2026-12-29T17:00:00Z'),
        eventsSince: async () => recent.map((e) => ({ ...e, name: e.user?.name, at: e.occurredAt })) };
    const service = createOverlayService({ timers: false, limits: { goalWriteMs: 0 }, store: {}, ostore });
    return { service, current: async () => (await service.goalsOf(7))[0].current, event: async (ev) => { assert.ok(ev, 'a known event'); await service.onEvent(7, ev); } };
}

test('a Kicks goal grows by the Kicks that arrive; nothing else moves it, and it can be chosen', async () => {
    const g = goalOf('kicks');
    await g.event(kicks(100)); await g.event(kicks(50));
    await g.event({ type: 'cheer', platform: 'twitch', amount: 300 });
    await g.event({ ...kicks(1000), test: true });
    assert.equal(await g.current(), 150);
    assert.deepEqual(GOAL_CHOICES.filter((c) => /Kicks|YouTube members/.test(c.label)).map((c) => [c.value, c.group, c.reads]), [['members', 'Counted from 0', ''], ['kicks', 'Counted from 0', '']]);
    for (const metric of ['kicks', 'members']) assert.equal(validateConfig('goal', { ...defaultConfig('goal'), metric }).value.metric, metric, 'saved as chosen');
});

test('YouTube members have a goal of their own: new ones and gifts, each once; a running Subs goal is left as it was', async () => {
    const g = goalOf('members');
    await g.event(MEMBER.new());
    assert.equal(await g.current(), 1);
    await g.event(MEMBER.milestone()); await g.event(MEMBER.new(true));
    assert.equal(await g.current(), 1, 'members for months, and one who chose a higher level');
    await g.event(MEMBER.gifting(5));
    for (let i = 0; i < 5; i++) await g.event(MEMBER.received());
    assert.equal(await g.current(), 6, 'five gifts are five members, not ten');
    await g.event({ type: 'membership', platform: 'kofi', metadata: { kind: 'Subscription' } });
    await g.event({ type: 'gift_sub', platform: 'twitch', amount: 10 });
    assert.equal(await g.current(), 6, 'only YouTube');
    const subs = goalOf('subs');
    await subs.event(MEMBER.new());
    assert.equal(await subs.current(), 0);
    assert.equal(goalIncrement('subs', { type: 'sub', platform: 'kick', metadata: {} }), 1);
});

test('two labels for Kicks: who gave some last and how many came in this stream, current as soon as they arrive', async () => {
    assert.deepEqual(['latest_kicks', 'session_kicks'].map((k) => [LABEL_KEYS.includes(k), LABEL_TITLE[k]]), [[true, 'Latest Kicks'], [true, 'Kicks this stream']]);
    const recent = [kicks(1500, 'Wren', 1), kicks(100, 'Pipsqueak', 2)];
    const { service, event } = goalOf('kicks', { recent });
    const say = async () => { const { values } = await service.labelsSnapshot(7); return [values.latest_kicks, values.session_kicks]; };
    assert.deepEqual(await say(), [{ name: 'Pipsqueak', detail: '100 Kicks' }, { name: '1,600', detail: '' }]);
    recent.push(kicks(400, 'Hazel', 3));
    await event(recent.at(-1));
    assert.deepEqual(await say(), [{ name: 'Hazel', detail: '400 Kicks' }, { name: '2,000', detail: '' }], 'not after the cache runs out');
    const items = defaultConfig('labels').items;
    assert.equal(items.some((k) => /kicks/.test(k)), false, 'a new label overlay shows what it showed before');
});

test('points for Kicks: per full 100, only once the streamer has set it', async () => {
    const run = async (earn) => {
        const changes = [];
        const row = { id: 5, platform: 'kick', roles: [], personId: 5 };
        const vstore = { available: async () => true, seen: async (pid, p, users) => users.map(() => ({ row, beforeMinutes: 0 })), addStats: async () => row, changePoints: async (pid, id, amount, o) => { changes.push([id, amount, o?.note]); return { ok: true, change: amount, before: 0, balance: amount, targetId: id }; },
            personTotals: async () => new Map(), person: async () => ({ primary: row, points: 0, totals: { watchMinutes: 0, messages: 0 } }), setRank: async () => {}, addHistory: async () => {} };
        const svc = createViewerService({ db: null, store: { getProfile: async () => ({ settings: { viewers: earn ? { earn } : {} } }), setSettingsKey: async () => {} }, vstore, streamInfo: { get: async () => null } });
        for (const n of [99, 100, 250]) await svc.onEvent(7, kicks(n));
        await svc.onEvent(7, { ...kicks(500), test: true });
        return changes;
    };
    assert.deepEqual(await run(null), [], 'nobody gets points that the streamer did not switch on');
    assert.deepEqual((await run({ kicksPer100: 10 })).map((c) => c.slice(0, 2)), [[5, 10], [5, 20]]);
    assert.match((await run({ kicksPer100: 10 }))[1][2], /^Kicks bonus \(250 Kicks\)$/);
    assert.deepEqual([withDefaults({}).earn.kicksPer100, withDefaults({}).earn.bitsPer100, withDefaults({ earn: { kicksPer100: '25' } }).earn.kicksPer100, withDefaults({ earn: { kicksPer100: -5 } }).earn.kicksPer100], [0, 10, 25, 0]);
});

test('the settings page has a field for it', async () => {
    const { settings } = await viewersDemo({ root: ROOT });
    const html = renderView(settings.template, settings.locals);
    assert.match(html, /<label class="cf-row-label" for="sbv-earn-kicksPer100">Every 100 Kicks<\/label>/);
    assert.match(html, /id="sbv-earn-kicksPer100" data-earn="kicksPer100"[^>]* value="10"/);
});
