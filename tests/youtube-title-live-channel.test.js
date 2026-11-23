import test from 'node:test';
import assert from 'node:assert/strict';
import { liveYouTubeChannel, youtubeBroadcastId } from '../core/stream-bot/control/index.js';
import { createYouTubeService } from '../core/stream-bot/youtube/service.js';
import { createQuotaGuard } from '../core/stream-bot/youtube/quota.js';

// The "Change the YouTube title" action failed with "status(...).find is not a function": service.status() returns
// { channels, quota }, not a list (found while recording the Google verification demo, 2026-11-22).
test('finds the channel in service.status() output', () => {
    const st = { channels: [{ channelId: 'UCa', live: true }, { channelId: 'UCb', live: false }], quota: {} };
    assert.equal(liveYouTubeChannel(st, 'UCa').live, true);
    assert.equal(liveYouTubeChannel(st, 'UCb').live, false);
});

test('unknown channel, empty or missing status give null; a bare list still works', () => {
    assert.equal(liveYouTubeChannel({ channels: [] }, 'UCa'), null);
    assert.equal(liveYouTubeChannel(undefined, 'UCa'), null);
    assert.equal(liveYouTubeChannel([{ channelId: 'UCa' }], 'UCa').channelId, 'UCa');
});

// The root cause one layer down: status() is the Connections view and never carried the broadcast id, so even read the right
// way the step had no id and always fell back to listing. The service now answers the step's question itself: broadcastFor().
function service() {
    const svc = createYouTubeService({ db: null, store: { prefix: 'stream_bot_' }, ingest: { youtube: async () => 0 }, api: {},
        auth: { token: async () => ({ accessToken: 'tok', scopes: [] }) }, quota: createQuotaGuard({ dailyUnits: 10000 }), sleep: async () => {} });
    svc._channels.set('2:UCa', { profileId: 2, channelId: 'UCa', login: 'owner', live: true, broadcastId: 'bc-live', chatId: 'chat1', title: 'Live now', messages: 0 });
    svc._channels.set('2:UCb', { profileId: 2, channelId: 'UCb', login: 'other', live: false, broadcastId: 'bc-old', chatId: null, title: 'Last time', messages: 0 });
    return svc;
}

test('service.status() is { channels, quota } with no broadcast id; broadcastFor() has it while live', () => {
    const svc = service();
    const st = svc.status(2);
    assert.ok(!Array.isArray(st) && Array.isArray(st.channels), 'an object, so status(...).find threw');
    assert.ok(st.channels.every((c) => !('broadcastId' in c)));
    assert.deepEqual(svc.broadcastFor(2, 'UCa'), { live: true, broadcastId: 'bc-live', title: 'Live now' });
    assert.deepEqual(svc.broadcastFor(2, 'UCb'), { live: false, broadcastId: null, title: 'Last time' }, 'an ended broadcast is not the one to change');
    assert.equal(svc.broadcastFor(2, 'UCz'), null);
    assert.equal(svc.broadcastFor(3, 'UCa'), null, 'another profile\'s channel');
});

test('the title step gets the live broadcast id without throwing, from either service shape', () => {
    const svc = service();
    assert.equal(youtubeBroadcastId(svc, 2, 'UCa'), 'bc-live');
    assert.equal(youtubeBroadcastId(svc, 2, 'UCb'), null);
    assert.equal(youtubeBroadcastId({ status: () => ({ channels: [{ channelId: 'UCa', live: true }], quota: {} }) }, 2, 'UCa'), null, 'an older service: no throw, the step lists the active broadcast');
    assert.equal(youtubeBroadcastId(null, 2, 'UCa'), null);
});
