import { Events } from 'discord.js';
import logger from '../utils/logger.js';
import { logInviteDelete } from '../core/log-manager.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';
import { noteInviteDelete } from '../core/invite-cache.js';
import { untrackInvite as untrackTempAccessInvite } from '../core/temp-access-manager.js';
import pool from '../utils/db.js';

export default {
    name: Events.InviteDelete,
    async execute(invite) {
        try {
            const guild = invite.guild;
            if (!guild) return;

            // Only the default bot should ignore guilds with custom bots
            if (invite.client.isDefaultBot && await shouldIgnoreGuild(guild.id)) return;

            // The join log's invite-use snapshot (core/invite-cache.js): a max-uses invite is deleted the
            // moment its last use is taken, so it is kept briefly as a candidate for that join.
            noteInviteDelete(invite);

            // Log to Discord channel. Beside the rest, not before it: the log waits for Discord to say who did it.
            const logged = logInviteDelete(invite).catch((error) => {
                logger.error('[InviteDelete] Error logging invite delete:', { error: error.message, inviteCode: invite.code });
            });

            // Update database - mark invite as deleted/used
            try {
                await pool.execute(
                    `UPDATE invite_tracking SET uses = -1 WHERE guild_id = ? AND invite_code = ?`,
                    [guild.id, invite.code]
                );
                logger.info(`[InviteDelete] Marked invite ${invite.code} as deleted in database`);
            } catch (dbError) {
                logger.warn(`[InviteDelete] Could not update invite in database: ${dbError.message}`);
            }

            // A temporary-access invite that no longer exists can't attribute any
            // more joins. Retiring it here keeps it out of the use-count diff,
            // where a missing code is otherwise read as "just consumed".
            try {
                await untrackTempAccessInvite(guild.id, invite.code);
            } catch (dbError) {
                logger.warn(`[InviteDelete] Could not retire temp-access invite: ${dbError.message}`);
            }
            await logged;

        } catch (error) {
            logger.error('[InviteDelete] Error handling invite delete:', {
                error: error.message,
                stack: error.stack,
                inviteCode: invite?.code
            });
        }
    }
};
