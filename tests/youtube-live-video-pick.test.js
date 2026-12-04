import test from 'node:test';
import assert from 'node:assert/strict';
import { pageVideoId, pageChannelId, pageWatchIds, confirmLiveFromPage, checkKnownLiveVideo, channelUcFor } from '../utils/platforms/youtube.js';

// 2026-12-03: YouTube live posts carried another channel's 24/7 stream ("Deep Work Music…", "Tranquil Autumn Cafe Jazz…",
// started in September). The rendered /live page lists "up next" videos, and the checker took the first /watch?v= in it.
const OWNER = 'UCownerownerownerowner12';   // UC + 22, the real channel id shape
const OTHER = 'UCotherotherotherother12';
const SIDEBAR = '<a href="/watch?v=Sidebar24x7">Deep Work Music</a>';
const watchPage = (id) => `<html><body>${SIDEBAR}<link rel="canonical" href="https://www.youtube.com/watch?v=${id}">`
    + `<script>var p={"videoDetails":{"videoId":"${id}","title":"x","channelId":"${OWNER}"},"isLive":true}</script></body></html>`;
const channelPage = (...ids) => `<html><link rel="canonical" href="https://www.youtube.com/channel/${OWNER}">`
    + ids.map((id) => `<a href="/watch?v=${id}">v</a>`).join('') + '</html>';

const item = (id, { channelId = OWNER, live = 'live', title = `title ${id}`, ended = false } = {}) => ({
    id, snippet: { channelId, liveBroadcastContent: live, title, thumbnails: { high: { url: `https://i.ytimg.com/${id}.jpg` } } },
    liveStreamingDetails: { actualStartTime: '2026-12-03T17:40:00Z', concurrentViewers: '12', ...(ended ? { actualEndTime: '2026-12-03T18:00:00Z' } : {}) },
});
function api(items, handles = {}) {
    const asked = [];
    const handlesAsked = [];
    const fetchImpl = async (url) => {
        const u = new URL(url);
        if (u.pathname.endsWith('/channels')) {
            handlesAsked.push(u.searchParams.get('forHandle'));
            const id = handles[u.searchParams.get('forHandle').slice(1)];
            return { ok: true, json: async () => ({ items: id ? [{ id }] : [] }) };
        }
        asked.push(u.searchParams.get('id'));
        const ids = asked.at(-1).split(',');
        return { ok: true, json: async () => ({ items: items.filter((i) => ids.includes(i.id)) }) };
    };
    return { fetchImpl, asked, handlesAsked };
}
// What the bot's browser actually renders for a live channel whose page stays on /live (Sky News, Lofi Girl, 2026-12-03):
// the app has replaced the canonical link and there is no player data, only links.
const renderedLivePage = (...ids) => '<html><link rel="canonical" href="undefined">' + ids.map((id) => `<a href="/watch?v=${id}">v</a>`).join('') + '</html>';

test('the page\'s own video wins over an earlier sidebar link', () => {
    assert.equal(pageVideoId(watchPage('OwnVideo001')), 'OwnVideo001');
    assert.equal(pageVideoId(`${SIDEBAR}"videoDetails":{"videoId":"OwnVideo002","title":"t"}`), 'OwnVideo002', 'player data alone');
    assert.equal(pageVideoId(channelPage('Sidebar24x7')), null, 'a channel page has no video of its own');
    assert.equal(pageChannelId(channelPage()), OWNER);
    assert.equal(pageChannelId(watchPage('OwnVideo001')), OWNER);
    assert.deepEqual(pageWatchIds(channelPage('A2345678901', 'A2345678901', 'B2345678901')), ['A2345678901', 'B2345678901']);
});

test('a live own video is confirmed with the API\'s title, thumbnail and start; only that id is asked for', async () => {
    const { fetchImpl, asked } = api([item('OwnVideo001', { title: 'Final Fantasy X - LIVE STREAM!!!' }), item('Sidebar24x7', { channelId: OTHER })]);
    const r = await confirmLiveFromPage('ScaR-S-PunK', watchPage('OwnVideo001'), { key: 'k', fetchImpl });
    assert.deepEqual(asked, ['OwnVideo001']);
    assert.equal(r.isLive, true);
    assert.equal(r.videoId, 'OwnVideo001');
    assert.equal(r.title, 'Final Fantasy X - LIVE STREAM!!!');
    assert.equal(r.startedAt, '2026-12-03T17:40:00Z');
    assert.equal(r.url, 'https://www.youtube.com/@ScaR-S-PunK');
    assert.equal(r.viewers, 12);
});

