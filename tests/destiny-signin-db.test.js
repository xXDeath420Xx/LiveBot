// Destiny 2 with its tables (migrations 793 and 794): proof by signing in with Bungie, clan roles, and Xûr. Bungie and Discord are made up.
import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import * as F from './fixtures/destiny-answers.js';

process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
const KEY = 'fake-key-for-this-test';
const { default: pool } = await import('../utils/db.js');
const B = await import('../core/destiny/bungie.js');
const D = await import('../core/destiny/definitions.js');
const L = await import('../core/destiny/links.js');
const P = await import('../core/destiny/posts.js');
const R = await import('../core/destiny/roles.js');
const S = await import('../core/destiny/signin.js');

const G = '900000000000000011', G2 = '900000000000000012', ROOM = '700000000000000011';
const ANN = '800000000000000011', BOB = '800000000000000012', CLEO = '800000000000000013', OWNER = '800000000000000019';
const CLAN_ROLE = '600000000000000011', FOUNDERS = '600000000000000012', MODS = '600000000000000013', HIGH = '600000000000000014';
const DAY = 86_400_000;
const TABLES = ['destiny_role_grants', 'destiny_clan_roles', 'destiny_accounts', 'destiny_clan_members', 'destiny_clans', 'destiny_links', 'destiny_settings'];
const all = async (sql, p = []) => (await pool.query(sql, p))[0];
const one = async (sql, p) => (await all(sql, p))[0];
let over;
let calls;

beforeEach(async () => {
    process.env.BUNGIE_API_KEY = KEY;
    for (const t of TABLES) await pool.query(`DELETE FROM ${t}`);
    await pool.query('UPDATE destiny_api_state SET next_slot_ms = 0, paused_until_ms = 0, paused_why = NULL, xur_here = 0, xur_visit = NULL, xur_looked_ms = 0, xur_misses = 0, xur_missing_ms = 0 WHERE id = 1');
    B._reset(); D._useNames(F.NAMES);
    B.seams.sleep = async () => {};
    over = () => null;
    const b = F.bungie((p) => over(p));
    B.seams.fetch = b.fetch; calls = b.calls;
});
after(async () => { for (const t of TABLES) await pool.query(`DELETE FROM ${t}`); await pool.end(); });

const settings = (guild, fields) => pool.query('INSERT INTO destiny_settings SET ?', [{ guild_id: guild, enabled: 1, ...fields }]);
/** Somebody else than the person of the fixtures. */
const person = (id, name) => (p) => (p.includes('SearchDestinyPlayer') ? { response: [{ ...F.card(3, id), bungieGlobalDisplayName: name }] } : null);
const ME = { type: 2, id: F.ME, name: 'Sample Guardian#0042' };

// ── proof ───────────────────────────────────────────────────────────────────────────────────

test('who signed in takes the account over from everybody who typed it, and nobody can type it after that', async () => {
    await L.linkMember(G, BOB, 'Sample Guardian#42');
    await L.linkMember(G2, CLEO, 'Sample Guardian#42');
    over = person('99', 'Other');
    await L.linkMember(G2, ANN, 'Other#42');
    over = () => null; B._reset();
    assert.equal(await S.confirmAccount(ANN, ME), 2);
    assert.deepEqual((await all('SELECT guild_id, user_id, membership_id FROM destiny_links')).map((r) => ({ ...r })),
        [{ guild_id: G2, user_id: ANN, membership_id: F.ME }], 'it also replaces what they had typed themselves');
    assert.equal((await L.linkOf(G2, ANN)).confirmed, true);
    await assert.rejects(L.linkMember(G, BOB, 'Sample Guardian#42'), { message: /Somebody has signed in with Bungie as Sample Guardian#0042, so it is theirs/ });
    assert.equal((await L.linkMember(G, ANN)).confirmed, true);
    over = person('99', 'Other'); B._reset();
    await assert.rejects(L.linkMember(G, ANN, 'Other#42'), { message: /You signed in with Bungie as/ });

    await S.confirmAccount(BOB, ME);   // the last sign-in counts
    assert.equal(await L.linkOf(G, ANN), null);
    assert.equal(await S.accountOfMember(ANN), null);
    await S.forgetAccount(BOB);
    assert.equal(await S.accountOfMember(BOB), null);
});

/** The page of one person. The browser is a header, and its session an object that stays, as express-session would keep it. */
async function site(t) {
    const { default: express } = await import('express');
    const { createLinkBungieRouter } = await import('../dashboard/routes/link-bungie.js');
    const sessions = new Map();
    const app = express();
    app.use((req, res, next) => {
        const [browser, user] = [req.get('x-browser'), req.get('x-user')];
        if (!sessions.has(browser)) sessions.set(browser, { save(cb) { cb(); } });
        req.session = sessions.get(browser);
        req.isAuthenticated = () => !!user;
        req.user = user ? { id: user, guilds: [{ id: G, name: 'Here' }, { id: G2, name: 'There' }] } : undefined;
        res.render = (view, locals) => res.json({ view, ...locals });
        next();
    });
    app.use(createLinkBungieRouter({ isMember: async () => true, limits: false }));
    const http = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => { http.once('listening', resolve); });
    t.after(() => { http.close(); http.closeAllConnections?.(); });
    const go = async (path, { user = ANN, browser = 'a', body = null } = {}) => {
        const headers = { 'x-browser': browser, ...(user ? { 'x-user': user } : {}), ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) };
        const res = await fetch(`http://127.0.0.1:${http.address().port}${path}`, { method: body ? 'POST' : 'GET', redirect: 'manual', headers, ...(body ? { body: new URLSearchParams(body).toString() } : {}) });
        return { to: res.headers.get('location'), ...(res.status === 200 ? await res.json() : {}) };
    };
    return {
        go, sessions, note: async (who) => (await go('/link/bungie', who)).note,
        start: async (guild = '') => new URL((await go('/link/bungie/start', { body: { guild } })).to).searchParams.get('state'),
    };
}

