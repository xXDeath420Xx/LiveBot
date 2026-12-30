import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';

/*
 * The Mass actions page (dashboard/routes/mass-actions.js) with a fake server: opening the dashboard is not enough to hand out a
 * role, kick or ban; protected roles are left out; every kick and ban gets a case. Nothing here reaches Discord or the database.
 */
const real = { execute: pool.execute, query: pool.query };
pool.execute = pool.query = async () => [[], []];
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { registerMassActionRoutes, caseList } = await import('../dashboard/routes/mass-actions.js');

const G = '100000000000000001';
const OWNER = '100000000000000010';
const [HELPER, MOD, ADMIN, LOW, LOW2, PEER, SHIELDED, GONE] = Array.from({ length: 8 }, (_, i) => String(100000000000000020n + BigInt(i)));
const PROTECTED = '100000000000000300';
const perms = (...flags) => new PermissionsBitField(flags);

/** A server where every change is written down in `log`. */
function server() {
    const log = [];
    const roles = new Map();
    const role = (id, position, ...bits) => { const r = { id, name: `r${position}`, position, managed: false, editable: position < 50, permissions: perms(...bits) }; roles.set(id, r); return r; };
    role('100000000000000101', 5);
    role('100000000000000102', 5, P.Administrator);
    role('100000000000000103', 45);
    const members = new Map();
    const add = (id, position, ...flags) => {
        const held = new Map();
        members.set(id, {
            id, permissions: perms(...flags), user: { username: `u${id.slice(-2)}` },
            kickable: position < 50 && id !== OWNER, bannable: position < 50 && id !== OWNER,
            roles: { cache: held, highest: { position }, add: async (r) => { log.push(['give', id, r.id]); held.set(r.id, r); }, remove: async (r) => { log.push(['take', id, r.id]); held.delete(r.id); } },
            kick: async () => log.push(['kick', id]), ban: async () => log.push(['ban', id]),
        });
        return members.get(id);
    };
    add(OWNER, 1); add(HELPER, 10, P.ManageGuild); add(MOD, 20, P.ManageGuild, P.BanMembers, P.KickMembers, P.ManageRoles); add(ADMIN, 5, P.Administrator);
    add(LOW, 3); add(LOW2, 3); add(PEER, 20); add(SHIELDED, 3).roles.cache.set(PROTECTED, { id: PROTECTED });
    const guild = {
        id: G, name: 'Test', ownerId: OWNER, roles: { cache: roles },
        members: { cache: members, me: { roles: { highest: { position: 50 } }, permissions: perms() }, fetch: async (what) => {
            if (what?.user) return new Map(what.user.filter((id) => members.has(id)).map((id) => [id, members.get(id)]));   // ids of people who are not there are left out
            if (what && !members.has(what)) throw new Error('Unknown Member');
            return what ? members.get(what) : members;
        } },
        bans: { create: async (id) => log.push(['ban', id]) },
    };
    return { guild, log };
}

const handlers = new Map();
const cases = [];
registerMassActionRoutes({ post: (path, ...fns) => handlers.set(path.split('/').pop(), fns.at(-1)) }, {
    checkAuth: () => {}, checkGuildAdmin: () => {},
    deps: {
        protectedRoleFor: async (_g, m) => (m.roles.cache.has(PROTECTED) ? { name: 'Staff' } : null),
        insertInfraction: async (row) => { cases.push(row); return { id: 1, caseNumber: 40 + cases.length }; },
    },
});

async function post(route, by, body, xhr = true, change = () => {}) {
    const s = server();
    change(s.guild);
    cases.length = 0;
    const out = { status: 200 };
    const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; }, redirect(to) { out.to = to; return this; } };
    await handlers.get(route)({ params: { guildId: G }, guildObject: s.guild, user: { id: by, username: 'who' }, body, xhr }, res);
    return { ...out, log: s.log };
}

test('Manage Server alone cannot hand out a role, take one, kick or ban', async () => {
    const ids = { userIds: LOW, roleId: '100000000000000101' };
    for (const [route, need] of [['mass-assign-role', 'Manage Roles'], ['mass-remove-role', 'Manage Roles'], ['mass-kick', 'Kick Members'], ['mass-ban', 'Ban Members']]) {
        const r = await post(route, HELPER, ids);
        assert.equal(r.status, 400, route);
        assert.match(r.body.error, new RegExp(need), route);
        assert.deepEqual(r.log, [], route);
    }
});

test('nobody makes themselves an administrator, or gives a role above their own', async () => {
    const r = await post('mass-assign-role', MOD, { userIds: MOD, roleId: '100000000000000102' });
    assert.match(r.body.error, /permissions you do not have yourself \(Administrator\)/);
    const above = await post('mass-assign-role', MOD, { userIds: LOW, roleId: '100000000000000103' });
    assert.match(above.body.error, /At or above your own highest role/);
    assert.deepEqual([...r.log, ...above.log], []);
});

