/*
 * DB test (tests/ci-db-list.txt) for core/twitch-redemption-counts.js: throwaway table rcdb_<hex> made LIKE the real one,
 * dropped afterwards. broadcasterForGuild/linkedTwitch use their real tables with a random snowflake, cleaned up.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const pool = (await import('../utils/db.js')).default;
const mod = () => import('../core/twitch-redemption-counts.js');

test.after(async () => { await pool.end().catch(() => {}); });

async function withTable(fn) {
    const { addRedeemerColumns } = await import('../migrations/529_redemption_redeemer_id.js');
    const t = `rcdb_${crypto.randomBytes(4).toString('hex')}`;
    await pool.query(`CREATE TABLE \`${t}\` LIKE twitch_redemption_events`);
    try {
        await addRedeemerColumns(pool, t);
        await fn(t);
    } finally { await pool.query(`DROP TABLE IF EXISTS \`${t}\``); }
}
const ago = (d) => `DATE_SUB(NOW(), INTERVAL ${d} DAY)`;
async function put(t, B, { reward = 'r1', title = 'Hydrate', id = null, login = null, name = null, status = null, days = 1, kind = 'custom' }) {
    await pool.query(`INSERT INTO \`${t}\` (broadcaster_id, reward_id, reward_title, reward_cost, redeemer_user_login, redeemer_user_id, redeemer_user_name, status, redeemed_at, reward_kind)
        VALUES (?, ?, ?, 100, ?, ?, ?, ?, ${ago(days)}, ?)`, [B, reward, title, login, id, name, status, kind]);
}

test('byViewer merges a rename and legacy login-only rows into one viewer', async () => {
    await withTable(async (t) => {
        const { createRedemptionCounts } = await mod();
        const B = '9001';
        await put(t, B, { id: '111', login: 'oldname', name: 'OldName', days: 20 });
        await put(t, B, { id: '111', login: 'oldname', name: 'OldName', days: 15 });
        await put(t, B, { id: '111', login: 'newname', name: 'NewName', days: 2 });
        await put(t, B, { id: null, login: 'OldName', days: 40 });
        await put(t, B, { id: '111', login: 'newname', status: 'canceled', days: 3 });
        await put(t, B, { id: '222', login: 'ancient', days: 400 });
        await put(t, B, { reward: 'auto:x', title: 'Highlight', id: '111', login: 'newname', kind: 'automatic', days: 1 });
        const c = createRedemptionCounts({ db: pool, table: t });
        const out = await c.byViewer(B, 'r1', { days: 365 });
        assert.deepEqual(out.viewers.map((v) => [v.user_id, v.login, v.count]), [['111', 'newname', 4]]);
        assert.equal(out.viewers[0].display_name, 'NewName');
        assert.equal(out.total, 4);
        assert.equal((await c.forViewer(B, { userId: '111', login: 'newname' }, { rewardId: 'r1' }))[0].count, 4);
        assert.equal((await c.forViewer(B, { login: 'oldname' }, { rewardId: 'r1' }))[0].count, 4);   // looked up by an old login only
        assert.equal(await c.idForLogin(B, 'OldName'), '111');
        assert.equal(await c.idForLogin(B, 'nobody'), null);
        // 30 day window drops the 40 day old login-only row; 7 is not a period so it falls back to 365
        assert.equal((await c.byViewer(B, 'r1', { days: 30 })).total, 3);
        assert.equal((await c.byViewer(B, 'r1', { days: 7 })).total, 4);
        // another channel sees nothing
        assert.deepEqual(await c.byViewer('9002', 'r1', { days: 365 }), { total: 0, viewers: [] });
    });
});

test('byViewer: a login shared by two ids is never folded; total counts past the limit', async () => {
    await withTable(async (t) => {
        const { createRedemptionCounts } = await mod();
        const B = '9003';
        await put(t, B, { id: '1', login: 'dup' });
        await put(t, B, { id: '2', login: 'dup' });
        await put(t, B, { id: null, login: 'dup' });
        await put(t, B, { id: null, login: 'dup' });
        await put(t, B, { id: '3', login: 'solo' });
        await put(t, B, { id: null, login: null });   // nobody to count
        const c = createRedemptionCounts({ db: pool, table: t });
        const out = await c.byViewer(B, 'r1', { days: 365, limit: 2 });
        assert.equal(out.total, 5);
        assert.equal(out.viewers.length, 2);
        assert.deepEqual(out.viewers[0].count, 2);   // the id-less "dup" group stays on its own
        assert.equal(await c.idForLogin(B, 'dup'), null);
    });
});

test('one owner rule: a login two ids carried is nobody\'s legacy login (rename swap)', async () => {
    await withTable(async (t) => {
        const { createRedemptionCounts } = await mod();
        const B = '9005';
        await put(t, B, { id: '1', login: 'alice', days: 100 });
        await put(t, B, { id: '1', login: 'alice2', days: 50 });
        await put(t, B, { id: '1', login: 'alice2', days: 49 });
        await put(t, B, { id: '2', login: 'alice', days: 10 });
        for (const d of [30, 31, 32]) await put(t, B, { id: null, login: 'alice', days: d });
        const c = createRedemptionCounts({ db: pool, table: t });
        const out = await c.byViewer(B, 'r1', { days: 365 });
        const by = Object.fromEntries(out.viewers.map((v) => [v.user_id ?? `login:${v.login}`, v.count]));
        assert.deepEqual(by, { 1: 3, 2: 1, 'login:alice': 3 });
        assert.equal((await c.forViewer(B, { userId: '1', login: 'alice2' }, { rewardId: 'r1' }))[0].count, by['1']);
        assert.equal((await c.forViewer(B, { userId: '2', login: 'alice' }, { rewardId: 'r1' }))[0].count, by['2']);
        assert.equal(await c.idForLogin(B, 'alice'), null);
        assert.equal(await c.idForLogin(B, 'alice2'), '1');
        // by login alone, the shared name shows only its own id-less rows, as byViewer does
        assert.equal((await c.forViewer(B, { login: 'alice' }, { rewardId: 'r1' }))[0].count, by['login:alice']);
    });
});

test('forViewer: a viewer whose login no id ever carried gets its id-less rows, as the dashboard shows them (final review)', async () => {
    await withTable(async (t) => {
        const { createRedemptionCounts } = await mod();
        const B = '9007';
        await put(t, B, { id: null, login: 'Legacy_Only', days: 10 });
        await put(t, B, { id: null, login: 'legacy_only', days: 11 });
        await put(t, B, { id: '333', login: 'other_login', days: 2 });     // the same viewer's id rows carry another login
        await put(t, B, { id: null, login: 'shared', days: 3 });           // a login two other ids carried
        await put(t, B, { reward: 'r2', id: '444', login: 'shared', days: 4 });
        await put(t, B, { reward: 'r2', id: '555', login: 'shared', days: 5 });
        await put(t, B, { id: null, login: 'owned', days: 6 });            // a login another id solely carried
        await put(t, B, { reward: 'r2', id: '666', login: 'owned', days: 7 });
        const c = createRedemptionCounts({ db: pool, table: t });
        const dash = (await c.byViewer(B, 'r1', { days: 365 })).viewers.find((v) => v.login === 'legacy_only');
        assert.equal(dash.count, 2);
        const mine = await c.forViewer(B, { userId: '777', login: 'legacy_only' }, { rewardId: 'r1' });
        assert.equal(mine[0]?.count, dash.count, 'dashboard == !redeems');
        const both = await c.forViewer(B, { userId: '333', login: 'legacy_only' }, { rewardId: 'r1' });
        assert.equal(both[0].count, 3, 'its own id rows and the id-less rows of its unowned login');
        assert.deepEqual(await c.forViewer(B, { userId: '888', login: 'shared' }, { rewardId: 'r1' }), [], 'a login other ids carried is not claimed');
        assert.deepEqual(await c.forViewer(B, { userId: '888', login: 'owned' }, { rewardId: 'r1' }), [], 'nor one another id owns');
    });
});

test('one owner rule: a legacy login owned by an id that carried it on another reward folds into that id', async () => {
    await withTable(async (t) => {
        const { createRedemptionCounts } = await mod();
        const B = '9006';
        await put(t, B, { reward: 'r2', title: 'Other', id: '111', login: 'oldname', name: 'OldName', days: 20 });
        await put(t, B, { reward: 'r2', title: 'Other', id: '111', login: 'newname', name: 'NewName', days: 2 });
        await put(t, B, { reward: 'r1', id: null, login: 'oldname', days: 30 });
        await put(t, B, { reward: 'r1', id: null, login: 'OldName', days: 31 });
        const c = createRedemptionCounts({ db: pool, table: t });
        const out = await c.byViewer(B, 'r1', { days: 365 });
        assert.deepEqual(out.viewers.map((v) => [v.user_id, v.login, v.display_name, v.count]), [['111', 'newname', 'NewName', 2]]);
        assert.equal(out.total, 2);
        assert.equal((await c.forViewer(B, { userId: '111', login: 'newname' }, { rewardId: 'r1' }))[0].count, 2);
    });
});

test('rewards lists newest title, kind and totals; refunds and reward-less rows are skipped', async () => {
    await withTable(async (t) => {
        const { createRedemptionCounts } = await mod();
        const B = '9004';
        await put(t, B, { reward: 'r1', title: 'Old Title', id: '1', login: 'a', days: 10 });
        await put(t, B, { reward: 'r1', title: 'New Title', id: '2', login: 'b', days: 1 });
        await put(t, B, { reward: 'r2', title: 'Skip', id: '1', login: 'a', status: 'canceled' });
        await put(t, B, { reward: 'auto:send_highlighted_message', title: 'Highlight', id: '1', login: 'a', kind: 'automatic' });
        await pool.query(`INSERT INTO \`${t}\` (broadcaster_id, reward_id, redeemer_user_login, redeemed_at) VALUES (?, NULL, 'a', NOW())`, [B]);
        await pool.query(`INSERT INTO \`${t}\` (broadcaster_id, reward_id, redeemed_at) VALUES (?, 'r9', NOW())`, [B]);   // nobody to attribute: not counted
        const c = createRedemptionCounts({ db: pool, table: t });
        const rw = await c.rewards(B, { days: 365 });
        assert.deepEqual(rw.map((r) => [r.reward_id, r.title, r.kind, r.total]), [['r1', 'New Title', 'custom', 2], ['auto:send_highlighted_message', 'Highlight', 'automatic', 1]]);
        const mine = await c.forViewer(B, { userId: '1', login: 'a' }, { days: 365 });
        assert.deepEqual(mine.map((r) => [r.reward_id, r.count]).sort(), [['auto:send_highlighted_message', 1], ['r1', 1]]);
    });
});

test('broadcasterForGuild reads twitch_role_sync_config and linkedTwitch reads twitch_oauth_accounts', async () => {
    const { broadcasterForGuild, linkedTwitch } = await mod();
    const guild = String(900000000000000000n + BigInt(crypto.randomInt(1, 1e9)));
    const user = String(800000000000000000n + BigInt(crypto.randomInt(1, 1e9)));
    try {
        assert.equal(await broadcasterForGuild(pool, guild), null);
        await pool.query(`INSERT INTO twitch_role_sync_config (guild_id, broadcaster_twitch_id, broadcaster_twitch_username, broadcaster_token, enabled) VALUES (?, '4242', 'somestreamer', JSON_OBJECT(), 1)`, [guild]);
        assert.deepEqual(await broadcasterForGuild(pool, guild), { id: '4242', login: 'somestreamer' });
        await pool.query('UPDATE twitch_role_sync_config SET enabled = 0 WHERE guild_id = ?', [guild]);
        assert.equal(await broadcasterForGuild(pool, guild), null);
        assert.equal(await broadcasterForGuild(pool, 'not-a-snowflake'), null);

        assert.equal(await linkedTwitch(pool, user), null);
        await pool.query(`INSERT INTO twitch_oauth_accounts (discord_user_id, twitch_user_id, twitch_username) VALUES (?, '777', 'viewerx')`, [user]);
        assert.deepEqual(await linkedTwitch(pool, user), { id: '777', login: 'viewerx' });
    } finally {
        await pool.query('DELETE FROM twitch_role_sync_config WHERE guild_id = ?', [guild]);
        await pool.query('DELETE FROM twitch_oauth_accounts WHERE discord_user_id = ?', [user]);
    }
});

test('broadcasterForGuild falls back to the server owner\'s stream bot Twitch channel', async () => {
    const { broadcasterForGuild } = await mod();
    const { makeTables } = await import('./fixtures/stream-bot-tables.js');
    const tb = await makeTables(pool, 'rcg');
    const snow = (base) => String(base + BigInt(crypto.randomInt(1, 1e9)));
    const guild = snow(900000000000000000n), owner = snow(700000000000000000n), other = snow(600000000000000000n);
    try {
        const p = await tb.store.ensureProfile(owner, 'Owner');
        await tb.store.linkChannel(p.id, { platform: 'kick', platformUserId: 'k1', login: 'kickname', displayName: 'k', verifiedVia: 'x' });
        await tb.store.linkChannel(p.id, { platform: 'twitch', platformUserId: '5150', login: 'ownerchan', displayName: 'OwnerChan', verifiedVia: 'x' });
        const opt = { ownerDiscordId: owner, prefix: tb.prefix };
        // (1) no role-sync row: the owner's twitch channel
        assert.deepEqual(await broadcasterForGuild(pool, guild, opt), { id: '5150', login: 'ownerchan' });
        // (2) owner without a profile
        assert.equal(await broadcasterForGuild(pool, guild, { ownerDiscordId: other, prefix: tb.prefix }), null);
        // (4) not a snowflake / missing owner
        assert.equal(await broadcasterForGuild(pool, guild, { ownerDiscordId: 'abc', prefix: tb.prefix }), null);
        assert.equal(await broadcasterForGuild(pool, guild, { prefix: tb.prefix }), null);
        // a profile switched off is not used
        await pool.query(`UPDATE \`${tb.prefix}profiles\` SET enabled = 0 WHERE id = ?`, [p.id]);
        assert.equal(await broadcasterForGuild(pool, guild, opt), null);
        await pool.query(`UPDATE \`${tb.prefix}profiles\` SET enabled = 1 WHERE id = ?`, [p.id]);
        // (3) the role-sync row wins
        await pool.query(`INSERT INTO twitch_role_sync_config (guild_id, broadcaster_twitch_id, broadcaster_twitch_username, broadcaster_token, enabled) VALUES (?, '4242', 'serverchan', JSON_OBJECT(), 1)`, [guild]);
        assert.deepEqual(await broadcasterForGuild(pool, guild, opt), { id: '4242', login: 'serverchan' });
    } finally {
        await pool.query('DELETE FROM twitch_role_sync_config WHERE guild_id = ?', [guild]);
        await tb.drop();
    }
});

test('broadcasterForGuild without an owner is null for a server with no analytics connection', async () => {
    const { broadcasterForGuild } = await mod();
    assert.equal(await broadcasterForGuild(pool, String(900000000000000000n + BigInt(crypto.randomInt(1, 1e9)))), null);
});
