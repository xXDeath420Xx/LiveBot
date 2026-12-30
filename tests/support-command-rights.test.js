import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';

/*
 * /support, /support ai-reply and /channel-archive-default are shown to the people they are made for (Manage Messages, Manage
 * Channels) and no longer only to Manage Server. So every part of them has to ask for what it needs itself, and say what is missing.
 * That the general rule lets them through is in tests/moderator-commands.test.js. Stand-ins only: no database, no Discord, no AI.
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
const G = '100000000000000981', TICKET = '400000000000000001', LOBBY = '400000000000000002', SUPPORT = '300000000000000001', GONE = '300000000000000009';
let config = { guild_id: G, support_role_id: SUPPORT };
const wrote = [];
const real = { execute: pool.execute, query: pool.query };
pool.execute = pool.query = async (sql, params) => {
    const q = String(sql);
    if (/FROM tickets WHERE/.test(q)) return [params.includes(TICKET) ? [{ id: 5, guild_id: G, channel_id: TICKET, user_id: '100000000000000030', status: 'open', claimed_by_id: null }] : []];
    if (/FROM ticket_config/.test(q)) return [config ? [config] : []];
    if (/FROM ticket_forms/.test(q)) return [[{ form_name: 'Refunds' }]];
    if (/^\s*(INSERT|UPDATE|DELETE)/i.test(q)) wrote.push(q);
    return [/^\s*(INSERT|UPDATE|DELETE)/i.test(q) ? { affectedRows: 1, insertId: 1 } : []];
};
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });
beforeEach(() => { config = { guild_id: G, support_role_id: SUPPORT }; wrote.length = 0; });

const { default: support } = await import('../commands/admin/support.js');
const { default: aiReply } = await import('../commands/admin/ai-reply.js');
const { default: archive } = await import('../commands/admin/channel-archive-default.js');

const guild = { id: G, name: 'Test', ownerId: '1', roles: { cache: new Collection([[SUPPORT, { id: SUPPORT }]]) }, channels: { cache: new Collection() }, members: { me: null } };
/** Somebody with these permissions and roles, and everything they were told. */
function person(mine, { roles = [], channelId = LOBBY, options = {}, channel = {} } = {}) {
    const told = [];
    const permissions = new PermissionsBitField(mine);
    const say = async (m) => { told.push(m.content ?? m.embeds?.[0]?.data?.title ?? m); };
    const member = { id: '100000000000000020', permissions, roles: { cache: new Collection(roles.map((r) => [r, {}])), highest: { position: 1 } } };
    return {
        told, guild, guildId: G, channelId, channel: { id: channelId, send: async () => {}, messages: { fetch: async () => { throw new Error('read'); } }, ...channel },
        user: { id: member.id, tag: 'mod' }, member, memberPermissions: permissions, inGuild: () => true, reply: say, editReply: say, deferReply: async () => {}, respond: async (x) => { told.push(x); },
        options: { getSubcommandGroup: () => options.group, getSubcommand: () => options.sub, getFocused: () => ({ name: 'form-name', value: '' }), getString: () => null, getInteger: () => 1440,
            getRole: () => ({ id: SUPPORT }), getMember: () => options.member ?? null, getChannel: () => ({ id: options.target }) },
    };
}
const supportAs = async (mine, group, sub, more = {}) => { const i = person(mine, { ...more, options: { group, sub, ...more.options } }); await support.execute(i); return i.told; };

test('with Manage Messages alone nobody sees, posts or deletes ticket panels, and forms and the setup stay with Manage Server', async () => {
    for (const [group, sub] of [...['list', 'create', 'edit', 'deploy', 'delete'].map((s) => ['panel', s]), ['forms', 'list'], ['forms', 'delete'], ['ticket', 'setup'], ['ticket', 'panel']]) {
        const told = await supportAs([P.ManageMessages], group, sub);
        assert.equal(told.length, 1, `${group} ${sub}`);
        assert.match(told[0], /Manage Server/, `${group} ${sub}`);
    }
    assert.deepEqual(wrote, []);
    assert.deepEqual(await supportAs([P.ManageGuild], 'panel', 'list'), ['Ticket Panels']);
    const names = async (mine) => { const i = person(mine, { options: { group: 'forms', sub: 'delete' } }); await support.autocomplete(i); return i.told[0]; };
    assert.deepEqual([await names([P.ManageMessages]), await names([P.ManageGuild])], [[], [{ name: 'Refunds', value: 'Refunds' }]], 'the names of the forms neither');
});

