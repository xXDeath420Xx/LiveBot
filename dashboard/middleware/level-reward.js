/**
 * Adding a level reward (POST /manage/:guildId/add-role-reward). The bot gives that role to everybody who reaches the level, so
 * only one the person could give by hand gets through (core/reward-roles.js). The Leveling page asks with fetch and shows the
 * sentence next to its button; a plain form gets it on the address.
 */
import { refuseReward } from '../../core/reward-roles.js';

export async function levelRewardGuard(req, res, next) {
    const level = Number(req.body?.level);
    const problem = Number.isInteger(level) && level >= 1 && level <= 1000
        ? await refuseReward(req.guildObject, req.user.id, req.body?.role_id)
        : 'Enter a level from 1 to 1000.';
    if (!problem) return next();
    if (req.xhr) return res.status(400).json({ success: false, error: problem });
    return res.redirect(`/manage/${req.params.guildId}?page=leveling&error=${encodeURIComponent(problem)}`);
}
