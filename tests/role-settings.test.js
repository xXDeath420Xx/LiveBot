// A role the bot gives by itself (a reaction panel, a role command, the role for new, verified, guest, live or flagged members) can only be
// chosen by somebody who could give it in Discord: Manage Server alone must not turn into a moderator or administrator role.
import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
let writes, answers;
const run = async (sql) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/^(INSERT|UPDATE|DELETE|REPLACE)/i.test(q)) { writes.push(q); return [{ affectedRows: 1, insertId: 7 }]; }
    return [answers.find(([re]) => re.test(q))?.[1] ?? []];
};
beforeEach(() => {
    writes = []; answers = [[/FROM temp_access_config/, [{ guild_id: G, enabled: 1, temp_role_id: '500000000000000009', access_role_ids: '[]', trial_hours: 24 }]], [/FROM join_gate_config/, [{ guild_id: G, spammer_action: 'flag', spammer_enabled: 0 }]]];
    pool.execute = pool.query = run;
    pool.getConnection = async () => ({ execute: run, query: run, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} });
});
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { handleAddRole } = await import('../commands/community/manage-roles-handler.js');
const { handleSetAutorole } = await import('../commands/community/manage-welcome-handler.js');
const { handleSetup: setLiveRole } = await import('../commands/community/social-streamer-handler.js');
const { handleWatch, handleConvert } = await import('../commands/admin/admin-channelaccess-handler.js');
const { default: admin } = await import('../commands/admin/admin.js');
const { default: systems } = await import('../commands/admin/systems.js');
const { default: namefilter } = await import('../commands/admin/namefilter.js');
const { default: avatarfilter } = await import('../commands/admin/avatarfilter.js');
const joingate = await import('../commands/admin/protection/joingate.js');
const { wizardApply } = await import('../core/verification.js');
const cc = await import('../core/custom-commands.js');
const { handleCustomPrefixCommand, invalidateCommandCache } = await import('../core/custom-command-handler.js');

const G = '100000000000000001', CHANNEL = '400000000000000001';
const [HELPER, MOD, ADMIN, MEMBER] = ['300000000000000011', '300000000000000012', '300000000000000013', '300000000000000014'];
const PLAIN = '500000000000000001', BANS = '500000000000000002', BOSS = '500000000000000003';
const perms = (...flags) => new PermissionsBitField(flags);

function server() {
    const role = (id, name, position, ...bits) => [id, { id, name, position, managed: false, editable: true, permissions: perms(...bits), toString: () => `<@&${id}>` }];
    const roles = new Collection([role(PLAIN, 'Regular', 5), role(BANS, 'Bans', 6, P.BanMembers), role(BOSS, 'Boss', 7, P.Administrator)]);
    const did = [];
    const guild = { id: G, name: 'Test', ownerId: '1', client: { user: { id: '9' } }, roles: { cache: roles, fetch: async (id) => roles.get(id) ?? null } };
    const member = (id, position, ...flags) => [id, {
        id, guild, displayName: `m${id.slice(-2)}`, user: { id, username: 'u', tag: 'u' }, permissions: perms(...flags),
        roles: { cache: new Collection(), highest: { position }, add: async (r) => did.push(`${id} + ${r.name}`), remove: async (r) => did.push(`${id} - ${r.name}`) },
    }];
    const members = new Collection([member(HELPER, 20, P.ManageGuild), member(MOD, 20, P.ManageGuild, P.ManageRoles), member(ADMIN, 30, P.Administrator), member(MEMBER, 1)]);
    const me = { id: '9', roles: { highest: { position: 50, comparePositionTo: (r) => 50 - r.position } }, permissions: perms(P.Administrator) };
    guild.members = { cache: members, me, fetchMe: async () => me, fetch: async (id) => { if (!members.has(id)) throw new Error('Unknown Member'); return members.get(id); } };
    const channel = { id: CHANNEL, name: 'general', type: ChannelType.GuildText, isTextBased: () => true, isThread: () => false, permissionOverwrites: { cache: new Collection() }, permissionsFor: () => perms(P.Administrator), send: async () => ({ id: '1' }) };
    guild.channels = { cache: new Collection([[CHANNEL, channel]]), fetch: async () => channel };
    return { guild, did };
}

/** Run a command as `by` with these options; returns what they read. */
async function as(by, handler, options, more = {}) {
    const { guild } = server();
    const value = (name) => options[name] ?? null;
    const said = [];
    const say = async (m) => { said.push([m?.content ?? m, ...(m?.embeds ?? []).map((e) => JSON.stringify(e))].join(' ')); };
    const ix = {
        guild, guildId: G, channelId: CHANNEL, user: { id: by, tag: 'x', username: 'x' }, member: guild.members.cache.get(by), memberPermissions: guild.members.cache.get(by).permissions,
        options: {
            getRole: (n) => guild.roles.cache.get(value(n)) ?? null, getChannel: (n) => (value(n) ? guild.channels.cache.get(value(n)) : null), getString: value, getBoolean: value,
            getInteger: value, getNumber: value, getUser: value, getSubcommand: () => options.sub ?? null, getSubcommandGroup: () => options.group ?? null,
        },
        client: { reactionRoleManager: { getPanelWithRoles: async () => ({ id: 1, guild_id: G, roles: [{ role_id: '1' }] }), addRoleToPanel: async () => { writes.push('panel'); return { success: true }; } } },
        deferReply: async () => {}, reply: say, editReply: say, ...more,
    };
    await handler(ix);
    return said.join(' ');
}

