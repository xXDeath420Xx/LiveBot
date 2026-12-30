import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';
import GlobalBanManager from '../core/global-ban-manager.js';
import { appealDecisionScope, scopeText, isGlobalBanBanReason } from '../core/global-ban-appeal-scope.js';
import { requireSuperAdmin } from '../utils/auth-middleware.js';
import { isSuperAdmin } from '../utils/constants.js';

/*
 * H-802: any moderator in any server could approve a global ban appeal, which lifted the ban for every
 * server. Now only a CertiFried super-admin decides for every server; a server's moderators can only
 * approve for their own server (past the global ban only, allowlist kind 'globalban', + lifting that server's
 * "Global Ban:" ban; tests/global-ban-appeal-allow-kind.test.js covers the kind).
 * The database is stubbed: no query reaches MariaDB.
 */

const TEAM = '685127470625980501';   // utils/constants.js: always a super-admin
const MOD = '700000000000000001';
const USER = '800000000000000001';

const realExecute = pool.execute;
let sql = [];
let appealRow = null;
pool.execute = async (q, params = []) => {
    sql.push([q.replace(/\s+/g, ' ').trim(), params]);
    if (/FROM global_ban_appeals WHERE id = \?/.test(q)) return [appealRow ? [appealRow] : []];
    if (/SELECT COUNT\(\*\) AS n FROM protection_allowlist/.test(q)) return [[{ n: 0 }]];
    if (/information_schema\.COLUMNS/.test(q)) return [[{ t: "enum('user','role','held','manager','channel','category','bot','globalban')" }]];
    return [{ affectedRows: 1 }];
};
after(async () => { pool.execute = realExecute; await pool.end().catch(() => {}); });

const dms = [];
const manager = new GlobalBanManager({ users: { fetch: async (id) => ({ id, send: async (m) => dms.push([id, m.content]) }) } });
function guild({ banReason = 'Global Ban: spam (high)', may = [P.ModerateMembers, P.BanMembers], stuck = false } = {}) {
    const g = { id: '900000000000000001', name: 'Plant Club', removed: [], ownerId: '1',
        members: { fetch: async (id) => ({ id, permissions: new PermissionsBitField(may), roles: { highest: { position: 3 } } }) },
        bans: { fetch: async () => (banReason === null ? null : { reason: banReason }), remove: async (id) => { if (stuck) throw new Error('Missing Permissions'); g.removed.push(id); } } };
    return g;
}
function fresh() { sql = []; dms.length = 0; appealRow = { id: 7, global_ban_entry_id: 42, user_id: USER, status: 'pending' }; manager.banCache.set(USER, { severity: 'high' }); }
const ran = (re) => sql.some(([q]) => re.test(q));

test('decision scope: team decides for every server; a server moderator only approves for their server', () => {
    assert.equal(isSuperAdmin(TEAM), true);
    assert.equal(isSuperAdmin(MOD), false);
    assert.deepEqual(appealDecisionScope({ reviewerIsSuperAdmin: true, approved: false }), { scope: 'global' });
    assert.deepEqual(appealDecisionScope({ reviewerIsSuperAdmin: false, approved: true, inGuild: true }), { scope: 'server' });
    assert.equal(appealDecisionScope({ reviewerIsSuperAdmin: false, approved: false, inGuild: true }).scope, 'refuse');
    assert.equal(appealDecisionScope({ reviewerIsSuperAdmin: false, approved: true, inGuild: false }).scope, 'refuse');
    assert.match(scopeText('server', 'Plant Club'), /For Plant Club only/);
    assert.match(scopeText('global'), /every server/);
    assert.equal(isGlobalBanBanReason('Global Ban: spam (high)'), true);
    assert.equal(isGlobalBanBanReason('Raiding'), false);
});

test('a server moderator\'s approval stays in their server: allowlist + local unban, shared ban untouched', async () => {
    fresh();
    const g = guild();
    const r = await manager.reviewAppeal(MOD, 7, true, 'Fine here', { guild: g });
    assert.equal(r.success, true);
    assert.equal(r.scope, 'server');
    assert.equal(r.unbanned, true);
    assert.deepEqual(g.removed, [USER]);
    assert.ok(ran(/INSERT INTO protection_allowlist .*'globalban'/), 'let past the global ban in this server');
    assert.ok(!sql.some(([q, p]) => /INSERT INTO protection_allowlist/.test(q) && p.includes('user')), 'not put on the full allowlist');
    assert.ok(!ran(/UPDATE global_ban_entries/), 'the shared ban is not lifted');
    assert.ok(!ran(/UPDATE global_ban_appeals/), 'the appeal stays open for the team');
    assert.ok(ran(/INSERT INTO global_ban_action_log/));
    assert.ok(manager.banCache.has(USER), 'still enforced in every other server');
    assert.match(dms[0][1], /Plant Club accepted your appeal for their server/);
});

