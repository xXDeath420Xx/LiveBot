import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { AuditLogEvent, Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { G, HELPER, MANAGER, OWNER, THEM, close, db, world } from './fixtures/moderation-world.js';
import { openPage, viaApp } from './fixtures/page-dom.js';
import pool from '../utils/db.js';
import { changeLogMiddleware } from '../core/dashboard-changes.js';
import { actorIn } from '../core/staff-rights.js';
import { invalidateConfig, startGuestTrial } from '../core/temp-access-manager.js';
import { saveTrialSettings, trialSettings } from '../core/guest-trials.js';
import systems from '../commands/admin/systems.js';
import memberUpdate from '../events/guildMemberUpdate.js';
import { recordEntry } from '../utils/audit-log-correlator.js';

/*
 * Trial access for guests on the Channel access page, which only /systems temp-access could set up (audit of 29 December 2026, MOD-19). The
 * page and the command work through core/guest-trials.js.
 */
const GUEST = '300000000000000001', VERIFIED = '300000000000000002', ADMIN = '300000000000000003', AUTO = '300000000000000004', LOBBY = '200000000000000002';
const t = { config: null, links: [], guests: [], auto: null, trials: [], timers: [] };
const rest = pool.execute;
pool.execute = pool.query = async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT \* FROM temp_access_config/.test(q)) return [t.config ? [t.config] : [], []];
    const m = /^INSERT INTO (temp_access_config|temp_access_invites) \((.+?)\)/.exec(q);
    if (m) {
        const row = Object.fromEntries(m[2].split(',').map((c, i) => [c.trim(), params[i]]));
        if (m[1] === 'temp_access_config') t.config = { ...t.config, ...row }; else t.links.push({ ...row, active: 1, created_at: new Date() });
        return [{ affectedRows: 1 }, []];
    }
    if (/^SELECT \* FROM temp_access_invites/.test(q)) return [t.links.filter((l) => l.active), []];
    if (/^UPDATE temp_access_invites SET active = 0/.test(q)) { const l = t.links.find((x) => x.invite_code === params[1] && x.active); if (l) l.active = 0; return [{ affectedRows: l ? 1 : 0 }, []]; }
    if (/^INSERT INTO temp_roles/.test(q)) { t.timers.push([params[1], params[2], params[4] / 3600]); return [{ affectedRows: 1, insertId: 1 }, []]; }
    if (/^INSERT INTO temp_access_members/.test(q)) { t.trials.push(params[1]); return [{ affectedRows: 1 }, []]; }
    if (/^SELECT user_id, source/.test(q)) return [t.guests, []];
    if (/^SELECT status, COUNT/.test(q)) return [[{ status: 'pending', n: t.guests.length }, { status: 'passed', n: 3 }, { status: 'exempt', n: 1 }, { status: 'kicked', n: 1 }], []];
    if (/^UPDATE temp_access_members SET status = 'exempt'/.test(q)) { const n = t.guests.length; t.guests = t.guests.filter((g) => g.user_id !== params[2]); return [{ affectedRows: n - t.guests.length }, []]; }
    if (/FROM autoroles_config/.test(q)) return [t.auto ? [{ roles_to_assign: JSON.stringify(t.auto) }] : [], []];
    return rest(sql, params);
};
let w;
const made = [], gone = [];
/** A server with four roles below the bot; the fourth comes with Administrator. */
function fresh() {
    Object.assign(t, { config: null, links: [], guests: [], auto: null });
    made.length = gone.length = 0;
    w = world();
    invalidateConfig(G);
    const role = (id, name, position, ...flags) => ({ id, name, position, managed: false, editable: true, permissions: new PermissionsBitField(flags), toString: () => `<@&${id}>` });
    w.guild.roles.cache = new Collection([role(GUEST, 'Guest', 1), role(VERIFIED, 'Verified', 2), role(ADMIN, 'Admins', 10, P.Administrator), role(AUTO, 'Everybody', 3)].map((r) => [r.id, r]));
    w.members.get(MANAGER).permissions = new PermissionsBitField([P.ManageGuild, P.ManageRoles]);
    t.mayInvite = true;
    w.guild.channels.cache.set(LOBBY, { id: LOBBY, name: 'lobby', type: 0, isTextBased: () => true, toString: () => `<#${LOBBY}>`, permissionsFor: () => ({ has: () => t.mayInvite }),
        createInvite: async () => { throw new Error('a link without roles: core/role-invites.js makes them'); } });
    w.guild.client.rest = { post: async (path, { body, reason }) => { made.push({ path, ...body, reason }); return { code: `code${made.length}` }; } };
    w.guild.invites = { fetch: async () => new Collection([['code1', { delete: async () => { gone.push('code1'); } }]]) };
}
const app = express();
app.use(express.json(), (req, _res, next) => { req.guildObject = w.guild; req.user = { id: req.get('x-as') || OWNER, username: 'session-name' }; next(); });
app.use(changeLogMiddleware());
app.use('/api/guilds/:guildId/guest-trials', (await import('../dashboard/routes/api/features/guest-trials.js')).default);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
after(async () => { server.closeAllConnections?.(); server.close(); await close(); });
const origin = `http://127.0.0.1:${server.address().port}`;
const ask = async (method, path, body, as = OWNER) => { const r = await viaApp(origin, as)(method, `/api/guilds/${G}/guest-trials${path}`, body && JSON.stringify(body)); return [r.status, r.body]; };

