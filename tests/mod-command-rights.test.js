import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';

/*
 * /admin mod … (commands/admin/admin-mod-handler.js): /admin opens with Manage Server, so each command asks for its own Discord
 * permission and refuses a member of the same rank or a higher one. A fake interaction; the database is stubbed.
 */
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
pool.getConnection = async () => ({
    beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {},
    execute: async () => [{ affectedRows: 1, insertId: 1 }, []], query: async () => [[{ last: 1 }], []],
});
const quarantine = { is_enabled: 1, quarantine_role_id: '100000000000000200' };
pool.execute = pool.query = async (sql) => (/FROM quarantine_config/.test(sql) ? [[quarantine], []] : /^\s*(INSERT|UPDATE|DELETE)/i.test(sql) ? [{ affectedRows: 1, insertId: 1 }, []] : [[], []]);
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const mod = await import('../commands/admin/admin-mod-handler.js');

const G = '100000000000000001';
const OWNER = '100000000000000010';
const ME = '100000000000000020';
const THEM = '100000000000000030';
const perms = (...flags) => new PermissionsBitField(flags);

function run(command, { mine = [], myRank = 20, theirRank = 3, them = THEM, me = ME, options = {}, theirRoles = [] } = {}) {
    const did = [];
    const person = (id, position, flags) => ({
        id, permissions: perms(...flags), user: { id, tag: `user${id.slice(-2)}`, bot: false, send: async () => {} },
        roles: { highest: { position }, cache: Object.assign(new Map(), { filter: () => new Map(theirRoles.map((r) => [r, { id: r }])) }), add: async () => did.push('role'), remove: async () => did.push('role') },
        bannable: true, kickable: true, moderatable: true, communicationDisabledUntilTimestamp: Date.now() + 60_000,
        kick: async () => did.push('kick'), timeout: async () => did.push('timeout'),
    });
    const asker = { ...person(me, myRank, mine), communicationDisabledUntilTimestamp: null };   // somebody in a timeout has no rights to use
    const target = person(them, theirRank, []);
    const replies = [];
    const channel = {
        id: '100000000000000400', type: ChannelType.GuildText, isTextBased: () => true, isDMBased: () => false,
        messages: { fetch: async () => { did.push('purge'); return Object.assign(new Map(), { filter: () => new Map() }); } },
        setRateLimitPerUser: async () => did.push('slowmode'),
    };
    const guild = {
        id: G, name: 'Test', ownerId: OWNER, client: {},
        roles: { cache: new Map([[quarantine.quarantine_role_id, { id: quarantine.quarantine_role_id }]]) },
        members: { me: { permissions: perms(), roles: { highest: { position: 90 } } }, fetch: async (id) => (id === me ? asker : target), ban: async () => did.push('ban'), unban: async () => did.push('unban') },
        bans: { fetch: async () => { throw Object.assign(new Error('Unknown Ban'), { code: 10026 }); } },
        channels: { fetch: async () => null, cache: new Map() },
    };
    const opts = { user: target.user, reason: 'because', duration: '1h', 'user-id': them, amount: 5, filter: 'all', enable: true, ...options };
    const interaction = {
        guild, guildId: G, user: asker.user, member: asker, memberPermissions: perms(...mine), channel, channelId: channel.id,
        client: { users: { fetch: async () => target.user } },
        options: { getUser: (n) => opts[n] ?? null, getString: (n) => opts[n] ?? null, getInteger: (n) => opts[n] ?? null, getBoolean: (n) => opts[n] ?? null },
        deferReply: async () => {}, editReply: async (r) => { replies.push(typeof r === 'string' ? r : r.content ?? 'embed'); },
    };
    return mod[command](interaction).then(() => ({ did, reply: replies[0] }));
}

const COMMANDS = [
    ['handleBan', P.BanMembers, 'Ban Members', 'ban'], ['handleUnban', P.BanMembers, 'Ban Members', 'unban'], ['handleKick', P.KickMembers, 'Kick Members', 'kick'],
    ['handleMute', P.ModerateMembers, 'Timeout Members', 'timeout'], ['handleUnmute', P.ModerateMembers, 'Timeout Members', 'timeout'],
    ['handleQuarantine', P.ManageRoles, 'Manage Roles', 'role'], ['handlePurge', P.ManageMessages, 'Manage Messages', 'purge'], ['handleSlowmode', P.ManageChannels, 'Manage Channels', 'slowmode'],
];

test('each command needs its own Discord permission, not only Manage Server', async () => {
    for (const [command, flag, name, done] of COMMANDS) {
        const no = await run(command, { mine: [P.ManageGuild] });
        assert.equal(no.reply, `You need the ${name} permission in this server to do that.`, command);
        assert.deepEqual(no.did, [], command);
        const yes = await run(command, { mine: [P.ManageGuild, flag] });
        assert.ok(yes.did.includes(done), `${command} with ${name}: ${yes.reply}`);
    }
});

test('a member of the same rank or above is refused, a warning included', async () => {
    const all = [P.ManageGuild, P.BanMembers, P.KickMembers, P.ModerateMembers, P.ManageRoles];
    for (const command of ['handleBan', 'handleKick', 'handleMute', 'handleUnmute', 'handleWarn', 'handleQuarantine']) {
        const r = await run(command, { mine: all, myRank: 20, theirRank: 20 });
        assert.match(r.reply, /has the same rank as you or a higher one/, command);
        assert.deepEqual(r.did, [], command);
    }
});

test('the owner and administrators are not held back by rank or a missing permission', async () => {
    for (const [command, , , done] of COMMANDS) {
        assert.ok((await run(command, { me: OWNER, mine: [], myRank: 1, theirRank: 40 })).did.includes(done), `owner: ${command}`);
        assert.ok((await run(command, { mine: [P.Administrator], myRank: 1, theirRank: 40 })).did.includes(done), `administrator: ${command}`);
    }
});

test('quarantine: the server owner is safe from others, and a release needs no higher rank', async () => {
    const r = await run('handleQuarantine', { mine: [P.Administrator], them: OWNER });
    assert.equal(r.reply, 'The server owner cannot be quarantined.');
    assert.deepEqual(r.did, []);
    const release = await run('handleQuarantine', { mine: [P.ManageRoles], myRank: 5, theirRank: 40, options: { enable: false } });
    assert.match(release.reply, /has been released from quarantine/);
});

test('quarantine: a role somebody only has while they are in a voice channel is not saved for the release', async () => {
    const [own, fromVoice] = ['100000000000000301', '100000000000000302'];
    const answer = pool.execute;
    let saved = null;
    pool.execute = async (sql, p) => {
        if (/FROM voice_role_grants/.test(sql)) return [[{ role_id: fromVoice }]];
        if (/INSERT INTO quarantined_users/.test(sql)) saved = JSON.parse(p[2]);
        return answer(sql, p);
    };
    try {
        const r = await run('handleQuarantine', { mine: [P.Administrator], theirRoles: [own, fromVoice] });
        assert.deepEqual(saved, [own]);
        assert.match(r.reply, /1 role\(s\) were saved/);
    } finally { pool.execute = answer; }
});
