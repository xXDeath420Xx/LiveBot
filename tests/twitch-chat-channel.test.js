/*
 * Task 6b (owner decision 2026-12-09): a Twitch channel connected to the stream bot gets CertiFried's chat bot
 * (services/certifried-bot/chat-channels.js ensureTwitchChatChannel), and nothing answers or moderates there until the streamer
 * switches it on. On the throwaway CI MariaDB (rc-testenv.sh); fixture rows are made and removed here, never production data.
 * The real joinChannel is never called: every call passes a fake bot.
 * Modules under test are imported inside the tests (a missing module must fail, not pass, under --test-force-exit).
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pool from '../utils/db.js';
import { createStore } from '../core/stream-bot/store.js';
import { fakeEncryption } from './fixtures/stream-bot-tables.js';

const n = crypto.randomInt(1e6, 9e6);
const TWITCH_ID = `77${n}`;          // a Twitch user id no other fixture uses
const KICK_ID = `78${n}`;
const LOGIN = `cfsb_${n}`;
const made = { users: new Set(), channels: new Set() };
let profile;

const fakeBot = () => { const calls = []; return { calls, joinChannel: async (platform, name) => { calls.push([platform, name]); } }; };
const counts = async () => {
    const [[c]] = await pool.query(`SELECT
        (SELECT COUNT(*) FROM tokes_channels WHERE platform = 'twitch' AND channel_id = ?) AS ch,
        (SELECT COUNT(*) FROM tokes_platform_connections WHERE platform = 'twitch' AND platform_id = ?) AS pc`, [TWITCH_ID, TWITCH_ID]);
    return { ch: Number(c.ch), pc: Number(c.pc) };
};
const rowOf = async (platform, id) => (await pool.query('SELECT * FROM tokes_channels WHERE platform = ? AND channel_id = ?', [platform, id]))[0][0] || null;
const feats = (r) => (typeof r.features_enabled === 'string' ? JSON.parse(r.features_enabled) : r.features_enabled);

test.before(async () => {
    const store = createStore({ db: pool, encryption: fakeEncryption });
    profile = await store.ensureProfile(`t6b-${n}`, 'Task 6b test');
    await store.linkChannel(profile.id, { platform: 'twitch', platformUserId: TWITCH_ID, login: LOGIN, displayName: LOGIN, verifiedVia: 'stream_bot_grant' });
});
test.after(async () => {
    const [u] = await pool.query("SELECT user_id FROM tokes_platform_connections WHERE platform_id IN (?, ?)", [TWITCH_ID, KICK_ID]).catch(() => [[]]);
    for (const r of u) made.users.add(Number(r.user_id));
    await pool.query('DELETE FROM tokes_channels WHERE channel_id IN (?, ?)', [TWITCH_ID, KICK_ID]).catch(() => {});
    if (made.users.size) await pool.query('DELETE FROM tokes_users WHERE id IN (?)', [[...made.users]]).catch(() => {});
    await pool.query('DELETE FROM stream_bot_profiles WHERE id = ?', [profile?.id || 0]).catch(() => {});
    await pool.end().catch(() => {});
});

test('first connect: a tokenless chat bot user, connection and channel; enabled, no defender, emote filter off; the bot is asked to join', async () => {
    const { ensureTwitchChatChannel } = await import('../services/certifried-bot/chat-channels.js');
    const bot = fakeBot();
    const r = await ensureTwitchChatChannel({ twitchUserId: TWITCH_ID, login: LOGIN.toUpperCase(), displayName: 'CfSb' }, { bot });
    assert.equal(r.ok, true);
    assert.equal(r.created, true);
    assert.deepEqual(await counts(), { ch: 1, pc: 1 });
    const row = await rowOf('twitch', TWITCH_ID);
    assert.deepEqual([row.channel_name, row.is_enabled, row.defender_enabled, row.command_prefix], [LOGIN, 1, 0, '!']);
    assert.deepEqual(feats(row), { emote_filter: false });
    const [[pc]] = await pool.query("SELECT id, user_id, platform_name, access_token, refresh_token, scopes FROM tokes_platform_connections WHERE platform = 'twitch' AND platform_id = ?", [TWITCH_ID]);
    assert.deepEqual([pc.access_token, pc.refresh_token, pc.scopes], ['', null, null], 'no token is copied anywhere');
    assert.equal(Number(row.owner_id), Number(pc.user_id));
    assert.equal(Number(row.connection_id), Number(pc.id));
    const [[u]] = await pool.query('SELECT primary_name, role FROM tokes_users WHERE id = ?', [pc.user_id]);
    assert.deepEqual([u.primary_name, u.role], ['CfSb', 'user']);
    assert.deepEqual(bot.calls, [['twitch', LOGIN]]);
});

test('again: idempotent, a renamed login is refreshed, the streamer\'s settings are untouched, a row switched off by an unlink comes back on', async () => {
    const { ensureTwitchChatChannel } = await import('../services/certifried-bot/chat-channels.js');
    const before = await rowOf('twitch', TWITCH_ID);
    await pool.query("UPDATE tokes_channels SET features_enabled = ? WHERE id = ?", [JSON.stringify({ commands: true, emote_filter: true }), before.id]);
    let bot = fakeBot();
    let r = await ensureTwitchChatChannel({ twitchUserId: TWITCH_ID, login: `${LOGIN}x`, displayName: 'Renamed' }, { bot });
    assert.deepEqual([r.ok, r.created], [true, false]);
    assert.deepEqual(await counts(), { ch: 1, pc: 1 });
    const after = await rowOf('twitch', TWITCH_ID);
    assert.equal(after.id, before.id);
    assert.equal(after.channel_name, `${LOGIN}x`);
    assert.deepEqual(feats(after), { commands: true, emote_filter: true }, 'features_enabled is never changed on an existing row');
    assert.deepEqual(bot.calls, [['twitch', `${LOGIN}x`]]);

    await pool.query('UPDATE tokes_channels SET is_enabled = 0, channel_name = ? WHERE id = ?', [LOGIN, before.id]);
    bot = fakeBot();
    r = await ensureTwitchChatChannel({ twitchUserId: TWITCH_ID, login: LOGIN, displayName: 'CfSb' }, { bot });
    assert.equal(r.ok, true);
    assert.equal(r.reEnabled, true);
    assert.equal((await rowOf('twitch', TWITCH_ID)).is_enabled, 1, 'only an unlink switches these rows off, so a new link switches it back on');
    assert.deepEqual(bot.calls, [['twitch', LOGIN]], 'and the bot joins again');
    await pool.query("UPDATE tokes_channels SET features_enabled = ? WHERE id = ?", [JSON.stringify({ emote_filter: false }), before.id]);
});

test('an existing row with no sign-in for this Twitch id keeps its owner: only the name is refreshed, no user is made', async () => {
    const { ensureTwitchChatChannel } = await import('../services/certifried-bot/chat-channels.js');
    const otherId = `79${n}`;
    const [u] = await pool.query('INSERT INTO tokes_users (primary_name) VALUES (?)', [`t6b-owner-${n}`]);
    made.users.add(u.insertId);
    const [c] = await pool.query("INSERT INTO tokes_platform_connections (user_id, platform, platform_id, platform_name, access_token, is_bot_account) VALUES (?, 'twitch', ?, 'botacct', 'x', 1)", [u.insertId, `80${n}`]);
    await pool.query("INSERT INTO tokes_channels (owner_id, connection_id, platform, channel_id, channel_name) VALUES (?, ?, 'twitch', ?, 'oldname')", [u.insertId, c.insertId, otherId]);
    try {
        const [[{ users: usersBefore }]] = await pool.query('SELECT COUNT(*) AS users FROM tokes_users');
        const r = await ensureTwitchChatChannel({ twitchUserId: otherId, login: 'newname', displayName: 'NewName' }, { bot: fakeBot() });
        assert.deepEqual([r.ok, r.created], [true, false]);
        const row = await rowOf('twitch', otherId);
        assert.deepEqual([row.channel_name, Number(row.owner_id), Number(row.connection_id)], ['newname', u.insertId, c.insertId]);
        const [[{ users }]] = await pool.query('SELECT COUNT(*) AS users FROM tokes_users');
        assert.equal(Number(users), Number(usersBefore));
    } finally {
        await pool.query("DELETE FROM tokes_channels WHERE platform = 'twitch' AND channel_id = ?", [otherId]);
    }
});

test('best-effort: a database error or a bot that throws never throws to the caller', async () => {
    const { ensureTwitchChatChannel } = await import('../services/certifried-bot/chat-channels.js');
    const quiet = { warn() {}, error() {}, info() {} };
    const broken = { execute: async () => { throw new Error('db down'); }, query: async () => { throw new Error('db down'); } };
    const r = await ensureTwitchChatChannel({ twitchUserId: TWITCH_ID, login: LOGIN }, { db: broken, bot: fakeBot(), log: quiet });
    assert.equal(r.ok, false);
    const throwing = { joinChannel: () => { throw new Error('tmi down'); } };
    assert.equal((await ensureTwitchChatChannel({ twitchUserId: TWITCH_ID, login: LOGIN }, { bot: throwing, log: quiet })).ok, true);
    const rejecting = { joinChannel: async () => { throw new Error('tmi down'); } };
    assert.equal((await ensureTwitchChatChannel({ twitchUserId: TWITCH_ID, login: LOGIN }, { bot: rejecting, log: quiet })).ok, true);
    assert.equal((await ensureTwitchChatChannel({ twitchUserId: TWITCH_ID, login: LOGIN }, { bot: null, log: quiet })).ok, true, 'no bot running');
    assert.equal((await ensureTwitchChatChannel({ twitchUserId: 'abc', login: LOGIN }, { bot: fakeBot(), log: quiet })).ok, false);
    assert.equal((await ensureTwitchChatChannel(undefined, { bot: fakeBot(), log: quiet })).ok, false);
    assert.equal((await ensureTwitchChatChannel(null, { bot: fakeBot(), log: quiet })).ok, false, 'null arguments');
    assert.equal((await ensureTwitchChatChannel(null, null)).ok, false, 'null options');
    assert.equal((await ensureTwitchChatChannel({ twitchUserId: 'x', login: LOGIN }, null)).ok, false);
    assert.deepEqual(await counts(), { ch: 1, pc: 1 });
});

test('the Commands page finds the new channel for the profile (commandChannelsForProfile)', async () => {
    const { commandChannelsForProfile } = await import('../services/certifried-bot/command-edit.js');
    const row = await rowOf('twitch', TWITCH_ID);
    assert.deepEqual(await commandChannelsForProfile(pool, profile.id), [{ id: Number(row.id), platform: 'twitch', channelId: TWITCH_ID, name: LOGIN }]);
});

test('nothing answers or moderates in the new channel: ready-made commands off, Kick Defender commands Kick only, emote filter off', async () => {
    const { builtinOn } = await import('../services/certifried-bot/command-registry.js');
    assert.equal(builtinOn('uptime', null), false);
    assert.equal(builtinOn('uptime', undefined), false);
    const { twitchDecision } = await import('../services/certifried-bot/automod.js');
    const row = await rowOf('twitch', TWITCH_ID);
    const emoteOnly = { message: 'Kappa', tags: { emotes: { 25: ['0-4'] }, badges: {} }, channel: LOGIN };
    assert.equal(twitchDecision({ ...emoteOnly, features: feats(row) }), null, 'emote-only lines stay');
    assert.equal(twitchDecision({ ...emoteOnly, features: null })?.rule, 'emotes', 'channels without the flag are unchanged');

    const hooks = await import('../core/stream-bot/moderation/chat-hooks.js');
    hooks._setStreamBotForTests(async () => { throw new Error('no stream bot in this test'); });
    const { handleMessage } = await import('../services/certifried-bot/command-handler.js');
    const said = [];
    const send = async (platform, channelId, message) => {
        await handleMessage({ platform, channelId, channelName: LOGIN, userId: '5550001', username: 'viewer1', message, messageId: null,
            isBroadcaster: false, isMod: false, reply: async (t) => { said.push([platform, message, t]); } });
        await new Promise((r) => setTimeout(r, 150));
    };
    for (const m of ['!uptime', '!ping', '!kbd', '!kbd-info', '!join', '!check-ban someone', '!lit', 'hello there']) await send('twitch', TWITCH_ID, m);
    assert.deepEqual(said, [], 'nothing answers in a new Twitch channel');

    // Kick keeps its Defender commands (a Kick row made through the shared helper Kick sign-in uses).
    const { ensureChatChannel } = await import('../services/certifried-bot/chat-channels.js');
    const [u] = await pool.query('INSERT INTO tokes_users (primary_name) VALUES (?)', [`t6b-kick-${n}`]);
    made.users.add(u.insertId);
    const [c] = await pool.query("INSERT INTO tokes_platform_connections (user_id, platform, platform_id, platform_name, access_token) VALUES (?, 'kick', ?, 'kk', 'x')", [u.insertId, KICK_ID]);
    const k = await ensureChatChannel(pool, { platform: 'kick', ownerId: u.insertId, connectionId: c.insertId, channelId: KICK_ID, channelName: `kk_${n}`, defenderEnabled: 1 });
    assert.equal(k.created, true);
    const kr = await rowOf('kick', KICK_ID);
    assert.deepEqual([kr.is_enabled, kr.defender_enabled, kr.command_prefix, kr.features_enabled], [1, 1, '!', null], 'Kick rows as before');
    await send('kick', KICK_ID, '!ping');
    assert.deepEqual(said.map((x) => x[2]), ['KBD is responding! 🐻']);
});

test('privacy: the new rows are in the platform export and delete for that Twitch id', async () => {
    const { platformExport, platformDelete } = await import('../core/platform-account-privacy.js');
    const acc = [{ platform: 'twitch', id: TWITCH_ID }];
    const ex = await platformExport(pool, acc);
    assert.equal(ex.tables.tokes_users?.total, 1);
    assert.equal(ex.tables.tokes_platform_connections?.total, 1);
    assert.equal(ex.tables.tokes_channels?.total, 1);
    assert.ok(!JSON.stringify(ex.tables.tokes_platform_connections).includes('access_token'), 'no token column in the export');
    const del = await platformDelete(pool, acc);
    assert.equal(del.deleted.tokes_users, 1);
    assert.deepEqual(await counts(), { ch: 0, pc: 0 }, 'the connection and channel go with the user (ON DELETE CASCADE)');
});
