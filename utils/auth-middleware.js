import logger from './logger.js';
import pool from './db.js';
import { isSuperAdmin } from './constants.js';
import { actorIn } from '../core/staff-rights.js';
import { askableServer } from '../dashboard/services/guild-access.js';

/**
 * Middleware to check if user is a super admin
 * Super admins have access to all system controls
 */
export function requireSuperAdmin(req, res, next) {
    if (!req.user) {
        return res.status(401).json({ error: 'Unauthorized - Please log in' });
    }

    if (!isSuperAdmin(req.user.id)) {
        logger.warn(`[Auth] Unauthorized super admin attempt by ${req.user.id} (${req.user.username})`);
        return res.status(403).json({ error: 'Super admin access required' });
    }

    next();
}

/**
 * Middleware to check if user is the bot owner (alias for requireSuperAdmin)
 * Only the bot owner can manage custom bots
 */
export function requireBotOwner(req, res, next) {
    return requireSuperAdmin(req, res, next);
}

/**
 * Middleware to check if user has permission to create custom bots
 * Checks the bot_creator_permissions table
 */
export async function requireBotCreator(req, res, next) {
    if (!req.user) {
        return res.status(401).json({ error: 'Unauthorized - Please log in' });
    }

    try {
        // Check if user has bot creator permissions
        const [rows] = await pool.execute(
            'SELECT can_create_bots, max_bots FROM bot_creator_permissions WHERE user_id = ?',
            [req.user.id]
        );

        if (rows.length === 0 || !rows[0].can_create_bots) {
            logger.warn(`[Auth] User ${req.user.id} (${req.user.username}) attempted to create bot without permission`);
            return res.status(403).json({
                error: 'You do not have permission to create custom bots',
                message: 'Contact the bot owner to request custom bot creator permissions'
            });
        }

        // Attach permission info to request for later use
        req.botCreatorPermissions = rows[0];
        next();
    } catch (error) {
        logger.error('[Auth] Error checking bot creator permissions:', error);
        return res.status(500).json({ error: 'Failed to verify permissions' });
    }
}

/**
 * Middleware to check if user has admin permissions in a guild
 */
export async function requireGuildAdmin(req, res, next) {
    if (!req.user) {
        return res.status(401).json({ error: 'Unauthorized - Please log in' });
    }

    const guildId = req.params.guildId || req.body.guildId;
    if (!guildId) {
        return res.status(400).json({ error: 'Guild ID required' });
    }

    // Check if user has admin permissions in the guild
    const guild = req.user.guilds?.find(g => g.id === guildId);
    if (!guild) {
        return res.status(403).json({ error: 'Guild not found or you are not a member' });
    }

    // Check for Administrator permission (0x8)
    const hasAdmin = (BigInt(guild.permissions) & BigInt(0x8)) === BigInt(0x8);
    if (!hasAdmin) {
        logger.warn(`[Auth] Non-admin user ${req.user.id} attempted to access guild ${guildId}`);
        return res.status(403).json({ error: 'Administrator permission required in this guild' });
    }

    next();
}

/**
 * Has one of our bots been in this server, or has somebody else given it one? Then the list from somebody's sign-in decides nothing
 * about it. When the database does not answer: yes, as not knowing is never a yes to the person who asks.
 */
async function servedBefore(guildId, userId) {
    try {
        const [rows] = await pool.execute(
            `SELECT 1 FROM guilds WHERE guild_id = ?
             UNION ALL SELECT 1 FROM guild_bot_mapping WHERE guild_id = ? AND (assigned_by IS NULL OR assigned_by <> ?) LIMIT 1`, [guildId, guildId, userId]);
        return rows.length > 0;
    } catch (error) {
        logger.error('[Auth] Could not look up a server:', error);
        return true;
    }
}

/**
 * Middleware to check if user is either bot owner or guild admin
 */
export async function requireBotOwnerOrGuildAdmin(req, res, next) {
    if (!req.user) {
        return res.status(401).json({ error: 'Unauthorized - Please log in' });
    }

    const guildId = req.params.guildId || req.body.guildId;

    // Super admin has full access
    if (isSuperAdmin(req.user.id)) {
        return next();
    }

    // Check guild admin permissions
    if (!guildId) {
        return res.status(400).json({ error: 'Guild ID required' });
    }

    const guild = req.user.guilds?.find(g => g.id === guildId);
    if (!guild) {
        return res.status(403).json({ error: 'Guild not found or you are not a member' });
    }

    const hasAdmin = (BigInt(guild.permissions) & BigInt(0x8)) === BigInt(0x8);
    if (!hasAdmin) {
        return res.status(403).json({ error: 'Insufficient permissions' });
    }

    // That list is from the sign-in. Whoever has left since, or is no administrator any more, decides nothing here. It is all there is
    // to go by only for a server none of our bots has ever been in, which gets its first one.
    const here = askableServer(guildId);
    if (here.guild) {
        if (!(await actorIn(here.guild, req.user.id))?.free) {
            return res.status(403).json({ error: 'You need the Administrator permission in that server. If you have it, try again in a moment.' });
        }
    } else if (here.status === 503 || await servedBefore(guildId, req.user.id)) {
        return res.status(here.status).json({ error: here.error });
    }

    next();
}

export default {
    requireSuperAdmin,
    requireBotOwner,
    requireBotCreator,
    requireGuildAdmin,
    requireBotOwnerOrGuildAdmin
};
