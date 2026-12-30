/*
 * The monthly top supporters (LIVE-7, 29 December 2026). When a supporter's month was over, every alert of that streamer in the
 * server was removed, also one staff had set up, and again at each start of the bot, so they could never be followed again.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
process.env.LOG_LEVEL ||= 'error';
process.env.TWITCH_CLIENT_ID ||= 'test'; process.env.TWITCH_CLIENT_SECRET ||= 'test';
const { default: pool } = await import('../utils/db.js');
const { default: axios } = await import('axios');
const { default: logger } = await import('../utils/logger.js');
logger.warn = () => {};
const support = await import('../core/community-support-manager.js');
const migration = await import('../migrations/631_supporter_round_alerts.js');
const { default: cron } = await import('../core/schedule.js');
const job = await import('../jobs/community-support-rotation.js');

const G = '100000000000000001', CHANNEL = '100000000000000011', ALICE = '100000000000000031', BOB = '100000000000000032';
const day = (n) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

/** One server with the supporter round switched on; alice is followed by staff already, bob is not. */
function server({ column = true } = {}) {
    const t = {
        streamers: [{ streamer_id: 1, platform: 'twitch', platform_user_id: '501', username: 'alice' }, { streamer_id: 2, platform: 'twitch', platform_user_id: '502', username: 'bobby' }],
        subscriptions: [{ subscription_id: 10, guild_id: G, streamer_id: 1, permanent: 0 }],
        shoutouts: [], links: [{ guild_id: G, discord_user_id: ALICE, twitch_username: 'alice', twitch_user_id: '501' }, { guild_id: G, discord_user_id: BOB, twitch_username: 'bobby', twitch_user_id: '502' }],
    };
    let ids = 100;
    const noColumn = () => { throw Object.assign(new Error("Unknown column 'made_subscription_id'"), { code: 'ER_BAD_FIELD_ERROR' }); };
    const query = async (sql, p = []) => {
        const q = sql.replace(/\s+/g, ' ').trim();
        if (q.includes('made_subscription_id') && !column) noColumn();
        if (q.startsWith('SELECT * FROM community_support_config')) return [[{ guild_id: G, enabled: 1, shoutout_channel_id: CHANNEL }]];
        if (q.startsWith('SELECT id FROM community_support_shoutouts WHERE guild_id = ? AND month_key = ?')) return [t.shoutouts.filter((r) => r.month_key === p[1])];
        if (q.includes('FROM community_support_entries')) return [[{ user_id: ALICE, total_points: 30 }, { user_id: BOB, total_points: 20 }]];
        if (q.includes('FROM community_twitch_links')) return [t.links.filter((l) => l.discord_user_id === p[1]).map((l) => ({ ...l, link_source: 'confirmed', last_checked: new Date() }))];
        if (q.startsWith('SELECT streamer_id FROM streamers WHERE platform')) return [t.streamers.filter((s) => s.platform_user_id === p[1])];
        if (q.startsWith('SELECT subscription_id FROM subscriptions WHERE guild_id')) return [t.subscriptions.filter((s) => s.streamer_id === p[1])];
        if (q.startsWith('INSERT INTO subscriptions')) { t.subscriptions.push({ subscription_id: ++ids, guild_id: p[0], streamer_id: p[1], announcement_channel_id: p[2], permanent: 0 }); return [{ insertId: ids }]; }
        if (q.startsWith('INSERT INTO community_support_shoutouts')) { t.shoutouts.push({ id: ++ids, guild_id: p[0], user_id: p[1], month_key: p[5], active_until: p[6], streamer_id: p[7], made_subscription_id: null }); return [{ insertId: ids }]; }
        if (q.startsWith('UPDATE community_support_shoutouts SET made_subscription_id = ?')) { t.shoutouts.find((r) => r.id === p[1]).made_subscription_id = p[0]; return [{ affectedRows: 1 }]; }
        if (q.startsWith('UPDATE community_support_shoutouts SET made_subscription_id = NULL')) { t.shoutouts.find((r) => r.id === p[0]).made_subscription_id = null; return [{ affectedRows: 1 }]; }
        if (/^SELECT .* FROM community_support_shoutouts WHERE guild_id = \? AND active_until < \?/.test(q)) return [t.shoutouts.filter((r) => r.active_until < p[1] && (q.includes('made_subscription_id IS NOT NULL') ? r.made_subscription_id : r.streamer_id))];
        if (/^SELECT id FROM community_support_shoutouts WHERE guild_id = \? AND streamer_id = \?/.test(q)) return [t.shoutouts.filter((r) => r.streamer_id === p[1] && r.active_until >= p[2])];
        if (q.startsWith('SELECT permanent FROM subscriptions')) return [t.subscriptions.filter((s) => s.streamer_id === p[1] && s.permanent)];
        if (q.startsWith('DELETE FROM subscriptions')) {
            const before = t.subscriptions.length;
            t.subscriptions = t.subscriptions.filter((s) => (q.includes('subscription_id = ?') ? s.subscription_id !== p[0] : s.streamer_id !== p[1]) || (q.includes('permanent = 0') && s.permanent));
            return [{ affectedRows: before - t.subscriptions.length }];
        }
        return [/^(SELECT|SHOW)/.test(q) ? [] : { affectedRows: 0 }];
    };
    pool.query = query; pool.execute = query;
    axios.post = async () => ({ data: { access_token: 'test', expires_in: 3600 } });
    axios.get = async (url) => { const u = new URL(url); const s = t.streamers.find((x) => x.username === u.searchParams.get('login') || x.platform_user_id === u.searchParams.get('id')); return { data: { data: s ? [{ id: s.platform_user_id, login: s.username }] : [] } }; };
    support.invalidateConfig(G);
    return t;
}
const followed = (t) => t.subscriptions.map((s) => s.subscription_id);

