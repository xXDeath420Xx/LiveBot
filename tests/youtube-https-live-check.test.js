import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchLivePage, decideFromLivePage, pageMeta, _checkYouTubeForTests as checkYouTube } from '../utils/platforms/youtube.js';

const res = (status, body = '') => ({ status, ok: status >= 200 && status < 300, text: async () => body });

const CHANNEL_PAGE = '<html><head><title>Some Streamer - YouTube</title><meta property="og:title" content="Some Streamer"><meta property="og:image" content="https://yt3.ggpht.com/og=s900"></head>'
    + '<script>var ytInitialData = {"header":{"avatar":{"thumbnails":[{"url":"https://yt3.ggpht.com/avatar=s88"}]}},"x":"/watch?v=AAAAAAAAAAA"}</script></html>';
// Cut-down watch page YouTube serves this server for a live stream ("confirm you're not a bot"): no og tags, but the
// stream is named and "watching now" is there.
const LIVE_SHELL = '<html><head><title> - YouTube</title><link rel="canonical" href="undefined"></head><script>var ytInitialPlayerResponse = {"playabilityStatus":{"status":"LOGIN_REQUIRED"}};'
    + 'var x = {"currentVideoEndpoint":{"commandMetadata":{"webCommandMetadata":{"url":"/watch?v=LIVEVIDEO01"}}},"isLive":true,'
    + '"playerOverlayVideoDetailsRenderer":{"title":{"simpleText":"Late night \\"ranked\\" grind"},"subtitle":{"runs":[{"text":"217 watching now"}]}},'
    + '"videoOwnerRenderer":{"thumbnail":{"thumbnails":[{"url":"https://yt3.ggpht.com/owner=s48"}]}}}</script></html>';

test('fetchLivePage: a UC id 404s as @handle and is read from /channel/ (the browser check stopped at the 404 page)', async () => {
    const urls = [];
    const page = await fetchLivePage('UCs1X47X_qoyLAQhgADVHr_w', { fetchImpl: async (u) => { urls.push(u); return u.includes('/@') ? res(404) : res(200, LIVE_SHELL); } });
    assert.deepEqual(urls, ['https://www.youtube.com/@UCs1X47X_qoyLAQhgADVHr_w/live', 'https://www.youtube.com/channel/UCs1X47X_qoyLAQhgADVHr_w/live']);
    assert.equal(page.html, LIVE_SHELL);
});

test('fetchLivePage: both forms 404 is "no such channel"; a 429 or 5xx throws (browser fallback)', async () => {
    assert.equal(await fetchLivePage('nobody', { fetchImpl: async () => res(404) }), null);
    await assert.rejects(fetchLivePage('busy', { fetchImpl: async () => res(429) }), /HTTP 429/);
});

test('pageMeta: og tags on a channel page; overlay title and owner avatar on the live shell', () => {
    assert.deepEqual(pageMeta(CHANNEL_PAGE), { title: 'Some Streamer', thumbnailUrl: 'https://yt3.ggpht.com/og=s900', profileImageUrl: 'https://yt3.ggpht.com/avatar=s88' });
    assert.deepEqual(pageMeta(LIVE_SHELL), { title: 'Late night "ranked" grind', thumbnailUrl: null, profileImageUrl: 'https://yt3.ggpht.com/owner=s48' });
});

test('decideFromLivePage: a channel page is not live and never asks the API', async () => {
    let asked = 0;
    const r = await decideFromLivePage('some', CHANNEL_PAGE, { confirm: async () => { asked++; return null; } });
    assert.equal(r.isLive, false);
    assert.equal(r.profileImageUrl, 'https://yt3.ggpht.com/avatar=s88');
    assert.equal(asked, 0);
});

test('decideFromLivePage: a live shell is confirmed by the Data API, and the API can say no', async () => {
    const yes = await decideFromLivePage('UCx', LIVE_SHELL, { confirm: async () => ({ isLive: true, videoId: 'LIVEVIDEO01', title: 'From the API', startedAt: '2026-12-23T00:45:01.000Z' }) });
    assert.equal(yes.isLive, true);
    assert.equal(yes.videoId, 'LIVEVIDEO01');
    assert.equal(yes.profileImageUrl, 'https://yt3.ggpht.com/owner=s48');
    const no = await decideFromLivePage('UCx', LIVE_SHELL, { confirm: async () => null });
    assert.equal(no.isLive, false);
});

test('decideFromLivePage: no API answer and no own video on the page: not announced', async () => {
    const r = await decideFromLivePage('UCx', LIVE_SHELL, { confirm: async () => undefined });
    assert.equal(r.isLive, false);
});

test('checkYouTube: plain HTTPS, no browser; a network error falls back to the browser check', async () => {
    let browser = 0;
    const browserCheck = async () => { browser++; return { isLive: false, profileImageUrl: null, via: 'browser' }; };
    const ok = await checkYouTube('some', { fetchImpl: async () => res(200, CHANNEL_PAGE), browserCheck });
    assert.equal(ok.isLive, false);
    assert.equal(browser, 0);
    const down = await checkYouTube('some', { fetchImpl: async () => { throw new Error('ECONNRESET'); }, browserCheck });
    assert.equal(down.via, 'browser');
    assert.equal(browser, 1);
});
