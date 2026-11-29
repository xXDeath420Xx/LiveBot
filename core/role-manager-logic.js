/**
 * Role Manager — pure rules behind the dashboard's Roles page
 * (dashboard/routes/api/features/role-manager.js). No Discord or DB access here, so every
 * hierarchy decision is unit-tested (tests/role-manager-logic.test.js).
 *
 * Who may touch a role:
 *   - never @everyone (except permission edits) and never a managed role (bots, boosts,
 *     integrations — Discord assigns those itself);
 *   - the bot only below its own highest role;
 *   - the person only below THEIR highest role, unless they own the server. The dashboard
 *     gate only proves Manage Server, so without this a moderator could hand themselves
 *     a role above their own — something Discord's own UI never allows.
 *
 * Role history comes from audit_logs (MEMBER_ROLES_ADDED / MEMBER_ROLES_REMOVED, written by
 * core/log-manager.js with metadata.roleIds) replayed in id order.
 */

import { PermissionFlagsBits } from 'discord.js';

/** Permissions worth flagging on the role list — the ones that make a role "staff". */
export const KEY_PERMISSIONS = [
    'Administrator', 'ManageGuild', 'ManageRoles', 'ManageChannels', 'BanMembers',
    'KickMembers', 'ModerateMembers', 'ManageMessages', 'MentionEveryone', 'ManageWebhooks',
];

export const MAX_ROLE_NAME = 100;

/**
 * The authority a request acts with.
 *   ownerOrBypass — server owner, or a super-admin acting through the bot: limited only by the bot.
 *   top           — the actor's highest role position (ignored when ownerOrBypass).
 */
export function actorAuthority({ isOwner = false, isSuperAdmin = false, topPosition = 0 } = {}) {
    return { ownerOrBypass: !!(isOwner || isSuperAdmin), top: Number(topPosition) || 0 };
}

/**
 * Can this role be edited / assigned / deleted by the bot on this actor's behalf?
 * @param {{id:string, position:number, managed:boolean}} role
 * @param {{guildId:string, botTop:number, actor:{ownerOrBypass:boolean, top:number}}} ctx
 * @returns {{ ok: boolean, reason?: string }}
 */
export function canManageRole(role, { guildId, botTop, actor }) {
    if (!role) return { ok: false, reason: 'That role no longer exists.' };
    if (role.id === guildId) return { ok: false, reason: '@everyone is held by every member and cannot be assigned.' };
    if (role.managed) return { ok: false, reason: 'Managed by an integration or bot — Discord assigns it itself.' };
    if (role.position >= botTop) return { ok: false, reason: "At or above the bot's highest role." };
    if (!actor.ownerOrBypass && role.position >= actor.top) {
        return { ok: false, reason: 'At or above your own highest role.' };
    }
    return { ok: true };
}

