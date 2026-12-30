import './fixtures/test-log-dir.js';
/*
 * Invite links that give a role (core/role-invites.js, Utilities page) and the guest links of /systems temp-access. Discord's answers are
 * plain objects as its documentation shows them; no Discord, no database.
 */
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChannelType as C, Client, Collection, PermissionFlagsBits as P } from 'discord.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { LIFETIMES, createInviteLink, listInviteLinks, endInviteLink } = await import('../core/role-invites.js');
const guests = await import('../core/temp-access-manager.js');
const { default: systems } = await import('../commands/admin/systems.js');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const id = (n) => `1000000000000000${String(n).padStart(2, '0')}`;
const G = id(1), BOT = id(2), OWNER = id(3), MOD = id(4), ANN = id(5), BEN = id(6), CARL = id(7);
const VIEWER = id(10), KICKER = id(11), BOSS = id(12), MODS = id(13), BOTS = id(14), HIGH = id(15);
const CHAT = id(20), CLOSED = id(21), ROOMS = id(22), SECRET = id(23);

let sql, rows;   // what was written; what the tables answer
const real = { execute: pool.execute, query: pool.query };
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });
beforeEach(() => {
    sql = [];
    rows = { invite_policy: [], role_invites: [], temp_access_invites: [], invite_tracker_logs: [], temp_access_config: [], temp_access_members: [] };
    const run = async (q, p = []) => {
        const table = /(?:FROM|INTO|UPDATE)\s+(\w+)/.exec(q)?.[1];
        if (/^\s*(INSERT|UPDATE|DELETE)/.test(q)) { sql.push([/^\s*(\w+)/.exec(q)[1], table, p]); return [{ affectedRows: 1 }]; }
        if (table === 'role_invites' && /AND code = \?/.test(q)) return [rows.role_invites.filter((r) => r.code === p[1])];
        return [rows[table] ?? []];
    };
    Object.assign(pool, { execute: run, query: run });
});

/** A server as the dashboard's bot sees it. `live`: the invites Discord has. */
function world({ live = [] } = {}) {
    const client = new Client({ intents: [] });
    client.user = client.users._add({ id: BOT, username: 'bot', discriminator: '0', avatar: null, bot: true });
    const role = (rid, name, position, permissions = 0n) => ({ id: rid, name, position, permissions: String(permissions), color: 0, managed: false });
    const member = (uid, roles) => ({ user: { id: uid, username: `user${uid.slice(-1)}`, discriminator: '0', avatar: null }, roles, joined_at: '2026-01-01T00:00:00Z', flags: 0 });
    const channel = (cid, type, name, closed = false) => ({ id: cid, type, name, position: 0, permission_overwrites: closed ? [{ id: G, type: 0, allow: '0', deny: String(P.CreateInstantInvite) }, { id: BOTS, type: 0, allow: String(P.CreateInstantInvite), deny: '0' }] : [] });
    const guild = client.guilds._add({ id: G, name: 'Fixture server', owner_id: OWNER, member_count: 5, emojis: [], stickers: [], features: [], premium_tier: 0,
        roles: [role(G, '@everyone', 0, P.ViewChannel | P.CreateInstantInvite), role(VIEWER, 'Viewer', 1), role(KICKER, 'Kicker', 2, P.KickMembers), role(BOSS, 'Boss', 3, P.ManageGuild), role(MODS, 'Mods', 4, P.ManageRoles | P.ManageGuild), role(BOTS, 'Bot', 5, P.ManageRoles | P.ManageGuild), role(HIGH, 'High', 6)],
        channels: [channel(CHAT, C.GuildText, 'chat'), channel(CLOSED, C.GuildText, 'closed', true), channel(ROOMS, C.GuildCategory, 'Rooms'),
            // What Discord sends of a channel the bot cannot see (core/hidden-channels.js).
            { ...channel(SECRET, C.GuildText, '___hidden___'), flags: 1 << 17, permission_overwrites: [{ id: G, type: 0, allow: '0', deny: String(P.ViewChannel) }] }],
        members: [member(BOT, [BOTS]), member(OWNER, []), member(MOD, [MODS]), member(ANN, []), member(BEN, [])] });
    const calls = [];
    Object.assign(client.rest, {
        get: async (route) => { calls.push(['GET', route]); if (client.refuse) throw Object.assign(new Error('Missing Access'), { code: 50001 }); if (/invites$/.test(route)) return live; throw Object.assign(new Error('Unknown Member'), { code: 10007 }); },
        post: async (route, { body, reason }) => { calls.push(['POST', route, body, reason]); if (client.refuse) throw Object.assign(new Error('Maximum number of invites reached (1000)'), { code: client.refuse }); return { code: 'NeW1', uses: 0, max_uses: body.max_uses, max_age: body.max_age, expires_at: '2027-01-05T18:00:00Z', channel: { id: CHAT, name: 'chat' }, inviter: { id: BOT, bot: true }, roles: body.role_ids.map((r) => ({ id: r })) }; },
        delete: async (route, { reason } = {}) => { calls.push(['DELETE', route, reason]); },
    });
    return { client, guild, calls };
}
const form = (o = {}) => ({ channel_id: CHAT, role_ids: [VIEWER], max_age: '604800', max_uses: '25', label: ' Stream viewers ', ...o });

