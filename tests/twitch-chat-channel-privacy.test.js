/*
 * Task 6b privacy (coordinator ruling 2026-12-09): the chat bot rows the stream bot adds for a connected Twitch channel
 * (services/certifried-bot/chat-channels.js) are reached by /privacy for a streamer whose only link to that Twitch account is her
 * stream bot channel. On the throwaway CI MariaDB: throwaway stream bot tables (makeTables) and the real tokes_* tables; fixture
 * rows are made and removed here. The flow mirrors core/privacy-manager.js: the account list is read first, then the stream bot
 * delete (deleteFor), then the Twitch / Kick keyed delete (platformDelete) with that list.
 * Modules under test are imported inside the tests (a missing export must fail, not pass, under --test-force-exit).
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pool from '../utils/db.js';
import { makeTables } from './fixtures/stream-bot-tables.js';
import { createStreamBotPrivacy } from '../core/stream-bot/privacy.js';
import { platformExport, platformDelete } from '../core/platform-account-privacy.js';

const n = crypto.randomInt(1e6, 9e6);
const A = { owner: `t6bp-a-${n}`, tw: `71${n}`, login: `t6bpa_${n}` };   // stream bot only (Discord + the stream bot grant)
const B = { owner: `t6bp-b-${n}`, tw: `72${n}`, login: `t6bpb_${n}` };   // also signed in to the chat bot with Twitch (a token)
const C = { owner: `t6bp-c-${n}`, tw: `73${n}`, login: `t6bpc_${n}` };   // the privacy delete helper
const E = { owner: `t6bp-e-${n}`, tw: `77${n}`, login: `t6bpe_${n}` };   // unlinks and links again
const F = { owner: `t6bp-f-${n}`, tw: `78${n}`, login: `t6bpf_${n}` };   // unlinks, then asks /privacy
const G = { owner: `t6bp-g-${n}`, other: `t6bp-g2-${n}` };
const H = { owner: `t6bp-h-${n}`, tw: `70${n}`, login: `t6bph_${n}` };   // re-review: relink after the row's connection gained a token                 // a remembered channel someone else linked since
let T;
const quiet = { warn() {}, error() {}, info() {} };
const fakeBot = () => { const calls = []; return { calls, joinChannel: async (...a) => { calls.push(['join', ...a]); }, leaveChannel: async (...a) => { calls.push(['leave', ...a]); } }; };
const tokesFor = async (tw) => {
    const [[r]] = await pool.query(`SELECT
        (SELECT COUNT(*) FROM tokes_channels WHERE platform = 'twitch' AND channel_id = ?) AS ch,
        (SELECT COUNT(*) FROM tokes_platform_connections WHERE platform = 'twitch' AND platform_id = ?) AS pc,
        (SELECT COUNT(*) FROM tokes_users u JOIN tokes_platform_connections c ON c.user_id = u.id WHERE c.platform = 'twitch' AND c.platform_id = ?) AS u`, [tw, tw, tw]);
    return { ch: Number(r.ch), pc: Number(r.pc), u: Number(r.u) };
};
const linkAndProvision = async (who, bot = fakeBot()) => {
    const { ensureTwitchChatChannel } = await import('../services/certifried-bot/chat-channels.js');
    const p = await T.store.ensureProfile(who.owner, who.owner);
    await T.store.linkChannel(p.id, { platform: 'twitch', platformUserId: who.tw, login: who.login, displayName: who.login, verifiedVia: 'stream_bot_grant' });
    const r = await ensureTwitchChatChannel({ twitchUserId: who.tw, login: who.login, displayName: who.login }, { bot, log: quiet });
    assert.equal(r.ok, true);
    return p;
};

test.before(async () => { T = await makeTables(pool, 't6'); });
test.after(async () => {
    const ids = [A.tw, B.tw, C.tw, E.tw, F.tw, H.tw, `79${n}`];
    const [u] = await pool.query('SELECT user_id FROM tokes_platform_connections WHERE platform_id IN (?)', [ids]).catch(() => [[]]);
    await pool.query('DELETE FROM tokes_channels WHERE channel_id IN (?)', [ids]).catch(() => {});
    if (u.length) await pool.query('DELETE FROM tokes_users WHERE id IN (?)', [u.map((r) => r.user_id)]).catch(() => {});
    await T.drop();
    await pool.end().catch(() => {});
});

test('a stream-bot-only streamer: her channel is in the account list, the export has the chat bot rows, delete removes them', async () => {
    await linkAndProvision(A);
    assert.deepEqual(await tokesFor(A.tw), { ch: 1, pc: 1, u: 1 });
    const sb = createStreamBotPrivacy({ store: T.store, db: pool });
    const accounts = await sb.viewerAccounts(A.owner);
    assert.deepEqual(accounts, [{ platform: 'twitch', id: A.tw }], 'the stream bot channel, proven by signing in with it');

    const ex = await platformExport(pool, accounts);
    assert.equal(ex.tables.tokes_users?.total, 1);
    assert.equal(ex.tables.tokes_platform_connections?.total, 1);
    assert.equal(ex.tables.tokes_channels?.total, 1);
    assert.equal(ex.tables.tokes_channels.rows[0].channel_id, A.tw);

    // Delete, in privacy-manager's order: accounts read first, then the stream bot delete, then the platform delete.
    const prev = globalThis.certiFriedBot;
    const bot = fakeBot();
    globalThis.certiFriedBot = bot;
    try {
        const d = await sb.deleteFor(A.owner);
        assert.equal(d.deleted.tokes_channels, 1);
        assert.equal(d.deleted.tokes_platform_connections, 1);
        assert.equal(d.deleted.tokes_users, 1);
        assert.deepEqual(bot.calls, [['leave', 'twitch', A.login]], 'the chat bot leaves the channel');
    } finally { globalThis.certiFriedBot = prev; }
    assert.deepEqual(await tokesFor(A.tw), { ch: 0, pc: 0, u: 0 });
    const p = await platformDelete(pool, accounts);
    assert.equal(p.deleted.tokes_users || 0, 0, 'nothing left for the platform delete');
    assert.ok(!(await T.store.getProfileByOwner(A.owner)), 'the profile is gone');
});

test('a streamer with her own token-bearing chat bot sign-in keeps it when her stream bot data is deleted', async () => {
    const [u] = await pool.query('INSERT INTO tokes_users (primary_name) VALUES (?)', [B.login]);
    const [c] = await pool.query("INSERT INTO tokes_platform_connections (user_id, platform, platform_id, platform_name, access_token) VALUES (?, 'twitch', ?, ?, 'enc-token')", [u.insertId, B.tw, B.login]);
    await pool.query("INSERT INTO tokes_channels (owner_id, connection_id, platform, channel_id, channel_name, features_enabled) VALUES (?, ?, 'twitch', ?, ?, ?)",
        [u.insertId, c.insertId, B.tw, B.login, JSON.stringify({ commands: true })]);
    await linkAndProvision(B);   // finds her sign-in: no tokenless user is made, her row stays hers
    assert.deepEqual(await tokesFor(B.tw), { ch: 1, pc: 1, u: 1 });

    const sb = createStreamBotPrivacy({ store: T.store, db: pool });
    const accounts = await sb.viewerAccounts(B.owner);
    const ex = await platformExport(pool, accounts);
    assert.equal(ex.tables.tokes_platform_connections?.total, 1, 'her sign-in is in her export (without the token)');
    assert.ok(!JSON.stringify(ex).includes('enc-token'));

    const d = await sb.deleteFor(B.owner);
    assert.equal(d.deleted.tokes_channels, undefined);
    assert.equal(d.deleted.tokes_platform_connections, undefined);
    assert.deepEqual(await tokesFor(B.tw), { ch: 1, pc: 1, u: 1 }, 'the stream bot delete never touches a token-bearing sign-in');
    const [[conn]] = await pool.query("SELECT access_token FROM tokes_platform_connections WHERE platform = 'twitch' AND platform_id = ?", [B.tw]);
    assert.equal(conn.access_token, 'enc-token');
});

test('a database error in the chat bot step never stops the stream bot delete', async () => {
    const D = { owner: `t6bp-d-${n}` };
    const p = await T.store.ensureProfile(D.owner, D.owner);
    await T.store.linkChannel(p.id, { platform: 'twitch', platformUserId: `76${n}`, login: `t6bpd_${n}`, verifiedVia: 'stream_bot_grant' });
    const failing = { async query(sql) { if (/tokes_channels/.test(sql)) throw new Error('db down'); return [[]]; } };
    const d = await createStreamBotPrivacy({ store: T.store, db: failing }).deleteFor(D.owner);
    assert.ok(d.deleted[`${T.prefix}profiles`] === 1, 'the profile is still deleted');
    assert.ok(!(await T.store.getProfileByOwner(D.owner)));
});

test('unlink keeps the channel\'s chat commands (switched off, bot leaves); a new link brings them back; the privacy delete still removes everything', async () => {
    const { pauseProvisionedChatChannel, ensureTwitchChatChannel } = await import('../services/certifried-bot/chat-channels.js');
    const p = await linkAndProvision(E);
    const row = async () => (await pool.query("SELECT id, is_enabled FROM tokes_channels WHERE platform = 'twitch' AND channel_id = ?", [E.tw]))[0][0];
    const r0 = await row();
    await pool.query("INSERT INTO tokes_custom_commands (channel_id, command_name, response, created_by) VALUES (?, 'discord', 'join us', 'E')", [r0.id]);
    await pool.query("INSERT INTO tokes_channel_commands (channel_id, command_key, is_enabled) VALUES (?, 'uptime', 1)", [r0.id]);
    const cmds = async () => {
        const [[c]] = await pool.query('SELECT (SELECT COUNT(*) FROM tokes_custom_commands WHERE channel_id = ?) AS custom, (SELECT COUNT(*) FROM tokes_channel_commands WHERE channel_id = ?) AS builtin', [r0.id, r0.id]);
        return { custom: Number(c.custom), builtin: Number(c.builtin) };
    };

    // Unlink (the route unlinks, then calls pauseProvisionedChatChannel).
    const [ch] = await T.store.listChannels(p.id);
    assert.equal(await T.store.unlinkChannel(p.id, ch.id), true);
    let bot = fakeBot();
    assert.deepEqual(await pauseProvisionedChatChannel(pool, { platform: 'twitch', channelId: E.tw }, { bot, log: quiet }), { paused: true });
    assert.equal((await row()).is_enabled, 0);
    assert.equal((await row()).id, r0.id, 'same row');
    assert.deepEqual(await cmds(), { custom: 1, builtin: 1 }, 'her commands and switches are kept');
    assert.deepEqual(await tokesFor(E.tw), { ch: 1, pc: 1, u: 1 }, 'the tokenless connection and user are kept');
    assert.deepEqual(bot.calls, [['leave', 'twitch', E.login]]);

    // Link again: switched back on, same row, commands intact, the bot joins.
    await T.store.linkChannel(p.id, { platform: 'twitch', platformUserId: E.tw, login: E.login, displayName: E.login, verifiedVia: 'stream_bot_grant' });
    bot = fakeBot();
    const again = await ensureTwitchChatChannel({ twitchUserId: E.tw, login: E.login }, { bot, log: quiet });
    assert.deepEqual([again.ok, again.created, again.reEnabled], [true, false, true]);
    assert.deepEqual([(await row()).id, (await row()).is_enabled], [r0.id, 1]);
    assert.deepEqual(await cmds(), { custom: 1, builtin: 1 });
    assert.deepEqual(bot.calls, [['join', 'twitch', E.login]]);

    // A switched-off row on a sign-in with a token is neither paused by an unlink nor switched on by a link.
    const [[bRow]] = await pool.query("SELECT id FROM tokes_channels WHERE platform = 'twitch' AND channel_id = ?", [B.tw]);
    assert.deepEqual(await pauseProvisionedChatChannel(pool, { platform: 'twitch', channelId: B.tw }, { bot: fakeBot(), log: quiet }), { paused: false });
    await pool.query('UPDATE tokes_channels SET is_enabled = 0 WHERE id = ?', [bRow.id]);
    bot = fakeBot();
    const b = await ensureTwitchChatChannel({ twitchUserId: B.tw, login: B.login }, { bot, log: quiet });
    assert.deepEqual([b.ok, b.reEnabled], [true, false]);
    assert.equal((await pool.query('SELECT is_enabled FROM tokes_channels WHERE id = ?', [bRow.id]))[0][0].is_enabled, 0, 'stays off');
    assert.deepEqual(bot.calls, []);
    await pool.query('UPDATE tokes_channels SET is_enabled = 1 WHERE id = ?', [bRow.id]);

    // The stream bot privacy delete still removes everything made for the channel, commands included.
    const d = await createStreamBotPrivacy({ store: T.store, db: pool }).deleteFor(E.owner);
    assert.deepEqual([d.deleted.tokes_channels, d.deleted.tokes_platform_connections, d.deleted.tokes_users], [1, 1, 1]);
    assert.deepEqual(await tokesFor(E.tw), { ch: 0, pc: 0, u: 0 });
    assert.deepEqual(await cmds(), { custom: 0, builtin: 0 }, 'commands go with the row (FK cascade)');
});

// The unlink route: unlink, switch the chat bot row off, and remember the channel on the profile when a row was kept.
async function unlinkLikeTheRoute(p, who) {
    const { pauseProvisionedChatChannel } = await import('../services/certifried-bot/chat-channels.js');
    const { rememberUnlinkedChatChannel } = await import('../core/stream-bot/unlinked-chat-channels.js');
    const ch = (await T.store.listChannels(p.id)).find((c) => c.platform_user_id === who.tw);
    assert.equal(await T.store.unlinkChannel(p.id, ch.id), true);
    const r = await pauseProvisionedChatChannel(pool, { platform: 'twitch', channelId: who.tw }, { bot: fakeBot(), log: quiet });
    if (r.paused) assert.equal(await rememberUnlinkedChatChannel(T.store, p.id, { platform: 'twitch', channelId: who.tw }), true);
    return r;
}

test('after an unlink the kept row stays reachable: the /privacy account list keeps the channel, export has it, delete removes it', async () => {
    const { unlinkedChatChannels } = await import('../core/stream-bot/unlinked-chat-channels.js');
    const p = await linkAndProvision(F);
    assert.deepEqual(await unlinkLikeTheRoute(p, F), { paused: true });
    assert.deepEqual(unlinkedChatChannels(await T.store.getProfile(p.id)), [{ platform: 'twitch', channelId: F.tw }]);
    assert.deepEqual(await T.store.listChannels(p.id), [], 'no longer linked');

    const sb = createStreamBotPrivacy({ store: T.store, db: pool });
    const accounts = await sb.viewerAccounts(F.owner);
    assert.deepEqual(accounts, [{ platform: 'twitch', id: F.tw }], 'still in the account list');
    const ex = await platformExport(pool, accounts);
    assert.equal(ex.tables.tokes_channels?.total, 1);
    assert.equal(ex.tables.tokes_channels.rows[0].is_enabled, 0, 'the kept, switched-off row');

    const d = await sb.deleteFor(F.owner);
    assert.deepEqual([d.deleted.tokes_channels, d.deleted.tokes_platform_connections, d.deleted.tokes_users], [1, 1, 1], 'the stream bot data delete finds it');
    assert.deepEqual(await tokesFor(F.tw), { ch: 0, pc: 0, u: 0 });
    assert.ok(!(await T.store.getProfileByOwner(F.owner)), 'the list went with the profile');
    assert.equal((await platformDelete(pool, accounts)).deleted.tokes_users || 0, 0, 'nothing left for the platform delete');
});

test('linking again clears the entry; the list is deduped and capped; a remembered channel someone else linked since is not claimed', async () => {
    const m = await import('../core/stream-bot/unlinked-chat-channels.js');
    let p = await T.store.ensureProfile(G.owner, G.owner);
    const tw = { platform: 'twitch', channelId: `79${n}` };
    assert.equal(await m.rememberUnlinkedChatChannel(T.store, p.id, tw), true);
    assert.equal(await m.rememberUnlinkedChatChannel(T.store, p.id, tw), true);
    assert.deepEqual(m.unlinkedChatChannels(await T.store.getProfile(p.id)), [tw], 'deduped');
    for (let i = 0; i < m.UNLINKED_CAP + 5; i++) await m.rememberUnlinkedChatChannel(T.store, p.id, { platform: 'kick', channelId: String(1000 + i) });
    const list = m.unlinkedChatChannels(await T.store.getProfile(p.id));
    assert.equal(list.length, m.UNLINKED_CAP, 'capped');
    assert.deepEqual(list.at(-1), { platform: 'kick', channelId: String(1000 + m.UNLINKED_CAP + 4) }, 'newest kept');
    await T.store.setSettingsKey(p.id, m.UNLINKED_KEY, [tw, { platform: 'youtube', channelId: 'UCx' }, { platform: 'twitch', channelId: 'abc' }]);
    assert.deepEqual(m.unlinkedChatChannels(await T.store.getProfile(p.id)), [tw], 'junk entries are ignored');

    // Someone else (another Discord account signed in with that Twitch account) linked it since: not in this list's reach.
    const other = await T.store.ensureProfile(G.other, G.other);
    await T.store.linkChannel(other.id, { platform: 'twitch', platformUserId: tw.channelId, login: 'gg', verifiedVia: 'stream_bot_grant' });
    const sb = createStreamBotPrivacy({ store: T.store, db: pool });
    assert.deepEqual(await sb.viewerAccounts(G.owner), [], 'linked to another profile now');
    // ... also while that profile is switched off (a disabled profile still holds its links). A real kept row for the channel
    // makes the delete check meaningful: claiming it would delete it.
    const { ensureTwitchChatChannel } = await import('../services/certifried-bot/chat-channels.js');
    assert.equal((await ensureTwitchChatChannel({ twitchUserId: tw.channelId, login: 'gg' }, { bot: null, log: quiet })).created, true);
    await T.store.updateSettings(other.id, { enabled: false });
    assert.deepEqual(await sb.viewerAccounts(G.owner), [], 'linked to a disabled profile: still not hers');
    const delDisabled = await sb.deleteFor(G.owner);
    assert.equal(delDisabled.deleted.tokes_channels, undefined, 'the stream bot data delete does not touch it either');
    assert.deepEqual(await tokesFor(tw.channelId), { ch: 1, pc: 1, u: 1 }, 'the other profile\'s row is still there');
    p = await T.store.ensureProfile(G.owner, G.owner);
    await m.rememberUnlinkedChatChannel(T.store, p.id, tw);
    await T.store.updateSettings(other.id, { enabled: true });
    const [och] = await T.store.listChannels(other.id);
    await T.store.unlinkChannel(other.id, och.id);
    assert.deepEqual(await sb.viewerAccounts(G.owner), [{ platform: 'twitch', id: tw.channelId }]);

    // Linking it again (any link path) takes it off the list.
    await T.store.linkChannel(p.id, { platform: 'twitch', platformUserId: tw.channelId, login: 'gg', verifiedVia: 'stream_bot_grant' });
    assert.equal(await m.forgetUnlinkedChatChannel(T.store, p.id, tw), true);
    assert.equal(await m.forgetUnlinkedChatChannel(T.store, p.id, tw), false, 'already gone');
    assert.equal((await T.store.getProfile(p.id)).settings[m.UNLINKED_KEY], undefined, 'an empty list is removed');
    assert.equal(await m.rememberUnlinkedChatChannel({ getProfile: async () => { throw new Error('db down'); } }, 1, tw, { log: quiet }), false, 'never throws');
    await T.store.deleteOwner(G.owner);
    await T.store.deleteOwner(G.other);
});

test('relink: a row unlink switched off comes back when the channel was on this profile\'s list, even if its connection gained a token', async () => {
    const { ensureTwitchChatChannel } = await import('../services/certifried-bot/chat-channels.js');
    const { forgetUnlinkedChatChannel } = await import('../core/stream-bot/unlinked-chat-channels.js');
    const p = await linkAndProvision(H);
    assert.deepEqual(await unlinkLikeTheRoute(p, H), { paused: true });
    // She signs in to the chat bot with that Twitch account afterwards: the connection now has a token.
    await pool.query("UPDATE tokes_platform_connections SET access_token = 'enc-later' WHERE platform = 'twitch' AND platform_id = ?", [H.tw]);
    const isOn = async () => (await pool.query("SELECT is_enabled FROM tokes_channels WHERE platform = 'twitch' AND channel_id = ?", [H.tw]))[0][0].is_enabled;

    // Not on the list (reEnable false): stays off.
    let r = await ensureTwitchChatChannel({ twitchUserId: H.tw, login: H.login }, { bot: fakeBot(), log: quiet });
    assert.deepEqual([r.ok, r.reEnabled], [true, false]);
    assert.equal(await isOn(), 0);

    // The link routes: forget first, then provision with reEnable = it was on the list.
    await T.store.linkChannel(p.id, { platform: 'twitch', platformUserId: H.tw, login: H.login, verifiedVia: 'stream_bot_grant' });
    const wasUnlinked = await forgetUnlinkedChatChannel(T.store, p.id, { platform: 'twitch', channelId: H.tw });
    assert.equal(wasUnlinked, true);
    const bot = fakeBot();
    r = await ensureTwitchChatChannel({ twitchUserId: H.tw, login: H.login }, { bot, log: quiet, reEnable: wasUnlinked });
    assert.deepEqual([r.ok, r.reEnabled], [true, true]);
    assert.equal(await isOn(), 1);
    assert.deepEqual(bot.calls, [['join', 'twitch', H.login]]);
    await T.store.deleteOwner(H.owner);
});

test('unlink step: remembered when a row was kept or the switch-off threw; not when there was no row', async () => {
    const { unlinkChatChannel, unlinkedChatChannels } = await import('../core/stream-bot/unlinked-chat-channels.js');
    const p = await T.store.ensureProfile(`t6bp-u-${n}`, 'u');
    const listOf = async () => unlinkedChatChannels(await T.store.getProfile(p.id)).map((c) => c.channelId);
    const step = (channelId, pause) => unlinkChatChannel({ store: T.store, profileId: p.id, platform: 'twitch', channelId, pause, log: quiet });
    assert.deepEqual(await step('6001', async () => ({ paused: true })), { paused: true, remembered: true });
    assert.deepEqual(await step('6002', async () => { throw new Error('db down'); }), { paused: false, remembered: true }, 'a throwing switch-off is remembered');
    assert.deepEqual(await step('6003', async () => ({ paused: false })), { paused: false, remembered: false }, 'no kept row: nothing to remember');
    assert.deepEqual(await listOf(), ['6001', '6002']);
    await T.store.deleteOwner(`t6bp-u-${n}`);
});

test('the privacy delete helper removes only the rows made for a channel; a row on a sign-in, or a user with something else left, stays', async () => {
    const { removeProvisionedChatChannel } = await import('../services/certifried-bot/chat-channels.js');
    await linkAndProvision(C);
    // The tokenless user owns another channel row too: the channel and its connection go, the user stays.
    const [[pc]] = await pool.query("SELECT id, user_id FROM tokes_platform_connections WHERE platform = 'twitch' AND platform_id = ?", [C.tw]);
    const [o] = await pool.query("INSERT INTO tokes_platform_connections (user_id, platform, platform_id, platform_name, access_token) VALUES (?, 'kick', ?, 'k', 'tok')", [pc.user_id, `74${n}`]);
    const bot = fakeBot();
    const r = await removeProvisionedChatChannel(pool, { platform: 'twitch', channelId: C.tw }, { bot, log: quiet });
    assert.deepEqual(r.deleted, { tokes_channels: 1, tokes_platform_connections: 1 });
    assert.deepEqual(bot.calls, [['leave', 'twitch', C.login]]);
    const [[still]] = await pool.query('SELECT COUNT(*) AS n FROM tokes_users WHERE id = ?', [pc.user_id]);
    assert.equal(Number(still.n), 1, 'the user still has a Kick sign-in');
    await pool.query('DELETE FROM tokes_users WHERE id = ?', [pc.user_id]);
    assert.equal((await pool.query('SELECT id FROM tokes_platform_connections WHERE id = ?', [o.insertId]))[0].length, 0);

    // B's row is on her token-bearing sign-in: never removed.
    const keep = await removeProvisionedChatChannel(pool, { platform: 'twitch', channelId: B.tw }, { bot: fakeBot(), log: quiet });
    assert.deepEqual(keep.deleted, {});
    assert.deepEqual(await tokesFor(B.tw), { ch: 1, pc: 1, u: 1 });
    // A channel with no chat bot row: nothing to do.
    assert.deepEqual((await removeProvisionedChatChannel(pool, { platform: 'twitch', channelId: `75${n}` }, { bot: null, log: quiet })).deleted, {});
});
