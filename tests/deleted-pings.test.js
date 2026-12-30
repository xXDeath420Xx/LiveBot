import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { ChannelType, Collection, PermissionFlagsBits as P } from 'discord.js';
import pool from '../utils/db.js';
import { fakePost } from './fixtures/fake-post.js';

/*
 * "Who pinged me?": somebody pings people, the message is gone, and only staff could look it up. A server can have the bot say
 * in the channel who it was. Off by default, silent about tickets and channels members cannot read, and the text never comes
 * from somebody who opted out of message logging.
 */
const G = '100000000000000981';
const FRIEND = '200000000000000981';
const TEAM = '400000000000000981';
const MEMBER_ROLE = '400000000000000982';
let settings;          // guild_feature_config 'deleted_pings'
let verify;            // verify_config
let ignored;           // logging_config.ignored_channels
let tickets;
const saved = [];
const realExecute = pool.execute;
const realQuery = pool.query;
async function answer(sql, args = []) {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT config FROM guild_feature_config/.test(q)) return [args[1] === 'deleted_pings' && settings ? [{ config: JSON.stringify(settings) }] : []];
    if (/^INSERT INTO guild_feature_config/.test(q)) { saved.push(args); settings = JSON.parse(args[2]); return [{ affectedRows: 1 }]; }
    if (/FROM verify_config/.test(q)) return [verify ? [verify] : []];
    if (/FROM logging_config WHERE/.test(q)) return [[{ ignored_channels: JSON.stringify(ignored), ignored_roles: '[]', ignore_bots: 0 }]];
    if (/FROM tickets WHERE channel_id/.test(q)) return [tickets.includes(args[0]) ? [{ x: 1 }] : []];
    return /^SELECT/i.test(q) ? [[]] : [{ affectedRows: 1, insertId: 1 }];
}
pool.execute = answer;
pool.query = answer;
const { onMessageDeleted, pingsOf, membersCanRead, settingsFrom, MAX_MINUTES } = await import('../core/deleted-pings.js');
const { default: configCache } = await import('../utils/configCache.js');
const { default: messageDelete } = await import('../events/messageDelete.js');
const { default: route } = await import('../dashboard/routes/api/features/logging.js');
const { collectNeeds } = await import('../core/perm-drift.js');
const app = express();
app.use((req, res, next) => { req.user = { id: '1' }; next(); });
app.use('/api/guilds/:guildId/logging', express.json(), route);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
after(async () => { server.close(); delete global.botManager; pool.execute = realExecute; pool.query = realQuery; await pool.end().catch(() => {}); });
beforeEach(() => { settings = { enabled: true, minutes: 5 }; verify = null; ignored = []; tickets = []; saved.length = 0; configCache.invalidate('logging_ignores', G); });

const friend = { id: FRIEND, bot: false, username: 'friend' };
const team = { id: TEAM, name: 'Team', mentionable: true };
let n = 0;
/** A message that pinged somebody. `can(role)`: may this role read the channel */
function post(content, { users = [friend], roles = [], everyone = false, ago = 40_000, can = () => true, ...options } = {}) {
    const message = fakePost(G, { content, userId: `2000000000000098${String(++n + 10)}`, channelId: `3000000000000098${String(n + 10)}`, ...options });
    message.mentions = { users: new Collection(users.map((u) => [u.id, u])), roles: new Collection(roles.map((r) => [r.id, r])), everyone };
    message.createdTimestamp = Date.now() - ago;
    message.guild.roles.cache = new Collection([[TEAM, team], [MEMBER_ROLE, { id: MEMBER_ROLE, name: 'Member' }]]);
    const { member } = message;
    message.channel.permissionsFor = (who) => ({ has: (p) => (who === member || who === message.guild.members.me ? p !== P.MentionEveryone || !!options.mayPingAll : p === P.ViewChannel && can(who.id)) });
    return message;
}
const said = (message) => message.channel.sent.map((p) => p.embeds[0].data);
const gone = (message, deletion = {}) => onMessageDeleted(message, { source: 'author', ...deletion });

test('the channel hears who wrote it and whom it pinged, and nobody is pinged again', async () => {
    const message = post('hey', { roles: [team], everyone: true });
    assert.equal(await gone(message), true);
    const [card] = said(message);
    assert.match(card.description, /^\[grower\]\(\S+\) pinged everyone, <@&400000000000000981> and <@200000000000000981> here\. The message was deleted 40 seconds later\./);
    assert.deepEqual(message.channel.sent[0].allowedMentions, { parse: [] });
    assert.equal(card.fields, undefined, 'the text only where the server wants it');
});

test('off until a server switches it on', async () => {
    for (const s of [null, {}, { enabled: false }, { enabled: 'true' }]) {
        settings = s;
        const message = post('hey');
        assert.equal(await gone(message), false);
        assert.equal(message.channel.sent.length, 0);
    }
    assert.deepEqual(settingsFrom(null), { enabled: false, minutes: 5, showText: false, roleId: null });
});

test('what a moderator or a filter took away stays away, and so does what cannot be told', async () => {
    for (const source of ['moderator', 'bot', 'unknown', undefined]) assert.equal(await gone(post('hey'), { source }), false, source);
});