test('a server approval does not lift a ban that server made for its own reasons', async () => {
    fresh();
    const g = guild({ banReason: 'Harassment' });
    const r = await manager.reviewAppeal(MOD, 7, true, null, { guild: g });
    assert.equal(r.success, true);
    assert.equal(r.unbanned, false);
    assert.deepEqual(g.removed, []);
});

test('accepting asks Discord for the rights of whoever presses: Timeout Members, and Ban Members when it lifts a ban', async () => {
    const as = async (may, banReason) => { fresh(); const g = guild({ may, banReason }); const r = await manager.reviewAppeal(MOD, 7, true, null, { guild: g }); return [r.success, r.message ?? null, g.removed.length]; };
    assert.deepEqual(await as([P.ManageGuild], null), [false, 'You need the Timeout Members permission in this server to do that.', 0]);
    assert.deepEqual(await as([P.ModerateMembers], null), [true, null, 0], 'nobody is unbanned by it');
    assert.deepEqual(await as([P.ModerateMembers], 'Global Ban: spam (high)'), [false, 'Accepting this appeal lifts their ban in this server, so it takes the Ban Members permission.', 0]);
    assert.ok(!ran(/INSERT/), 'and nothing is half done');
    assert.deepEqual(await as([P.ModerateMembers, P.BanMembers], 'Global Ban: spam (high)'), [true, null, 1]);
    fresh();
    const r = await manager.reviewAppeal(MOD, 7, true, null, { guild: guild({ stuck: true }) });
    assert.deepEqual([r.success, r.unbanned, r.stillBanned], [true, false, true], 'the bot could not unban, and the answer says so');
});

test('from a page of a server an appeal is accepted for that server only, also by the CertiFried team', async () => {
    fresh();
    const g = guild();
    const here = new GlobalBanManager({ guilds: { cache: new Map([[g.id, g]]) }, users: { fetch: async (id) => ({ id, send: async (m) => dms.push([id, m.content]) }) } });
    here.banCache.set(USER, { severity: 'high' });
    const r = await here.acceptAppealHere(TEAM, 7, g.id, 'Welcome back');
    assert.deepEqual([r.success, r.scope, r.unbanned], [true, 'server', true]);
    assert.ok(!ran(/UPDATE global_ban_entries|UPDATE global_ban_appeals/), 'nothing changes for any other server');
    assert.ok(here.banCache.has(USER));
    assert.match(dms[0][1], /unchanged for other servers[\s\S]*Welcome back/);
    assert.equal((await here.acceptAppealHere(TEAM, 7, '900000000000000009')).success, false, 'a server the bot is not in');
    appealRow = null;
    assert.equal((await here.acceptAppealHere(TEAM, 7, g.id)).message, 'Appeal not found or already resolved.');
});

test('a server moderator cannot deny for the network, or decide outside a server', async () => {
    fresh();
    const deny = await manager.reviewAppeal(MOD, 7, false, 'no', { guild: guild() });
    assert.equal(deny.success, false);
    assert.equal(deny.scope, 'refuse');
    const dm = await manager.reviewAppeal(MOD, 7, true, 'yes');
    assert.equal(dm.success, false);
    assert.equal(sql.length, 0, 'nothing was read or written');
});

test('a super-admin approval lifts the shared ban for every server, even when made inside a server', async () => {
    fresh();
    const r = await manager.reviewAppeal(TEAM, 7, true, 'Lifted', { guild: guild() });
    assert.equal(r.success, true);
    assert.equal(r.scope, 'global');
    assert.ok(ran(/UPDATE global_ban_entries SET active = 0/));
    assert.ok(ran(/UPDATE global_ban_appeals SET status/));
    assert.ok(!ran(/INSERT INTO protection_allowlist/));
    assert.equal(manager.banCache.has(USER), false);
    assert.match(dms[0][1], /approved/);
});

test('requireSuperAdmin works on a route without :guildId (req.isSuperAdmin is never set there)', () => {
    const run = (id) => {
        let status = 200; let nexted = false;
        const res = { status(s) { status = s; return this; }, json() { return this; } };
        requireSuperAdmin({ user: { id, username: 'x' } }, res, () => { nexted = true; });
        return { status, nexted };
    };
    assert.deepEqual(run(TEAM), { status: 200, nexted: true });
    assert.deepEqual(run(MOD), { status: 403, nexted: false });
});