test('a ticket is worked on by its support team and by administrators; anybody else is told which role it takes', async () => {
    const at = { channelId: TICKET };
    assert.deepEqual(await supportAs([P.ManageMessages], 'ticket', 'unclaim', at), [`You are not on this ticket's support team: that takes the role <@&${SUPPORT}>.`]);
    assert.deepEqual(await supportAs([P.ManageMessages], 'ticket', 'unclaim', { ...at, roles: [SUPPORT] }), ['This ticket is not currently claimed.']);
    assert.deepEqual(await supportAs([P.Administrator], 'ticket', 'unclaim', at), ['This ticket is not currently claimed.'], 'as on the buttons of the ticket');
    const outsider = { id: '100000000000000040', permissions: new PermissionsBitField([P.Administrator]), roles: { cache: new Collection() } };
    assert.deepEqual(await supportAs([P.ManageMessages], 'ticket', 'transfer', { ...at, roles: [SUPPORT], options: { member: outsider } }), [`They are not on this ticket's support team: that takes the role <@&${SUPPORT}>.`]);
    config = { guild_id: G, support_role_id: GONE };
    assert.match((await supportAs([P.ManageMessages], 'ticket', 'claim', at))[0], /^This ticket has no support role\. .+ \/support ticket setup\.$/, 'a deleted role is not named');
    assert.deepEqual(wrote, []);
});

test('a draft reply takes the right to read the channel, and in a ticket its support role', async () => {
    const draft = async (mine, more) => { const i = person(mine, more); await aiReply.execute(i); return i.told[0]; };
    const passed = 'Failed: read';   // the stand-in channel stops there, before any AI is asked
    assert.match(await draft([P.ManageMessages]), /^You need the Read Message History permission/);
    assert.equal(await draft([P.ManageMessages, P.ReadMessageHistory]), passed, 'not a ticket');
    assert.equal(await draft([P.ManageMessages, P.ReadMessageHistory], { channelId: TICKET }), `You are not on this ticket's support team: that takes the role <@&${SUPPORT}>.`);
    assert.equal(await draft([P.ManageMessages, P.ReadMessageHistory], { channelId: TICKET, roles: [SUPPORT] }), passed);
    assert.equal(await draft([P.ManageGuild, P.ReadMessageHistory], { channelId: TICKET }), passed, 'nobody with Manage Server loses it');
});

test('the archive time of a channel takes Manage Channels in that channel', async () => {
    const set = [];
    const run = async (mine, there) => {
        const channel = { id: LOBBY, toString: () => '#lobby', permissionsFor: () => new PermissionsBitField(there), edit: async (x) => { set.push(x); } };
        guild.channels.fetch = async (id) => (id === LOBBY ? channel : null);
        const i = person(mine, { options: { target: LOBBY } });
        await archive.execute(i);
        return i.told[0];
    };
    const needed = 'You need the Manage Channels permission in #lobby to change this.';
    assert.equal(await run([P.ManageThreads], [P.ViewChannel, P.ManageThreads]), needed);
    assert.equal(await run([P.ManageChannels], [P.ViewChannel]), needed, 'the channel takes it away');
    assert.equal(await run([P.ManageChannels], [P.ManageChannels]), needed, 'a channel they cannot see');
    assert.deepEqual(set, []);
    assert.match(await run([], [P.ViewChannel, P.ManageChannels]), /1 day/);
    assert.deepEqual(set, [{ defaultAutoArchiveDuration: 1440 }]);
    const elsewhere = person([P.Administrator], { options: { target: '400000000000000009' } });
    await archive.execute(elsewhere);
    assert.match(elsewhere.told[0], /^I cannot see that channel/);
});