test('making a link: Discord is asked for one that gives the role, and what it is for is kept', async () => {
    const { guild, calls } = world();
    const { link, error } = await createInviteLink(guild, MOD, form());
    assert.equal(error, undefined);
    assert.deepEqual(calls, [['POST', `/channels/${CHAT}/invites`, { max_age: 604800, max_uses: 25, unique: true, role_ids: [VIEWER] }, 'Invite link on the dashboard, by user4: Stream viewers']]);
    assert.deepEqual([link.url, link.label, link.roles.map((r) => r.name), link.channel, link.uses, link.maxUses, link.ended], ['https://discord.gg/NeW1', 'Stream viewers', ['Viewer'], '#chat', 0, 25, false]);
    assert.deepEqual(sql, [['INSERT', 'role_invites', [G, 'NeW1', CHAT, VIEWER, 'Stream viewers', 25, MOD]]]);
    await createInviteLink(guild, MOD, form({ role_ids: VIEWER, max_age: 0, max_uses: '' }));
    assert.deepEqual(calls[1][2], { max_age: 0, max_uses: 0, unique: true, role_ids: [VIEWER] }, 'one role arrives as text; never ends, no limit');
});

test('only a role this person could give, in a channel they could invite to', async () => {
    const { guild, calls } = world();
    const why = async (who, o) => (await createInviteLink(guild, who, form(o))).error;
    assert.match(await why(MOD, { role_ids: [VIEWER, MODS] }), /"Mods" cannot be given/, 'their own top role');
    assert.match(await why(MOD, { role_ids: [KICKER] }), /permissions you do not have yourself \(Kick Members\)/);
    assert.match(await why(OWNER, { role_ids: [BOSS] }), /Manage Server.*For safety/, 'nobody hands that out by link');
    assert.match(await why(OWNER, { role_ids: [HIGH] }), /cannot be given|cannot give/);
    assert.match(await why(ANN), /You need the Manage Roles permission/);
    assert.match(await why(CARL), /You are not in this server/);
    assert.match(await why(MOD, { channel_id: CLOSED }), /You need Create Invite in #closed/);
    assert.match(await why(OWNER, { channel_id: SECRET }), /^The bot cannot see that channel\. Give it View Channel/);
    assert.equal(await why(OWNER, { channel_id: CLOSED }), undefined);
    assert.equal(calls.filter(([m]) => m === 'POST').length, 1);
});

test('what Discord or the server does not allow is said before anything is sent', async () => {
    const { guild, calls, client } = world();
    const why = async (o) => (await createInviteLink(guild, OWNER, form(o))).error;
    for (const channel_id of ['', ROOMS, id(77), undefined]) assert.match(await why({ channel_id }), /Choose the channel/);
    for (const role_ids of [undefined, [], [G], id(77)]) assert.match(await why({ role_ids }), /at least one role/);
    for (const max_age of ['', undefined, '5', '999999999', 'x']) assert.match(await why({ max_age }), /when the link ends/);
    for (const max_uses of ['101', '-1', '1.5', 'x']) assert.match(await why({ max_uses }), /1 to 100 uses/);
    rows.invite_policy = [{ single_use_only: 1, max_age_seconds: 86400 }];
    for (const o of [{}, { max_uses: 1 }, { max_uses: 1, max_age: 0 }, { max_uses: 2, max_age: 3600 }]) assert.match(await why(o), /only allow links for one use that end within 1 day/, 'or events/inviteCreate.js would delete it');
    assert.deepEqual([calls, sql], [[], []]);
    assert.equal(await why({ max_uses: 1, max_age: 3600 }), undefined);
    client.refuse = 30016;
    assert.match(await why({ max_uses: 1, max_age: 3600 }), /Discord did not make the link: Maximum number of invites reached \(1000\)\./);
    client.refuse = 50013;
    assert.match(await why({ max_uses: 1, max_age: 3600 }), /the bot needs Create Invite in #chat and Manage Roles, and every permission the role comes with/);
});

const invite = (code, o = {}) => ({ code, uses: 3, max_uses: 0, expires_at: null, created_at: '2026-12-20T00:00:00Z', channel: { id: CHAT, name: 'chat' }, inviter: { id: MOD, username: 'user4', global_name: 'Mod' }, ...o });
test('the list: links with a role, whoever made them, with who joined and who is still here; ended ones of ours after them', async () => {
    const { guild } = world({ live: [
        invite('plain'), invite('inDiscord', { roles: [{ id: KICKER, name: 'old name' }] }),
        invite('ours', { uses: 9, max_uses: 25, created_at: '2026-12-25T00:00:00Z', inviter: { id: BOT, bot: true }, roles: [{ id: VIEWER, name: 'Viewer' }], expires_at: '2027-01-01T00:00:00Z' }),
        invite('guest', { created_at: '2026-12-01T00:00:00Z', inviter: { id: BOT, bot: true }, roles: [{ id: id(77), name: 'Gone' }] }),
    ] });
    rows.role_invites = [{ code: 'ours', channel_id: CHAT, role_ids: VIEWER, label: 'Stream', max_uses: 25 }, { code: 'over', channel_id: id(78), role_ids: `${VIEWER},${id(79)}`, label: null, max_uses: 5 }];
    rows.temp_access_invites = [{ invite_code: 'guest' }];
    rows.invite_tracker_logs = [[ANN, 'ours'], [CARL, 'ours'], [BEN, 'over'], [BEN, 'ours'], [CARL, 'OURS']].map(([user_id, invite_code]) => ({ user_id, invite_code }));
    const { links, problem } = await listInviteLinks(guild);
    assert.equal(problem, null);
    rows.role_invites[0].channel_id = SECRET;
    assert.equal((await listInviteLinks(guild)).links[0].channel, 'a private channel');
    assert.deepEqual(links.map((l) => [l.code, l.label, l.roles.map((r) => r.name).join(), l.channel, l.uses, l.maxUses, l.joined, l.here, l.madeBy, l.ended]), [
        ['ours', 'Stream', 'Viewer', '#chat', 9, 25, 2, 2, null, false],
        ['inDiscord', '', 'Kicker', '#chat', 3, 0, 0, 0, 'Mod', false],
        ['guest', 'Temporary guests', 'Gone', '#chat', 3, 0, 0, 0, null, false],
        ['over', '', 'Viewer,deleted role', null, null, 5, 0, 0, null, true],
    ], 'Ben came back with the other link and counts there; codes are not the same in capitals');
});

test('the list without Manage Server says so', async () => {
    const { guild, client } = world();
    client.refuse = true;
    assert.deepEqual(await listInviteLinks(guild), { links: [], problem: 'The bot needs Manage Server to see the invite links of this server.' });
});

test('deleting: a link of this server that gives a role, by somebody who could delete it in Discord', async () => {
    const { guild, calls } = world({ live: [invite('plain'), invite('role', { roles: [{ id: VIEWER }] })] });
    rows.role_invites = [{ code: 'over' }];
    assert.equal(await endInviteLink(guild, MOD, 'role'), null);
    assert.deepEqual(calls.filter(([m]) => m === 'DELETE'), [['DELETE', '/invites/role', 'Deleted on the dashboard by user4']]);
    assert.deepEqual(sql, [], 'one of ours stays on the list as ended');
    assert.equal(await endInviteLink(guild, MOD, 'over'), null);
    assert.deepEqual(sql, [['DELETE', 'role_invites', [G, 'over']]]);
    for (const code of ['plain', 'elsewhere']) assert.match(await endInviteLink(guild, MOD, code), /no longer there/, 'not an ordinary invite, and not one of another server');
    assert.match(await endInviteLink(guild, ANN, 'role'), /You need/);
    assert.equal(calls.filter(([m]) => m === 'DELETE').length, 1);
});

test('guest links: Discord gives the guest roles, and whoever arrives with them is on trial without a guess', async () => {
    const { guild, calls } = world();
    rows.temp_access_config = [{ guild_id: G, enabled: 1, temp_role_id: VIEWER, access_role_ids: JSON.stringify([KICKER, id(77)]), trial_hours: 24 }];
    guests.invalidateConfig(G);
    const replies = [];
    const channel = guild.channels.cache.get(CHAT);
    await systems.tempAccessInvite({ guild, channel, user: { id: OWNER, tag: 'owner' }, deferReply: async () => {}, editReply: async (r) => replies.push(r),
        options: { getChannel: () => null, getInteger: (n) => ({ max_uses: 5, expires_hours: 24 })[n] } });
    assert.deepEqual(calls[0].slice(0, 3), ['POST', `/channels/${CHAT}/invites`, { max_age: 86400, max_uses: 5, unique: true, role_ids: [VIEWER, KICKER] }], 'a role that is gone is left out');
    assert.deepEqual(sql[0], ['INSERT', 'temp_access_invites', [G, 'NeW1', CHAT, OWNER, 5, 86400, 0]]);
    assert.match(replies[0].embeds[0].data.description, /discord\.gg\/NeW1/);

    const joins = (uid, held) => {
        const given = [];
        const cache = new Collection([G, ...held].map((r) => [r, { id: r }]));
        return { given, member: { id: uid, guild, user: { id: uid, bot: false, tag: uid }, roles: { cache, add: async (r) => given.push(...r) } } };
    };
    sql = [];
    const guest = joins(ANN, [VIEWER, KICKER]);
    assert.equal(await guests.startGuestTrial(guest.member), 'started');
    assert.deepEqual(guest.given, [], 'they have the roles already');
    assert.deepEqual(sql.map((s) => s.slice(0, 2)), [['INSERT', 'temp_access_members']]);
    assert.equal(await guests.startGuestTrial(joins(BEN, []).member), 'skipped', 'another link');
    await guests.markLeft(G, ANN);
});

test('the page: every control has a label, the choices are those of the code, and nothing is undefined', async () => {
    const { createViewEngine } = await import('../dashboard/services/view-engine.js');
    const { parseHTML } = await import('linkedom');
    const views = path.join(root, 'dashboard/views'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'role-invites-'));
    try {
        const file = path.join(dir, 'p.ejs');
        fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/_role-invites'))}) %>`);
        const html = await createViewEngine({ viewsDir: views, cache: false }).renderFile(file, {
            guild: { id: G }, roles: [{ id: VIEWER, name: 'Viewer' }],
            channels: [{ id: CHAT, name: 'chat', type: 0 }, { id: id(30), name: 'a thread', type: 11 }, { id: id(31), name: 'Lounge', type: 2 }],
        });
        const { document } = parseHTML(`<html><body>${html}</body></html>`);
        const options = (name) => [...document.querySelectorAll(`[name="${name}"] option`)];
        assert.deepEqual(options('max_age').map((o) => [Number(o.getAttribute('value')), o.textContent]), LIFETIMES.map((l) => [...l]));
        assert.deepEqual(options('channel_id').map((o) => o.textContent), ['Choose a channel', '#chat', 'Lounge']);
        for (const c of document.querySelectorAll('select, input')) assert.ok(document.querySelector(`label[for="${c.id}"]`), `${c.name} has a label`);
        assert.doesNotMatch(document.getElementById('cfk-ri').textContent, /undefined|NaN/);
        assert.ok(document.getElementById('cfk-ri-form').hasAttribute('data-no-savebar'));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    assert.match(fs.readFileSync(path.join(root, 'dashboard/views/partials/manage/utilities.ejs'), 'utf8'), /include\('_role-invites'\)/);
});

test('the list draws links that have ended, with a limit and without one, next to one that works', () => {
    const page = fs.readFileSync(path.join(root, 'dashboard/views/partials/manage/_role-invites.ejs'), 'utf8');
    const from = page.indexOf('const many ='), start = page.indexOf('function told(link)');
    const source = page.slice(from, page.indexOf('\n', from)) + '\n' + page.slice(start, page.indexOf('function button(', start));
    const told = new Function(`${source}; return told;`)();
    const link = (o) => ({ roles: [{ name: 'Viewer' }], channel: '#chat', ended: false, uses: 1, maxUses: 0, endsAt: null, joined: 0, here: null, madeBy: null, ...o });
    assert.equal(told(link({ ended: true, uses: null })), 'Gives @Viewer and leads to #chat. It has ended.');
    assert.equal(told(link({ ended: true, uses: null, maxUses: 5, joined: 2, here: 1 })), 'Gives @Viewer and leads to #chat. It has ended. 2 members joined with it, 1 still here.');
    assert.equal(told(link({})), 'Gives @Viewer and leads to #chat. Used 1 time, never ends.');
});
