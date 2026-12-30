// Kicks and roles for everybody an activity audit found, from the page and from Discord: Manage Server opens the audit, but who kicks or
// hands out a role there has to be able to do it by hand. No database, no Discord.
import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';

const G = '100000000000000001';
const [HELPER, KICKER, GIVER, ADMIN] = ['300000000000000011', '300000000000000012', '300000000000000013', '300000000000000014'];
const [LOW, PEER, MARKED] = ['300000000000000021', '300000000000000022', '300000000000000023'];
const [PLAIN, BOSS, KEPT] = ['500000000000000001', '500000000000000002', '500000000000000003'];
const real = { execute: pool.execute, query: pool.query };
let did;
beforeEach(() => {
    did = [];
    const rows = [LOW, PEER, MARKED].map((user_id) => ({ user_id, username: 'u', display_name: `m${user_id.slice(-2)}`, is_bot: 0, in_guild: 1, joined_guild_at: new Date('2026-01-01'), messages: 0, voice_seconds: 0, voice_sessions: 0 }));
    pool.execute = async (sql) => {
        if (/FROM activity_audits/.test(sql)) return [[{ audit_id: 1, guild_id: G, window_days: 90, status: 'complete', voice_tracked: 1, completed_at: new Date(), totals: null, scanned: null }]];
        if (/FROM activity_audit_members/.test(sql)) return [rows];
        if (/FROM moderation_config/.test(sql)) return [[{ guild_id: G, protected_role_ids: JSON.stringify([KEPT]) }]];
        return /^\s*SELECT/i.test(sql) ? [[]] : [{ affectedRows: 1, insertId: 5 }];
    };
    pool.query = pool.execute;
});
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });
const { planAction, executeAction } = await import('../core/activity-audit-actions.js');

const perms = (...flags) => new PermissionsBitField(flags);
function server() {
    const member = (id, position, flags = [], roles = []) => [id, {
        id, displayName: `m${id.slice(-2)}`, user: { id, bot: false, username: 'u' }, permissions: perms(...flags), kickable: true, joinedTimestamp: Date.parse('2026-01-01'), joinedAt: new Date('2026-01-01'),
        roles: { cache: new Map(roles.map((r) => [r, {}])), highest: { position }, add: async (r) => did.push(`${id} + ${r}`), remove: async (r) => did.push(`${id} - ${r}`) }, kick: async () => did.push(`kick ${id}`),
    }];
    const cache = new Map([member(HELPER, 20, [P.ManageGuild]), member(KICKER, 20, [P.ManageGuild, P.KickMembers]), member(GIVER, 20, [P.ManageGuild, P.ManageRoles]), member(ADMIN, 30, [P.Administrator]),
        member(LOW, 5), member(PEER, 20), member(MARKED, 5, [], [KEPT])]);
    const me = { id: '9', permissions: perms(P.Administrator), roles: { highest: { position: 50 } } };
    const role = (id, position, ...flags) => [id, { id, name: id === BOSS ? 'Boss' : 'Regular', position, managed: false, permissions: perms(...flags) }];
    const guild = { id: G, ownerId: '1', memberCount: cache.size, roles: { cache: new Map([role(PLAIN, 5), role(BOSS, 10, P.Administrator)]) }, members: { cache, me, fetch: async (id) => cache.get(id) ?? (() => { throw new Error('Unknown Member'); })() } };
    return { guilds: { cache: new Map([[G, guild]]) } };
}
const spec = (actorId, actionType, roleId = null) => ({ auditId: 1, actionType, roleId, filter: { segments: ['never_active'] }, actorId, minMembershipDays: 0 });
const plan = (...args) => planAction(server(), G, spec(...args));
const names = (list) => list.map((m) => m.userId).sort();

test('Manage Server alone kicks nobody and gives nobody a role, however the run is started', async () => {
    await assert.rejects(plan(HELPER, 'kick'), /Kick Members/);
    for (const action of ['add_role', 'remove_role']) await assert.rejects(plan(HELPER, action, PLAIN), /Manage Roles/);
    await assert.rejects(executeAction(server(), G, { ...spec(HELPER, 'kick'), token: 'x' }), /Kick Members/);
    await assert.rejects(plan('300000000000000099', 'kick'), /not in this server/);
    assert.deepEqual(did, []);
});

test('a kick takes those below the person who asks, and nobody the server protects', async () => {
    const p = await plan(KICKER, 'kick');
    assert.deepEqual(names(p.eligible), [LOW]);
    const why = Object.fromEntries(p.blocked.map((b) => [b.userId, b.reason]));
    assert.match(why[PEER], /same rank as you/);
    assert.match(why[MARKED], /protected role/);
    await executeAction(server(), G, { ...spec(KICKER, 'kick'), token: p.token });
    assert.deepEqual(did, [`kick ${LOW}`]);
});

test('a role is given only by somebody who could give it: below their own, and with no power they do not have', async () => {
    assert.deepEqual(names((await plan(GIVER, 'add_role', PLAIN)).eligible), [LOW, PEER, MARKED].sort());
    await assert.rejects(plan(GIVER, 'add_role', BOSS), /permissions you do not have yourself \(Administrator\)/);
    assert.equal((await plan(ADMIN, 'add_role', BOSS)).eligible.length, 3);
});
