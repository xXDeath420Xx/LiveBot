import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';
import configCache from '../utils/configCache.js';
import { fakePost } from './fixtures/fake-post.js';

/*
 * /warn, /timeout, /kick and /history (audit of 29 December 2026, MOD-18): somebody who may time out or kick, but does not have
 * Manage Server, never saw a moderation command, because all of them were under /admin. Everything is a stand-in: no database, no
 * Discord. The rank checks of the shared handler are in tests/mod-command-rights.test.js.
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
const G = '100000000000000981';
let rule = null;          // the server's own rule for a command (Commands page)
const cases = [];
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
pool.execute = pool.query = async (sql, params) => {
    const q = String(sql);
    if (/FROM guild_command_restrictions/.test(q)) return [rule && params[1] === rule.command_name ? [rule] : [], []];
    if (/FROM infractions/.test(q)) return [cases, []];
    return [/^\s*(INSERT|UPDATE|DELETE)/i.test(q) ? { affectedRows: 1, insertId: 1 } : [], []];
};
pool.getConnection = async () => ({
    beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {},
    execute: async (sql, params) => { if (/INSERT INTO infractions/.test(sql)) cases.push({ id: cases.length + 1, case_number: 7, moderator_id: params[2], type: params[3], reason: params[4], created_at: new Date() }); return [{ affectedRows: 1, insertId: 1 }, []]; },
    query: async () => [[{ last: 7 }], []],
});
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });
beforeEach(() => { rule = null; cases.length = 0; configCache.invalidateType('cmd_restrict'); });

const admin = await import('../commands/admin/admin-mod-handler.js');
const { default: warn } = await import('../commands/admin/warn.js');
const { default: timeout } = await import('../commands/admin/timeout.js');
const { default: kick } = await import('../commands/admin/kick.js');
const { default: history } = await import('../commands/admin/history.js');
const { default: ban } = await import('../commands/admin/ban.js');
const { default: modreason } = await import('../commands/admin/modreason.js');
const { default: adminCommand } = await import('../commands/admin/admin.js');
const { default: reportDm } = await import('../commands/admin/report-dm.js');
const { default: showcase } = await import('../commands/admin/showcase.js');
const { default: globalban } = await import('../commands/admin/globalban.js');
const { default: support } = await import('../commands/admin/support.js');
const { default: aiReply } = await import('../commands/admin/ai-reply.js');
const { default: archiveDefault } = await import('../commands/admin/channel-archive-default.js');
const { needsManageServer, ownPermissionName } = await import('../core/command-restrictions.js');
const { handlePrefixCommand } = await import('../core/prefix-command-manager.js');
const { default: slash } = await import('../events/interactionCreate.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');

const FOUR = [[warn, 'Timeout Members', P.ModerateMembers], [timeout, 'Timeout Members', P.ModerateMembers], [kick, 'Kick Members', P.KickMembers], [history, 'Timeout Members', P.ModerateMembers]];

test('each one asks for the matching Discord permission and runs the handler of /admin mod', () => {
    assert.deepEqual(FOUR.map(([c, name]) => [c.data.name, ownPermissionName(c) === name]), [['warn', true], ['timeout', true], ['kick', true], ['history', true]]);
    assert.deepEqual([warn.execute, timeout.execute, kick.execute, history.execute], [admin.handleWarn, admin.handleMute, admin.handleKick, admin.handleHistory], 'one handler, no copy');
    for (const [c] of FOUR) assert.equal(c.data.toJSON().dm_permission ?? false, false, `${c.data.name}: only in servers`);
});

test('without a rule of the server only the other admin commands need Manage Server', () => {
    for (const c of [warn, timeout, kick, history, ban, modreason]) assert.equal(needsManageServer(c), false, c.data.name);
    assert.equal(needsManageServer(adminCommand), true);
    assert.equal(needsManageServer({ category: 'streams' }), true);
    assert.equal(ownPermissionName(ban), 'Kick Members');
    assert.equal(ownPermissionName(adminCommand), null);
});

/** Somebody with these permissions uses a slash command; what they were told, and whether it ran. */
async function use(command, mine, commandName = command.data.name) {
    const out = { ran: false, told: null };
    const permissions = new PermissionsBitField(mine);
    const member = { id: '100000000000000020', permissions, roles: { cache: new Collection() } };
    const never = () => false;
    const guild = { id: G, name: 'Test', ownerId: '1', channels: { cache: new Collection() }, roles: { cache: new Collection() }, members: { cache: new Collection() } };
    const client = { isDefaultBot: false, managersReady: true, isReady: () => true, user: { id: '2' }, cooldowns: new Collection(), guilds: { cache: new Collection([[G, guild]]) },
        commands: new Collection([[commandName, { ...command, execute: async () => { out.ran = true; } }]]) };
    await slash.execute({
        id: '1', type: 2, commandName, client, guild, guildId: G, channel: { id: '3' }, channelId: '3', member, memberPermissions: permissions, locale: 'en-US', guildLocale: 'en-US',
        user: { id: member.id, tag: 'mod', username: 'mod', displayAvatarURL: () => 'https://cdn.example/a.png' }, createdTimestamp: Date.now(), inGuild: () => true,
        isChatInputCommand: () => true, isRepliable: () => true, isAutocomplete: never, isButton: never, isAnySelectMenu: never, isStringSelectMenu: never, isModalSubmit: never,
        isUserContextMenuCommand: never, isMessageContextMenuCommand: never, isContextMenuCommand: never, isUserSelectMenu: never, isRoleSelectMenu: never, isChannelSelectMenu: never, isMentionableSelectMenu: never,
        options: { data: [], getSubcommandGroup: () => null, getSubcommand: () => null, getString: () => null, getUser: () => null },
        reply: async (m) => { out.told = m.content; }, deferReply: async () => {}, editReply: async (m) => { out.told = m.content ?? m; }, followUp: async (m) => { out.told = m.content; },
    });
    return out;
}

