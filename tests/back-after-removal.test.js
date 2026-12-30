// A moderator who was kicked or banned does not get the moderator role back by joining again: not from sticky roles, not from a restored
// backup. No database, no Discord.
import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { AuditLogEvent, Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';

const G = '100000000000000001', BOT = '100000000000000009';
const [OWNER, MOD, OTHER_MOD, GONE] = ['300000000000000001', '300000000000000002', '300000000000000003', '300000000000000004'];
const [COLOUR, STAFF] = ['500000000000000001', '500000000000000002'];
const DAY = 86_400_000, LEFT = Date.now() - 9 * DAY;
const real = { execute: pool.execute, query: pool.query };
let given, sql;
beforeEach(() => {
    given = []; sql = [];
    pool.execute = pool.query = async (text) => {
        const q = String(text).replace(/\s+/g, ' ').trim();
        sql.push(q);
        if (/^SELECT sticky_roles_enabled/.test(q)) return [[{ sticky_roles_enabled: 1, sticky_roles_exclude: null, sticky_roles_retention_days: 30 }]];
        if (/FROM role_persistence/.test(q) && /^SELECT/.test(q)) return [[{ id: 1, role_ids: JSON.stringify([COLOUR, STAFF]), left_at: new Date(LEFT) }]];
        return /^SELECT/i.test(q) ? [[]] : [{ affectedRows: 1 }];
    };
});
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });
const { restoreOnJoin } = await import('../core/sticky-roles-manager.js');
const { giveRolesBack } = await import('../core/backup-restore.js');

const perms = (...flags) => new PermissionsBitField(flags);
let n = 0;
const entry = (executorId, { target = MOD, at = LEFT, bot = false } = {}) => ({ id: String(900000000000000000n + BigInt(++n)), targetId: target, executorId, executor: { id: executorId, bot }, createdTimestamp: at });
/** Somebody who comes back; `log`: what the audit log says, by kind. */
function back(log, { unreadable = false } = {}) {
    const role = (id, ...flags) => [id, { id, name: id === STAFF ? 'Moderator' : 'Blue', managed: false, editable: true, permissions: perms(...flags) }];
    const staff = (id, ...flags) => [id, { id, permissions: perms(...flags) }];
    const members = new Collection([staff(OTHER_MOD, P.KickMembers, P.BanMembers), staff(OWNER, P.Administrator)]);
    const guild = {
        id: G, name: 'Test', ownerId: OWNER, client: { user: { id: BOT } }, channels: { cache: new Collection() },
        roles: { cache: new Collection([role(COLOUR), role(STAFF, P.KickMembers, P.ManageMessages)]) },
        members: { cache: members, fetch: async (id) => members.get(id) ?? (() => { throw Object.assign(new Error('Unknown Member'), { code: 10007 }); })() },
        fetchAuditLogs: async ({ type, limit, before }) => {
            if (unreadable) throw Object.assign(new Error('Missing Permissions'), { code: 50013 });
            const all = (log[type] || []).sort((a, b) => b.createdTimestamp - a.createdTimestamp);
            const from = before ? all.findIndex((e) => e.id === before) + 1 : 0;
            return { entries: new Collection(all.slice(from, from + limit).map((e) => [e.id, e])) };
        },
    };
    return { id: MOD, guild, user: { id: MOD, tag: 'x', username: 'x', bot: false }, setNickname: async () => {}, roles: { cache: new Collection([[G, {}]]), add: async (roles) => given.push(...roles.map((r) => r.id ?? r)) } };
}
const KICK = AuditLogEvent.MemberKick, BAN = AuditLogEvent.MemberBanAdd;
const sticky = async (log, opts) => { given = []; const out = await restoreOnJoin(back(log, opts)); assert.deepEqual(given, out.restored); return out; };
const backup = async (log, opts) => {
    given = [];
    await giveRolesBack(back(log, opts), { execute: async (q) => (/quarantined_users/.test(q) ? [[]] : [[{ list: JSON.stringify([{ since: LEFT - DAY, userId: MOD, roles: [COLOUR, STAFF] }]), until: '2099-01-01' }]]) });
    return given;
};

test('somebody who left by themselves gets everything back', async () => {
    assert.deepEqual((await sticky({})).restored, [COLOUR, STAFF]);
    assert.deepEqual(await backup({}), [COLOUR, STAFF]);
    // Removed long before, came back, and left by themselves this time.
    assert.deepEqual((await sticky({ [KICK]: [entry(OWNER, { at: LEFT - 3 * DAY })] })).restored, [COLOUR, STAFF]);
    assert.deepEqual((await sticky({ [KICK]: [entry(OWNER, { target: OTHER_MOD })] })).restored, [COLOUR, STAFF], 'somebody else was kicked');
});

test('a moderator who was kicked, or banned and let back in, gets the other roles back but not the one with staff rights', async () => {
    for (const [how, log] of [['kicked', { [KICK]: [entry(OWNER)] }], ['kicked', { [KICK]: [entry(OTHER_MOD, { at: LEFT + 900 })] }], ['banned', { [BAN]: [entry(OTHER_MOD, { at: LEFT + DAY })] }], ['kicked', { [KICK]: [entry(BOT, { bot: true })] }]]) {
        const { restored, skipped } = await sticky(log);
        assert.deepEqual(restored, [COLOUR], how);
        assert.deepEqual([skipped.staff, skipped.staffWhy], [[STAFF], `they were ${how}`]);
        assert.deepEqual(await backup(log), [COLOUR], how);
    }
});

test('a moderator thrown out by somebody who has since lost the right, or is gone, did nothing wrong', async () => {
    assert.deepEqual((await sticky({ [KICK]: [entry(GONE)] })).restored, [COLOUR, STAFF]);
    // 250 others were kicked after them, so the entry is on the third page.
    const many = Array.from({ length: 250 }, (_, i) => entry(GONE, { target: `4000000000000${String(i).padStart(5, '0')}`, at: LEFT + 1000 + i }));
    assert.deepEqual(await backup({ [KICK]: [...many, entry(GONE)] }), [COLOUR, STAFF]);
    assert.deepEqual(await backup({ [KICK]: [...many, entry(OWNER)] }), [COLOUR]);
});

test('without a look at the audit log the staff role stays back, and the log says why', async () => {
    const { restored, skipped } = await sticky({}, { unreadable: true });
    assert.deepEqual(restored, [COLOUR]);
    assert.match(skipped.staffWhy, /audit log could not be read/);
    assert.deepEqual(await backup({}, { unreadable: true }), [COLOUR]);
});
