import test from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits } from 'discord.js';
import {
    actorAuthority, canManageRole, keyPermissions, validateRoleEdit, mergePermissionEdit,
    rolesAtLastLeave, roleIdsOf, auditReason, planRoleOrder, simulateRolePositions,
} from '../core/role-manager-logic.js';
import { resolveColor, resolvePermissions } from '../core/bulk-role-creator.js';

const G = '100000000000000001';
const r = (n) => `2000000000000000${String(n).padStart(2, '0')}`;
const role = (n, position, extra = {}) => ({ id: r(n), position, managed: false, ...extra });

test('authority: owner and super-admin are limited only by the bot', () => {
    assert.deepEqual(actorAuthority({ isOwner: true, topPosition: 3 }), { ownerOrBypass: true, top: 3 });
    assert.deepEqual(actorAuthority({ isSuperAdmin: true }), { ownerOrBypass: true, top: 0 });
    assert.deepEqual(actorAuthority({ topPosition: '7' }), { ownerOrBypass: false, top: 7 });
    assert.deepEqual(actorAuthority(), { ownerOrBypass: false, top: 0 });
});

test('hierarchy: below both the bot and the actor, never managed or @everyone', () => {
    const ctx = { guildId: G, botTop: 20, actor: actorAuthority({ topPosition: 10 }) };
    assert.equal(canManageRole(role(1, 9), ctx).ok, true);
    assert.match(canManageRole(role(2, 10), ctx).reason, /your own highest role/, 'equal to the actor is refused');
    assert.match(canManageRole(role(3, 15), ctx).reason, /your own highest role/);
    assert.match(canManageRole(role(4, 20), ctx).reason, /bot's highest role/);
    assert.match(canManageRole(role(5, 2, { managed: true }), ctx).reason, /Managed/);
    assert.match(canManageRole({ id: G, position: 0, managed: false }, ctx).reason, /@everyone/);
    assert.equal(canManageRole(undefined, ctx).ok, false);
});

test('hierarchy: the owner (or super-admin) can go up to just under the bot', () => {
    const ctx = { guildId: G, botTop: 20, actor: actorAuthority({ isOwner: true, topPosition: 1 }) };
    assert.equal(canManageRole(role(1, 19), ctx).ok, true);
    assert.equal(canManageRole(role(2, 20), ctx).ok, false);
});

test('key permissions: Administrator collapses the rest; junk is empty', () => {
    const adminBits = PermissionFlagsBits.Administrator | PermissionFlagsBits.BanMembers;
    assert.deepEqual(keyPermissions(adminBits), ['Administrator']);
    assert.deepEqual(keyPermissions(String(PermissionFlagsBits.BanMembers | PermissionFlagsBits.ManageMessages)), ['BanMembers', 'ManageMessages']);
    assert.deepEqual(keyPermissions(PermissionFlagsBits.SendMessages), []);
    assert.deepEqual(keyPermissions('not-a-number'), []);
});

test('edit validation: only fields present, names trimmed and bounded', () => {
    const deps = { resolveColor, resolvePermissions };
    assert.deepEqual(validateRoleEdit({ name: '  Mods ' }, deps), { patch: { name: 'Mods' } });
    assert.deepEqual(validateRoleEdit({ color: null, hoist: 1 }, deps), { patch: { color: 0, hoist: true } });
    assert.deepEqual(validateRoleEdit({ color: '#ff0000' }, deps).patch, { color: 0xff0000 });
    assert.deepEqual(validateRoleEdit({ permissions: ['banmembers'] }, deps).patch, { permissions: ['BanMembers'] });
    assert.match(validateRoleEdit({ name: '   ' }, deps).error, /needs a name/);
    assert.match(validateRoleEdit({ name: 'x'.repeat(101) }, deps).error, /100/);
    assert.match(validateRoleEdit({ color: 'nope' }, deps).error, /colour/);
    assert.match(validateRoleEdit({ permissions: 'BanMembers' }, deps).error, /list/);
    assert.match(validateRoleEdit({ permissions: ['Fly'] }, deps).error, /Unknown/);
    assert.match(validateRoleEdit({}, deps).error, /Nothing/);
});

test('permission edits: can always keep or drop, can only ADD what the actor may grant', () => {
    const may = (name) => name === 'SendMessages';
    assert.deepEqual(
        mergePermissionEdit(['BanMembers', 'SendMessages', 'Administrator'], ['BanMembers'], may),
        { final: ['BanMembers', 'SendMessages'], refused: ['Administrator'] },
    );
    assert.deepEqual(mergePermissionEdit([], ['Administrator'], () => false), { final: [], refused: [] }, 'removing is allowed');
});

test('roles at last leave: replays adds/removes in id order, resets on each leave', () => {
    const ev = (id, event_type, ids = [], timestamp = `t${id}`) => ({ id, event_type, metadata: JSON.stringify({ roleIds: ids }), timestamp });
    const events = [
        ev(9, 'GUILD_MEMBER_LEAVE'),          // the latest leave — out of order on purpose
        ev(1, 'GUILD_MEMBER_JOIN'),
        ev(2, 'MEMBER_ROLES_ADDED', [r(1), r(2)]),
        ev(3, 'MEMBER_ROLES_REMOVED', [r(1)]),
        ev(4, 'GUILD_MEMBER_LEAVE'),
        ev(5, 'GUILD_MEMBER_JOIN'),
        ev(6, 'MEMBER_ROLES_ADDED', [r(3)]),
        ev(7, 'MEMBER_ROLES_ADDED', [r(4), r(3)]),
        ev(8, 'MEMBER_ROLES_REMOVED', [r(4)]),
    ];
    assert.deepEqual(rolesAtLastLeave(events), { leftAt: 't9', roleIds: [r(3)] });
    assert.deepEqual(rolesAtLastLeave(events.filter(e => e.id <= 4)), { leftAt: 't4', roleIds: [r(2)] });
    assert.equal(rolesAtLastLeave(events.filter(e => e.id < 4)), null, 'never left');
    assert.equal(rolesAtLastLeave([]), null);
});

test('role ids from metadata: string or object, junk dropped', () => {
    assert.deepEqual(roleIdsOf(JSON.stringify({ roleIds: [r(1), 'x', 5] })), [r(1)]);
    assert.deepEqual(roleIdsOf({ roleIds: [r(2)] }), [r(2)]);
    assert.deepEqual(roleIdsOf('{broken'), []);
    assert.deepEqual(roleIdsOf(null), []);
});

test('audit reasons are ASCII-only and bounded', () => {
    assert.equal(auditReason('Role edited by bübba — via dashboard 🎉'), 'Role edited by bbba  via dashboard ');
    assert.equal(auditReason('x'.repeat(500)).length, 400);
    assert.equal(auditReason('🎉'), 'Role Manager (dashboard)');
});

// discord.js 14: role.rawPosition is Discord's stored value (ties are common); role.position is a computed rank
// (raw desc, ties: lower id higher, @everyone 0). ranked() derives the rank the same way.
const rr = (n, raw, extra = {}) => ({ id: r(n), name: `R${n}`, rawPosition: raw, managed: false, ...extra });
const everyone = () => ({ id: G, name: '@everyone', rawPosition: 0, managed: false });
const ranked = (list) => {
    const sorted = [...list].sort((a, b) => b.rawPosition - a.rawPosition || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    return list.map(x => ({ ...x, position: sorted.length - 1 - sorted.indexOf(x) }));
};
const live = () => ranked([
    rr(5, 5, { name: 'Bot' }), rr(4, 4, { name: 'Mods' }), rr(3, 3, { name: 'VIP' }),
    rr(2, 2, { name: 'Twitch Sub', managed: true }), rr(1, 1, { name: 'Member' }), everyone(),
]);
const owner = { guildId: G, botTop: 5, actor: actorAuthority({ isOwner: true }) };
// The page sends the order it loaded as `base`; by default that is the live order.
const planIt = (l, order, ctx, base = simulateRolePositions(l, [])) => planRoleOrder(l, order, ctx, base);

test('order: unchanged order sends nothing', () => {
    assert.deepEqual(planIt(live(), [r(5), r(4), r(3), r(2), r(1), G], owner), { ok: true, moves: [] });
});

test('order: swapping two movable roles sends both', () => {
    assert.deepEqual(planIt(live(), [r(5), r(4), r(1), r(2), r(3), G], owner).moves,
        [{ id: r(1), position: 3 }, { id: r(3), position: 1 }]);
});

test('order: bad body is 400', () => {
    for (const bad of [null, 'x', [1, 2], [r(5), r(5), r(4), r(3), r(2), r(1), G]]) assert.equal(planIt(live(), bad, owner).status, 400);
});

test('order: set mismatch is 409', () => {
    assert.equal(planIt(live(), [r(5), r(4), r(3), r(2), G], owner).status, 409);
    assert.equal(planIt(live(), [r(5), r(4), r(3), r(2), r(1), r(9), G], owner).status, 409);
    assert.match(planIt(live(), [r(5), r(4), r(3), r(2), G], owner).error, /Roles changed in Discord/);
});

test('order: @everyone may be sent anywhere; it never moves', () => {
    assert.deepEqual(planIt(live(), [r(5), r(4), r(3), r(2), G, r(1)], owner), { ok: true, moves: [] });
    assert.equal(planIt(live(), [r(5), r(4), r(3), r(2), r(1)], owner).status, 409, '@everyone must be in the list');
});

test('order: locked roles cannot move', () => {
    assert.match(planIt(live(), [r(4), r(5), r(3), r(2), r(1), G], owner).error, /"Bot" can't be moved: At or above the bot's highest role/);
    assert.match(planIt(live(), [r(5), r(4), r(2), r(3), r(1), G], owner).error, /"Twitch Sub" can't be moved: Managed/);
    assert.equal(planIt(live(), [r(4), r(5), r(3), r(2), r(1), G], owner).status, 403);
});

test('order: actor top and above stay locked for a non-owner', () => {
    const mod = { guildId: G, botTop: 5, actor: actorAuthority({ topPosition: 4 }) };
    assert.match(planIt(live(), [r(5), r(3), r(4), r(2), r(1), G], mod).error, /"Mods" can't be moved: At or above your own highest role/);
    assert.equal(planIt(live(), [r(5), r(4), r(1), r(2), r(3), G], mod).ok, true);
});

// Review 2026-11-27: raw @everyone 0, A 1, B 1, C 1, Mod 2, Bot 10 -> ranks C1 B2 A3 Mod4 Bot5. Sending computed
// ranks for the moved roles only (C=3, A=2, B=1) left Mod at raw 2, so C landed ABOVE the actor's own top role.
test('order: tied raw positions cannot lift a role above the actor (escalation case)', () => {
    const tied = ranked([rr(1, 1, { name: 'A' }), rr(2, 1, { name: 'B' }), rr(3, 1, { name: 'C' }), rr(4, 2, { name: 'Mod' }), rr(5, 10, { name: 'Bot' }), everyone()]);
    assert.deepEqual(tied.map(x => [x.name, x.position]), [['A', 3], ['B', 2], ['C', 1], ['Mod', 4], ['Bot', 5], ['@everyone', 0]]);
    const mod = { guildId: G, botTop: 5, actor: actorAuthority({ topPosition: 4 }) };
    const wanted = [r(5), r(4), r(3), r(1), r(2), G];   // C dragged to just under Mod
    const plan = planIt(tied, wanted, mod);
    assert.equal(plan.ok, true, plan.error);
    assert.deepEqual(plan.moves, [{ id: r(4), position: 4 }, { id: r(3), position: 3 }, { id: r(1), position: 2 }], 'Mod is renumbered in place');
    assert.deepEqual(simulateRolePositions(tied, plan.moves), wanted, 'Discord ends up with exactly the requested order');
    const oldBug = simulateRolePositions(tied, [{ id: r(3), position: 3 }, { id: r(1), position: 2 }, { id: r(2), position: 1 }]);
    assert.ok(oldBug.indexOf(r(3)) < oldBug.indexOf(r(4)), 'the old body put C above Mod; the simulation sees it');
});

test('order: a save among tied roles renumbers them and succeeds', () => {
    const tied = ranked([rr(1, 1, { name: 'A' }), rr(2, 1, { name: 'B' }), rr(3, 1, { name: 'C' }), rr(5, 10, { name: 'Bot' }), everyone()]);
    const ctx = { guildId: G, botTop: 4, actor: actorAuthority({ isOwner: true }) };
    const wanted = [r(5), r(3), r(1), r(2), G];
    const plan = planIt(tied, wanted, ctx);
    assert.deepEqual(plan, { ok: true, moves: [{ id: r(3), position: 3 }, { id: r(1), position: 2 }] });
    assert.deepEqual(simulateRolePositions(tied, plan.moves), wanted);
});

test('order: managed roles below the bot are renumbered but keep their place', () => {
    const tied = ranked([rr(1, 1, { name: 'A' }), rr(2, 1, { name: 'Sub', managed: true }), rr(3, 1, { name: 'C' }), rr(5, 10, { name: 'Bot' }), everyone()]);
    const ctx = { guildId: G, botTop: 4, actor: actorAuthority({ isOwner: true }) };
    // live: Bot, A, Sub, C. Swap A and C around the managed Sub.
    const plan = planIt(tied, [r(5), r(3), r(2), r(1), G], ctx);
    assert.deepEqual(plan.moves, [{ id: r(3), position: 3 }, { id: r(2), position: 2 }]);
    assert.ok(!plan.moves.some(m => m.id === r(5) || m.id === G), 'never the bot role or @everyone');
});

test('order: no room under the bot raw position is refused', () => {
    const tied = ranked([rr(1, 1, { name: 'A' }), rr(2, 1, { name: 'B' }), rr(3, 1, { name: 'C' }), rr(5, 2, { name: 'Bot' }), everyone()]);
    const ctx = { guildId: G, botTop: 4, actor: actorAuthority({ isOwner: true }) };
    const res = planIt(tied, [r(5), r(2), r(1), r(3), G], ctx);
    assert.equal(res.status, 422);
    assert.match(res.error, /no room under the bot's role/);
});

test('order: simulation follows Discord (raw desc, ties lower id first)', () => {
    const l = [rr(1, 1), rr(2, 1), rr(3, 2), everyone()];
    assert.deepEqual(simulateRolePositions(l, []), [r(3), r(1), r(2), G]);
    assert.deepEqual(simulateRolePositions(l, [{ id: r(2), position: 5 }]), [r(2), r(3), r(1), G]);
});

test('order: base must equal the live order (409, same copy)', () => {
    const wanted = [r(5), r(4), r(1), r(2), r(3), G];
    const stale = [r(5), r(3), r(4), r(2), r(1), G];   // same ids, but Discord's order changed since the page loaded
    for (const base of [stale, undefined, null, 'x', [r(5)]]) {
        const res = planRoleOrder(live(), wanted, owner, base);
        assert.equal(res.status, 409, String(base));
        assert.match(res.error, /Roles changed in Discord — reload the page and try again\./);
    }
    assert.equal(planRoleOrder(live(), wanted, owner, [r(5), r(4), r(3), r(2), r(1), G]).ok, true);
});

// Re-review 2026-11-27: roles at raw 0 besides @everyone rank BELOW it (ties: lower id first, and the guild id is
// the oldest), so @everyone is not last in Discord's order. Moving @everyone to the bottom in a crafted body freed a
// slot and the index-based lock check was fooled: R0 ended above the actor's top role R3.
const rawZeroGuild = () => ranked([
    rr(1, 11, { name: 'R1' }), rr(2, 8, { name: 'R2' }), everyone(), rr(3, 0, { name: 'R3' }), rr(4, 0, { name: 'R0' }),
]);
test('order: moving @everyone cannot fool the lock check (raw-0 roles)', () => {
    const l = rawZeroGuild();
    assert.deepEqual(simulateRolePositions(l, []), [r(1), r(2), G, r(3), r(4)], 'Discord order: @everyone above the raw-0 roles');
    const actor = { guildId: G, botTop: 4, actor: actorAuthority({ topPosition: l.find(x => x.name === 'R3').position }) };
    const res = planIt(l, [r(1), r(2), r(4), r(3), G], actor);
    assert.equal(res.status, 403, JSON.stringify(res));
    assert.match(res.error, /"R3" can't be moved: At or above your own highest role/);
});

test('order: a normal drag saves in a guild with raw-0 roles', () => {
    const l = ranked([rr(5, 11, { name: 'Bot' }), rr(1, 8, { name: 'A' }), everyone(), rr(2, 0, { name: 'B' }), rr(3, 0, { name: 'C' })]);
    const ctx = { guildId: G, botTop: 4, actor: actorAuthority({ isOwner: true }) };
    const wanted = [r(5), r(1), G, r(3), r(2)];   // the page keeps @everyone where Discord has it; C dragged above B
    const plan = planIt(l, wanted, ctx);
    assert.deepEqual(plan, { ok: true, moves: [{ id: r(1), position: 3 }, { id: r(3), position: 2 }, { id: r(2), position: 1 }] });
    assert.deepEqual(simulateRolePositions(l, plan.moves), [r(5), r(1), r(3), r(2), G], 'same order, @everyone back at the bottom');
});
