/*
 * The line under a go-live post, "12 viewers · peak 40 · live 1h 5m" (LIVE-33, 29 December 2026). A job of its own drew it, but could
 * not on posts in the streamer's name, and two other jobs redrew the same posts without it. The check that runs every minute redraws
 * every post now, each on its own five minutes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

// A clock that can be put forward, in place before anything that remembers it is loaded.
const real = Date.now.bind(Date);
let ahead = 0;
Date.now = () => real() + ahead;
const minutes = (n) => { ahead += n * 60_000; };

const { world, stream, G1, LIVE, PING, ALICE } = await import('./fixtures/live-posts.js');
const { liveLine } = await import('../utils/announcer.js');
const { default: logger } = await import('../utils/logger.js');
logger.warn = () => {};

const footer = (m) => m.embeds[0]?.footer?.text;
let n = 0;
/** One server whose streamers all post in one channel; persona: in the streamer's name. */
async function server({ count = 1, persona = 0 } = {}) {
    const channel = `1000000000000006${String(++n).padStart(2, '0')}`;
    const names = Array.from({ length: count }, (_, i) => `line${n}x${i}`);
    const w = await world({
        guilds: [{ id: G1, channels: [channel], roles: [LIVE, PING], members: [ALICE], webhooks: [{ id: '100000000000000801', channelId: channel }] }],
        guildRows: { [G1]: { use_webhook_persona: persona } },
        streamers: names.map((username, i) => ({ streamer_id: i + 1, platform: 'twitch', platform_user_id: String(600 + i), username })),
        subscriptions: names.map((_, i) => ({ subscription_id: i + 1, guild_id: G1, streamer_id: i + 1, announcement_channel_id: channel })),
    });
    const started = new Date(real() + ahead - 60_000).toISOString();
    const live = (o) => names.forEach((name) => w.live.set(name, stream({ started_at: started, ...o })));
    const minute = async (k = 1) => { for (let i = 0; i < k; i++) { minutes(1); await w.cycle(); } };
    return { w, channel, live, minute, posts: () => w.posts(channel), edits: () => w.did('edit').length };
}

test('the words of the line', () => {
    const now = Date.parse('2026-12-29T12:05:30Z');
    assert.equal(liveLine({ viewerCount: 12, peakViewers: 40, startedAt: '2026-12-29T11:00:00Z' }, now), '12 viewers · peak 40 · live 1h 5m');
    assert.equal(liveLine({ viewerCount: 1, peakViewers: null, startedAt: '2026-12-29T12:00:00Z' }, now), '1 viewer · peak 1 · live 5m');
    assert.equal(liveLine({ viewerCount: 'N/A', startedAt: '2026-12-29T12:00:00Z' }, now), 'live 5m', 'YouTube does not always tell');
    assert.equal(liveLine({ viewerCount: 0, startedAt: null }, now), '0 viewers · peak 0');
    assert.equal(liveLine({ viewerCount: null, startedAt: null }, now), null);
});

test('every post gets the line after five minutes, by the bot or in the streamer\'s name, and one edit each time', async () => {
    for (const persona of [0, 1]) {
        const s = await server({ persona });
        s.live({ viewer_count: 40 });
        await s.minute();
        assert.deepEqual([s.posts().length, footer(s.posts()[0])], [1, undefined], 'not on a new post');
        assert.equal(!!s.posts()[0].webhookId, !!persona);
        s.live({ viewer_count: 12 });
        await s.minute(4);
        assert.equal(s.edits(), 0);
        await s.minute();
        assert.deepEqual([s.edits(), footer(s.posts()[0])], [1, '12 viewers · peak 40 · live 7m']);
        assert.deepEqual([s.w.t.live_announcements[0].last_viewer_count, s.w.t.live_announcements[0].peak_viewer_count], [12, 40], 'for the team board');
        s.live({ viewer_count: 7, title: 'Another title' });
        await s.minute(5);
        assert.deepEqual([s.edits(), footer(s.posts()[0]), s.posts()[0].embeds[0].title], [2, '7 viewers · peak 40 · live 12m', 'Another title'], 'a new title keeps the line');
        assert.equal(s.posts().length, 1);
    }
});

test('with twenty live posts in one channel, every one gets its turn', async () => {
    const s = await server({ count: 20 });
    s.live({});
    await s.minute();
    assert.equal(s.posts().length, 20);
    await s.minute(9);
    assert.equal(s.posts().filter(footer).length, 20, 'at most six edits a minute in a channel, so it takes four minutes');
    assert.equal(s.posts().length, 20);
});

test('an edit that has to wait does not leave the post closer to its end', async () => {
    const s = await server({ count: 8 });
    s.live({});
    await s.minute();
    const names = [...s.w.live.keys()];
    s.w.live.clear();
    await s.minute(5);
    for (const name of names) s.w.live.set(name, stream({ started_at: new Date(real() + ahead - 600_000).toISOString() }));
    await s.minute();   // live again, and more posts are due than may be edited now
    assert.deepEqual([...new Set(s.w.t.live_announcements.map((a) => a.offline_check_count))], [0]);
    s.w.live.clear();
    await s.minute(5);
    assert.equal(s.posts().length, 8);
});
