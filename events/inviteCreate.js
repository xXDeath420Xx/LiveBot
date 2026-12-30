import { Events, AuditLogEvent } from 'discord.js';
import logger from '../utils/logger.js';
import pool from '../utils/db.js';
import { logInviteCreate } from '../core/log-manager.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';
import { noteInviteCreate } from '../core/invite-cache.js';

/** "30 minutes", "1 hour", "7 days" — for the DMs, which state the server's actual limit. */
function describeSeconds(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const unit = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
    if (s >= 86400 && s % 86400 === 0) return unit(s / 86400, 'day');
    if (s >= 3600 && s % 3600 === 0) return unit(s / 3600, 'hour');
    return unit(Math.max(1, Math.round(s / 60)), 'minute');
}

export default {
    name: Events.InviteCreate,
    async execute(invite) {
        try {
            const guild = invite.guild;
            if (!guild) return;

            // Only the default bot should ignore guilds with custom bots
            if (invite.client.isDefaultBot && await shouldIgnoreGuild(guild.id)) return;

            const inviter = invite.inviter;
            const channel = invite.channel;

            // The join log's invite-use snapshot (core/invite-cache.js).
            noteInviteCreate(invite);

            // Log to Discord channel. Beside the invite rules below, not before them: the log waits for Discord to say who did it.
            logInviteCreate(invite).catch((error) => {
                logger.error('[InviteCreate] Error logging invite create:', { error: error.message, inviteCode: invite.code });
            });

            // Check if this guild has an invite policy
            const [policies] = await pool.execute(
                'SELECT * FROM invite_policy WHERE guild_id = ?',
                [guild.id]
            );

            // Always log the invite creation to database for tracking
            try {
                await pool.execute(
                    `INSERT INTO invite_tracking (guild_id, invite_code, inviter_id, uses, created_at)
                     VALUES (?, ?, ?, 0, NOW())
                     ON DUPLICATE KEY UPDATE inviter_id = VALUES(inviter_id), uses = 0`,
                    [guild.id, invite.code, inviter?.id || 'unknown']
                );
                logger.info(`[InviteCreate] Logged invite to database: ${invite.code}`, {
                    guildId: guild.id,
                    inviterId: inviter?.id,
                    maxUses: invite.maxUses,
                    maxAge: invite.maxAge
                });
            } catch (dbError) {
                logger.warn(`[InviteCreate] Could not log invite to database: ${dbError.message}`);
            }

            if (policies.length === 0 || !policies[0].single_use_only) {
                return; // No policy or single_use_only not enabled
            }

            const policy = policies[0];

            // Check if inviter has an allowed role (staff or verified)
            let isAllowedToCreateInvites = false;
            if (inviter && !inviter.bot) {
                try {
                    const member = await guild.members.fetch(inviter.id);

                    // Check for staff permissions
                    const isStaff = member.permissions.has('ManageGuild') ||
                        member.permissions.has('ManageMessages') ||
                        member.permissions.has('Administrator');

                    if (isStaff) {
                        isAllowedToCreateInvites = true;
                    } else if (policy.allowed_roles) {
                        // Check for verified roles from policy
                        try {
                            const allowedRoles = JSON.parse(policy.allowed_roles);
                            isAllowedToCreateInvites = member.roles.cache.some(
                                role => allowedRoles.includes(role.id)
                            );
                        } catch (e) {
                            // Fallback to verified_role_id
                            if (policy.verified_role_id) {
                                isAllowedToCreateInvites = member.roles.cache.has(policy.verified_role_id);
                            }
                        }
                    } else if (policy.verified_role_id) {
                        isAllowedToCreateInvites = member.roles.cache.has(policy.verified_role_id);
                    }
                } catch (e) {
                    logger.debug(`[InviteCreate] Could not fetch member ${inviter.id}: ${e.message}`);
                }
            }

            // Check if invite violates policy
            const maxAgeSeconds = policy.max_age_seconds || 604800; // 7 days default
            const violatesPolicy =
                invite.maxUses !== 1 || // Not single use
                invite.maxAge === 0 || // Never expires
                invite.maxAge > maxAgeSeconds; // Expires too far in future

            if (!violatesPolicy) {
                logger.info(`[InviteCreate] Compliant invite created: ${invite.code}`, {
                    guildId: guild.id,
                    inviterId: inviter?.id,
                    maxUses: invite.maxUses,
                    maxAge: invite.maxAge,
                    isAllowed: isAllowedToCreateInvites
                });
                return;
            }

            // If user is not allowed to create invites at all, just delete without replacement
            if (!isAllowedToCreateInvites) {
                logger.warn(`[InviteCreate] Unauthorized invite creation attempt: ${invite.code}`, {
                    guildId: guild.id,
                    inviterId: inviter?.id
                });

                try {
                    await invite.delete('User not authorized to create invites');

                    if (inviter && !inviter.bot) {
                        try {
                            await inviter.send(
                                `🔒 **Invite Creation Denied**\n\n` +
                                `Your invite link for **${guild.name}** was deleted because it didn't meet the server's invite policy.\n\n` +
                                `Invites here must be single-use and expire within ${describeSeconds(policy.max_age_seconds || 604800)}.`
                            );
                        } catch (dmError) {
                            logger.debug(`[InviteCreate] Could not DM inviter: ${dmError.message}`);
                        }
                    }
                } catch (deleteError) {
                    logger.error(`[InviteCreate] Could not delete unauthorized invite: ${deleteError.message}`);
                }
                return;
            }

            logger.warn(`[InviteCreate] Non-compliant invite detected: ${invite.code}`, {
                guildId: guild.id,
                inviterId: inviter?.id,
                maxUses: invite.maxUses,
                maxAge: invite.maxAge
            });

            // Delete the non-compliant invite
            await invite.delete('Enforcing single-use invite policy');

            // Create a compliant replacement invite
            if (channel) {
                const newInvite = await channel.createInvite({
                    maxUses: 1,
                    maxAge: maxAgeSeconds,
                    unique: true,
                    reason: `Replacement invite (original by ${inviter?.tag || 'unknown'} violated policy)`
                });

                // Log the replacement invite
                try {
                    await pool.execute(
                        `INSERT INTO invite_tracking (guild_id, invite_code, inviter_id, uses, created_at)
                         VALUES (?, ?, ?, 0, NOW())
                         ON DUPLICATE KEY UPDATE inviter_id = VALUES(inviter_id), uses = 0`,
                        [guild.id, newInvite.code, inviter?.id || 'unknown']
                    );
                } catch (dbError) {
                    logger.warn(`[InviteCreate] Could not log replacement invite: ${dbError.message}`);
                }

                logger.info(`[InviteCreate] Created replacement invite: ${newInvite.code}`, {
                    guildId: guild.id,
                    originalCode: invite.code,
                    newCode: newInvite.code
                });

                // Try to DM the inviter about the replacement
                if (inviter && !inviter.bot) {
                    try {
                        await inviter.send(
                            `🔒 **Invite Policy Notice**\n\n` +
                            `Your invite link \`${invite.code}\` for **${guild.name}** was replaced because it didn't meet the server's invite policy.\n\n` +
                            `**Server Policy:**\n` +
                            `• All invites must be single-use\n` +
                            `• All invites must expire within ${describeSeconds(maxAgeSeconds)}\n\n` +
                            `**Your new invite link:**\n` +
                            `https://discord.gg/${newInvite.code}\n\n` +
                            `This invite is single-use and will expire in ${describeSeconds(maxAgeSeconds)}.`
                        );
                    } catch (dmError) {
                        // User has DMs disabled, that's fine
                        logger.debug(`[InviteCreate] Could not DM inviter: ${dmError.message}`);
                    }
                }
            }

        } catch (error) {
            logger.error('[InviteCreate] Error enforcing invite policy:', {
                error: error.message,
                stack: error.stack,
                inviteCode: invite?.code
            });
        }
    }
};
