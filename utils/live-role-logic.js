/*
 * The leftover-live-role sweep's one decision, kept pure so it is unit-tested.
 * See core/live-role-grants.js for why the sweep exists.
 */

/**
 * What to do with one recorded grant of a live role.
 *   forget  they left the server, or no longer hold the role (someone took it off): drop the record
 *   keep    still tracked in this server: the normal check cycle owns the role and will remove it
 *   remove  not tracked in this server any more: the role was left behind, take it back
 */
export function leftoverAction({ inServer, hasRole, tracked }) {
    if (!inServer || !hasRole) return 'forget';
    return tracked ? 'keep' : 'remove';
}

/**
 * The live role a subscription gives, exactly as core/stream-manager.js picks it: the subscription's own role, else
 * its team's, else the server's. Pure.
 */
export function effectiveLiveRole({ subRoleId, teamRoleId, guildRoleId }) {
    const id = subRoleId || teamRoleId || guildRoleId;
    return id ? String(id) : null;
}

/**
 * Tracked FOR THIS ROLE: the member still has a subscription in the server whose live role is this one. A streamer
 * who stays tracked but whose live role changed (moved to another team, the server or subscription role was changed)
 * keeps the old role forever otherwise: the check cycle only ever adds and removes the CURRENT role (audit 2026-11-22:
 * one server, a role granted 2026-10-13 under team 4 stayed after the streamer's subscription moved to team 8). Pure.
 * @param {string} roleId
 * @param {{ subRoleId?:string|null, teamRoleId?:string|null, guildRoleId?:string|null }[]} subs  the member's subscriptions there
 */
export function trackedForRole(roleId, subs) {
    return (subs || []).some((s) => effectiveLiveRole(s) === String(roleId));
}

/** Discord errors that mean the grant can never be acted on again, so its record should go. */
export function isGoneError(error) {
    return error?.code === 10007 /* Unknown Member */ || error?.code === 10011 /* Unknown Role */;
}
