/**
 * GET /api/guilds/:guildId/given-roles : what to say next to a list of roles the bot gives by itself (public/js/cf-given-roles.js), for the
 * person who looks. The same questions as saving one of these settings (dashboard/services/given-roles.js, core/reward-roles.js).
 *
 *   { mine: null | why this person can give no role at all,
 *     roles: { <id>: { no: why they cannot give this one, never: why nobody can where everybody gets it, power: what comes with it,
 *                      kept: { quarantine: why the bot does not give it to somebody it keeps out, mute: ..., ... } } } }
 * Only roles with something to say are in it.
 */
import express from 'express';
import logger from '../../../../utils/logger.js';
import { KEPT_OUT, cannotGive, keptOutProblem, powerWarning } from '../../../../core/reward-roles.js';
import { actorIn, refuseAction, refuseRole } from '../../../../core/staff-rights.js';

const router = express.Router({ mergeParams: true });

router.get('/', async (req, res) => {
    try {
        const guild = req.guildObject;
        if (!guild) return res.status(404).json({ error: 'The bot is not in this server.' });
        const actor = await actorIn(guild, req.user.id);
        const mine = refuseAction(actor, 'role');
        const roles = {};
        for (const role of guild.roles.cache.values()) {
            if (role.id === guild.id || role.managed) continue;
            const power = powerWarning(role) || null;
            const note = { no: mine ? null : refuseRole(actor, role), never: power ? cannotGive(role, { noStaff: true }) : null, power };
            if (power) note.kept = Object.fromEntries(Object.keys(KEPT_OUT).map((what) => [what, keptOutProblem(role, what).line]));
            if (note.no || note.never || note.power) roles[role.id] = note;
        }
        res.json({ mine, roles });
    } catch (error) {
        logger.error('[API given-roles] could not be worked out', { guildId: req.params.guildId, error: error.message });
        res.status(500).json({ error: 'Could not look at the roles. Try again in a moment.' });
    }
});

export default router;
