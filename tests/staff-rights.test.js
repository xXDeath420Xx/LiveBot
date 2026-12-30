import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';

/*
 * core/staff-rights.js: what a person may do through the bot is what Discord lets them do, except that the owner and administrators
 * are limited only by the bot (so nobody who runs a server is locked out). No database, no Discord.
 */
process.env.SUPER_ADMIN_IDS = '100000000000000099';
const { actorIn, refuseAction, refuseRole, refusePostBy, refusePostChange, canReadChannel, mayWriteIn } = await import('../core/staff-rights.js');

const G = '100000000000000001';
const OWNER = '100000000000000010';
const perms = (...flags) => new PermissionsBitField(flags);
const role = (id, position, bits = [], over = {}) => ({ id, name: `role ${position}`, position, managed: false, permissions: perms(...bits), ...over });
const member = (id, position, ...flags) => ({ id, permissions: perms(...flags), roles: { highest: role('r', position) }, user: { username: `user${id.slice(-2)}` } });

function guildWith(...members) {
    const byId = new Map(members.map((m) => [m.id, m]));
    return {
        id: G, ownerId: OWNER,
        members: { me: { permissions: perms(P.ManageRoles), roles: { highest: role('bot', 50) } }, fetch: async (id) => { if (!byId.has(id)) throw new Error('Unknown Member'); return byId.get(id); } },
    };
}

const helper = member('100000000000000020', 10, P.ManageGuild);                                        // Manage Server only
const mod = member('100000000000000021', 20, P.ManageGuild, P.BanMembers, P.KickMembers, P.ManageRoles);
const admin = member('100000000000000022', 5, P.Administrator);                                        // Administrator with a low role
const owner = member(OWNER, 1);
const low = member('100000000000000030', 3);
const peer = member('100000000000000031', 20);
const high = member('100000000000000032', 40);
const guild = guildWith(helper, mod, admin, owner, low, peer, high);

test('Manage Server alone is not the right to ban, kick, time out, quarantine, purge or lock', async () => {
    const actor = await actorIn(guild, helper.id);
    for (const [action, name] of [['ban', 'Ban Members'], ['unban', 'Ban Members'], ['kick', 'Kick Members'], ['mute', 'Timeout Members'],
        ['quarantine', 'Manage Roles'], ['purge', 'Manage Messages'], ['channel', 'Manage Channels'], ['role', 'Manage Roles']]) {
        assert.equal(refuseAction(actor, action, low), `You need the ${name} permission in this server to do that.`, action);
    }
    assert.equal(refuseAction(actor, 'warn', low), null, 'Discord has no permission for a warning');
    assert.match(refuseAction(actor, 'warn', mod), /same rank as you or a higher one/);
});

test('with the permission: below yes, the same rank, above and the owner no', async () => {
    const actor = await actorIn(guild, mod.id);
    assert.equal(refuseAction(actor, 'ban', low), null);
    assert.equal(refuseAction(actor, 'ban'), null, 'somebody who is not in the server has no rank');
    assert.equal(refuseAction(actor, 'ban', peer), 'user31 has the same rank as you or a higher one, so you cannot ban them.');
    assert.ok(refuseAction(actor, 'kick', high));
    assert.ok(refuseAction(actor, 'kick', owner), 'the owner may have a low role and is still the owner');
});