test('a moderator without Manage Server may use them, and still not /admin', async () => {
    for (const [c, name, flag] of [...FOUR, [ban, 'Kick Members', P.KickMembers]]) assert.deepEqual(await use(c, [flag]), { ran: true, told: null }, `/${c.data.name} with ${name}`);
    const no = await use(adminCommand, [P.ModerateMembers, P.KickMembers]);
    assert.equal(no.ran, false);
    assert.match(no.told, /restricted to server moderators/);
});

test('/support, its draft replies and /channel-archive-default are for the people they are made for, unless the server says otherwise', async () => {
    // What each part of them asks for is in tests/support-command-rights.test.js.
    for (const [c, name, flag] of [[support, 'Manage Messages', P.ManageMessages], [aiReply, 'Manage Messages', P.ManageMessages], [archiveDefault, 'Manage Channels', P.ManageChannels]]) {
        assert.equal(ownPermissionName(c), name, `/${c.data.name}: the Commands page says so`);
        assert.deepEqual(await use(c, [flag]), { ran: true, told: null }, `/${c.data.name}`);
        rule = { command_name: c.data.name, allowed: 1, admin_only: 1 };
        configCache.invalidateType('cmd_restrict');
        assert.equal((await use(c, [flag])).ran, false, `/${c.data.name}: a server that chose Manage Server keeps it`);
        assert.equal((await use(c, [flag, P.ManageGuild])).ran, true);
        rule = null; configCache.invalidateType('cmd_restrict');
    }
});

test('what is made for ordinary members is not refused to them', async () => {
    for (const c of [reportDm, showcase, globalban]) {
        assert.deepEqual(await use(c, []), { ran: true, told: null }, c.data.name);
        assert.equal(ownPermissionName(c), null, 'the Commands page says Everyone');
    }
    // An appeal is for everybody; the other parts of /globalban ask for their permission themselves.
    for (const part of ['report', 'lookup', 'vote', 'appeals', 'stats', 'check', 'mode']) {
        const said = [];
        const say = async (m) => { said.push(m.content ?? m); };
        await globalban.execute({ client: { globalBanManager: {} }, user: { id: '100000000000000020' }, guild: { id: G }, member: { permissions: new PermissionsBitField([]) },
            options: { getSubcommand: () => part, getString: () => null, getUser: () => ({ id: '100000000000000030' }) }, deferReply: async () => {}, reply: say, editReply: say });
        assert.match(said[0], /^You need the (Timeout Members|Manage Server) permission/, part);
    }
});

test('the rule a server sets on its Commands page counts', async () => {
    rule = { command_name: 'warn', allowed: 1, admin_only: 1 };
    assert.equal((await use(warn, [P.ModerateMembers])).ran, false, 'Manage Server chosen there');
    assert.equal((await use(warn, [P.ModerateMembers, P.ManageGuild])).ran, true);
});