test('signing in: only the browser and the person that began finish it, once, and in time', async (t) => {
    Object.assign(process.env, { BUNGIE_CLIENT_ID: '12345', DASHBOARD_URL: 'https://site.example' });
    t.after(() => { delete process.env.BUNGIE_CLIENT_ID; delete process.env.DASHBOARD_URL; });
    await settings(G); await settings(G2, { enabled: 0 });
    const { go, start, sessions, note } = await site(t);
    const tokens = () => calls.filter((c) => c.path.includes('token')).length;
    assert.equal((await go(`/link/bungie?guild=${G}`, { user: null })).to, `/auth/discord?returnTo=${encodeURIComponent(`/link/bungie?guild=${G}`)}`);

    let asked = 0;
    const refused = async (what, path, who) => {
        const before = tokens();
        await go(path, who);
        assert.match((await note(who)).text, /started somewhere else/, what);
        assert.equal(tokens(), before + (path.includes('code=') ? 1 : 0), `${what}: the code is used up`);
        assert.equal(calls.filter((c) => c.path.includes('GetMemberships')).length, asked, `${what}: and nobody is asked who it was`);
    };
    let state = await start();
    assert.ok(state.length >= 43, '256 bits');
    await refused('another browser', `/link/bungie/callback?code=c&state=${state}`, { browser: 'b' });
    await refused('another person in the same browser', `/link/bungie/callback?code=c&state=${state}`, { user: BOB });
    await refused('after that it is used up', `/link/bungie/callback?code=c&state=${state}`);
    state = await start();
    await refused('a wrong state', '/link/bungie/callback?code=c&state=x');
    await refused('uses the right one up', `/link/bungie/callback?code=c&state=${state}`);
    await refused('no state', '/link/bungie/callback?code=c');
    state = await start();
    sessions.get('a').bungieLink.at -= 11 * 60_000;
    await refused('eleven minutes later', `/link/bungie/callback?code=c&state=${state}`);
    state = await start();
    await go(`/link/bungie/callback?error=access_denied&state=${state}`);
    assert.match((await note()).text, /You cancelled/);
    const used = tokens();

    state = await start(G);
    assert.equal((await go(`/link/bungie/callback?code=c&state=${state}`)).to, '/link/bungie', 'nothing about the person is in the address');
    const page = await go('/link/bungie');
    assert.deepEqual([page.note.ok, page.account.who.name, page.servers.map((s) => [s.name, s.shown])], [true, 'Sample Guardian#0042', [['Here', true]]]);
    assert.equal(tokens(), used + 1);
    asked = 1;
    await refused('the same answer again', `/link/bungie/callback?code=c&state=${state}`);
    assert.doesNotMatch(JSON.stringify([...sessions.values(), ...await all('SELECT * FROM destiny_accounts')]), /token-of-a-test/);

    await go('/link/bungie/servers', { body: { guild: G, show: '0' } });
    assert.equal(await L.linkOf(G, ANN), null);
    assert.ok(await S.accountOfMember(ANN), 'the account stays theirs');
    await go('/link/bungie/servers', { body: { guild: G2, show: '1' } });
    assert.match((await note()).text, /does not use Destiny 2/);
    await go('/link/bungie/servers', { body: { guild: G, show: '1' } });
    assert.equal((await L.linkOf(G, ANN)).confirmed, true);
    await go('/link/bungie/remove', { body: { x: '1' } });
    assert.equal(Number((await one('SELECT (SELECT COUNT(*) FROM destiny_links) + (SELECT COUNT(*) FROM destiny_accounts) AS n')).n), 0);

    delete process.env.BUNGIE_CLIENT_ID;
    assert.equal((await go('/link/bungie/start', { body: { x: '1' } })).to, '/link/bungie');
    assert.match((await note()).text, /not set up on this site yet/);
});

