/**
 * Whether members can earn XP in a server right now, for the messages a level gate shows. A gate stays in force while
 * leveling is off (it is there to keep new accounts out), but "chat around and earn XP" is then advice nobody can
 * follow, so the four gates say LEVELS_OFF_NOTE instead:
 *   events/streamSignupTracker.js, core/reaction-role-manager.js, core/channel-post-rules.js, core/self-promo-handler.js
 * core/settings-agreement.js tells the admins about the same mismatch on the overview.
 */
export const LEVELS_OFF_NOTE = 'Levels are not being earned in this server right now, so ask a moderator.';

/** false only when leveling is known to be off; no leveling manager or a failed lookup changes no message. */
export async function levelsEarned(client, guildId) {
    const lm = client?.levelingManager;
    if (typeof lm?.isEnabledForGuild !== 'function') return true;
    try {
        return (await lm.isEnabledForGuild(guildId)) !== false;
    } catch {
        return true;
    }
}

export default { levelsEarned, LEVELS_OFF_NOTE };