const COMMANDS = {
    'a reaction role panel': (by, role) => as(by, handleAddRole, { role, 'message-id': '1', emoji: 'x' }),
    'the role for new members': (by, role) => as(by, handleSetAutorole, { role }),
    'the live role': (by, role) => as(by, setLiveRole, { 'live-role': role }),
    'the role that replaces a channel list': (by, role) => as(by, handleWatch, { role, channel: CHANNEL }),
    'guests with temporary access': (by, role) => as(by, (ix) => systems.tempAccessSetup(ix), { temp_role: PLAIN, access_role: role }),
    'members with a flagged name': (by, role) => as(by, (ix) => namefilter.execute(ix), { sub: 'settings', flag_role: role }),
    'members with a flagged avatar': (by, role) => as(by, (ix) => avatarfilter.execute(ix), { sub: 'settings', flag_role: role }),
    'flagged accounts at the join gate': (by, role) => as(by, joingate.execute, { sub: 'spammer', 'flag-role': role }),
};

test('Manage Server alone cannot choose a role the bot gives, and nobody one with powers they do not have', async () => {
    for (const [what, set] of Object.entries(COMMANDS)) {
        assert.match(await set(HELPER, PLAIN), /You need the Manage Roles permission/, what);
        assert.match(await set(MOD, BANS), /permissions you do not have yourself \(Ban Members\)/, what);
        assert.match(await set(MOD, BOSS), /Administrator/, what);
        assert.deepEqual(writes.filter((q) => !/^DELETE/.test(q)), [], what);
        await set(MOD, PLAIN);
        assert.ok(writes.length, `${what}: an ordinary role is saved`);
        writes = [];
    }
    assert.match(await as(MOD, handleConvert, { role: BANS, channel: CHANNEL }), /Ban Members/);
});

test('a role everybody gets never has Administrator, whoever chooses it; where members help themselves, its powers are named', async () => {
    assert.match(await as(ADMIN, handleSetAutorole, { role: BOSS }), /does not give out a role like that/);
    assert.match(await as(ADMIN, (ix) => admin.execute(ix), { group: 'verification', sub: 'setup', role: BOSS, channel: CHANNEL }), /does not give out a role like that/);
    const { guild } = server();
    const input = (verifiedRoleId) => ({ mode: 'button', strategy: 'none', channelId: CHANNEL, verifiedRoleId });
    await assert.rejects(wizardApply(guild, input(BOSS), { id: ADMIN, username: 'x' }), /does not give out a role like that/);
    await assert.rejects(wizardApply(guild, input(PLAIN), { id: HELPER, username: 'x' }), /Manage Roles/);
    assert.deepEqual(writes, []);
    assert.match(await COMMANDS['a reaction role panel'](ADMIN, BANS), /"Bans" comes with Ban Members\. Everybody who gets the role can do that/);
    assert.doesNotMatch(await COMMANDS['a reaction role panel'](ADMIN, PLAIN), /comes with/);
});

test('a role command: chosen, or changed, only by somebody who could give the role', async () => {
    const { guild } = server();
    const save = (by, role, current = null) => cc.save(G, { command_name: 'zzhelper', action_type: 'add_role', action_content: role, required_roles: [] }, { guild, by, current });
    assert.match((await save(HELPER, PLAIN)).error, /Manage Roles/);
    assert.match((await save(MOD, BANS)).error, /Ban Members/);
    // Somebody else limited it to a staff role: taking the limit off opens it to everybody.
    const limited = { id: 1, command_name: 'zzhelper', action_type: 'add_role', action_content: BANS, required_roles: JSON.stringify([BOSS]) };
    assert.match((await save(MOD, BANS, limited)).error, /Ban Members/);
    assert.deepEqual(writes, []);
    assert.deepEqual((await save(MOD, PLAIN)).warnings, []);
    assert.match((await save(ADMIN, BANS)).warnings[0], /comes with Ban Members/);
});

test('a role command acts on somebody else only where the server says who may, or for somebody who could do it in Discord', async () => {
    const typed = async (by, mentioned, row, wears = []) => {
        const { guild, did } = server();
        for (const id of wears) guild.members.cache.get(by).roles.cache.set(id, guild.roles.cache.get(id));
        invalidateCommandCache(G, 'zzhelper');
        answers = [[/FROM custom_commands/, [{ id: 1, command_name: 'zzhelper', allowed_channels: null, required_roles: null, action_content: PLAIN, ...row }]]];
        const said = [];
        await handleCustomPrefixCommand({
            guild, channelId: CHANNEL, author: { id: by }, member: guild.members.cache.get(by), reply: async (m) => said.push(m.content),
            mentions: { users: new Collection(), members: new Collection(mentioned ? [[mentioned, guild.members.cache.get(mentioned)]] : []) },
        }, 'zzhelper');
        return { did, said: said.join(' ') };
    };
    for (const action_type of ['add_role', 'remove_role']) {
        const sign = action_type === 'add_role' ? '+' : '-';
        assert.deepEqual((await typed(MEMBER, null, { action_type })).did, [`${MEMBER} ${sign} Regular`], 'for oneself');
        const other = await typed(MEMBER, MOD, { action_type });
        assert.deepEqual(other.did, []);
        assert.match(other.said, /Manage Roles/);
        assert.deepEqual((await typed(MOD, MEMBER, { action_type })).did, [`${MEMBER} ${sign} Regular`]);
    }
    const limited = { action_type: 'add_role', required_roles: JSON.stringify([BOSS]) };
    assert.match((await typed(MEMBER, MOD, limited)).said, /required role/);
    assert.deepEqual((await typed(MEMBER, MOD, limited, [BOSS])).did, [`${MOD} + Regular`], 'the server has said who may');
});