test('at the end of the month only the alert the round made goes, once; what staff add afterwards stays', async () => {
    const t = server();
    await support.performMonthlyRotation(G, null);
    assert.deepEqual(t.shoutouts.map((r) => [r.streamer_id, !!r.made_subscription_id]), [[1, false], [2, true]], 'alice had an alert already, bob gets one');
    const [, made] = followed(t);

    await support.cleanupExpiredShoutouts(G);
    assert.deepEqual(followed(t), [10, made], 'the month is running');

    for (const r of t.shoutouts) r.active_until = day(-1);
    await support.cleanupExpiredShoutouts(G);
    assert.deepEqual(followed(t), [10], 'the alert staff had set up for alice stays');

    // staff follow bob again; the bot starts again, and again
    t.subscriptions.push({ subscription_id: 77, guild_id: G, streamer_id: 2, permanent: 0 });
    for (let i = 0; i < 3; i++) await support.cleanupExpiredShoutouts(G);
    assert.deepEqual(followed(t), [10, 77]);
});

test('an alert staff made permanent stays, also when it is not permanent any more later', async () => {
    const t = server();
    await support.performMonthlyRotation(G, null);
    const bobs = t.subscriptions[1];
    bobs.permanent = 1;
    for (const r of t.shoutouts) r.active_until = day(-1);
    await support.cleanupExpiredShoutouts(G);
    bobs.permanent = 0;
    await support.cleanupExpiredShoutouts(G);
    assert.equal(t.subscriptions.length, 2);
});

test('before the migration nothing is removed, and the round works as before', async () => {
    const t = server({ column: false });
    const entries = await support.performMonthlyRotation(G, null);
    assert.equal(entries.length, 2);
    for (const r of t.shoutouts) r.active_until = day(-1);
    await support.cleanupExpiredShoutouts(G);
    assert.equal(t.subscriptions.length, 2);
});

test('after a restart on the 1st the round is made and posted once, although the scheduler and the start-up check both come for it', async () => {
    const t = server(), posts = [], runs = [];
    const channel = { send: async (post) => { posts.push(post); } };
    const client = { guilds: { cache: new Map([[G, { channels: { cache: new Map([[CHANNEL, channel]]) } }]]) } };
    const { schedule } = cron, timer = globalThis.setTimeout;
    cron.schedule = (_, run) => { runs.push(run); return { stop() {} }; };
    globalThis.setTimeout = (run) => { runs.push(run); };
    try { job.startCommunityRotation(client); } finally { cron.schedule = schedule; globalThis.setTimeout = timer; job.stopCommunityRotation(); }
    assert.equal(runs.length, 2);
    await Promise.all(runs.map((run) => run()));
    assert.deepEqual([posts.length, t.shoutouts.length], [1, 2]);
    await runs[1]();
    assert.equal(posts.length, 1);
});

test('migration 631 can run twice, and only looks at the round that is running', async () => {
    const seen = [];
    let there = false;
    const db = { query: async (sql) => { const q = sql.replace(/\s+/g, ' ').trim(); seen.push(q); if (q.startsWith('SHOW')) return [there ? [{}] : []]; if (q.startsWith('ALTER')) there = true; return [{ affectedRows: 0 }]; } };
    await migration.up(db); await migration.up(db);
    assert.equal(seen.filter((q) => q.startsWith('ALTER')).length, 1);
    for (const q of seen.filter((x) => x.startsWith('UPDATE'))) assert.match(q, /WHERE cs\.made_subscription_id IS NULL AND cs\.active_until >= CURDATE\(\)/);
});
