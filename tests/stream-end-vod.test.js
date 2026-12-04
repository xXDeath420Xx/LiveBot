import test from 'node:test';
import assert from 'node:assert/strict';
import { getEndedStreamVod, kickPastStreams } from '../core/stream-end-vod.js';
import { getLatestLiveReplay } from '../utils/platforms/youtube.js';
import { streamEndedDescription } from '../utils/announcer.js';

// 2026-12-03: ended Kick and YouTube posts said "This streamer does not have VODs enabled" because only Twitch looked
// for a replay. Owner: link the replay for YouTube and Kick too.

test('Kick links the channel\'s past streams page (Kick has no public VOD API)', async () => {
    assert.deepEqual(await getEndedStreamVod('kick', 'WickedPinay'),
        { url: 'https://kick.com/wickedpinay/videos', title: null, label: 'Watch past streams on Kick' });
    assert.equal(kickPastStreams(''), null);
});

test('Twitch and YouTube use their own lookups, once per streamer per 5 minutes; failures give null', async () => {
    const cache = new Map();
    let calls = 0;
    const youtubeReplay = async (u, o) => { calls++; return { url: 'https://www.youtube.com/watch?v=AAAAAAAAAAA', title: `t ${u} ${o.startedAt}`, label: 'Watch the replay' }; };
    const a = await getEndedStreamVod('youtube', 'ForsakenPNAY', { startedAt: '2026-12-03T17:40:00Z', youtubeReplay, cache, now: 1000 });
    const b = await getEndedStreamVod('YouTube', 'forsakenpnay', { youtubeReplay, cache, now: 2000 });
    assert.equal(a.title, 't ForsakenPNAY 2026-12-03T17:40:00Z');
    assert.equal(b, a, 'second server, same stream: the cached answer');
    assert.equal(calls, 1);
    await getEndedStreamVod('youtube', 'ForsakenPNAY', { youtubeReplay, cache, now: 1000 + 5 * 60_000 + 1 });
    assert.equal(calls, 2, 'asked again after 5 minutes');

    const twitchVod = async () => ({ url: 'https://www.twitch.tv/videos/1', title: 'vod' });
    assert.equal((await getEndedStreamVod('twitch', 'x', { twitchVod, cache: new Map() })).url, 'https://www.twitch.tv/videos/1');
    assert.equal(await getEndedStreamVod('twitch', 'x', { twitchVod: async () => { throw new Error('helix down'); }, cache: new Map() }), null);
    assert.equal(await getEndedStreamVod('youtube', 'x', { youtubeReplay: async () => ({ title: 'no url' }), cache: new Map() }), null);
    assert.equal(await getEndedStreamVod('rumble', 'x'), null);
    assert.equal(await getEndedStreamVod('youtube', ''), null);
});

const UC = 'UCownerownerownerowner12';
function ytApi(videos) {
    const asked = [];
    const fetchImpl = async (url) => {
        const u = new URL(url);
        asked.push(u.pathname.split('/').pop());
        if (u.pathname.endsWith('/channels')) return { ok: true, json: async () => ({ items: [{ id: UC }] }) };
        if (u.pathname.endsWith('/playlistItems')) {
            assert.equal(u.searchParams.get('playlistId'), 'UU' + UC.slice(2));
            return { ok: true, json: async () => ({ items: videos.map((v) => ({ contentDetails: { videoId: v.id } })) }) };
        }
        const ids = u.searchParams.get('id').split(',');
        return { ok: true, json: async () => ({ items: videos.filter((v) => ids.includes(v.id)) }) };
    };
    return { fetchImpl, asked };
}
const bc = (id, start, end, title = `stream ${id}`) => ({ id, snippet: { title }, liveStreamingDetails: { actualStartTime: start, ...(end ? { actualEndTime: end } : {}) } });

test('YouTube replay: the newest ended broadcast that started with this stream; never an older one', async () => {
    const videos = [
        bc('Upload00001', null, null),                                                       // a normal upload
        bc('Live0000001', '2026-12-03T17:41:00Z', '2026-12-03T20:00:00Z', 'WET/BOBA LEGION'),
        bc('Live0000000', '2026-12-02T08:05:00Z', '2026-12-02T11:00:00Z', 'yesterday'),
    ];
    videos[0].liveStreamingDetails = undefined;
    const { fetchImpl } = ytApi(videos);
    const r = await getLatestLiveReplay('ForsakenPNAY', { startedAt: '2026-12-03T17:40:00Z', key: 'k', fetchImpl, cache: new Map() });
    assert.deepEqual(r, { url: 'https://www.youtube.com/watch?v=Live0000001', title: 'WET/BOBA LEGION', label: 'Watch the replay' });

    const older = await getLatestLiveReplay('ForsakenPNAY', { startedAt: '2026-12-04T09:00:00Z', key: 'k', fetchImpl, cache: new Map() });
    assert.equal(older, null, 'this stream\'s replay is not up (private, removed or still processing): no older replay instead');

    const stillLive = ytApi([bc('Live0000002', '2026-12-03T17:41:00Z', null)]);
    assert.equal(await getLatestLiveReplay('x', { startedAt: '2026-12-03T17:40:00Z', key: 'k', fetchImpl: stillLive.fetchImpl, cache: new Map() }), null, 'not ended yet');

    const noStart = await getLatestLiveReplay('x', { key: 'k', fetchImpl, cache: new Map(), now: Date.parse('2026-12-03T21:00:00Z') });
    assert.equal(noStart.url, 'https://www.youtube.com/watch?v=Live0000001', 'no start known: an ended stream from the last 12 h');
});

test('YouTube replay never throws: no key, API errors and network failures give null', async () => {
    assert.equal(await getLatestLiveReplay('x', { key: '', cache: new Map() }), null);
    assert.equal(await getLatestLiveReplay('x', { key: 'k', cache: new Map(), fetchImpl: async () => ({ ok: false }) }), null);
    assert.equal(await getLatestLiveReplay('x', { key: 'k', cache: new Map(), fetchImpl: async () => { throw new Error('net'); } }), null);
});

test('the ended text: replay link when there is one; "VODs not enabled" only for Twitch', () => {
    assert.equal(streamEndedDescription('twitch', { url: 'https://www.twitch.tv/videos/1', title: 'vod' }), '**[Watch the VOD](https://www.twitch.tv/videos/1)**\nvod');
    assert.equal(streamEndedDescription('youtube', { url: 'https://www.youtube.com/watch?v=A', title: 'T', label: 'Watch the replay' }), '**[Watch the replay](https://www.youtube.com/watch?v=A)**\nT');
    assert.equal(streamEndedDescription('kick', kickPastStreams('joehew')), '**[Watch past streams on Kick](https://kick.com/joehew/videos)**');
    assert.equal(streamEndedDescription('twitch', null), 'This streamer does not have VODs enabled — sorry you missed the stream!');
    assert.equal(streamEndedDescription('youtube', null), 'The stream has ended — sorry you missed it!');
    assert.doesNotMatch(streamEndedDescription('kick', null), /VODs enabled/);
});