test('the owner, administrators and the CertiFried team are never refused, whatever their role', async () => {
    for (const id of [OWNER, admin.id, '100000000000000099']) {
        const actor = await actorIn(guild, id);
        assert.ok(actor.free, id);
        for (const action of ['ban', 'kick', 'mute', 'warn', 'quarantine', 'purge', 'channel']) assert.equal(refuseAction(actor, action, high), null, `${id} ${action}`);
        assert.equal(refuseRole(actor, role('a', 45, [P.Administrator])), null, 'any role below the bot');
        assert.match(refuseRole(actor, role('b', 50)), /bot's highest role/);
    }
});

test('a right somebody has in one channel only counts there, not for members and roles', async () => {
    // the owner of a room: Discord gives them these in their own channel, and a command typed there counts them
    const room = member('100000000000000040', 10, P.ManageGuild);
    const actor = await actorIn(guildWith(room, low), room.id, { member: room, permissions: perms(P.ManageGuild, P.ManageChannels, P.ManageMessages, P.ManageRoles) });
    for (const action of ['purge', 'channel']) assert.equal(refuseAction(actor, action), null, action);
    for (const action of ['role', 'quarantine']) assert.match(refuseAction(actor, action, low), /Manage Roles permission in this server/, action);
    assert.match(refuseRole(actor, role('a', 5)), /Manage Roles permission in this server/);
    const giver = member('100000000000000041', 10, P.ManageRoles);
    const there = await actorIn(guildWith(giver), giver.id, { member: giver, permissions: perms(P.ManageRoles, P.ManageMessages) });
    assert.match(refuseRole(there, role('a', 5, [P.ManageMessages])), /permissions you do not have yourself \(Manage Messages\)/);
});

test('somebody who left the server can do nothing', async () => {
    const actor = await actorIn(guild, '100000000000000077');
    assert.equal(actor, null);
    assert.match(refuseAction(actor, 'kick', low), /^You are not in this server/);
    assert.match(refuseRole(actor, role('a', 1)), /^You are not in this server/);
});

test('Discord not answering refuses everybody but the owner, who is known without it', async () => {
    const silent = { ...guild, members: { ...guild.members, fetch: async () => { throw new Error('timeout'); } } };
    const actor = await actorIn(silent, OWNER);
    assert.ok(actor.free);
    for (const action of ['ban', 'kick', 'mute', 'warn', 'quarantine', 'purge', 'channel']) assert.equal(refuseAction(actor, action, high), null, action);
    assert.equal(refuseRole(actor, role('a', 45, [P.Administrator])), null);
    assert.equal(await canReadChannel(actor, '1'), true);
    assert.equal(await actorIn(silent, admin.id), null);
});

test('roles: below your own, not managed, and never with more power than you have', async () => {
    const actor = await actorIn(guild, mod.id);
    assert.equal(refuseRole(actor, role('a', 5)), null);
    assert.equal(refuseRole(actor, role('a', 5, [P.BanMembers])), null, 'you have it yourself');
    assert.match(refuseRole(actor, role('a', 20)), /cannot be given\. At or above your own highest role/);
    assert.match(refuseRole(actor, role('a', 5, [], { managed: true })), /Managed by an integration/);
    assert.match(refuseRole(actor, role('a', 5, [P.Administrator])), /Administrator/);
    assert.match(refuseRole(actor, role('a', 5, [P.ManageMessages, P.BanMembers])), /\(Manage Messages\)/);
    assert.equal(refuseRole(actor, role('a', 5, [P.UseExternalEmojis])), null, 'harmless permissions do not count');
    assert.equal(refuseRole(actor, role('a', 5, [P.Administrator]), { give: false }), null, 'taking power away is fine');
    assert.match(refuseRole(actor, undefined), /no longer exists/);
});

test('a command passes the channel permissions it was used with', async () => {
    const actor = await actorIn(guild, helper.id, { member: helper, permissions: perms(P.ManageMessages) });
    assert.equal(refuseAction(actor, 'purge'), null);
    assert.ok(refuseAction(actor, 'channel'));
});

test('reading a channel: what Discord shows them, and everything for the owner and administrators', async () => {
    const see = (...flags) => ({ has: (f) => flags.includes(f) });
    const guild = guildWith(helper, admin, owner);
    guild.channels = {
        cache: new Map([
            ['1', { type: 0, permissionsFor: () => see(P.ViewChannel) }],
            ['2', { type: 0, permissionsFor: () => see() }],
            ['3', { type: 12, permissionsFor: () => see(P.ViewChannel), members: { fetch: async (id) => { if (id !== helper.id) throw new Error('Unknown Member'); return {}; } } }],
            ['4', { type: 12, permissionsFor: () => see(P.ViewChannel), members: { fetch: async () => { throw new Error('Unknown Member'); } } }],
            ['5', { type: 12, permissionsFor: () => see(P.ViewChannel, P.ManageThreads) }],
        ]),
        fetch: async (id) => { if (id !== '6') throw new Error('Unknown Channel'); return { type: 11, permissionsFor: () => see(P.ViewChannel) }; },
    };
    const staff = await actorIn(guild, helper.id);
    const answers = {};
    for (const id of ['1', '2', '3', '4', '5', '6', '7']) answers[id] = await canReadChannel(staff, id);
    assert.deepEqual(answers, { 1: true, 2: false, 3: true, 4: false, 5: true, 6: true, 7: false },
        'open, private, private thread with them in it, without them, with Manage Threads, an archived thread, a channel that is gone');
    for (const id of [OWNER, admin.id, '100000000000000099']) for (const c of ['2', '4', '7']) assert.equal(await canReadChannel(await actorIn(guild, id), c), true);
    assert.equal(await canReadChannel(null, '1'), false);
});

test('the chat of a voice or stage channel: only for somebody who may enter it, also when they see the channel', async () => {
    const may = (...flags) => ({ has: (f) => [].concat(f).every((x) => flags.includes(x)) });
    const guild = guildWith(helper, admin, owner);
    const channel = (type, ...flags) => ({ type, isThread: () => false, permissionsFor: () => may(P.ViewChannel, P.SendMessages, ...flags) });
    guild.channels = { cache: new Map([['1', channel(2)], ['2', channel(2, P.Connect)], ['3', channel(13)], ['4', channel(13, P.Connect)], ['5', channel(0)]]), fetch: async () => null };
    const staff = await actorIn(guild, helper.id);
    const [read, write] = [{}, {}];
    for (const [id, c] of guild.channels.cache) { read[id] = await canReadChannel(staff, id); write[id] = await mayWriteIn(staff, c); }
    const only = { 1: false, 2: true, 3: false, 4: true, 5: true };
    assert.deepEqual(read, only, 'a voice channel without and with Connect, a stage without and with it, a text channel');
    assert.deepEqual(write, only);
    assert.equal(await canReadChannel(await actorIn(guild, admin.id), '1'), true, 'administrators enter every channel');
});

test('writing in a private thread: only for somebody who is in it or manages threads, for everything the bot posts for them', async () => {
    const { postingChannel } = await import('../dashboard/services/guild-route.js');
    const { refuseBoostForm } = await import('../core/boost-thanks.js');
    const { refuseAsking } = await import('../core/qotd-poster.js');
    const all = [P.ViewChannel, P.SendMessages, P.SendMessagesInThreads, P.EmbedLinks];
    const may = (...flags) => ({ has: (f) => [].concat(f).every((x) => flags.includes(x)) });
    const guild = guildWith(helper, admin, owner);
    const thread = (id, type, inIt, ...more) => [id, {
        id, type, name: 'thread', guild, isThread: () => true, isTextBased: () => true, permissionsFor: () => may(...all, ...more),
        members: { fetch: async (who) => { if (!inIt || who !== helper.id) throw new Error('Unknown Member'); return {}; } },
    }];
    const ids = { open: '400000000000000001', inside: '400000000000000002', outside: '400000000000000003', manager: '400000000000000004' };
    guild.channels = { cache: new Map([thread(ids.open, 11, false), thread(ids.inside, 12, true), thread(ids.outside, 12, false), thread(ids.manager, 12, false, P.ManageThreads)]), fetch: async () => null };
    const ways = {
        'on the pages': async (who, id) => !(await postingChannel(guild, who, id)).error,
        'saving a post': async (who, id) => !await refusePostChange(guild, who, { was: null, now: { on: true, channel: id } }),
        'boost thanks': async (who, id) => !await refuseBoostForm({ body: { boost_form: '1', boost_channel_id: id }, saved: null, guild, userId: who }),
        'question of the day': async (who, id) => !await refuseAsking(guild, who, { channel: guild.channels.cache.get(id) }),
    };
    for (const [way, asks] of Object.entries(ways)) {
        const answers = {};
        for (const [name, id] of Object.entries(ids)) answers[name] = await asks(helper.id, id);
        assert.deepEqual(answers, { open: true, inside: true, outside: false, manager: true }, way);
        assert.equal(await asks(admin.id, ids.outside), true, `${way}: administrators`);
        assert.equal(await asks('100000000000000077', ids.open), false, `${way}: somebody who left`);
    }
});
