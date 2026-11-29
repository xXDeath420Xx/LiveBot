import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchClips, fetchVideos, clipView, videoView, parseTwitchDuration, clipSlug, TwitchMediaError } from '../core/twitch-clips.js';
import { pickShoutoutClip, rotationList, createClipSource, catalogView } from '../core/stream-bot/media/clips.js';

/*
 * Wave D (#3): the one clip fetcher (core/twitch-clips.js, shared with the analytics cron), which clip a shoutout plays, the order the
 * clip player rotates in, and the clip source (the analytics catalog first, Twitch live otherwise). Every Twitch call is a fake fetch.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

function fakeFetch(answer) {
    const calls = [];
    const fn = async (url, opts) => {
        calls.push({ url: String(url), headers: opts?.headers || {} });
        const a = typeof answer === 'function' ? answer(String(url)) : answer;
        return { ok: (a.status || 200) < 400, status: a.status || 200, json: async () => a.body };
    };
    fn.calls = calls;
    return fn;
}
const raw = (id, o = {}) => ({ id, url: `https://clips.twitch.tv/${id}`, broadcaster_id: '900000001', broadcaster_name: 'MapleHollow_TV', creator_name: 'Juniper', title: `Clip ${id}`,
    game_id: '509658', view_count: 10, duration: 20, thumbnail_url: 'https://clips-media-assets2.twitch.tv/x.jpg', created_at: '2026-11-01T12:00:00Z', is_featured: false, ...o });
const view = (id, o = {}) => clipView(raw(id, o));

test('fetchClips builds the documented Helix query (ids, channel, dates, featured) with the token, and fetchVideos the videos one', async () => {
    const f = fakeFetch({ body: { data: [raw('AwkwardHelplessSalamanderSwiftRage')], pagination: { cursor: 'abc' } } });
    const r = await fetchClips({ token: 'app-token', clientId: 'cid', fetchImpl: f, broadcasterId: '900000001', first: 500, startedAt: '2026-11-01T00:00:00Z', endedAt: '2026-11-08T00:00:00Z', isFeatured: true });
    assert.equal(r.clips.length, 1);
    assert.equal(r.cursor, 'abc');
    const u = new URL(f.calls[0].url);
    assert.equal(u.origin + u.pathname, 'https://api.twitch.tv/helix/clips');
    assert.equal(u.searchParams.get('broadcaster_id'), '900000001');
    assert.equal(u.searchParams.get('first'), '100', 'capped at 100');
    assert.equal(u.searchParams.get('is_featured'), 'true');
    assert.equal(u.searchParams.get('started_at'), '2026-11-01T00:00:00.000Z');
    assert.equal(f.calls[0].headers.Authorization, 'Bearer app-token');
    assert.equal(f.calls[0].headers['Client-ID'], 'cid');

    await fetchClips({ token: 't', fetchImpl: f, ids: ['a1b2c3d4', 'bad id!', 'e5f6g7h8'] });
    const u2 = new URL(f.calls[1].url);
    assert.deepEqual(u2.searchParams.getAll('id'), ['a1b2c3d4', 'e5f6g7h8'], 'odd ids are dropped');
    assert.equal(u2.searchParams.get('first'), null, 'no paging with ids');

    await assert.rejects(fetchClips({ token: 't', fetchImpl: f }), TwitchMediaError);
    await assert.rejects(fetchClips({ token: null, fetchImpl: f, broadcasterId: '1' }), /no Twitch token/);
    const bad = fakeFetch({ status: 401, body: { message: 'Invalid OAuth token' } });
    await assert.rejects(fetchClips({ token: 't', fetchImpl: bad, broadcasterId: '1' }), (e) => e.status === 401 && /Invalid OAuth token/.test(e.message) && !/Bearer/.test(e.message));

    const v = fakeFetch({ body: { data: [{ id: '2222222222', title: 'Boss fight', type: 'highlight', duration: '1h2m3s', view_count: 5, created_at: '2026-11-02T00:00:00Z', thumbnail_url: 'https://static-cdn.jtvnw.net/cf_vods/x/%{width}x%{height}.jpg' }] } });
    const vr = await fetchVideos({ token: 't', fetchImpl: v, userId: '900000001', type: 'highlight', first: 5 });
    const vu = new URL(v.calls[0].url);
    assert.equal(vu.pathname, '/helix/videos');
    assert.equal(vu.searchParams.get('user_id'), '900000001');
    assert.equal(vu.searchParams.get('type'), 'highlight');
    const vv = videoView(vr.videos[0]);
    assert.equal(vv.durationSec, 3723);
    assert.match(vv.thumbnail, /320x180\.jpg$/);
});

test('clip and video views are plain and bounded; links and durations parse', () => {
    const c = view('SlugOne', { title: 'x'.repeat(500), view_count: '42', thumbnail_url: 'https://evil.example/x.jpg', is_featured: true });
    assert.equal(c.title.length, 200);
    assert.equal(c.views, 42);
    assert.equal(c.thumbnail, null, 'only Twitch image hosts');
    assert.equal(c.featured, true);
    assert.equal(clipView({ id: 'bad id' }), null);
    assert.equal(parseTwitchDuration('45m10s'), 2710);
    assert.equal(parseTwitchDuration('59s'), 59);
    assert.equal(parseTwitchDuration('junk'), 0);
    assert.deepEqual(clipSlug('look https://clips.twitch.tv/FunnyClipSlug-AbC123 lol'), { slug: 'FunnyClipSlug-AbC123', channel: null });
    assert.deepEqual(clipSlug('https://www.twitch.tv/MapleHollow_TV/clip/OtherSlug_99'), { slug: 'OtherSlug_99', channel: 'maplehollow_tv' });
    assert.equal(clipSlug('https://twitch.tv/maplehollow_tv'), null);
    assert.equal(catalogView({ clip_id: 'Cat1x', broadcaster_id: '9', view_count: 7, duration_seconds: '12.5', created_at_twitch: new Date('2026-10-01T00:00:00Z') }).durationSec, 12.5);
});

test('shoutout clip: most watched, newest or random top ten; featured first; short ones first; not the one just played', () => {
    const clips = [view('aaaaaa', { view_count: 900, duration: 55 }), view('bbbbbb', { view_count: 500, duration: 20, created_at: '2026-11-20T00:00:00Z' }),
        view('cccccc', { view_count: 100, duration: 25, created_at: '2026-11-22T00:00:00Z' }), view('dddddd', { view_count: 50, duration: 10 })];
    assert.equal(pickShoutoutClip(clips, { pick: 'top', maxSec: 60 }).id, 'aaaaaa');
    assert.equal(pickShoutoutClip(clips, { pick: 'top', maxSec: 30 }).id, 'bbbbbb', 'a clip within the length wins over a longer one');
    assert.equal(pickShoutoutClip(clips, { pick: 'recent', maxSec: 30 }).id, 'cccccc');
    assert.equal(pickShoutoutClip(clips, { pick: 'random', maxSec: 60, rand: () => 0.99 }).id, 'dddddd');
    assert.equal(pickShoutoutClip(clips, { pick: 'random', maxSec: 60, rand: () => 0 }).id, 'aaaaaa');
    assert.equal(pickShoutoutClip(clips, { pick: 'top', maxSec: 30, avoid: ['bbbbbb'] }).id, 'cccccc', 'the last one is skipped');
    assert.equal(pickShoutoutClip([clips[1]], { pick: 'top', avoid: ['bbbbbb'] }).id, 'bbbbbb', 'unless it is the only one');
    const withFeatured = [...clips, view('ffffff', { view_count: 1, duration: 30, is_featured: true })];
    assert.equal(pickShoutoutClip(withFeatured, { pick: 'top', featuredFirst: true }).id, 'ffffff');
    assert.equal(pickShoutoutClip(withFeatured, { pick: 'top', featuredFirst: false, maxSec: 60 }).id, 'aaaaaa');
    assert.equal(pickShoutoutClip([], {}), null);
});

test('rotation: most watched, newest, featured only or shuffled, and only as many as asked', () => {
    const clips = [view('aaaaaa', { view_count: 5, created_at: '2026-11-01T00:00:00Z' }), view('bbbbbb', { view_count: 50, created_at: '2026-11-03T00:00:00Z', is_featured: true }),
        view('cccccc', { view_count: 20, created_at: '2026-11-05T00:00:00Z' })];
    assert.deepEqual(rotationList(clips, { source: 'top' }).map((c) => c.id), ['bbbbbb', 'cccccc', 'aaaaaa']);
    assert.deepEqual(rotationList(clips, { source: 'recent' }).map((c) => c.id), ['cccccc', 'bbbbbb', 'aaaaaa']);
    assert.deepEqual(rotationList(clips, { source: 'featured' }).map((c) => c.id), ['bbbbbb']);
    assert.deepEqual(rotationList(clips, { source: 'top', count: 2 }).map((c) => c.id), ['bbbbbb', 'cccccc']);
    const shuffled = rotationList(clips, { source: 'random', rand: () => 0 }).map((c) => c.id);
    assert.deepEqual([...shuffled].sort(), ['aaaaaa', 'bbbbbb', 'cccccc'], 'every clip once');
});

test('clip source: another channel by login (cached, all time when the window is empty), own clips from the catalog first, then Twitch', async () => {
    const asked = [];
    const fetchClipsFake = async (a) => {
        asked.push(a);
        if (a.ids) return { clips: a.ids.map((id) => raw(id)), cursor: null };
        if (a.broadcasterId === '111' && a.startedAt) return { clips: [], cursor: null };
        return { clips: [raw('LiveOne1', { broadcaster_id: a.broadcasterId })], cursor: 'next' };
    };
    let lookups = 0;
    let t = 1_000_000;
    const src = createClipSource({ fetchClips: fetchClipsFake, appToken: async () => 'tok', lookupUser: async (l) => { lookups++; return l === 'bramblebyte' ? { id: '111', login: 'bramblebyte', display_name: 'BrambleByte' } : null; },
        catalog: async (bid) => (bid === '900000001' ? [{ clip_id: 'Catalog1', broadcaster_id: bid, view_count: 3, duration_seconds: 20, created_at_twitch: new Date() }] : []), now: () => t });
    const r = await src.forLogin('@BrambleByte', { days: 30 });
    assert.equal(r.user.name, 'BrambleByte');
    assert.equal(r.clips[0].id, 'LiveOne1', 'nothing in 30 days, so all time');
    assert.equal(asked.length, 2);
    assert.equal(asked[0].token, 'tok');
    await src.forLogin('bramblebyte', { days: 30 });
    assert.equal(lookups, 1, 'cached');
    t += 11 * 60_000;
    await src.forLogin('bramblebyte', { days: 30 });
    assert.equal(lookups, 2, 'the cache lasts ten minutes');
    assert.deepEqual(await src.forLogin('nobody_here'), { user: null, clips: [] });
    assert.deepEqual(await src.forLogin('bad login!'), { user: null, clips: [] });

    assert.deepEqual((await src.own('900000001', { days: 90 })).map((c) => c.id), ['Catalog1'], 'the analytics catalog first');
    assert.deepEqual((await src.own('222', { days: 90 })).map((c) => c.id), ['LiveOne1'], 'no catalog rows: live from Twitch');
    assert.deepEqual(await src.own('not-a-number'), []);
    assert.deepEqual((await src.byIds(['AbCdEf12'])).map((c) => c.id), ['AbCdEf12']);
    const page = await src.forChannel('222', { from: '2026-11-01T00:00:00Z', to: '2026-11-10T23:59:59Z', featured: true });
    assert.equal(page.cursor, 'next');
    const last = asked[asked.length - 1];
    assert.equal(last.isFeatured, true);
    assert.equal(new Date(last.startedAt).toISOString(), '2026-11-01T00:00:00.000Z');
});

test('one clip fetcher: the analytics cron and the stream bot both use core/twitch-clips.js; nothing else calls GET /helix/clips', () => {
    const cron = read('core/twitch-analytics-cron.js');
    assert.match(cron, /import\('\.\/twitch-clips\.js'\)/);
    assert.match(cron, /fetchClips\(\{ token: appToken, ids:/);
    assert.doesNotMatch(cron.slice(cron.indexOf('async function runClipViewDelta'), cron.indexOf('async function runSentimentBatch')), /helix\/clips/, 'the cron no longer builds its own clip request');
    for (const f of ['core/stream-bot/media/clips.js', 'core/stream-bot/media/index.js']) assert.doesNotMatch(read(f), /api\.twitch\.tv\/helix\/clips/, `${f} uses the shared fetcher`);
    assert.match(read('core/stream-bot/media/index.js'), /from '\.\.\/\.\.\/twitch-clips\.js'/);
});