test('with the right and the rank it works, and says what happened', async () => {
    const r = await post('mass-assign-role', MOD, { userIds: `${LOW}, ${LOW2} ${GONE} nope`, roleId: '100000000000000101' });
    assert.equal(r.body.message, 'Gave "r5" to 2 members. Left out: 1 not in the server, 1 without a valid user ID.');
    assert.deepEqual(r.log.map((l) => l[1]), [LOW, LOW2]);
});

test('the owner and an administrator do what they could do before, whatever their own role', async () => {
    for (const by of [OWNER, ADMIN]) {
        const give = await post('mass-assign-role', by, { userIds: LOW, roleId: '100000000000000102' });
        assert.equal(give.log.length, 1, 'any role below the bot');
        const kick = await post('mass-kick', by, { userIds: `${LOW},${PEER},${MOD}`, reason: 'raid' });
        assert.deepEqual(kick.log.map((l) => l[1]), [LOW, PEER, MOD], 'members above them included');
    }
});

test('a kick leaves out the same rank, the owner, protected roles and yourself, and gives each kicked member a case', async () => {
    const r = await post('mass-kick', MOD, { userIds: [LOW, PEER, OWNER, SHIELDED, MOD, GONE].join('\n'), reason: 'Spam – für alle' });
    assert.deepEqual(r.log, [['kick', LOW]]);
    assert.equal(r.body.message, 'Kicked 1 member. Left out: 3 with your rank or a higher one, 1 protected, 1 not in the server.');
    assert.deepEqual(cases, [{ guildId: G, userId: LOW, moderatorId: MOD, type: 'Kick', reason: 'Spam – für alle' }]);
});

test('a ban also reaches people who left, with a case for each', async () => {
    const r = await post('mass-ban', MOD, { userIds: `${LOW} ${GONE} ${SHIELDED}`, reason: 'raid' });
    assert.deepEqual(r.log, [['ban', LOW], ['ban', GONE]]);
    assert.deepEqual(cases.map((c) => [c.userId, c.type]), [[LOW, 'Ban'], [GONE, 'Ban']]);
    assert.equal(r.body.message, 'Banned 2 members. Left out: 1 protected.');
});

test('everybody with a role means everybody, not the 200 members the bot keeps in memory; without the full list nothing happens', async () => {
    const R = '100000000000000101';
    const big = (sent) => (guild) => {
        const all = guild.members.cache;
        for (const id of [LOW, LOW2]) all.get(id).roles.cache.set(R, guild.roles.cache.get(R));
        guild.members.cache = new Map([MOD, LOW].map((id) => [id, all.get(id)]));
        guild.memberCount = all.size;
        guild.members.fetch = async (what) => { if (typeof what === 'string') return all.get(what); if (!sent) throw new Error('Members didn\'t arrive in time'); return all; };
    };
    const r = await post('mass-remove-role', MOD, { roleId: R }, true, big(true));
    assert.deepEqual(r.log.map((l) => l[1]), [LOW, LOW2]);
    const cut = await post('mass-kick', MOD, { roleId: R }, true, big(false));
    assert.deepEqual([cut.status, cut.log], [400, []]);
    assert.match(cut.body.error, /Nothing more was changed/);
});

test('Discord does not say who is in the server: nobody is taken for somebody who left', async () => {
    const silent = (guild) => {
        const all = guild.members.cache;
        guild.members.cache = new Map([[MOD, all.get(MOD)]]);
        guild.members.fetch = async (what) => { if (typeof what === 'string') return all.get(what); throw new Error('Members didn\'t arrive in time'); };
    };
    const r = await post('mass-ban', MOD, { userIds: `${LOW} ${PEER}`, reason: 'raid' }, true, silent);   // PEER has the same rank
    assert.deepEqual([r.status, r.log], [400, []]);
    assert.match(r.body.error, /Nothing more was changed/);
});

test('no members named, and a plain form post without a script', async () => {
    assert.equal((await post('mass-assign-role', OWNER, { roleId: '100000000000000101' })).body.error, 'Enter at least one user ID.');
    assert.equal((await post('mass-kick', OWNER, { userIds: 'x' })).body.error, 'None of those is a user ID (17 to 20 digits).');
    const r = await post('mass-kick', HELPER, { userIds: LOW }, false);
    assert.equal(r.to, `/manage/${G}?page=mass&error=${encodeURIComponent('You need the Kick Members permission in this server to do that.')}`);
});

test('case numbers in the log', () => {
    assert.equal(caseList([]), null);
    assert.equal(caseList([12]), '12');
    assert.equal(caseList([12, 13, 14]), '12 to 14');
    assert.equal(caseList([12, 15]), '12, 15');
});