/** The same typed as a message; what the bot answered in the channel. */
async function type(content, permissions, { mentioned = '100000000000000030' } = {}) {
    const m = fakePost(G, { content, permissions, userId: '100000000000000020', name: 'mod' });
    m.client.managersReady = true;
    m.channel.sendTyping = async () => {};
    const them = { ...m.member, id: mentioned, user: { ...m.author, id: mentioned, tag: 'them', username: 'them' }, permissions: { has: () => false }, roles: { cache: new Collection(), highest: { position: 0 } },
        communicationDisabledUntilTimestamp: Date.now() + 60_000, timeout: async (ms) => { them.timedOut = ms; } };
    m.guild.members.fetch = async (id) => (String(id?.user ?? id) === m.author.id ? m.member : them);
    m.guild.client.users = { fetch: async () => them.user, cache: new Collection([[mentioned, them.user]]) };
    m.mentions.users.set(mentioned, them.user);
    const handled = await handlePrefixCommand(m);
    return { handled, them, said: m.channel.sent.map((p) => p.content ?? p.embeds?.[0]?.data?.description ?? p.embeds?.[0]?.description ?? '').join(' | ') };
}

test('typed as well: the same right is enough, and nobody else gets in', async () => {
    const warned = await type('!warn <@100000000000000030> spamming the chat', [P.ModerateMembers]);
    assert.match(warned.said, /Successfully warned them for: spamming the chat/);
    assert.deepEqual(cases.map((c) => [c.type, c.reason]), [['Warn', 'spamming the chat']]);
    assert.match((await type('!history <@100000000000000030>', [P.ModerateMembers])).said, /spamming the chat/);
    assert.equal((await type('!kick <@100000000000000030> bye', [P.KickMembers])).said, 'Successfully kicked them.');
    for (const text of ['!warn <@100000000000000030> x', '!history <@100000000000000030>', '!kick <@100000000000000030> x']) assert.equal((await type(text, [])).said, 'This command is restricted to moderators.', text);
    assert.equal((await type('!kick <@100000000000000030> x', [P.ModerateMembers])).said, 'This command is restricted to moderators.', 'to time out is not to kick');
    assert.equal((await type('!purge 5', [P.ModerateMembers])).said, 'This command is restricted to moderators.', 'the others are as they were');
    rule = { command_name: 'warn', allowed: 0, admin_only: 1, denial_message: 'Ask the head moderator.' };
    configCache.invalidateType('cmd_restrict');
    assert.equal((await type('!warn <@100000000000000030> x', [P.ModerateMembers])).said, 'Ask the head moderator.', 'switched off for the slash command is off for the typed one');
});

test('off ends a timeout; typed, a reason may begin with that word', async () => {
    const ended = await type('!timeout <@100000000000000030> off', [P.ModerateMembers]);
    assert.deepEqual([ended.them.timedOut, ended.said], [null, 'Successfully unmuted them.']);
    const timed = await type('!timeout <@100000000000000030> 10m off topic again', [P.ModerateMembers]);
    assert.equal(timed.them.timedOut, 600_000);
    assert.equal(cases.at(-1).reason, 'off topic again');
    assert.match((await type('!timeout <@100000000000000030> off topic', [P.ModerateMembers])).said, /Invalid duration format/, 'not the end of a timeout');
});

test('the Commands page names the permission instead of "Everyone", and starts where the bot does', () => {
    const viewsDir = path.join(import.meta.dirname, '../dashboard/views');
    const row = (c) => ({ name: c.data.name, slash: c.data.name, type: 'slash', form: { slash: `/${c.data.name}` }, description: 'x', category: c.category, modOnly: needsManageServer(c), needs: ownPermissionName(c), subcommands: [] });
    const html = createViewEngine({ viewsDir, cache: false }).renderFile(path.join(viewsDir, 'partials/manage/commands.ejs'), { guild: { id: G }, guildId: G, commands: [row(kick), row(adminCommand)], commandRestrictions: {}, roles: [], channels: [], voiceChannels: [] });
    const select = (name) => html.slice(html.indexOf(`data-command="${name}"`)).split('</select>')[0].replace(/\s+/g, ' ');
    assert.match(select('kick'), /data-default="everyone"> <option value="everyone" selected>Kick Members<\/option> <option value="mod_only" >Manage Server<\/option>/);
    assert.match(select('admin'), /data-default="mod_only"> <option value="everyone" >Everyone<\/option> <option value="mod_only" selected>Mod only<\/option>/);
});
