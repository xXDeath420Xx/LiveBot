import './fixtures/test-log-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { miniDb } from './fixtures/mini-sql.js';
import pool from '../utils/db.js';
import shoutout from '../commands/admin/shoutout.js';
import { endShoutouts, removeSubscription, restartSubscriptions, setShoutoutEnd } from '../core/streamer-departure.js';

/* "Add for a 30-day rotation" ends after 30 days; before, nothing took these streamers off the list again. */
const G = '100000000000000001', CH = '200000000000000001', DAY = 86_400_000;
const row = (id, more) => ({ subscription_id: id, guild_id: G, streamer_id: id, announcement_channel_id: CH, permanent: 0, paused: 0, departed_at: null, departed_reason: null, tracking_origin: 'external', shoutout_until: null, custom_message: null, ...more });
const tables = (rows) => ({ subscriptions: rows, streamers: rows.map((r) => ({ streamer_id: r.streamer_id, username: `s${r.streamer_id}`, platform: 'twitch' })), live_announcements: [], community_support_config: [{ guild_id: G, shoutout_channel_id: CH }] });

test('a shoutout leaves the list when its days are over, and nobody else does', async () => {
    const db = miniDb(tables([row(1), row(2, { shoutout_until: new Date(Date.now() - DAY) }), row(3), row(4, { shoutout_until: new Date(Date.now() + DAY) })]));
    await setShoutoutEnd(G, 3, { db });
    const [, , third] = db.tables.subscriptions;
    assert.equal(Math.round((third.shoutout_until - Date.now()) / DAY), 30);
    assert.equal(await endShoutouts({ db }), 1);
    assert.deepEqual(db.tables.subscriptions.map((r) => r.departed_reason), [null, 'manual', null, null]);
    // Brought back by staff: it stays.
    await restartSubscriptions(G, { subscriptionIds: [2] }, { db });
    assert.equal(await endShoutouts({ db }), 0);
    await removeSubscription(G, 4, { db });
    db.tables.subscriptions[3].shoutout_until = new Date(Date.now() - DAY);
    assert.equal(await endShoutouts({ db }), 0, 'removed already');
});

test('before the migration nothing breaks', async () => {
    const db = { execute: async () => { throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' }); } };
    await setShoutoutEnd(G, 1, { db });
    assert.equal(await endShoutouts({ db }), 0);
});

test('/alerts shoutout list names the end, and clear leaves out what is removed already', async () => {
    const until = new Date(Date.UTC(2027, 0, 14));
    const db = miniDb(tables([row(1, { permanent: 1 }), row(2, { shoutout_until: until }), row(3, { departed_reason: 'manual', departed_at: new Date(), paused: 1 })]));
    const real = pool.execute;
    pool.execute = db.execute;
    const run = async (sub) => { let said; await shoutout.execute({ guild: { id: G }, guildId: G, deferReply: async () => {}, editReply: async (m) => { said = m; }, options: { getSubcommand: () => sub } }); return typeof said === 'string' ? said : said.embeds[0].data; };
    try {
        const list = await run('list');
        assert.match(list.description, new RegExp(`s2, until <t:${until.getTime() / 1000}:D>`));
        assert.doesNotMatch(list.description, /s3/);
        assert.match((await run('clear')).description, /Removed \*\*1\*\* .*\ns2$/);
        assert.match(await run('clear'), /Only permanent entries exist/);
        assert.equal(db.tables.subscriptions[0].departed_reason, null);
    } finally { pool.execute = real; }
});