// ── clan roles ──────────────────────────────────────────────────────────────────────────────

/** A server with two members and some roles; what the bot does to the members happens to them. */
function town() {
    const guild = { id: G, available: true, ownerId: OWNER };
    const role = (id, name, bits = [], position = 1) => ({
        id, name, guild, position, editable: position < 50, managed: false, permissions: new PermissionsBitField(bits), comparePositionTo: (o) => position - o.position });
    const everyone = role(G, '@everyone', [], 0);
    guild.roles = { everyone, cache: new Map([everyone, role(CLAN_ROLE, 'Clan'), role(FOUNDERS, 'Founders'), role(MODS, 'Mods', [PermissionFlagsBits.BanMembers]), role(HIGH, 'High', [], 60)].map((r) => [r.id, r])) };
    const has = new Map([ANN, BOB].map((id) => [id, new Set()]));
    const people = new Map([ANN, BOB].map((id) => [id, { id, guild, user: { id }, roles: {
        cache: has.get(id), add: async (r) => { has.get(id).add(r); }, remove: async (r) => { has.get(id).delete(r); } } }]));
    people.set(OWNER, { id: OWNER, guild, user: { id: OWNER }, permissions: new PermissionsBitField(PermissionsBitField.All),
        roles: { highest: role('9', 'Top', [], 99), cache: new Map() } });
    guild.members = { me: { id: '1', permissions: new PermissionsBitField(PermissionsBitField.All), roles: { highest: role('8', 'Bot', [], 50) } }, cache: people, fetch: async (id) => { const p = people.get(typeof id === 'object' ? id.user : id); if (!p) throw Object.assign(new Error('Unknown Member'), { code: 10007 }); return p; } };
    return { guild, guildFor: () => guild, held: has, has: (id) => [...has.get(id)] };
}
const me = (rank = 2) => ({ ...F.member(1, { memberType: rank }), destinyUserInfo: F.card(2, F.ME) });
/** Bungie's answers: the list of the clan (rows, or an answer of its own), and whether the person's own answer names the clan. */
const inClan = (list, own = true) => (p) => {
    if (p.includes('/Members/')) return Array.isArray(list) ? { response: F.page(list) } : list;
    if (!p.includes('/GroupV2/User/')) return null;
    return typeof own === 'boolean' ? { response: { results: own ? [{ member: { memberType: 2 }, group: { groupId: F.CLAN_ID } }] : [], hasMore: false } } : own;
};

async function clanTown({ roles = { all: CLAN_ROLE }, proven = true } = {}) {
    await settings(G, { clan_roles_enabled: 1 });
    await pool.query('INSERT INTO destiny_clans (guild_id, clan_id, name) VALUES (?, ?, ?)', [G, F.CLAN_ID, 'Sample Clan']);
    for (const [rank, id] of Object.entries(roles)) await pool.query('INSERT INTO destiny_clan_roles (guild_id, clan_id, rank_name, role_id) VALUES (?, ?, ?, ?)', [G, F.CLAN_ID, rank, id]);
    if (proven) await S.confirmAccount(ANN, ME);
    await L.linkMember(G, ANN, proven ? null : 'Sample Guardian#42');
    const t = town();
    return { ...t, look: async (o) => {
        over = o ?? over; B._reset();
        await pool.query('UPDATE destiny_api_state SET next_slot_ms = 0, paused_until_ms = 0 WHERE id = 1');
        return R.runRoles(t);
    } };
}

test('clan roles: only for who signed in, by rank, and never one with staff permissions', async () => {
    const t = await clanTown({ proven: false });
    assert.deepEqual(await t.look(inClan([me()])), { given: 0, taken: 0 }, 'a typed name proves nothing');
    await S.confirmAccount(ANN, ME);
    assert.deepEqual(await t.look(), { given: 1, taken: 0 });
    assert.deepEqual(t.has(ANN), [CLAN_ROLE]);
    await pool.query('INSERT INTO destiny_clan_roles (guild_id, clan_id, rank_name, role_id) VALUES ?', [[[G, F.CLAN_ID, 'founder', FOUNDERS], [G, F.CLAN_ID, 'admin', MODS]]]);
    assert.deepEqual(await t.look(inClan([me(5)])), { given: 1, taken: 0 });
    assert.deepEqual(t.has(ANN), [CLAN_ROLE, FOUNDERS]);
    await t.look(inClan([me(3)]));
    assert.ok(!t.has(ANN).includes(MODS), 'being an admin of a clan gives nobody the right to ban');
});

