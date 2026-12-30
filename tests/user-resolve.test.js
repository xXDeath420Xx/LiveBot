import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createUserLookup } from '../core/user-lookup.js';
import { resolvePeople, membersOf, ownersOf, namesFor, nameOf, nameOfThing, withNames } from '../core/user-resolve.js';
import router from '../dashboard/routes/api/features/user-resolve.js';

/*
 * core/user-resolve.js: names for ids. One member request for all of them, a capped lookup for people who left, and nothing
 * at all for a channel, a role or an emoji (the Action log asked Discord about each one, twice, and took 40 seconds).
 */
// The lookup's own timers do not keep a process alive.
const awake = setInterval(() => {}, 1000);
test.after(() => clearInterval(awake));

const G = '100000000000000001';
const [ANA, BEN, GONE] = ['400000000000000001', '400000000000000002', '400000000000000003'];
const [CHAT, MOD, WAVE, OLD] = ['300000000000000001', '200000000000000001', '600000000000000001', '300000000000000009'];

function setup({ fails = false } = {}) {
    const asked = { members: [], users: [] };
    const person = (id, username, nick) => ({ id, displayName: nick || username, displayAvatarURL: () => `${id}.png`, user: { id, username, displayAvatarURL: () => `${id}.png` } });
    const there = new Map([[ANA, person(ANA, 'ana', 'Ana B')], [BEN, person(BEN, 'ben')]]);
    const members = { cache: new Map(), fetch: async ({ user }) => { asked.members.push(user); if (fails) throw new Error('too slow'); for (const id of user) if (there.has(id)) members.cache.set(id, there.get(id)); } };
    const client = { users: { cache: new Map() } };
    const guild = { id: G, name: 'Maple', client, members, channels: { cache: new Map([[CHAT, { name: 'general' }]]) }, roles: { cache: new Map([[MOD, { name: 'Moderator' }], [G, { name: '@everyone' }]]) }, emojis: { cache: new Map([[WAVE, { name: 'wave' }]]) } };
    const lookup = createUserLookup({ fetchUser: async (c, id) => { asked.users.push(id); if (id === GONE) return { id, username: 'gone', displayAvatarURL: () => 'g.png' }; throw Object.assign(new Error('Unknown User'), { code: 10013 }); } });
    return { asked, client, guild, opts: { lookup, waitMs: 500 } };
}

test('people: one request for everybody who is not known yet, and who left is looked up', async () => {
    const { asked, client, guild, opts } = setup();
    const { users, pending } = await resolvePeople(guild, client, [ANA, BEN, GONE], opts);
    assert.deepEqual(asked, { members: [[ANA, BEN, GONE]], users: [GONE] });
    assert.deepEqual([ANA, BEN, GONE].map((id) => [nameOf(users[id]), users[id].left]), [['Ana B', undefined], ['ben', undefined], ['gone', true]]);
    assert.deepEqual(pending, []);
    await resolvePeople(guild, client, [ANA, BEN], opts);
    assert.equal(asked.members.length, 1, 'known now');
    // Without a server, and when Discord does not answer in time, nobody is said to have left.
    assert.equal((await resolvePeople(null, client, [GONE], opts)).users[GONE].left, undefined);
    const slow = setup({ fails: true });
    const r = await resolvePeople(slow.guild, slow.client, [GONE], slow.opts);
    assert.deepEqual([nameOf(r.users[GONE]), r.users[GONE].left], ['gone', undefined]);
});

test('any number of people: 100 to a request, and nobody who is there is said to have left because the member cache is full', async () => {
    const { asked, client, guild, opts } = setup();
    const ids = Array.from({ length: 250 }, (_, i) => String(400000000000001000n + BigInt(i)));
    const member = (id) => ({ id, displayName: `n${id.slice(-3)}`, displayAvatarURL: () => `${id}.png`, user: { id, username: `u${id.slice(-3)}` } });
    // The bots keep 200 members of a server in memory: the ones that were there first go first.
    guild.members.cache = new class extends Map { set(id, m) { if (this.size >= 200) this.delete(this.keys().next().value); return super.set(id, m); } }();
    for (const id of ids.slice(0, 40)) guild.members.cache.set(id, member(id));
    guild.members.fetch = async ({ user }) => { asked.members.push(user); const got = new Map(user.map((id) => [id, member(id)])); for (const m of got.values()) guild.members.cache.set(m.id, m); return got; };
    const { users, members } = await resolvePeople(guild, client, ids, opts);
    assert.deepEqual(asked.members.map((a) => a.length), [100, 100, 10], 'without the 40 in memory');
    assert.deepEqual(ids.filter((id) => !users[id].inServer || users[id].left || !members.has(id)), []);
    assert.deepEqual(asked.users, []);
});