test('only real pings: not oneself, a bot, a silent message, or a role that is only text', async () => {
    assert.equal(pingsOf(post('x', { users: [{ id: '9', bot: true }] })), null);
    const self = post('x', { users: [] });
    self.mentions.users.set(self.author.id, self.author);
    assert.equal(pingsOf(self), null);
    const silent = post('x');
    silent.flags = { has: (f) => f === 1 << 12 };
    assert.equal(pingsOf(silent), null);
    const text = { id: '7', mentionable: false };
    assert.equal(pingsOf(post('x', { users: [], roles: [text] })), null);
    assert.equal(pingsOf(post('x', { users: [], roles: [text], mayPingAll: true })).roles.length, 1);
    assert.equal(await gone(post('no ping at all', { users: [] })), false);
});

test('within the minutes the server chose, and never past what the bot remembers', async () => {
    assert.equal(await gone(post('x', { ago: 4.9 * 60_000 })), true);
    assert.equal(await gone(post('x', { ago: 5.1 * 60_000 })), false);
    settings = { enabled: true, minutes: 500 };
    assert.equal(await gone(post('x', { ago: 6 * 60_000 })), false, 'a value that makes no sense is the default');
    assert.equal(MAX_MINUTES, 30);
});

test('no notice in a ticket, in a private channel, or on the ignore list', async () => {
    const ticket = post('hey');
    tickets = [ticket.channel.id];
    assert.equal(await gone(ticket), false);
    assert.equal(await gone(post('hey', { can: () => false })), false, 'a staff channel');
    const quiet = post('hey', { parentId: '300000000000000999' });
    ignored = ['300000000000000999'];
    configCache.invalidate('logging_ignores', G);
    assert.equal(await gone(quiet), false);
});

test('a channel behind a member role is open to members: from verification, or the role named on the page', async () => {
    const can = (id) => id === MEMBER_ROLE;
    assert.equal(await gone(post('hey', { can })), false, 'nobody told us that members have that role');
    verify = { verified_role_id: MEMBER_ROLE };
    assert.equal(await gone(post('hey', { can })), true);
    verify = null;
    settings = { enabled: true, minutes: 5, roleId: MEMBER_ROLE };
    assert.equal(await gone(post('hey', { can })), true);
    const thread = { type: ChannelType.PublicThread, isThread: () => true, guild: post('').guild, parent: { permissionsFor: () => ({ has: () => true }) } };
    assert.equal(membersCanRead(thread, []), true, 'a thread is as open as its channel');
    assert.equal(membersCanRead({ ...thread, type: ChannelType.PrivateThread }, []), false);
});

test('the text: only when switched on, never from somebody who opted out, without secrets, nothing to press', async () => {
    settings = { enabled: true, minutes: 5, showText: true };
    const message = post('hey ``` look at https://example.com');
    await gone(message);
    assert.match(said(message)[0].fields[0].value, /^```\nhey ''' look at https:\/\/example\.com\n```$/);
    const optedOut = post('private words');
    await gone(optedOut, { optedOut: true });
    assert.equal(said(optedOut).length, 1);
    assert.doesNotMatch(JSON.stringify(said(optedOut)), /private words/);
    const token = ['MTIzNDU2Nzg5MDEyMzQ1Njc4', 'GabcdE', 'abcdefghijklmnopqrstuvwxyz0123456789AB'].join('.');
    const secret = post(`my bot ${token}`);
    await gone(secret);
    assert.doesNotMatch(JSON.stringify(said(secret)), /abcdefghijklmnopqrstuvwxyz/);
});

test('posting and deleting over and over makes one notice', async () => {
    const first = post('hey');
    assert.equal(await gone(first), true);
    const again = post('hey', { userId: first.author.id, channelId: first.channel.id });
    assert.equal(await gone(again), false);
});

test('the real event: the delete log finds no moderator, so the channel is told; with a moderator it is not', async () => {
    const run = async (entries) => {
        const message = post('hey');
        message.guild.fetchAuditLogs = async () => ({ entries: new Map(entries(message).map((e) => [e.id, e])) });
        message.guild.members.me.permissions = { has: () => true };
        await messageDelete.execute(message);
        return said(message).length;
    };
    const nobody = await run(() => []);
    const moderator = await run((m) => [{ id: '990000000000000001', action: 72, executorId: '5', targetId: m.author.id, extra: { channel: { id: m.channel.id }, count: 1 }, createdTimestamp: Date.now() }]);
    assert.deepEqual([nobody, moderator], [1, 0]);
});

const call = async (method, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/guilds/${G}/logging/deleted-pings`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
};
test('the page: loads, checks and saves, and says when the bot cannot see the audit log', async () => {
    const guild = { id: G, roles: { cache: new Map([[MEMBER_ROLE, {}]]) }, members: { me: { permissions: { has: () => false } } } };
    global.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, guild]]) } }) };
    settings = null;
    assert.deepEqual((await call('GET')).body, { enabled: false, minutes: 5, showText: false, roleId: null, canTell: false });
    for (const minutes of [0, 31, 2.5, 'x']) assert.equal((await call('PUT', { enabled: true, minutes })).status, 400);
    assert.match((await call('PUT', { enabled: true, minutes: 5, roleId: '400000000000000999' })).body.error, /not in this server/);
    assert.deepEqual((await call('PUT', { enabled: true, minutes: 10, showText: true, roleId: MEMBER_ROLE })).body, { enabled: true, minutes: 10, showText: true, roleId: MEMBER_ROLE, canTell: false });
    assert.deepEqual(JSON.parse(saved[0][2]), { enabled: true, minutes: 10, showText: true, roleId: MEMBER_ROLE });
    assert.equal((await call('GET')).body.minutes, 10);
    const needs = await collectNeeds(G);
    assert.ok(needs.some((x) => x.feature === 'Deleted pings' && x.perms.includes('ViewAuditLog')), 'the daily check names the missing permission');
});