test('a clan role is taken only when their own answer says twice that they are out', async () => {
    const t = await clanTown();
    await t.look(inClan([me()]));
    const still = async (what, o) => {
        await t.look(o); await t.look(o);
        assert.deepEqual(t.has(ANN), [CLAN_ROLE], what);
        assert.equal((await one('SELECT missing_since FROM destiny_role_grants')).missing_since, null, what);
    };
    const others = [F.member(9)];
    await still('missing in the list, but their own answer names the clan', inClan(others));
    await still('the list is not whole', inClan({ response: { results: others, hasMore: true } }, false));
    await still('Bungie does not know the clan', inClan(F.refusal(404, 686), false));
    await still('clans are switched off', inClan(F.refusal(200, 5), false));
    await still('maintenance', inClan(F.refusal(503, 5), false));
    await still('their own answer is an error', inClan(others, F.refusal(500, 3)));
    await still('their own answer is private', inClan(others, F.refusal(500, 1665)));
    await still('their own answer is cut off', inClan(others, { response: { results: [], hasMore: true } }));

    assert.deepEqual(await t.look(inClan(others, false)), { given: 0, taken: 0 });
    assert.deepEqual(t.has(ANN), [CLAN_ROLE], 'the first look only notes it');
    await still('they are back', inClan([me()]));
    await t.look(inClan(others, false));
    assert.deepEqual(await t.look(), { given: 0, taken: 1 });
    assert.deepEqual(t.has(ANN), []);
    assert.equal((await one('SELECT COUNT(*) AS n FROM destiny_role_grants')).n, 0);
});

test('a role somebody already had is not written down and not taken', async () => {
    const t = await clanTown();
    t.held.get(ANN).add(CLAN_ROLE);
    assert.deepEqual(await t.look(inClan([me()])), { given: 0, taken: 0 });
    await t.look(inClan([F.member(9)], false)); await t.look();
    assert.deepEqual(t.has(ANN), [CLAN_ROLE]);
});

test('who takes the account out of the server, or loses it to its owner, loses the role with the next look', async () => {
    const t = await clanTown();
    await t.look(inClan([me()]));
    await S.confirmAccount(BOB, ME);
    assert.deepEqual(await t.look(), { given: 0, taken: 1 });
    await L.linkMember(G, BOB);
    assert.deepEqual(await t.look(), { given: 1, taken: 0 });
    await L.unlinkMember(G, BOB);
    assert.deepEqual(await t.look(), { given: 0, taken: 1 });
    assert.deepEqual([t.has(ANN), t.has(BOB)], [[], []]);
});

test('switched off, nothing happens to the roles until staff decide, and both decisions are kept to', async () => {
    const t = await clanTown();
    await t.look(inClan([me()]));
    await pool.query('UPDATE destiny_settings SET clan_roles_enabled = 0');
    assert.deepEqual(await t.look(inClan([F.member(9)], false)), { given: 0, taken: 0 });
    assert.deepEqual([t.has(ANN), await R.givenCount(G)], [[CLAN_ROLE], 1]);
    await R.settle(G, 'take');
    process.env.BUNGIE_API_KEY = '';   // that needs nothing of Bungie
    assert.deepEqual(await t.look(), { given: 0, taken: 1 });
    process.env.BUNGIE_API_KEY = KEY;
    await pool.query('UPDATE destiny_settings SET clan_roles_enabled = 1');
    await t.look(inClan([me()]));
    await R.settle(G, 'keep');
    await t.look(inClan([F.member(9)], false)); await t.look();
    assert.deepEqual(t.has(ANN), [CLAN_ROLE], 'theirs now');
});

