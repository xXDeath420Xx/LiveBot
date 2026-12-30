import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Collection, PermissionFlagsBits as P } from 'discord.js';
import pool from '../utils/db.js';

/*
 * In a raid, on the Mass actions page and when a ban list is restored, people were banned one at a time, which Discord slows
 * down after a few dozen. They go in one request of up to 200 now, when the bot also has Manage Server; otherwise as before.
 * Protected people are taken out first, and everybody banned still gets a case of their own.
 */
const G = '100000000000000901';
const OWNER = '200000000000000900';
const STAFF_ROLE = '300000000000000901';
let raidRow;
const cases = [];
const resolved = [];
const realExecute = pool.execute;
const realQuery = pool.query;
const realConnection = pool.getConnection;
async function answer(sql, args = []) {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/FROM moderation_config/.test(q)) return [[{ guild_id: G, protected_role_ids: JSON.stringify([STAFF_ROLE]) }]];
    if (/FROM raid_incidents WHERE id/.test(q)) return [[{ affected_users: JSON.stringify(raidRow) }]];
    if (/^INSERT INTO infractions/.test(q)) { cases.push(args); return [{ affectedRows: 1, insertId: cases.length }]; }
    if (/LAST_INSERT_ID\(\) AS last/.test(q)) return [[{ last: 41 }]];
    if (/^UPDATE raid_incidents SET action_taken/.test(q)) { resolved.push(args[0]); return [{ affectedRows: 1 }]; }
    return /^SELECT/i.test(q) ? [[]] : [{ affectedRows: 1, insertId: 1 }];
}
pool.execute = answer;
pool.query = answer;
pool.getConnection = async () => ({ execute: answer, query: answer, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} });
after(async () => { pool.execute = realExecute; pool.query = realQuery; pool.getConnection = realConnection; await pool.end().catch(() => {}); });

const { banMany, banAbsentIds, BULK_MAX } = await import('../core/mass-moderation.js');
const { default: RaidDetectionManager } = await import('../core/raid-detection-manager.js');
const { registerMassActionRoutes } = await import('../dashboard/routes/mass-actions.js');
const { executePlan } = await import('../core/backup-restore.js');
beforeEach(() => { cases.length = 0; resolved.length = 0; });

const id = (n) => String(200000000000000900n + BigInt(n));
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => id(from + i));

/**
 * A server that writes down how it was asked to ban.
 * may: the bot's permissions; stubborn: who Discord does not ban; whole: the request for many is refused altogether
 */
function server({ may = [P.BanMembers, P.ManageGuild], people = [], stubborn = [], whole = false } = {}) {
    const log = [];
    const refuse = () => { throw Object.assign(new Error('Missing Permissions'), { code: 50013 }); };
    const single = async (who, o) => { const x = who.id ?? who; log.push(['one', x, o.reason]); if (stubborn.includes(x)) refuse(); };
    const members = new Collection();
    const guild = {
        id: G, name: 'Test', ownerId: OWNER, log, roles: { cache: new Collection() }, channels: { cache: new Collection(), fetch: async () => null },
        client: { user: { id: '9' } },
        bans: {
            create: single,
            bulkCreate: async (ids, o) => {
                log.push(['many', ids, o.reason, o.deleteMessageSeconds]);
                if (whole) throw Object.assign(new Error('Failed to ban users'), { code: 500000 });
                return { bannedUsers: ids.filter((x) => !stubborn.includes(x)), failedUsers: ids.filter((x) => stubborn.includes(x)) };
            },
        },
        members: {
            cache: members, ban: single,
            me: { id: '9', permissions: { has: (p) => may.includes(p) }, roles: { highest: { position: 50, name: 'Bot' } } },
            fetch: async (x) => { if (x === undefined) return members; if (Array.isArray(x?.user)) return members.filter((m) => x.user.includes(m.id)); if (!members.has(x)) throw new Error('Unknown Member'); return members.get(x); },
        },
    };
    for (const [x, extra] of people) {
        members.set(x, {
            id: x, guild, user: { id: x, tag: `u${x.slice(-3)}`, bot: false }, bannable: true, kickable: true, moderatable: true,
            permissions: { has: () => false }, roles: { cache: new Collection((extra?.roles || []).map((r) => [r, { id: r, name: 'Staff' }])), highest: { position: extra?.position ?? 1, name: 'x' } },
            ban: (o) => single(x, o), kick: async () => { log.push(['kick', x]); }, ...extra?.member,
        });
    }
    return guild;
}