test('settings: set up, changed one by one, and only with roles that person could give by hand', async () => {
    fresh();
    assert.equal((await ask('GET', '/'))[1].settings, null);
    assert.deepEqual(await ask('PUT', '/', { hours: 48 }), [400, { error: 'Choose the guest role first.' }]);
    assert.deepEqual(await ask('PUT', '/', { guestRoleId: GUEST, accessRoleIds: [VERIFIED, GUEST], hours: 5000 }), [200, { message: 'Saved' }]);
    assert.deepEqual(await trialSettings(G), { enabled: true, guestRoleId: GUEST, accessRoleIds: [VERIFIED], hours: 720, tellThem: true, keepRole: false, logChannelId: null });
    assert.equal((await ask('PUT', '/', { hours: '36', enabled: false }))[0], 200);
    assert.deepEqual(await trialSettings(G), { enabled: false, guestRoleId: GUEST, accessRoleIds: [VERIFIED], hours: 36, tellThem: true, keepRole: false, logChannelId: null }, 'the rest stays');

    const [status, d] = await ask('PUT', '/', { accessRoleIds: [VERIFIED, ADMIN] }, MANAGER);
    assert.equal(status, 400);
    assert.match(d.error, /"Admins" comes with permissions you do not have yourself \(Administrator/, 'a guest link would be a way to get it');
    assert.equal((await ask('PUT', '/', { enabled: true }, HELPER))[0], 403);
    assert.deepEqual((await trialSettings(G)).accessRoleIds, [VERIFIED]);
    assert.equal((await ask('PUT', '/', { accessRoleIds: ['300000000000000099'] }))[0], 400, 'a role that is gone');
    // Every guest gets these roles, so never one with Administrator, whoever chooses it. One that is set from before stays when somebody changes the length.
    assert.match((await saveTrialSettings(w.guild, await actorIn(w.guild, OWNER), { accessRoleIds: [ADMIN] })).text, /does not give out a role like that/);
    t.config.access_role_ids = JSON.stringify([ADMIN]);
    invalidateConfig(G);
    assert.equal((await ask('PUT', '/', { hours: 10, accessRoleIds: [ADMIN] }, MANAGER))[0], 200);
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(db.changes.some((c) => c.summary === 'Trial access for guests: off, 36 hours'));
});

test('guest links: made, listed, stopped; Discord\'s limits are kept', async () => {
    fresh();
    assert.match((await ask('POST', '/links', { channelId: LOBBY }))[1].error, /Choose the guest role and save first/);
    await ask('PUT', '/', { guestRoleId: GUEST, accessRoleIds: [VERIFIED] });
    assert.deepEqual(await ask('POST', '/links', { channelId: LOBBY, uses: 500, hours: '1000' }), [200, { message: 'The link is https://discord.gg/code1', code: 'code1' }]);
    assert.deepEqual(made[0], { path: `/channels/${LOBBY}/invites`, max_uses: 100, max_age: 604_800, unique: true, role_ids: [GUEST, VERIFIED], reason: 'Temporary guest access invite created by session-name' },
        'Discord gives both roles as somebody joins');
    assert.equal((await ask('POST', '/links', { channelId: '9' }))[0], 400);
    const { links } = (await ask('GET', '/'))[1];
    assert.deepEqual([links.length, links[0].code, links[0].channel, links[0].uses, links[0].hours], [1, 'code1', 'lobby', 100, 168]);
    // The link keeps the roles it was made with, and somebody with a role from elsewhere is no guest: both are said where the roles are chosen.
    assert.match((await ask('PUT', '/', { accessRoleIds: [] }))[1].message, /^Saved\. Links made before still give the old roles and start no trial/);
    assert.equal((await ask('PUT', '/', { hours: 5 }))[1].message, 'Saved', 'the roles are the same');
    assert.match((await ask('DELETE', '/links/code1'))[1].message, /gone from Discord/);
    assert.equal((await ask('PUT', '/', { accessRoleIds: [VERIFIED] }))[1].message, 'Saved', 'no link is left');
    assert.deepEqual(gone, ['code1']);
    assert.equal((await ask('DELETE', '/links/code1'))[0], 400, 'stopped already');
    t.mayInvite = false;
    assert.deepEqual(await ask('POST', '/links', { channelId: LOBBY }), [400, { error: 'The bot needs Create Invite in #lobby.' }]);
    w.guild.roles.cache.delete(GUEST);
    assert.match((await ask('POST', '/links', { channelId: LOBBY }))[1].error, /The guest role is not in the server any more/);
});

test('a link that Discord did not delete is not called stopped, and stays in the list', async () => {
    fresh();
    await ask('PUT', '/', { guestRoleId: GUEST });
    await ask('POST', '/links', { channelId: LOBBY });
    for (const invites of [async () => new Collection([['code1', { delete: async () => { throw new Error('Missing Permissions'); } }]]), async () => { throw new Error('timeout'); }]) {
        w.guild.invites = { fetch: invites };
        const [status, d] = await ask('DELETE', '/links/code1');
        assert.deepEqual([status, /^code1 may still work: Discord did not confirm/.test(d.error)], [400, true], 'whoever opens it still gets the guest role');
        assert.equal((await ask('GET', '/'))[1].links.length, 1);
    }
    w.guild.invites = { fetch: async () => new Collection() };
    assert.equal((await ask('DELETE', '/links/code1'))[0], 200, 'it is gone from Discord already');
    assert.equal((await ask('GET', '/'))[1].links.length, 0);
});

test('switched off with links still out there: it says that they go on giving the roles', async () => {
    fresh();
    await ask('PUT', '/', { guestRoleId: GUEST });
    assert.deepEqual(await ask('PUT', '/', { enabled: false }), [200, { message: 'Saved' }], 'no link');
    await ask('POST', '/links', { channelId: LOBBY });
    assert.match((await ask('PUT', '/', { enabled: false }))[1].message, /^Saved\. The guest links still work and give their roles/);
    assert.equal((await ask('PUT', '/', { enabled: true }))[1].message, 'Saved');
});

test('nobody makes a guest link with a role they could not give: a link works for its maker too', async () => {
    fresh();
    assert.equal((await ask('PUT', '/', { guestRoleId: GUEST }))[0], 200);
    t.config.access_role_ids = JSON.stringify([ADMIN]);   // from before: a role with Administrator cannot be chosen any more
    invalidateConfig(G);
    const [status, d] = await ask('POST', '/links', { channelId: LOBBY }, MANAGER);
    assert.equal(status, 400);
    assert.match(d.error, /"Admins" (?:comes with permissions you do not have yourself|cannot be given)/);
    assert.deepEqual(made, []);
    assert.equal((await ask('POST', '/links', { channelId: LOBBY }))[0], 200, 'the owner can');
});

test('a member who was here already and opens a guest link is not put on a trial; one who is given the role by hand is', async () => {
    fresh();
    await ask('PUT', '/', { guestRoleId: GUEST });
    await ask('POST', '/links', { channelId: LOBBY });
    const YEAR = Date.now() - 365 * 86_400_000;
    const as = (id, joinedTimestamp, ...roles) => ({
        id, joinedTimestamp, user: { id, bot: false, tag: 'them', username: 'them' }, displayName: 'them', guild: w.guild, client: w.guild.client, partial: false, pending: false,
        permissions: new PermissionsBitField(), communicationDisabledUntilTimestamp: null, nickname: null, avatar: null, premiumSinceTimestamp: null, displayAvatarURL: () => '',
        roles: { cache: new Collection(roles.map((r) => [r, w.guild.roles.cache.get(r)])), highest: { position: 1 }, add: async () => {}, remove: async () => {} },
    });
    const trialAfter = async (id, joined, before = () => {}, { had = [], gets = [GUEST] } = {}) => {
        t.trials.length = t.timers.length = 0;
        before();
        await memberUpdate.execute(as(id, joined, ...had), as(id, joined, ...had, ...gets));
        return t.trials.length;
    };
    assert.equal(await trialAfter('500000000000000001', YEAR), 0, 'Discord gave them the role of the link they opened: they would be thrown out after a day of silence');
    assert.equal(await trialAfter('500000000000000002', Date.now() - 2000), 1, 'somebody who has just come in by the link, and whose role arrives a moment later');
    const byHand = () => recordEntry(w.guild, { action: AuditLogEvent.MemberRoleUpdate, target: { id: '500000000000000003' }, executor: { id: OWNER } });
    assert.equal(await trialAfter('500000000000000003', YEAR, byHand), 1, 'the owner made them a guest');
    assert.deepEqual(t.timers, []);

    // What the link gave them goes when the time of a guest is up, and nothing else. They stay.
    await ask('PUT', '/', { accessRoleIds: [VERIFIED], hours: 24 });
    assert.equal(await trialAfter('500000000000000004', YEAR, () => {}, { gets: [GUEST, VERIFIED] }), 0);
    assert.deepEqual(t.timers, [['500000000000000004', GUEST, 24], ['500000000000000004', VERIFIED, 24]]);
    assert.equal(await trialAfter('500000000000000005', YEAR, () => {}, { had: [VERIFIED] }), 0);
    assert.deepEqual(t.timers, [['500000000000000005', GUEST, 24]], 'they were verified before');
    // Discord may name the bot for a link the bot made; a command of the bot has a reason.
    const byBot = (id, reason) => () => recordEntry(w.guild, { action: AuditLogEvent.MemberRoleUpdate, target: { id }, executorId: w.guild.client.user.id, reason });
    assert.equal(await trialAfter('500000000000000006', YEAR, byBot('500000000000000006', null)), 0);
    assert.equal(await trialAfter('500000000000000007', YEAR, byBot('500000000000000007', 'Role command')), 1);
    // Without View Audit Log nobody knows who gave the role: no trial, whoever it was.
    const { has } = w.guild.members.me.permissions;
    w.guild.members.me.permissions = { has: (p) => p !== P.ViewAuditLog && has.call(w.guild.members.me.permissions, p) };
    assert.equal(await trialAfter('500000000000000008', YEAR), 0);
    assert.deepEqual(t.timers, [['500000000000000008', GUEST, 24]]);
});

test('after a guest link has run out, the next member who joins is no guest', async () => {
    fresh();
    await ask('PUT', '/', { guestRoleId: GUEST });
    w.guild.invites = { fetch: async () => new Collection() };   // Discord has forgotten the link
    const joins = async (link) => {
        t.links = [{ guild_id: G, invite_code: 'code1', active: 1, uses_seen: 0, ...link }];
        const given = [];
        const member = { id: THEM, user: { id: THEM, bot: false, tag: 'them' }, guild: w.guild, roles: { cache: new Collection(), add: async (ids) => { given.push(...ids); } } };
        return [await startGuestTrial(member), given];
    };
    const ago = (hours) => new Date(Date.now() - hours * 3_600_000);
    assert.deepEqual(await joins({ max_uses: 1, max_age: 86_400, created_at: ago(25) }), ['skipped', []], 'nobody used it in its 24 hours');
    assert.deepEqual(await joins({ max_uses: 0, max_age: 0, created_at: ago(2) }), ['skipped', []], 'a link without a limit, deleted by hand');
    assert.deepEqual(await joins({ max_uses: 1, max_age: 86_400, created_at: ago(1) }), ['started', [GUEST]], 'its only use was taken just now');
});

test('the page: set it up, see who is on a trial, let one stay; roles for new members are named when they are in the way', async () => {
    fresh();
    const locals = { guild: { id: G }, roles: [...w.guild.roles.cache.values()], channels: [{ id: LOBBY, name: 'lobby', type: 0 }] };
    const open = () => openPage('_guest-trials', { locals, answer: viaApp(origin, OWNER) });
    let p = await open();
    assert.deepEqual([p.text('cfk-trial-state-title'), p.$('cfk-trial-links').hidden], ['Not set up', true]);
    const pick = (id, ...values) => { for (const o of p.$(id).options) o.selected = values.includes(o.value); };
    await p.submit(p.$('cfk-trial-form'));
    assert.match(p.text('cfk-trial-form'), /Choose the guest role first\./);
    pick('cfk-trial-role', GUEST); pick('cfk-trial-access', VERIFIED);
    t.auto = [AUTO, VERIFIED];
    t.guests = [{ user_id: THEM, source: 'invite', invite_code: 'code1', started_at: new Date(), expires_at: new Date(Date.now() + 3_600_000) }];
    await p.submit(p.$('cfk-trial-form'));
    assert.deepEqual([t.config.temp_role_id, t.config.access_role_ids, p.text('cfk-trial-state-title'), p.$('cfk-trial-links').hidden], [GUEST, `["${VERIFIED}"]`, 'On', false]);
    assert.match(p.text('cfk-trial-form'), /Everybody who joins is given the role Everybody \(Utilities, roles for new members\)\./, 'the one that guests get as well is not in the way');
    await p.submit(p.$('cfk-trial-link-form'));
    assert.match(p.text('cfk-trial-links-rows'), /discord\.gg\/code1Leads to #lobby, used 0 of 1 times, works for 24 hours/);
    assert.match(p.text('cfk-trial-guests-desc'), /4 stayed, 1 was removed and 0 left/);
    assert.match(p.text('cfk-trial-guests-rows'), /themUntil .+, came by code1/);
    await p.press('Let them stay', '#cfk-trial-guests-rows');
    assert.match(p.text('cfk-trial-guests-rows'), /Nobody is on a trial now/);
    assert.deepEqual(p.unnamed(), []);
    p = await open();
    assert.deepEqual(p.all('#cfk-trial-access option').filter((o) => o.selected).map((o) => o.textContent), ['Verified'], 'shown as saved');
});

test('/systems temp-access does the same', async () => {
    fresh();
    const run = async (sub, options = {}, who = OWNER) => {
        let said;
        const get = (n) => options[n] ?? null;
        await systems.execute({
            guild: w.guild, guildId: G, user: w.members.get(who).user, member: w.members.get(who), channel: w.guild.channels.cache.get(LOBBY), client: w.guild.client,
            options: { getSubcommandGroup: () => 'temp-access', getSubcommand: () => sub, getRole: get, getInteger: get, getChannel: get, getBoolean: get, getString: get, getUser: get },
            deferReply: async () => {}, reply: async (m) => { said = m; }, editReply: async (m) => { said = m; },
        });
        return typeof said === 'string' ? said : said.content ?? said.embeds.map((e) => `${e.data.title}: ${e.data.description ?? ''} ${(e.data.fields ?? []).map((f) => `${f.name}=${f.value}`).join('; ')}`).join('\n');
    };
    const roles = w.guild.roles.cache;
    assert.match(await run('status'), /not configured here/);
    assert.match(await run('toggle', { enabled: true }), /not configured here yet/);
    assert.match(await run('setup', { temp_role: roles.get(GUEST), access_role: roles.get(VERIFIED), hours: 12 }), /Temporary Access Configured.+Trial length=12 hours/);
    assert.match(await run('invite', { max_uses: 2 }), /https:\/\/discord\.gg\/code1.+Uses=2/);
    assert.match(await run('status'), /Temporary Access: on.+Guest invites \(1\)=`code1`/);
    assert.match(await run('list'), /Nobody is on a temporary-access trial/);
    assert.match(await run('toggle', { enabled: false }), /Temporary access is off.+The guest links still work and give their roles/);
    assert.deepEqual([t.config.enabled, t.config.trial_hours], [0, 12]);
    assert.match(await run('revoke-invite', { code: 'https://discord.gg/code1' }), /`code1` no longer grants guest access and has been deleted from Discord/);
    assert.match(await run('setup', { temp_role: roles.get(ADMIN) }, MANAGER), /permissions you do not have yourself/);
});