test('choosing roles: which ones, and what becomes of the old one', async () => {
    const t = await clanTown({ roles: {} });
    const save = (roles, old) => R.saveClanRoles(t.guild, OWNER, F.CLAN_ID, roles, old);
    assert.match((await save({ all: MODS })).error, /"Mods" comes with Ban Members\. The bot gives no staff permissions for being in a clan/);
    assert.match((await save({ all: HIGH })).error, /"High" cannot be given/);
    assert.match((await save({ all: G })).error, /everyone/);
    assert.match((await R.saveClanRoles(t.guild, OWNER, '999', { all: CLAN_ROLE })).error, /not in the list any more/);
    assert.match((await R.saveClanRoles(t.guild, BOB, F.CLAN_ID, { all: CLAN_ROLE })).error, /Manage Roles/, 'only somebody who could give it by hand');
    assert.deepEqual(await R.clanRolesOf(G), {});
    assert.deepEqual(await save({ all: CLAN_ROLE }), { saved: true });
    await t.look(inClan([me()]));
    assert.deepEqual(await save({ all: FOUNDERS }), { ask: { count: 1 } });
    assert.deepEqual(await R.clanRolesOf(G), { [F.CLAN_ID]: { all: CLAN_ROLE } }, 'nothing changed until it is said');
    assert.deepEqual(await save({ all: FOUNDERS }, 'take'), { saved: true });
    assert.deepEqual(await t.look(), { given: 1, taken: 1 });
    assert.deepEqual(t.has(ANN), [FOUNDERS]);
    assert.deepEqual(await R.rolesOfClan(G, F.CLAN_ID), [FOUNDERS]);
});

test('who leaves is off the leaderboard at once, and the clan role does not come back with the sticky ones', async () => {
    await L.linkMember(G, ANN, 'Sample Guardian#42');
    await pool.query('UPDATE destiny_links SET raid_clears = 3');
    await pool.query('INSERT INTO destiny_role_grants (guild_id, user_id, role_id) VALUES (?, ?, ?)', [G, ANN, CLAN_ROLE]);
    await pool.query('REPLACE INTO role_persistence (guild_id, user_id, role_ids, left_at) VALUES (?, ?, ?, NOW())', [G, ANN, JSON.stringify([CLAN_ROLE, FOUNDERS])]);
    await L.memberLeft(G, ANN);
    assert.deepEqual(await L.leaderboard(G, 'raids'), []);
    assert.equal((await one('SELECT COUNT(*) AS n FROM destiny_role_grants')).n, 0);
    const { role_ids: kept } = await one('SELECT role_ids FROM role_persistence WHERE guild_id = ? AND user_id = ?', [G, ANN]);
    assert.deepEqual(JSON.stringify(kept).match(/\d{15,}/g), [FOUNDERS]);
    await pool.query('DELETE FROM role_persistence WHERE guild_id = ?', [G]);
});

// ── Xûr ─────────────────────────────────────────────────────────────────────────────────────

test('Xûr: one post for a visit, over restarts and errors, and none for the visit it was switched on in', async () => {
    await settings(G, { xur_enabled: 1, xur_channel_id: ROOM });
    const sent = [];
    const server = ({ fails = false, gone = false } = {}) => {
        const channel = { id: ROOM, name: 'xur', type: 0, permissionsFor: () => ({ has: () => true, missing: () => [] }), send: async (m) => { if (fails) throw new Error('no answer'); sent.push(m.embeds[0].toJSON()); } };
        const guild = { id: G, channels: { cache: new Map(gone ? [] : [[ROOM, channel]]), fetch: async () => null }, members: { me: { id: '1', permissionsIn: () => ({ has: () => true }) } } };
        return { guildFor: () => guild };
    };
    let here = true, broken = null, now = Date.now();
    over = (p) => (p.includes('/Vendors/') ? broken || { response: F.vendors(here) } : null);
    const look = async (where = server()) => { B._reset(); now += 600_000; return P.runXur({ ...where, now }); };
    assert.deepEqual(await look(), { first: 1 });
    assert.deepEqual(await look(), { done: 1 });
    here = false;
    for (let i = 0; i < 3; i++) assert.deepEqual(await look(), { done: 1 });
    here = true;
    assert.deepEqual(await look(), { done: 1 }, 'three answers without him, but only twenty minutes: the same visit');
    here = false;
    for (let i = 0; i < 4; i++) await look();
    assert.deepEqual(await look(), { away: 1 });
    here = true;
    assert.deepEqual(await look(server({ fails: true })), { 'not sent': 1 });
    assert.deepEqual(await look(server({ gone: true })), { 'no channel': 1 });
    assert.deepEqual(await look(), { posted: 1 });
    for (broken of [F.refusal(500, 3), { response: {} }, F.refusal(500, 5)]) await assert.rejects(look());
    broken = null;
    assert.deepEqual(await look(), { done: 1 }, 'an error is not "he left"');
    assert.deepEqual(sent.map((e) => e.title), ['Xûr has arrived']);
    now += 6 * DAY;   // nobody looked for so long that this is another visit
    assert.deepEqual(await look(), { posted: 1 });
    here = false;
    for (let i = 0; i < 4; i++) await look();
    await pool.query('UPDATE destiny_settings SET last_xur = NULL');
    assert.deepEqual(await look(), { first: 1 });
    here = true;
    assert.deepEqual(await look(), { posted: 1 }, 'switched on while he was away: the next visit counts');
    here = false;
    await look(); now += 40 * 60_000; await look();
    here = true;
    assert.deepEqual(await look(), { done: 1 }, 'two answers without him are too few, however far apart');
});