test('with Manage Server: 450 people in three requests, each with the reason, and one record each', async () => {
    const guild = server();
    const seen = [];
    const out = await banMany(guild, range(1, 450), { reason: 'raid', deleteMessageSeconds: 86400, onBanned: (x) => seen.push(x) });
    assert.deepEqual(guild.log.map((l) => [l[0], l[1].length, l[2], l[3]]), [['many', 200, 'raid', 86400], ['many', 200, 'raid', 86400], ['many', 50, 'raid', 86400]]);
    assert.equal(BULK_MAX, 200);
    assert.deepEqual([out.banned.length, out.failed.length, seen.length], [450, 0, 450]);
});

test('without Manage Server: one at a time, as before', async () => {
    const guild = server({ may: [P.BanMembers] });
    const out = await banMany(guild, range(1, 3), { reason: 'x' });
    assert.deepEqual(guild.log.map((l) => l[0]), ['one', 'one', 'one']);
    assert.equal(out.banned.length, 3);
});

test('who the request leaves out is tried alone, which says why; a refused request bans nobody less', async () => {
    const guild = server({ stubborn: [id(2)] });
    const out = await banMany(guild, [...range(1, 3), id(1)], { reason: 'x' });
    assert.deepEqual(guild.log.map((l) => [l[0], l[1]]), [['many', range(1, 3)], ['one', id(2)]], 'and the same id twice is asked once');
    assert.deepEqual([out.banned, out.failed.map((f) => [f.id, f.error.code])], [[id(1), id(3)], [[id(2), 50013]]]);

    const refused = server({ whole: true });
    assert.equal((await banMany(refused, range(1, 3), { reason: 'x' })).banned.length, 3);
    assert.deepEqual(refused.log.map((l) => l[0]), ['many', 'one', 'one', 'one']);
});

test('a record that cannot be written does not stop the bans', async () => {
    const out = await banMany(server(), range(1, 3), { reason: 'x', onBanned: async () => { throw new Error('database away'); } });
    assert.equal(out.banned.length, 3);
});

test('people who are not in the server: only real ids, never the protected account', async () => {
    const guild = server();
    const out = await banAbsentIds(guild, ['abc', id(1), id(2), id(3)], { reason: 'x', isProtected: (x) => x === id(3) });
    assert.deepEqual(out, { banned: 2, failed: 0, skipped: 2 });
    assert.deepEqual(guild.log[0][1], [id(1), id(2)]);
});

test('a raid is banned in one request before anything else, each with a case', async () => {
    const guild = server({ people: range(1, 40).map((x) => [x]) });
    const raid = new RaidDetectionManager(guild.client);
    clearInterval(raid.cleanupInterval);
    let purges = 0;
    raid.purgeUserMessages = async () => { purges++; return 3; };
    const out = await raid.executeRaidActions(guild, { action: 'ban', purge_messages: 1 }, range(1, 40));
    assert.deepEqual(guild.log.map((l) => [l[0], l[1].length]), [['many', 40]]);
    assert.deepEqual([out.banned, out.failed, out.acted.length, purges], [40, 0, 40, 0]);
    assert.equal(raid.wasActedOn(G, id(1)), true);
    assert.equal(cases.length, 40);
    assert.equal(new Set(cases.map((c) => c.find((v) => range(1, 40).includes(v)))).size, 40, 'one for each of them');
});

test('a raider the bot cannot ban is reported, and their messages are purged when the server wants that', async () => {
    const guild = server({ people: [[id(1)], [id(2)], [id(3), { position: 90, member: { bannable: false } }]], stubborn: [id(2)] });
    const raid = new RaidDetectionManager(guild.client);
    clearInterval(raid.cleanupInterval);
    const purged = [];
    raid.purgeUserMessages = async (_g, x) => { purged.push(x); return 1; };
    const out = await raid.executeRaidActions(guild, { action: 'ban', purge_messages: 1 }, range(1, 3));
    assert.deepEqual([out.banned, out.failed, out.purged], [1, 2, 2]);
    assert.deepEqual(purged.sort(), [id(2), id(3)]);
});

/** Somebody presses a button on the raid alert. */
function press(guild, button, { permissions = [], position = 20 } = {}) {
    const it = {
        customId: `raid_${button}_all_12`, guild, guildId: G, user: { id: id(800), tag: 'mod' }, memberPermissions: { has: (p) => permissions.includes(p) },
        member: { id: id(800), permissions: { has: (p) => p === 'ModerateMembers' || permissions.includes(p) }, roles: { highest: { position } } },
        said: [], reply: async (p) => { it.said.push(p.content); }, deferReply: async () => {}, editReply: async (p) => { it.said.push(p.content ?? p); },
        message: { embeds: [{ title: 'RAID', fields: [] }], edit: async () => {} },
    };
    return it;
}