/** Discord's own order, top first: higher RAW position first; equal raw positions sort the older (lower) id higher. */
function byDiscordOrder(a, b) {
    if (a.rawPosition !== b.rawPosition) return b.rawPosition - a.rawPosition;
    const x = BigInt(a.id), y = BigInt(b.id);
    return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * The order (ids, top to bottom) Discord would show after applying `moves` to the raw positions.
 * @param {Array<{id:string, rawPosition:number}>} live
 * @param {Array<{id:string, position:number}>} moves
 */
export function simulateRolePositions(live, moves) {
    const next = new Map(moves.map(m => [m.id, m.position]));
    return live.map(r => ({ id: r.id, rawPosition: next.has(r.id) ? next.get(r.id) : r.rawPosition }))
        .sort(byDiscordOrder).map(r => r.id);
}

export const ORDER_NO_ROOM = "Discord has several of these roles stored at the same position and there's no room under the bot's role to renumber them. Move the bot's role higher in Server Settings → Roles, then try again.";
export const ORDER_NOT_EXACT = "Discord wouldn't keep that order exactly, so nothing was saved. Reload the page and try again.";

/**
 * Turn a requested role order (every role id, top to bottom) into the raw position changes to send to
 * Discord in one PATCH /guilds/{id}/roles.
 *
 * discord.js 14's role.position is a computed rank; role.rawPosition is what Discord stores, and ties
 * are common (many roles at raw 1). So the plan works on rawPosition: every role below the bot's
 * highest role (except @everyone) gets the value m - j (j = its index among the m roles other than
 * @everyone in the requested order, so the lowest gets 1) when its raw value differs, including managed
 * roles and roles above the actor, which keep their place. Sending only the moved roles would mix new values with old tied ones and could lift a role above the actor's own.
 * Nothing at or above the bot's highest role is ever in the body (the bot can't sort those). Before
 * returning, the result is simulated the way Discord sorts and must equal the requested order exactly.
 *
 * @everyone (raw 0) never moves and is left out of every comparison: guilds with other roles at raw 0 have
 * it above those in Discord's order, so the body may carry it anywhere.
 *
 * Refuses: a malformed list (400), a stale or partial one, or a `base` (the order the page loaded) that is
 * not Discord's order now (409), a moved role that canManageRole() locks (403; locked roles are compared by
 * their place among the roles other than @everyone), no room under the bot's raw position, or a simulated
 * result that differs (422).
 * @param {Array<{id:string, name:string, position:number, rawPosition:number, managed:boolean}>} live
 *        every role incl. @everyone; position = discord.js computed rank (for canManageRole), rawPosition = Discord's value
 * @param {unknown} order requested ids, top to bottom (untrusted request body)
 * @param {{guildId:string, botTop:number, actor:{ownerOrBypass:boolean, top:number}}} ctx botTop is the computed rank
 * @param {unknown} base the live order (ids, top to bottom) the request was built on (untrusted request body)
 * @returns {{ ok: true, moves: Array<{id:string, position:number}> } | { ok: false, status: number, error: string }}
 */
export function planRoleOrder(live, order, ctx, base) {
    if (!Array.isArray(order) || !order.every(id => typeof id === 'string') || new Set(order).size !== order.length) {
        return { ok: false, status: 400, error: 'Send the full role order.' };
    }
    const byId = new Map(live.map(r => [r.id, r]));
    const stale = { ok: false, status: 409, error: 'Roles changed in Discord — reload the page and try again.' };
    if (order.length !== byId.size || !order.every(id => byId.has(id))) return stale;
    const liveOrder = [...live].sort(byDiscordOrder);
    if (!byId.has(ctx.guildId)) return stale;
    if (!Array.isArray(base) || base.length !== liveOrder.length || !liveOrder.every((r, i) => r.id === base[i])) return stale;
    // @everyone never moves (raw 0) and may sit anywhere in Discord's order: roles at raw 0 rank below it. So every
    // check below works on the other roles only; where the body puts @everyone is ignored.
    const want = order.filter(id => id !== ctx.guildId);
    const liveRest = liveOrder.filter(r => r.id !== ctx.guildId);
    const liveIndex = new Map(liveRest.map((r, i) => [r.id, i]));
    for (let j = 0; j < want.length; j++) {
        const role = byId.get(want[j]);
        const check = canManageRole(role, ctx);
        if (!check.ok && liveIndex.get(role.id) !== j) return { ok: false, status: 403, error: `"${role.name}" can't be moved: ${check.reason}` };
    }
    // The bot's highest role has rank ctx.botTop, i.e. this index of Discord's full order (top first). Everything
    // under it in the requested order is numbered m, m-1 ... 1 from the bottom (above @everyone's 0).
    const botRole = liveOrder[liveOrder.length - 1 - ctx.botTop];
    const botJ = botRole && botRole.id !== ctx.guildId ? want.indexOf(botRole.id) : want.length;
    const botRaw = botJ < want.length ? botRole.rawPosition : 0;
    const m = want.length;
    const moves = [];
    for (let j = botJ + 1; j < m; j++) {
        const role = byId.get(want[j]);
        const position = m - j;
        if (position !== role.rawPosition) moves.push({ id: role.id, position });
    }
    if (moves.some(mv => mv.position >= botRaw)) return { ok: false, status: 422, error: ORDER_NO_ROOM };
    const result = simulateRolePositions(live, moves).filter(id => id !== ctx.guildId);
    if (!result.every((id, j) => id === want[j])) return { ok: false, status: 422, error: ORDER_NOT_EXACT };
    return { ok: true, moves };
}

/** Names of the KEY_PERMISSIONS set in a permission bitfield (bigint or string). */
export function keyPermissions(bits) {
    let value;
    try { value = BigInt(bits ?? 0); } catch { return []; }
    if (value & PermissionFlagsBits.Administrator) return ['Administrator'];
    return KEY_PERMISSIONS.filter(name => value & PermissionFlagsBits[name]);
}

/**
 * Validate a role edit from the page. Only the fields present are changed.
 * @returns {{ patch: object } | { error: string }}
 */
export function validateRoleEdit(body, { resolveColor, resolvePermissions }) {
    const patch = {};
    const b = body || {};

    if (b.name !== undefined) {
        const name = String(b.name).trim();
        if (!name) return { error: 'A role needs a name.' };
        if (name.length > MAX_ROLE_NAME) return { error: `Role names are capped at ${MAX_ROLE_NAME} characters.` };
        patch.name = name;
    }
    if (b.color !== undefined) {
        const c = resolveColor(b.color === null ? '' : b.color);
        if (c.error) return { error: c.error };
        patch.color = c.color;
    }
    if (b.hoist !== undefined) patch.hoist = !!b.hoist;
    if (b.mentionable !== undefined) patch.mentionable = !!b.mentionable;
    if (b.permissions !== undefined) {
        if (!Array.isArray(b.permissions)) return { error: 'Permissions must be a list.' };
        const p = resolvePermissions(b.permissions);
        if (p.error) return { error: p.error };
        patch.permissions = p.perms;
    }
    if (!Object.keys(patch).length) return { error: 'Nothing to change.' };
    return { patch };
}

/**
 * A permission edit may only add bits the actor could grant themselves. Bits the role
 * already has are kept even if the actor lacks them (removing is always allowed), so an
 * edit can't silently strip something the editor never touched.
 *
 * @param {string[]} requested   flag names the role should end up with
 * @param {string[]} current     flag names the role has now
 * @param {(name:string)=>boolean} actorMayGrant
 * @returns {{ final: string[], refused: string[] }}
 */
export function mergePermissionEdit(requested, current, actorMayGrant) {
    const have = new Set(current);
    const final = [];
    const refused = [];
    for (const name of new Set(requested)) {
        if (have.has(name) || actorMayGrant(name)) final.push(name);
        else refused.push(name);
    }
    return { final, refused };
}

/**
 * Replay a member's role events to find what they held when they last left.
 *
 * @param {Array<{id:number, event_type:string, metadata:any, timestamp:any}>} events
 *        This member's audit_logs rows, any order.
 * @returns {{ leftAt: any, roleIds: string[] } | null}  null if no leave is on record.
 */
export function rolesAtLastLeave(events) {
    const sorted = [...(events || [])].sort((a, b) => Number(a.id) - Number(b.id));
    const held = new Set();
    let last = null;
    for (const e of sorted) {
        if (e.event_type === 'GUILD_MEMBER_LEAVE') {
            last = { leftAt: e.timestamp, roleIds: [...held] };
            held.clear();
            continue;
        }
        const ids = roleIdsOf(e.metadata);
        if (e.event_type === 'MEMBER_ROLES_ADDED') ids.forEach(id => held.add(id));
        else if (e.event_type === 'MEMBER_ROLES_REMOVED') ids.forEach(id => held.delete(id));
    }
    return last;
}

/** metadata.roleIds from an audit_logs row (JSON string or already-parsed object). */
export function roleIdsOf(metadata) {
    let m = metadata;
    if (typeof m === 'string') { try { m = JSON.parse(m); } catch { return []; } }
    const ids = m?.roleIds;
    return Array.isArray(ids) ? ids.map(String).filter(id => /^\d{15,25}$/.test(id)) : [];
}

/** X-Audit-Log-Reason must be plain ASCII — em-dashes and emoji make Discord 400. */
export function auditReason(text) {
    return String(text ?? '').replace(/[^\x20-\x7E]/g, '').slice(0, 400) || 'Role Manager (dashboard)';
}
