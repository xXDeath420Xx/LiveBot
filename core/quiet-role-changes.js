/*
 * Role changes the bot makes many times a day by itself: a role somebody has while they are in a voice channel (core/voice-roles.js). The
 * role log and the action log leave them out (core/log-manager.js logMemberRoleUpdate), or they would bury the changes people make.
 * Kept in memory only: the bot that changes a role is also the one Discord tells about it, a moment later.
 */
const QUIET_MS = 60_000;
const until = new Map();   // `${guildId}:${userId}:${roleId}` -> ms
const key = (...ids) => ids.join(':');

/** Say it before the change is sent: Discord's event can arrive before its answer. */
export function quietRoleChange(guildId, userId, roleId) {
    const now = Date.now();
    if (until.size > 1000) for (const [k, t] of until) if (t < now) until.delete(k);
    until.set(key(guildId, userId, roleId), now + QUIET_MS);
}

export const isQuietRoleChange = (guildId, userId, roleId) => (until.get(key(guildId, userId, roleId)) ?? 0) > Date.now();
