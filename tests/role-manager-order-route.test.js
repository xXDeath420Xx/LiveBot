import test from 'node:test';
import assert from 'node:assert/strict';

/*
 * Role manager bulk reorder (2026-11-27): the page saves a whole dragged order with one
 * PUT /roles/order. The rules live in planRoleOrder (tests/role-manager-logic.test.js); this pins the
 * route itself: registration order, and what it sends to Discord, against a fake guild.
 */
const { default: router } = await import('../dashboard/routes/api/features/role-manager.js');

const routes = router.stack.filter(l => l.route).map(l => `${Object.keys(l.route.methods).join(',').toUpperCase()} ${l.route.path}`);

test('PUT /roles/order is registered before the /roles/:roleId routes', () => {
    const order = routes.indexOf('PUT /roles/order');
    assert.ok(order >= 0, routes.join(' | '));
    assert.ok(order < routes.indexOf('PATCH /roles/:roleId'), 'literal path first');
});

const G = '100000000000000001';
const r = (n) => `2000000000000000${String(n).padStart(2, '0')}`;
const handler = router.stack.find(l => l.route?.path === '/roles/order' && l.route.methods.put).route.stack[0].handle;

/** A guild shaped like discord.js 14: role.rawPosition is Discord's value, role.position the computed rank. */
function fakeGuild(roles, { actorTop, patch = async () => [], fetchRoles = async () => {} }) {
    const sorted = [...roles].sort((a, b) => b.rawPosition - a.rawPosition || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    const objs = roles.map(x => ({ managed: false, ...x, position: sorted.length - 1 - sorted.indexOf(x) }));
    const botRole = objs.find(o => o.name === 'Bot');
    const yes = { has: () => true };
    return {
        id: G, ownerId: '999999999999999999',
        roles: { cache: { map: (fn) => objs.map(fn), get: (id) => objs.find(o => o.id === id) }, fetch: fetchRoles },
        members: {
            me: { permissions: yes, roles: { highest: botRole } },
            fetch: async (id) => ({ id, permissions: yes, roles: { highest: { position: actorTop } } }),
        },
        client: { rest: { patch } },
    };
}
const mkRes = () => ({ statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });

// raw @everyone 0, A 1, B 1, C 1, Mod 2, Bot 10 (ranks C1 B2 A3 Mod4 Bot5); the actor's top role is Mod.
const tiedRoles = () => [
    { id: r(1), name: 'A', rawPosition: 1 }, { id: r(2), name: 'B', rawPosition: 1 }, { id: r(3), name: 'C', rawPosition: 1 },
    { id: r(4), name: 'Mod', rawPosition: 2 }, { id: r(5), name: 'Bot', rawPosition: 10 }, { id: G, name: '@everyone', rawPosition: 0 },
];
const LIVE = [r(5), r(4), r(1), r(2), r(3), G];   // Discord's order of tiedRoles(): Bot, Mod, A, B, C

test('PUT /roles/order sends raw positions, renumbering tied roles in place', async () => {
    const calls = [];
    const guild = fakeGuild(tiedRoles(), { actorTop: 4, patch: async (route, opts) => { calls.push({ route, opts }); return []; } });
    const res = mkRes();
    await handler({ guildObject: guild, user: { id: '300000000000000001', username: 'mod' }, body: { order: [r(5), r(4), r(3), r(1), r(2), G], base: LIVE } }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].route, `/guilds/${G}/roles`);
    assert.deepEqual(calls[0].opts.body, [{ id: r(4), position: 4 }, { id: r(3), position: 3 }, { id: r(1), position: 2 }]);
    assert.match(calls[0].opts.reason, /Role order changed \(3 roles\) by mod/);
});

test('PUT /roles/order refuses to lift a role above the actor', async () => {
    const calls = [];
    const guild = fakeGuild(tiedRoles(), { actorTop: 4, patch: async () => { calls.push(1); } });
    const res = mkRes();
    await handler({ guildObject: guild, user: { id: '300000000000000001', username: 'mod' }, body: { order: [r(5), r(3), r(4), r(1), r(2), G], base: LIVE } }, res);
    assert.equal(res.statusCode, 403);
    assert.equal(calls.length, 0, 'nothing sent to Discord');
});

test('PUT /roles/order 409s when the page loaded a different order', async () => {
    const calls = [];
    const guild = fakeGuild(tiedRoles(), { actorTop: 4, patch: async () => { calls.push(1); } });
    const res = mkRes();
    await handler({ guildObject: guild, user: { id: '300000000000000001', username: 'mod' }, body: { order: [r(5), r(4), r(3), r(1), r(2), G], base: [r(5), r(4), r(2), r(1), r(3), G] } }, res);
    assert.equal(res.statusCode, 409);
    assert.match(res.body.error, /Roles changed in Discord/);
    assert.equal(calls.length, 0);
});

test('PUT /roles/order still reports success when the refetch after a good PATCH fails', async () => {
    const calls = [];
    const guild = fakeGuild(tiedRoles(), {
        actorTop: 4,
        patch: async () => { calls.push(1); return []; },
        fetchRoles: async () => { throw new Error('gateway hiccup'); },
    });
    const res = mkRes();
    await handler({ guildObject: guild, user: { id: '300000000000000001', username: 'mod' }, body: { order: [r(5), r(4), r(3), r(1), r(2), G], base: LIVE } }, res);
    assert.equal(calls.length, 1);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body, { moved: 3 });
});