test('Discord does not answer in time: the page goes on, and nobody is said to have left', async () => {
    const { client, guild, opts } = setup();
    guild.members.fetch = () => new Promise(() => {});
    guild.members.cache.set(ANA, { id: ANA, displayName: 'Ana B', user: { id: ANA, username: 'ana' } });
    const { members, complete } = await membersOf(guild, [ANA, BEN, 'no id'], { fetchMs: 10 });
    assert.deepEqual([[...members.keys()], complete], [[ANA], false]);
    const { users } = await resolvePeople(guild, client, [ANA, GONE], { ...opts, fetchMs: 10 });
    assert.deepEqual([nameOf(users[ANA]), nameOf(users[GONE]), users[GONE].left], ['Ana B', 'gone', undefined]);
});

test('owners: from the memory of the bot that serves each server, one lookup for the others', async () => {
    const { asked, client, opts } = setup();
    const own = { id: '100000000000000002', ownerId: ANA, members: { cache: new Map() }, client: { users: { cache: new Map([[ANA, { id: ANA, username: 'ana', globalName: 'Ana' }]]) } } };
    const other = { id: '100000000000000003', ownerId: GONE, members: { cache: new Map() }, client: { users: { cache: new Map() } } };
    const owners = await ownersOf([own, other, { id: '100000000000000004' }], client, opts);
    assert.deepEqual(Object.entries(owners).map(([g, o]) => [g.slice(-1), o.id, nameOf(o)]), [['2', ANA, 'Ana'], ['3', GONE, 'gone']]);
    assert.deepEqual(asked, { members: [], users: [GONE] });
});

test('a reply: the name in the server, and "Unknown User" for somebody nobody knows', async () => {
    const { client, guild } = setup();
    client.users.fetch = async () => { throw Object.assign(new Error('Unknown User'), { code: 10013 }); };
    const name = await namesFor(guild, client, [ANA, BEN, '400000000000000404']);
    assert.deepEqual([ANA, BEN, '400000000000000404'].map(name), ['Ana B', 'ben', 'Unknown User']);
});

test('things in the server have a name without asking anybody', () => {
    const { guild } = setup();
    assert.deepEqual([CHAT, MOD, G, WAVE, OLD, null].map((id) => nameOfThing(guild, id)), ['#general', '@Moderator', '@everyone', ':wave:', null, null]);
    assert.equal(nameOfThing(null, CHAT), null);
});

test('the log: names for people, channels and roles, and no request for a thing that is gone', async () => {
    const { asked, client, guild, opts } = setup();
    const rows = [
        { id: 1, event_type: 'CHANNEL_UPDATE', user_id: ANA, target_id: CHAT, moderator_id: null },
        { id: 2, event_type: 'CHANNEL_DELETE', user_id: ANA, target_id: OLD, moderator_id: null, old_value: 'old-chat' },
        { id: 3, event_type: 'ROLE_CREATE', user_id: BEN, target_id: MOD, moderator_id: null },
        { id: 4, event_type: 'MEMBER_ROLES_ADDED', user_id: ANA, target_id: BEN, moderator_id: ANA },
        { id: 5, event_type: 'GUILD_MEMBER_KICK', user_id: ANA, target_id: GONE, moderator_id: ANA },
        { id: 6, event_type: 'COMMAND_USAGE', user_id: BEN, target_id: null, moderator_id: null },
        { id: 7, event_type: 'INVITE_CREATE', user_id: BEN, target_id: 'zzU6aK4', moderator_id: null },
    ];
    const out = await withNames(guild, client, rows, opts);
    assert.deepEqual(out.map((r) => [r.userName, r.targetName, r.target?.id ?? null]), [
        ['Ana B', '#general', null], ['Ana B', null, null], ['ben', '@Moderator', null], ['Ana B', 'ben', BEN], ['Ana B', 'gone', GONE], ['ben', null, null], ['ben', null, null],
    ]);
    assert.deepEqual([out[4].moderatorName, out[4].target.left, out[1].old_value], ['Ana B', true, 'old-chat']);
    assert.equal(asked.members.length, 1, 'one request for the whole page');
    assert.deepEqual([...asked.members[0]].sort(), [ANA, BEN, GONE]);
    assert.deepEqual(asked.users, [GONE], 'nobody is asked who a deleted channel is');
});

test('GET /users/resolve answers with the same people, and says what is still being looked up', async (t) => {
    const { guild } = setup();
    const app = express();
    app.use((req, _res, next) => { req.guildObject = guild; next(); });
    app.use('/users', router);
    const server = http.createServer(app).listen(0, '127.0.0.1');
    t.after(() => server.close());
    await new Promise((r) => server.once('listening', r));
    guild.client.users.fetch = () => new Promise(() => {});   // Discord does not answer
    const get = async (ids) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/users/resolve?ids=${ids}`); return [r.headers.get('cache-control'), await r.json()]; };
    const [kept, known] = await get(`${ANA},${BEN}`);
    assert.deepEqual([kept, known.users[ANA].displayName, known.pending], ['private, max-age=60', 'Ana B', undefined]);
    const [now, open] = await get(GONE);
    assert.deepEqual([now, open.pending], ['no-store', [GONE]]);
    assert.ok(open.retryAfterMs > 0);
});