test('an upcoming or ended own video is not live, even with a live stream in the sidebar', async () => {
    for (const own of [item('OwnVideo001', { live: 'upcoming' }), item('OwnVideo001', { ended: true })]) {
        const { fetchImpl } = api([own, item('Sidebar24x7', { channelId: OTHER })]);
        assert.equal(await confirmLiveFromPage('TeddGaming1', watchPage('OwnVideo001'), { key: 'k', fetchImpl }), null);
    }
});

test('without an own video, only a live video of the tracked channel counts (handle resolved by the API, cached)', async () => {
    const page = renderedLivePage('Sidebar24x7', 'OwnLive0001');
    const cache = new Map();
    const mine = api([item('Sidebar24x7', { channelId: OTHER }), item('OwnLive0001')], { ForsakenPNAY: OWNER });
    assert.equal((await confirmLiveFromPage('ForsakenPNAY', page, { key: 'k', fetchImpl: mine.fetchImpl, cache })).videoId, 'OwnLive0001');
    await confirmLiveFromPage('forsakenpnay', page, { key: 'k', fetchImpl: mine.fetchImpl, cache });
    assert.deepEqual(mine.handlesAsked, ['@ForsakenPNAY'], 'the handle lookup is cached, case-insensitively');

    const theirs = api([item('Sidebar24x7', { channelId: OTHER }), item('OwnLive0001', { live: 'none' })], { ForsakenPNAY: OWNER });
    assert.equal(await confirmLiveFromPage('ForsakenPNAY', page, { key: 'k', fetchImpl: theirs.fetchImpl, cache: new Map() }), null,
        'another channel\'s 24/7 stream is not this streamer going live');

    const byId = api([item('OwnLive0001')]);
    assert.equal((await confirmLiveFromPage(OWNER, page, { key: 'k', fetchImpl: byId.fetchImpl })).videoId, 'OwnLive0001');
    assert.deepEqual(byId.handlesAsked, [], 'a stored UC id needs no lookup');

    const pageOwner = api([item('Sidebar24x7', { channelId: OTHER }), item('OwnLive0001')], {});
    assert.equal((await confirmLiveFromPage('UnknownHandle', channelPage('Sidebar24x7', 'OwnLive0001'), { key: 'k', fetchImpl: pageOwner.fetchImpl, cache: new Map() })).videoId,
        'OwnLive0001', 'handle unknown to the API: the page\'s own channel link decides');
    assert.equal(await confirmLiveFromPage('UnknownHandle', renderedLivePage('OwnLive0001'), { key: 'k', fetchImpl: pageOwner.fetchImpl, cache: new Map() }), null,
        'no channel known at all: not live');
});

test('channelUcFor: UC ids pass through; API failure is undefined, an unknown handle null', async () => {
    assert.equal(await channelUcFor(OWNER, { key: '' }), OWNER);
    assert.equal(await channelUcFor('@x', { key: '', cache: new Map() }), undefined);
    assert.equal(await channelUcFor('x', { key: 'k', cache: new Map(), fetchImpl: async () => ({ ok: false }) }), undefined);
    assert.equal(await channelUcFor('x', { key: 'k', cache: new Map(), fetchImpl: api([], {}).fetchImpl }), null);
});

test('no key or an API failure leaves the decision to the page (undefined)', async () => {
    assert.equal(await confirmLiveFromPage('x', watchPage('OwnVideo001'), { key: '', fetchImpl: async () => { throw new Error('not called'); } }), undefined);
    assert.equal(await confirmLiveFromPage('x', watchPage('OwnVideo001'), { key: 'k', fetchImpl: async () => ({ ok: false }) }), undefined);
    assert.equal(await confirmLiveFromPage('x', watchPage('OwnVideo001'), { key: 'k', fetchImpl: async () => { throw new Error('net'); } }), undefined);
});

test('the known-video re-check still answers from the API and forgets an ended video', async () => {
    const known = new Map([['TeddGaming1', { videoId: 'OwnVideo001', at: Date.now() }]]);
    const live = await checkKnownLiveVideo('TeddGaming1', { key: 'k', known, fetchImpl: api([item('OwnVideo001')]).fetchImpl });
    assert.equal(live.videoId, 'OwnVideo001');
    assert.equal(await checkKnownLiveVideo('TeddGaming1', { key: 'k', known, fetchImpl: api([item('OwnVideo001', { ended: true })]).fetchImpl }), null);
    assert.equal(known.has('TeddGaming1'), false);
});
