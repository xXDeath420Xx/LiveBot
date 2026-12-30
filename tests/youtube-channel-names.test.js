/*
 * YouTube channels found by auto-track (LIVE-13, 29 December 2026). They were stored under their UC… code, so a post said
 * "UC... is LIVE on YouTube" and linked to /@UC..., a page that does not exist.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
process.env.LOG_LEVEL ||= 'error';
process.env.YOUTUBE_API_KEY = 'test-key';
const { default: pool } = await import('../utils/db.js');
const { youtubeHandles } = await import('../utils/platforms/youtube-resolve.js');
const { channelUrl } = await import('../utils/channel-url.js');
const { confirmLiveFromPage } = await import('../utils/platforms/youtube.js');
const { autoTrackYouTube } = await import('../core/auto-track-platforms.js');
const { nameYouTubeCodes } = await import('../jobs/twitch-identity-sync.js');
const { _resetForTest } = await import('../core/streamer-links.js');

const CODE = 'UCabcdefghijklmnopqrstuv', CODE2 = 'UCzzzzzzzzzzzzzzzzzzzzzz', VID = 'dQw4w9WgXcQ';
const G = '100000000000000001', C = '100000000000000011', ALICE = '100000000000000031';
const api = (names) => async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/channels')) return { ok: true, json: async () => ({ items: u.searchParams.get('id').split(',').filter((id) => names[id]).map((id) => ({ id, snippet: { title: 'x', customUrl: names[id] } })) }) };
    if (u.pathname.endsWith('/videos')) return { ok: true, json: async () => ({ items: [{ id: VID, snippet: { title: 'A stream', liveBroadcastContent: 'live', channelId: CODE }, liveStreamingDetails: { actualStartTime: new Date().toISOString() } }] }) };
    throw new Error(`unexpected ${url}`);
};

test('a channel is linked by its handle, or by its code where only that is known', async () => {
    assert.equal(channelUrl('youtube', 'alice'), 'https://www.youtube.com/@alice');
    assert.equal(channelUrl('youtube', '@alice'), 'https://www.youtube.com/@alice');
    assert.equal(channelUrl('youtube', CODE), `https://www.youtube.com/channel/${CODE}`);
    const page = `<link rel="canonical" href="https://www.youtube.com/watch?v=${VID}">`;
    for (const [stored, url] of [[CODE, `https://www.youtube.com/channel/${CODE}`], ['alice', 'https://www.youtube.com/@alice']]) {
        assert.equal((await confirmLiveFromPage(stored, page, { key: 'k', fetchImpl: api({}) })).url, url, 'the address a go-live post links to');
    }
});

test('handles come from YouTube, 50 at a time; no answer is no name', async () => {
    const asked = [];
    const many = Array.from({ length: 60 }, (_, i) => `UC${String(i).padStart(22, '0')}`);
    const names = await youtubeHandles([...many, 'not-a-code'], { key: 'k', fetchImpl: async (u) => { asked.push(new URL(u).searchParams.get('id').split(',').length); return api({ [many[0]]: '@first', [many[59]]: '@last' })(u); } });
    assert.deepEqual(asked, [50, 10]);
    assert.deepEqual([...names], [[many[0], 'first'], [many[59], 'last']]);
    assert.equal((await youtubeHandles([CODE], { key: 'k', fetchImpl: async () => ({ ok: false }) })).size, 0);
    assert.equal((await youtubeHandles([CODE], { key: 'k', fetchImpl: async () => { throw new Error('down'); } })).size, 0);
});

/** A server with YouTube auto-track where alice starts to stream; → what was stored. */
async function detect({ streamers = [], names = { [CODE]: '@AliceStreams' } } = {}) {
    _resetForTest();
    const t = { streamers: [...streamers], subscriptions: [] };
    const q = async (sql, p = []) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (/^SELECT streamer_id FROM streamers WHERE platform = 'youtube'/.test(s)) return [t.streamers.filter((x) => p.includes(x.platform_user_id) || p.includes(x.username))];
        if (/^INSERT INTO streamers/.test(s)) { t.streamers.push({ streamer_id: 50, platform_user_id: p[1], username: p[2] }); return [{ insertId: 50 }]; }
        if (/^INSERT INTO subscriptions/.test(s)) { t.subscriptions.push(p[1]); return [{ insertId: 1 }]; }
        return [/^(SELECT|SHOW)/.test(s) ? [] : { affectedRows: 0 }];
    };
    pool.execute = q; pool.query = q;
    globalThis.fetch = api(names);
    const guild = { id: G, roles: { cache: new Map() } };
    const member = { id: ALICE, user: { tag: 'alice' }, roles: { cache: new Map() } };
    const done = await autoTrackYouTube({ guild, member, configs: [{ track_youtube: 1, announcement_channel_id: C, role_id: null, min_level: 0, grant_streamer_role: 0 }], parsed: { videoId: VID }, client: {} });
    return { ...t, done };
}

test('auto-track saves the channel\'s name next to its code', async () => {
    const r = await detect();
    assert.equal(r.done, true);
    assert.deepEqual(r.streamers, [{ streamer_id: 50, platform_user_id: CODE, username: 'AliceStreams' }]);
});

test('a channel somebody added by its handle is that same channel, not a second one', async () => {
    const r = await detect({ streamers: [{ streamer_id: 7, platform_user_id: 'AliceStreams', username: 'AliceStreams' }] });
    assert.deepEqual([r.streamers.length, r.subscriptions], [1, [7]]);
});

test('without an answer the code is stored for now, and the nightly sync puts the name there', async () => {
    const r = await detect({ names: {} });
    assert.equal(r.streamers[0].username, CODE);

    const rows = [{ streamer_id: 50, username: CODE }, { streamer_id: 51, username: CODE2 }, { streamer_id: 52, username: 'UC0000000000000000000000' }];
    const written = [];
    pool.execute = async (sql, p) => {
        if (/^SELECT/.test(sql.trim())) { assert.match(sql, /NOT EXISTS \(SELECT 1 FROM live_announcements la WHERE la\.streamer_id = s\.streamer_id\)/); return [rows]; }
        if (p[0] === 'taken') throw Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY' });
        written.push(p); return [{ affectedRows: 1 }];
    };
    assert.equal(await nameYouTubeCodes({ handles: async () => new Map([[CODE, 'AliceStreams'], [CODE2, 'taken']]) }), 1);
    assert.deepEqual(written, [['AliceStreams', 50]]);
});