test('the page: roles of a clan, what is asked first, and a decision while they are off', async (t) => {
    const { default: express } = await import('express');
    const { default: routes } = await import('../dashboard/routes/api/features/destiny.js');
    const place = await clanTown({ roles: {} });
    const before = globalThis.botManager;
    globalThis.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, place.guild]]) } }) };
    const app = express().use(express.json());
    app.use('/g/:guildId/destiny', (req, res, next) => { req.user = { id: OWNER }; next(); }, routes);
    const http = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => { http.once('listening', resolve); });
    t.after(() => { globalThis.botManager = before; http.close(); http.closeAllConnections?.(); });
    const ask = async (method, path, body) => {
        const r = await fetch(`http://127.0.0.1:${http.address().port}/g/${G}/destiny${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
        return [r.status, await r.json()];
    };
    const roles = `/clans/${F.CLAN_ID}/roles`;
    assert.deepEqual((await ask('PUT', roles, { roles: { all: MODS } }))[0], 400);
    assert.deepEqual((await ask('PUT', roles, { roles: { all: CLAN_ROLE } }))[0], 200);
    await place.look(inClan([me()]));
    const [, page] = await ask('GET', '/');
    assert.deepEqual([page.given, page.clans[0].roles, page.clans[0].roleProblems, page.links[0].confirmed], [1, { all: CLAN_ROLE }, [], true]);
    let [status, answer] = await ask('PUT', roles, { roles: {} });
    assert.deepEqual([status, answer.ask], [409, { count: 1 }]);
    [status, answer] = await ask('DELETE', `/clans/${F.CLAN_ID}`);
    assert.deepEqual([status, answer.ask], [409, { count: 1 }]);
    assert.equal((await all('SELECT 1 FROM destiny_clans')).length, 1, 'still there');
    assert.equal((await ask('POST', '/roles/settle', {}))[0], 400);
    assert.equal((await ask('DELETE', `/clans/${F.CLAN_ID}`, { old: 'take' }))[0], 200);
    assert.deepEqual(await place.look(), { given: 0, taken: 1 }, 'also when the clan is gone');
    assert.deepEqual(place.has(ANN), []);
});

// ── the second round of the reader ──────────────────────────────────────────────────────────

const grant = () => one('SELECT * FROM destiny_role_grants');

test('until the tables are there, everything says "not ready" and nothing fails', async () => {
    const second = await import('../migrations/794_destiny_signin.js');
    const { default: command } = await import('../commands/games/destiny.js');
    const jobs = await import('../jobs/destiny-scheduler.js');
    await settings(G);
    await second.down(pool);
    try {
        for (const [sub, player] of [['link', 'Sample Guardian#42'], ['profile', null], ['leaderboard', null], ['unlink', null]]) {
            const out = [];
            await command.execute({ guildId: G, user: { id: ANN }, options: { getSubcommand: () => sub, getString: (n) => (n === 'player' ? player : 'raids'), getUser: () => null, getBoolean: () => null },
                reply: async (m) => out.push(m), deferReply: async () => {}, editReply: async (m) => out.push(m) });
            assert.match(out.at(-1).content, sub === 'unlink' ? /no Bungie name linked|not ready yet/ : /Destiny 2 is not ready yet/, sub);
        }
        await jobs.runWeek();
        assert.equal((await R.rolesFromClans(G, ANN)).size, 0);
    } finally { await second.up(pool); }
});

test('quarantine takes the clan role without writing it down, and after the release it depends on the clan', async () => {
    const t = await clanTown();
    await t.look(inClan([me()]));
    assert.deepEqual([...await R.rolesFromClans(G, ANN)], [CLAN_ROLE]);
    const fs = await import('node:fs');
    const handler = fs.readFileSync(new URL('../commands/admin/admin-mod-handler.js', import.meta.url), 'utf8');
    assert.match(handler, /previousRoles = [^;]*!fromClans\.has\(id\)/);
    assert.ok(handler.indexOf('takenAway(guildId, user.id)') > handler.indexOf('member.roles.remove(rolesToRemove'), 'the record goes after the role');
    await pool.query("INSERT INTO quarantined_users (guild_id, user_id, previous_roles, reason, quarantined_by) VALUES (?, ?, '[]', 'x', '1')", [G, ANN]);
    t.held.get(ANN).clear();
    await R.takenAway(G, ANN);
    assert.deepEqual(await t.look(), { given: 0, taken: 0 }, 'not while they are kept out');
    await pool.query('DELETE FROM quarantined_users WHERE guild_id = ?', [G]);
    await t.look(inClan([F.member(9)], false));
    assert.deepEqual(t.has(ANN), [], 'out of the clan meanwhile');
    B._reset();
    await t.look(inClan([me()]));
    assert.deepEqual(t.has(ANN), [CLAN_ROLE]);
});

test('Discord does not answer: the role is tried again, and one somebody gave by hand is never taken', async () => {
    const t = await clanTown();
    const person = t.guild.members.cache.get(ANN), add = person.roles.add;
    person.roles.add = async () => { throw new Error('timeout'); };
    assert.deepEqual(await t.look(inClan([me()])), { given: 0, taken: 0 });
    assert.equal((await grant()).given_at, null);
    person.roles.add = add;
    assert.deepEqual(await t.look(), { given: 1, taken: 0 });
    assert.ok((await grant()).given_at);

    // It was done, and only the answer was lost: seen a moment later.
    await pool.query('DELETE FROM destiny_role_grants'); t.held.get(ANN).clear();
    person.roles.add = async (r) => { await add(r); throw new Error('timeout'); };
    assert.deepEqual(await t.look(), { given: 1, taken: 0 });
    assert.ok((await grant()).given_at);

    // Without an answer, and then somebody gives it by hand.
    await pool.query('DELETE FROM destiny_role_grants'); t.held.get(ANN).clear();
    person.roles.add = async () => { throw new Error('timeout'); };
    await t.look();
    t.held.get(ANN).add(CLAN_ROLE);
    await t.look();
    await t.look(inClan([F.member(9)], false)); await t.look(); await t.look();
    assert.deepEqual(t.has(ANN), [CLAN_ROLE]);

    // The same, and they leave the clan before anybody looked again.
    await pool.query('INSERT INTO destiny_role_grants (guild_id, user_id, role_id) VALUES (?, ?, ?)', [G, ANN, CLAN_ROLE]);
    await t.look(); await t.look();
    assert.deepEqual(t.has(ANN), [CLAN_ROLE]);
    assert.equal(await grant(), undefined);
});

test('back in the server: the link counts again and the role comes at once', async () => {
    const t = await clanTown();
    await L.memberLeft(G, ANN);
    assert.equal(await L.linkOf(G, ANN), null);
    assert.equal(await L.memberBack(G, ANN), true);
    assert.equal(await L.memberBack(G, ANN), false);
    over = inClan([me()]);
    assert.deepEqual(await R.lookAtMember(t.guild, ANN), { given: 1, taken: 0 });
    assert.ok((await L.linkOf(G, ANN)).confirmed);
    const fs = await import('node:fs');
    assert.match(fs.readFileSync(new URL('../events/guildMemberAdd.js', import.meta.url), 'utf8'), /backInDestiny\(member\.guild\.id, member\.id\)\.then\(\(had\) => had && clanRolesFor/);
});

test('without a confirmed account a role goes, also while clan roles are off, and after /privacy delete', async () => {
    for (const gone of [() => S.forgetAccount(ANN), async () => { const { deleteUserData } = await import('../core/privacy-manager.js'); await deleteUserData(ANN); }]) {
        for (const t of TABLES) await pool.query(`DELETE FROM ${t}`);
        const t = await clanTown();
        await t.look(inClan([me()]));
        await pool.query('UPDATE destiny_settings SET enabled = 0, clan_roles_enabled = 0');
        assert.deepEqual(await t.look(), { given: 0, taken: 0 });
        await gone();
        assert.deepEqual(await t.look(), { given: 0, taken: 1 });
        assert.deepEqual(t.has(ANN), []);
    }
});

test('a rank Bungie does not name takes no role of a rank', async () => {
    const t = await clanTown({ roles: { all: CLAN_ROLE, founder: FOUNDERS } });
    await t.look(inClan([me(5)]));
    for (let i = 0; i < 3; i++) await t.look(inClan([me(77)]));
    assert.deepEqual(t.has(ANN), [CLAN_ROLE, FOUNDERS]);
    await t.look(inClan([me(2)])); await t.look();
    assert.deepEqual(t.has(ANN), [CLAN_ROLE], 'a rank it does name counts');
});

test('a clan that no longer exists: nothing happens, the page can say it, and staff decide', async () => {
    const t = await clanTown();
    await t.look(inClan([me()]));
    const gone = (p) => (p.includes('/GroupV2/User/') ? { response: { results: [], hasMore: false } } : p.startsWith('/GroupV2/') ? F.refusal(404, 686) : null);
    await t.look(gone); await t.look(gone);
    assert.deepEqual(t.has(ANN), [CLAN_ROLE]);
    assert.ok((await one('SELECT gone_since FROM destiny_clans')).gone_since);
    assert.equal(await R.givenCount(G, await R.rolesOfClan(G, F.CLAN_ID)), 1);
    await t.look((p) => (p.startsWith('/GroupV2/') && !p.includes('/User/') ? F.refusal(500, 3) : null));
    assert.ok((await one('SELECT gone_since FROM destiny_clans')).gone_since, 'an error is not "it is back"');
    await R.settle(G, 'take', await R.rolesOfClan(G, F.CLAN_ID));
    assert.deepEqual(await t.look(gone), { given: 0, taken: 1 });
    await t.look(inClan([me()]));
    assert.equal((await one('SELECT gone_since FROM destiny_clans')).gone_since, null);
});

test('an account cross save has moved is in no clan and loses nothing; its owner is asked to sign in again', async () => {
    const t = await clanTown();
    await t.look(inClan([me()]));
    const moved = (p) => (p.includes('/Profile/') ? F.refusal(404, 1601) : inClan([F.member(9)], false)(p));
    for (let i = 0; i < 3; i++) await t.look(moved);
    assert.deepEqual(t.has(ANN), [CLAN_ROLE]);
    assert.equal((await L.linkOf(G, ANN)).problem, 'moved');
    await L.readAccount(await one('SELECT * FROM destiny_links'));
    assert.equal((await L.linkOf(G, ANN)).problem, 'moved', 'and it is not moved by its name');
    const { linkedAccounts } = await import('../core/linked-accounts.js');
    assert.match((await linkedAccounts(ANN)).accounts.find((a) => a.key === 'destiny').linked.note, /Sign in with Bungie again/);
});

test('the start is a form, a session that cannot be saved ends in a page, and codes are used up a limited number of times', async (t) => {
    Object.assign(process.env, { BUNGIE_CLIENT_ID: '12345', DASHBOARD_URL: 'https://site.example' });
    t.after(() => { delete process.env.BUNGIE_CLIENT_ID; delete process.env.DASHBOARD_URL; });
    const { go, start, sessions } = await site(t);
    assert.equal((await go('/link/bungie/start')).to, null, 'an address alone starts nothing');
    assert.equal(sessions.get('a').bungieLink, undefined);
    const state = await start();
    sessions.get('a').save = (cb) => cb(new Error('the store is away'));
    const r = await go(`/link/bungie/callback?code=c&state=${state}`);
    assert.equal(r.to, null);
    assert.equal((await all('SELECT * FROM destiny_accounts')).length, 0);
    sessions.get('a').save = (cb) => cb();
    for (let i = 0; i < 40; i++) await go(`/link/bungie/callback?code=c${i}&state=x`, { user: null });
    const tokens = calls.filter((c) => c.path.includes('token'));
    assert.ok(tokens.length > 10 && tokens.length <= 40, String(tokens.length));   // 20 a minute, and a minute may end here
    assert.ok(tokens.some((c) => c.options.body.includes('code=c1&')), 'also of somebody who is not signed in here');
    assert.equal(calls.filter((c) => c.path.includes('GetMemberships')).length, 0);
});

test('the page may send its form on to Bungie, and to nobody else', async (t) => {
    const { default: express } = await import('express');
    const { createLinkBungieRouter } = await import('../dashboard/routes/link-bungie.js');
    const app = express();
    app.use((req, res, next) => { res.setHeader('Content-Security-Policy', "default-src 'self';form-action 'self';object-src 'none'"); req.session = {}; req.isAuthenticated = () => true; req.user = { id: ANN, guilds: [] }; res.render = () => res.end(); next(); });
    app.use(createLinkBungieRouter({ limits: false }));
    const http = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => { http.once('listening', resolve); });
    t.after(() => { http.close(); http.closeAllConnections?.(); });
    const res = await fetch(`http://127.0.0.1:${http.address().port}/link/bungie`);
    assert.equal(res.headers.get('content-security-policy'), "default-src 'self';form-action https://www.bungie.net 'self';object-src 'none'");
});