test('Ban All: the right to ban, nobody of the same rank or with a protected role, one request and a case each', async () => {
    raidRow = range(1, 6);
    const guild = server({ people: [[id(1)], [id(2)], [id(3), { roles: [STAFF_ROLE] }], [id(4), { position: 20 }], [id(5)]] });
    const raid = new RaidDetectionManager(guild.client);
    clearInterval(raid.cleanupInterval);
    const helper = press(guild, 'ban', { permissions: [P.ModerateMembers] });
    await raid.handleButtonInteraction(helper);
    assert.match(helper.said[0], /need the Ban Members permission/);
    assert.equal(guild.log.length, 0);

    const mod = press(guild, 'ban', { permissions: [P.BanMembers] });
    await raid.handleButtonInteraction(mod);
    assert.deepEqual(guild.log.map((l) => [l[0], l[1]]), [['many', [id(1), id(2), id(5)]]]);
    assert.equal(mod.said[0], 'Banned 3 of 6. Left out: 1 with your rank or a higher one, 1 protected here, 1 not in the server any more.');
    assert.deepEqual(resolved, ['Escalated to ban: 3 users']);
    assert.equal(cases.length, 3);
    assert.ok(cases.every((c) => c.includes('Ban') && c.includes(id(800))), 'by the person who pressed it');
});

test('Kick All needs Kick Members and leaves a case too', async () => {
    raidRow = [id(1)];
    const guild = server({ may: [P.KickMembers], people: [[id(1)]] });
    const raid = new RaidDetectionManager(guild.client);
    clearInterval(raid.cleanupInterval);
    const mod = press(guild, 'kick', { permissions: [P.KickMembers] });
    await raid.handleButtonInteraction(mod);
    assert.deepEqual(guild.log, [['kick', id(1)]]);
    assert.equal(mod.said[0], 'Kicked 1 of 1.');
    assert.equal(cases.length, 1);
});

test('the Mass actions page: protected people out first, the rest in one request, a case per person', async () => {
    const handlers = new Map();
    const written = [];
    registerMassActionRoutes({ post: (path, ...fns) => handlers.set(path.split('/').pop(), fns.at(-1)) }, {
        checkAuth: () => {}, checkGuildAdmin: () => {},
        deps: { insertInfraction: async (r) => { written.push(r.userId); return { caseNumber: written.length }; } },
    });
    const guild = server({ people: [[id(1)], [id(2)], [id(3), { roles: [STAFF_ROLE] }], [id(4)], [id(800), { position: 30 }]] });
    guild.members.cache.get(id(800)).permissions = { has: (p) => p === P.BanMembers };
    let said;
    await handlers.get('mass-ban')({ params: { guildId: G }, guildObject: guild, user: { id: id(800), username: 'mod' }, xhr: true, body: { userIds: [...range(1, 4), id(700), id(701)].join(' '), deleteMessageDays: '1' } },
        { status: () => ({ json: (b) => { said = b; } }) });
    assert.deepEqual(guild.log.map((l) => [l[0], l[1], l[3]]), [['many', [id(1), id(2), id(4)], 86400], ['many', [id(700), id(701)], 86400]]);
    assert.match(said.message, /^Banned 5 members\. Left out: 1 protected\./);
    assert.deepEqual(written, [id(1), id(2), id(4), id(700), id(701)]);
});

test('a restored ban list: together with those who had the same reason, so everybody keeps theirs', async () => {
    const guild = server();
    guild.bans.fetch = async () => new Collection([[id(9), {}]]);
    const bans = [[1, 'scam'], [2, null], [3, 'scam'], [4, 'harassment'], [5, null], [9, 'scam']].map(([n, reason]) => ({ userId: id(n), reason }));
    const run = { guildId: G, done: [], failed: [], log: [], idMap: {}, notes: [], stepsDone: [] };
    await executePlan(guild, { steps: [{ id: 'bans', kind: 'bans', phase: 'members', label: 'bans', bans }] }, { roles: [], categories: [], channels: [] }, run, { sleep: async () => {}, pace: 0 });
    const asked = guild.log.map((l) => [l[0], Array.isArray(l[1]) ? l[1] : [l[1]], l[2].split(': ')[1] ?? null]);
    assert.deepEqual(asked, [['many', [id(1), id(3)], 'scam'], ['many', [id(2), id(5)], null], ['one', [id(4)], 'harassment']]);
});
