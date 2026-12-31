import {
    PermissionsBitField,
    ChannelType,
    EmbedBuilder
} from 'discord.js';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import * as actions from '../../core/member-actions.js';
import { logInfraction, getModerationSettings, postPublicAction } from '../../core/moderation-manager.js';
import { caseRef } from '../../core/infraction-cases.js';
import { MessageContextAdapter } from '../../core/message-context-adapter.js';
import { parseTimeToSeconds, parseTimeToMs as parseDuration } from '../../utils/timeParser.js';
import { isProtectedFromBanCommands } from '../../utils/owner-protection.js';
import { themeColor } from '../../core/guild-theme.js';
import { TEMP_BAN_LIMITS, TEMP_ROLE_LIMITS, parseModerationDuration, unixSeconds } from '../../core/timed-moderation-logic.js';
import { grantTempRole, cancelTempRole } from '../../core/timed-moderation-manager.js';
import { lockChannel, unlockChannel } from '../../core/lockdown-manager.js';
import { describeStateForHumans } from '../../core/lockdown-state.js';
import { postModNote } from '../../core/mod-log-notes.js';
import { actorIn, refuseAction, refusePostBy } from '../../core/staff-rights.js';
import { releaseFromQuarantine, releaseText, savedRoleIds, shutOut } from '../../core/quarantine.js';
import { keptOutProblem } from '../../core/reward-roles.js';
import { rolesFromVoice } from '../../core/voice-roles.js';
import { rolesFromClans, takenAway } from '../../core/destiny/roles.js';
import { logFeatureEvent, userLabel } from '../../core/feature-log.js';
import { pingsIn, pingsOf } from '../../core/ping-rules.js';
// Every reason below is read through reasonOption, so /modreason aliases expand here as they do in /ban (H-713).
import { reasonOption, expandReason } from '../../core/moderation-aliases.js';

const { protectedText, refusedBy } = actions;

/**
 * /admin opens with Manage Server, which is not the right to purge or to quarantine somebody of a higher rank: ask what Discord
 * would ask (core/staff-rights.js). Replies and returns true when the person may not do it.
 */
async function refuseActor(interaction, action, member = null) {
    const why = await refusedBy(interaction, action, member);
    if (!why) return false;
    logger.info(`[Moderation] Refused ${action}: ${why}`, { guildId: interaction.guild.id, actor: interaction.user.id, target: member?.id ?? null });
    await interaction.editReply(why);
    return true;
}

/*
 * Warnings, timeouts, kicks and bans are done by core/member-actions.js, for the buttons on the dashboard too: who may, whom not,
 * the case, the message to the member and the logs. Here is only what belongs to a command: its options and its answer.
 */

/** Answer the person privately; then the public line in the channel, when the Moderation page has it on (off by default). */
async function answer(interaction, action, user, reason, out) {
    await interaction.editReply(out.ok ? { embeds: [new EmbedBuilder().setColor(themeColor(interaction.guildId, 'success')).setDescription(out.text)] } : out.text);
    if (out.line) await postPublicAction(interaction, action, user, reason, out.line);
}

/** "permanent" (or perm / forever / never) given as a ban duration: no timer, even with a server default. */
const PERMANENT_WORDS = /^(perm|permanent|forever|never)$/i;

export async function handleBan(interaction) {
    await interaction.deferReply({ ephemeral: true });

    const user = interaction.options.getUser('user');
    const reason = await reasonOption(interaction);
    // Optional length → a temporary ban. Without one the server's default ban length applies (Moderation page).
    const length = interaction.options.getString('duration')?.trim();
    let duration = length && PERMANENT_WORDS.test(length) ? 'permanent' : null;
    if (length && !duration) {
        duration = parseModerationDuration(length, TEMP_BAN_LIMITS);
        if (!duration.ok) return interaction.editReply(duration.error);
    }
    await answer(interaction, 'ban', user, reason, await actions.ban(interaction, user, { reason, duration }));
}

export async function handleUnban(interaction) {
    await interaction.deferReply({ ephemeral: true });

    const reason = await reasonOption(interaction);
    const out = await actions.unban(interaction, interaction.options.getString('user-id'), { reason });
    await answer(interaction, 'unban', out.user, reason, out);
}

export async function handleKick(interaction) {
    await interaction.deferReply({ ephemeral: true });

    const user = interaction.options.getUser('user');
    const reason = await reasonOption(interaction);
    await answer(interaction, 'kick', user, reason, await actions.kick(interaction, user, { reason }));
}

export async function handleMute(interaction) {
    const durationStr = interaction.options.getString('duration');
    const typed = interaction instanceof MessageContextAdapter;
    const off = /^off$/i.test(durationStr?.trim() ?? '');   // instead of a length: end the timeout
    if (off && !typed) return handleUnmute(interaction);
    await interaction.deferReply({ ephemeral: true });

    const user = interaction.options.getUser('user');
    let reason = await reasonOption(interaction);
    if (off && !reason) return handleUnmute(interaction);   // typed, "off" can also begin the reason: `!mute @member off topic`

    let ms = durationStr ? parseDuration(durationStr) : null;
    if (!ms) {
        // No length (or, for a prefix command, a first word that is not a length): the server's default
        // timeout length from the Moderation page. That first word then belongs to the reason.
        const { defaultMuteMinutes } = await getModerationSettings(interaction.guild.id);
        const usable = defaultMuteMinutes && (!durationStr || typed);
        if (!usable) {
            return interaction.editReply(durationStr
                ? 'Invalid duration format. Use formats like `10m`, `2h`, `1d`.'
                : 'Give a duration like `10m`, `2h` or `1d`, or set a default timeout length on the dashboard\'s Moderation page.');
        }
        if (durationStr) reason = [durationStr, reason].filter(Boolean).join(' ');
        // `!mute @member gh`: the word taken as a length was the reason, so expand the reason it became.
        if (durationStr) reason = await expandReason(interaction.guildId ?? interaction.guild?.id, reason);
        ms = defaultMuteMinutes * 60_000;
    }
    // A longer time was cut to what Discord allows (utils/timeParser.js): say so, or "for 28 days" reads like a mistake.
    const cut = !!durationStr && (parseDuration(durationStr, null) ?? 0) > ms;
    await answer(interaction, 'mute', user, reason, await actions.timeout(interaction, user, { ms, reason, cut }));
}

export async function handleUnmute(interaction) {
    await interaction.deferReply({ ephemeral: true });

    const user = interaction.options.getUser('user');
    const reason = await reasonOption(interaction);
    await answer(interaction, 'unmute', user, reason, await actions.endTimeout(interaction, user, { reason }));
}

export async function handleWarn(interaction) {
    await interaction.deferReply({ ephemeral: true });

    const user = interaction.options.getUser('user');
    const reason = await reasonOption(interaction);
    await answer(interaction, 'warn', user, reason, await actions.warn(interaction, user, { reason }));
}

export async function handleClearInfractions(interaction) {
    await interaction.deferReply({ ephemeral: true });

    const targetUser = interaction.options.getUser('user');
    const reason = await reasonOption(interaction);

    try {
        const [result] = await pool.execute(
            'DELETE FROM infractions WHERE guild_id = ? AND user_id = ?',
            [interaction.guild.id, targetUser.id]
        );

        if (result.affectedRows > 0) {
            await logInfraction(interaction, targetUser, 'ClearInfractions', reason);

            const replyEmbed = new EmbedBuilder()
                .setColor(themeColor(interaction.guildId, 'success'))
                .setDescription(`Successfully cleared all ${result.affectedRows} infractions for ${targetUser.tag}.`);

            await interaction.editReply({ embeds: [replyEmbed] });
        } else {
            await interaction.editReply(`${targetUser.tag} has no infractions to clear.`);
        }

    } catch (error) {
        logger.error('[Clear Infractions Command] Error', { error: error.message, stack: error.stack });
        await interaction.editReply('An error occurred while trying to clear this user\'s history.');
    }
}

export async function handleHistory(interaction) {
    await interaction.deferReply({ ephemeral: true });

    const targetUser = interaction.options.getUser('user');
    // Typed, everybody in the channel can read the answer, and notes are for staff only.
    const kinds = interaction instanceof MessageContextAdapter ? " AND type <> 'Note'" : '';

    const [infractions] = await pool.execute(
        `SELECT id, case_number, moderator_id, type, reason, created_at FROM infractions WHERE guild_id = ? AND user_id = ?${kinds} ORDER BY created_at DESC, id DESC LIMIT 10`,
        [interaction.guild.id, targetUser.id]
    );

    if (infractions.length === 0) {
        return interaction.editReply(`${targetUser.tag} has a clean record.`);
    }

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'primary'))
        .setAuthor({ name: `Moderation History for ${targetUser.tag}`, iconURL: targetUser.displayAvatarURL() })
        .setDescription(infractions.map(inf =>
            `**${caseRef(inf)} | ${inf.type}** - <t:${Math.floor(new Date(inf.created_at).getTime() / 1000)}:R>\n` +
            `**Moderator:** <@${inf.moderator_id}>\n` +
            `**Reason:** ${inf.reason}`
        ).join('\n\n'));

    await interaction.editReply({ embeds: [embed] });
}

export async function handlePurge(interaction) {
    await interaction.deferReply({ ephemeral: true });

    const amount = interaction.options.getInteger('amount');
    const filter = interaction.options.getString('filter');
    const targetUser = interaction.options.getUser('user');
    const searchText = interaction.options.getString('text');
    const channel = interaction.channel;

    if (!channel.isTextBased() || channel.isDMBased()) {
        return interaction.editReply('This command can only be used in text-based guild channels.');
    }
    if (await refuseActor(interaction, 'purge')) return;

    if (filter === 'user' && !targetUser) {
        return interaction.editReply('You must specify a user when using the "User" filter.');
    }
    if (filter === 'text' && !searchText) {
        return interaction.editReply('You must specify text to search for when using the "Contains Text" filter.');
    }

    try {
        const fetchedMessages = await channel.messages.fetch({ limit: amount });
        let messagesToDelete;

        switch (filter) {
            case 'all':
                messagesToDelete = fetchedMessages;
                break;
            case 'user':
                messagesToDelete = fetchedMessages.filter(msg => msg.author.id === targetUser.id);
                break;
            case 'bots':
                messagesToDelete = fetchedMessages.filter(msg => msg.author.bot);
                break;
            case 'text':
                messagesToDelete = fetchedMessages.filter(msg => msg.content.toLowerCase().includes(searchText.toLowerCase()));
                break;
            case 'links':
                messagesToDelete = fetchedMessages.filter(msg => /https?:\/\/[^\s]+/g.test(msg.content));
                break;
            case 'files':
                messagesToDelete = fetchedMessages.filter(msg => msg.attachments.size > 0);
                break;
            default:
                messagesToDelete = fetchedMessages;
        }

        if (messagesToDelete.size === 0) {
            return interaction.editReply('No messages found matching the specified filter.');
        }

        const deleted = await channel.bulkDelete(messagesToDelete, true);
        void logFeatureEvent(() => (interaction.guild), 'moderation.purge', () => ({
            title: '🧹 Messages Purged',
            fields: [
                ['Channel', `<#${channel.id}>`],
                ['Deleted', String(deleted.size)],
                ['Filter', filter],
                ['Member', filter === 'user' && targetUser ? userLabel(targetUser) : null],
                ['Containing', filter === 'text' ? searchText : null],
                ['Moderator', userLabel(interaction.user)],
            ],
        }));

        const replyEmbed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'success'))
            .setDescription(`Successfully cleaned **${deleted.size}** message(s) using the \`${filter}\` filter.`);

        await interaction.editReply({ embeds: [replyEmbed] });

    } catch (error) {
        logger.error('[Purge Command] Error', { error: error.message, stack: error.stack });
        await interaction.editReply('An error occurred. I may not have permission to delete messages, or the messages are older than 14 days.');
    }
}

export async function handleQuarantine(interaction) {
    await interaction.deferReply({ ephemeral: true });

    const user = interaction.options.getUser('user');
    const member = await interaction.guild.members.fetch(user.id).catch(() => null);
    const enable = interaction.options.getBoolean('enable');
    const guildId = interaction.guild.id;

    if (!member) {
        return interaction.editReply({ content: 'That user is not in this server.' });
    }
    // Quarantine takes every role away. Releasing somebody only gives back what was saved, so the rank is not asked there.
    if (await refuseActor(interaction, 'quarantine', enable ? member : null)) return;
    if (enable) {
        if (member.id === interaction.guild.ownerId && member.id !== interaction.user.id) return interaction.editReply({ content: 'The server owner cannot be quarantined.' });
        if (isProtectedFromBanCommands(member.id)) return interaction.editReply({ content: 'This user is the bot owner / developer and cannot be quarantined through this bot.' });
        const kept = await protectedText(interaction, member, 'quarantine');
        if (kept) return interaction.editReply(kept);
    }

    try {
        const [rows] = await pool.execute('SELECT is_enabled, quarantine_role_id FROM quarantine_config WHERE guild_id = ?', [guildId]);
        const quarantineConfig = rows[0];

        if (!quarantineConfig || !quarantineConfig.is_enabled) {
            return interaction.editReply({ content: 'The quarantine system is not enabled for this server.' });
        }

        const quarantineRoleId = quarantineConfig.quarantine_role_id;
        if (!quarantineRoleId) {
            return interaction.editReply({ content: 'No quarantine role is configured for this server. Please configure it in the dashboard.' });
        }

        const quarantineRole = interaction.guild.roles.cache.get(quarantineRoleId);
        if (!quarantineRole) {
            return interaction.editReply({ content: 'The configured quarantine role was not found in this server. Please check your dashboard settings.' });
        }

        const reason = (interaction.options.getString?.('reason') || '').trim().slice(0, 500) || null;
        const auditReason = `${enable ? 'Quarantined' : 'Released from quarantine'} by ${interaction.user.tag}${reason ? `: ${reason}` : ''}`.slice(0, 512);

        if (enable) {
            // A role with staff permissions is not given (core/reward-roles.js); a timeout takes its place, so that has to be possible
            // before anything is taken away.
            const notGiven = keptOutProblem(quarantineRole, 'quarantine');
            if (notGiven && !interaction.guild.members.me?.permissions?.has(PermissionsBitField.Flags.ModerateMembers)) {
                return interaction.editReply({ content: `${notGiven.line} A timeout instead needs the Timeout Members permission, which I do not have. Nothing was changed.` });
            }
            // Everything except @everyone, managed roles (boosts/integrations — Discord won't let us
            // remove them) and the quarantine role itself.
            const rolesToRemove = member.roles.cache.filter(role =>
                !role.managed && role.id !== guildId && role.id !== quarantineRoleId);

            // Save the roles BEFORE stripping them, so a release (this command with enable:false, or
            // the dashboard's Release button) can give them back. If the member is already in
            // quarantine their roles are long gone, so keep what was saved then and add anything new.
            const [existing] = await pool.execute(
                'SELECT previous_roles FROM quarantined_users WHERE guild_id = ? AND user_id = ?',
                [guildId, user.id]
            );
            const savedBefore = existing.length > 0 ? savedRoleIds(existing[0].previous_roles) : [];
            // Not a role they only have while they are in a voice channel, or in a clan: they get it again if they still are.
            const [fromVoice, fromClans] = [await rolesFromVoice(guildId, user.id), await rolesFromClans(guildId, user.id)];
            const previousRoles = [...new Set([...savedBefore, ...rolesToRemove.keys()])].filter((id) => !fromVoice.has(id) && !fromClans.has(id));

            await pool.execute(
                `INSERT INTO quarantined_users (guild_id, user_id, previous_roles, reason, quarantined_by)
                 VALUES (?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE previous_roles = VALUES(previous_roles), quarantined_by = VALUES(quarantined_by), reason = COALESCE(VALUES(reason), reason), quarantined_at = NOW()`,
                [guildId, user.id, JSON.stringify(previousRoles), reason, interaction.user.id]
            );

            if (rolesToRemove.size > 0) {
                await member.roles.remove(rolesToRemove, auditReason);
            }
            if (fromClans.size) await takenAway(guildId, user.id);
            const problem = await shutOut(member, quarantineRole, auditReason);
            void logFeatureEvent(() => (interaction.guild), 'moderation.quarantine', () => ({
                title: '🚧 Member Quarantined',
                fields: [
                    ['Member', userLabel(user)],
                    ['Moderator', userLabel(interaction.user)],
                    ['Quarantine role', problem ? null : `<@&${quarantineRoleId}>`],
                    ['Timeout instead', problem ? `28 days. ${problem.line}` : null, false],
                    ['Roles saved', String(previousRoles.length)],
                ],
            }));
            await interaction.editReply({
                content: `${user.tag} has been quarantined${problem ? ' with a timeout of 28 days instead of the role' : ''}. ${previousRoles.length} role(s) were saved and will be given back on release.${problem ? `\n${problem.line}` : ''}`
            });
        } else {
            const out = await releaseFromQuarantine(interaction.guild, user.id, { reason: auditReason });
            void logFeatureEvent(() => (interaction.guild), 'moderation.release', () => ({
                title: '🔓 Released From Quarantine',
                fields: [
                    ['Member', userLabel(user)],
                    ['Moderator', userLabel(interaction.user)],
                    ['Roles restored', out.hadRecord ? String(out.restored) : 'None on record'],
                    ['Not restored', out.notRestored > 0 ? String(out.notRestored) : null],
                ],
            }));
            await interaction.editReply({ content: releaseText(user.tag, out) });
        }
    } catch (error) {
        logger.error('[Quarantine Command] Error', {
            guildId, userId: user.id, enable, code: error.code, error: error.message, stack: error.stack
        });
        await interaction.editReply({ content: 'An error occurred while trying to toggle quarantine for the user.' });
    }
}

export async function handleSlowmode(interaction) {
    await interaction.deferReply({ ephemeral: true });
    const durationStr = interaction.options.getString('duration').toLowerCase();
    const reason = await reasonOption(interaction) || 'No reason provided.';
    const channel = interaction.channel;

    if (channel.type !== ChannelType.GuildText) {
        return interaction.editReply({ content: 'This command can only be used in text channels.' });
    }
    if (await refuseActor(interaction, 'channel')) return;

    const seconds = parseTimeToSeconds(durationStr);

    if (seconds === null) {
        return interaction.editReply({ content: 'Invalid duration format. Use formats like `10s`, `5m`, or `off`.' });
    }

    if (seconds > 21600) {
        return interaction.editReply({ content: 'The maximum slowmode duration is 6 hours (6h).' });
    }

    try {
        await channel.setRateLimitPerUser(seconds, reason);
        void logFeatureEvent(() => (interaction.guild), () => (seconds > 0 ? 'moderation.slowmodeOn' : 'moderation.slowmodeOff'), () => ({
            title: seconds > 0 ? '🐢 Slowmode Enabled' : '🐇 Slowmode Disabled',
            fields: [
                ['Channel', `<#${channel.id}>`],
                ['Delay', seconds > 0 ? durationStr : null],
                ['Moderator', userLabel(interaction.user)],
                ['Reason', reason, false],
            ],
        }));

        const embed = new EmbedBuilder()
            .setColor(seconds > 0 ? '#E67E22' : '#2ECC71');

        if (seconds > 0) {
            embed.setTitle('Channel Slowmode Enabled')
                .setDescription(`Users must now wait **${durationStr}** between messages.`);
        } else {
            embed.setTitle('Channel Slowmode Disabled')
                .setDescription('The slowmode cooldown has been removed.');
        }

        await interaction.editReply({ embeds: [embed] });

    } catch (error) {
        logger.error('[Slowmode Command] Error', { error: error.message, stack: error.stack });
        await interaction.editReply({ content: 'Failed to set the slowmode. Do I have the Manage Channels permission?' });
    }
}

export async function handleLock(interaction) {
    await interaction.deferReply({ ephemeral: true });
    const channel = interaction.channel;
    const givenReason = await reasonOption(interaction);
    const reason = givenReason || 'No reason provided.';

    if (channel.type !== ChannelType.GuildText) {
        return interaction.editReply({ content: 'This command can only be used in text channels.' });
    }
    if (await refuseActor(interaction, 'channel')) return;

    try {
        // Records the channel's current @everyone Send Messages state BEFORE locking, so unlock can
        // restore exactly that (core/lockdown-manager.js).
        const result = await lockChannel(channel, interaction.user, givenReason);
        if (result.status === 'already_locked') {
            const at = Math.floor(new Date(result.row.locked_at).getTime() / 1000);
            return interaction.editReply({
                content: `This channel is already locked (by <@${result.row.locked_by}>, <t:${at}:R>). Use \`/admin mod unlock\` to reopen it.`,
            });
        }
        if (result.status === 'already_denied') {
            return interaction.editReply({ content: '@everyone already cannot send messages in this channel, so there is nothing to lock.' });
        }

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'danger'))
            .setTitle('Channel Locked')
            .setDescription('This channel has been locked by a moderator.')
            .addFields({ name: 'Reason', value: reason })
            .setTimestamp();

        await channel.send({ embeds: [embed] }).catch(e => logger.warn('[Lock Command] Could not post the lock notice', { channelId: channel.id, error: e.message }));
        await interaction.editReply({
            content: `Channel locked successfully. Unlocking will put @everyone's Send Messages back to: **${describeStateForHumans(result.previous)}**.`,
        });

    } catch (error) {
        logger.error('[Lock Command] Error', { guildId: interaction.guildId, channelId: channel.id, code: error.code, error: error.message, stack: error.stack });
        await interaction.editReply({ content: 'Failed to lock the channel. Do I have the Manage Channels and Manage Roles permissions here?' });
    }
}

export async function handleUnlock(interaction) {
    await interaction.deferReply({ ephemeral: true });
    const channel = interaction.channel;

    if (channel.type !== ChannelType.GuildText) {
        return interaction.editReply({ content: 'This command can only be used in text channels.' });
    }
    if (await refuseActor(interaction, 'channel')) return;

    try {
        // Restores the state recorded by the lock; with no record, falls back to neutral as before.
        const result = await unlockChannel(channel, interaction.user);

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'success'))
            .setTitle('Channel Unlocked')
            .setDescription('This channel has been unlocked. You may now send messages.')
            .setTimestamp();

        await channel.send({ embeds: [embed] }).catch(e => logger.warn('[Unlock Command] Could not post the unlock notice', { channelId: channel.id, error: e.message }));
        await interaction.editReply({
            content: result.hadRecord
                ? `Channel unlocked — @everyone's Send Messages is back to how it was before the lock: **${describeStateForHumans(result.restored)}**.`
                : "Channel unlocked — there was no record of how it was before, so @everyone's Send Messages was reset to inherit (not set).",
        });

    } catch (error) {
        logger.error('[Unlock Command] Error', { guildId: interaction.guildId, channelId: channel.id, code: error.code, error: error.message, stack: error.stack });
        await interaction.editReply({ content: 'Failed to unlock the channel. Do I have the Manage Channels and Manage Roles permissions here?' });
    }
}

/**
 * `/admin mod temprole` — give a role that is taken away again after a set time
 * (temp_roles; removed by jobs/timed-moderation-job.js). `duration: off` stops a running timer
 * and leaves the role in place.
 */
export async function handleTempRole(interaction) {
    await interaction.deferReply({ ephemeral: true });

    const guild = interaction.guild;
    const targetUser = interaction.options.getUser('user');
    const optionRole = interaction.options.getRole('role');
    const durationStr = interaction.options.getString('duration');
    const reason = await reasonOption(interaction) || null;

    // Role hand-outs are gated on Manage Roles and the hierarchy, like Discord's own role editor:
    // nobody can use the bot to give a role they could not give themselves.
    if (!interaction.member?.permissions?.has(PermissionsBitField.Flags.ManageRoles)) {   // in the whole server, not in this channel only
        return interaction.editReply('You need the **Manage Roles** permission to give temporary roles.');
    }
    const role = guild.roles.cache.get(optionRole.id);
    if (!role || role.id === guild.id || role.managed) {
        return interaction.editReply('That role cannot be given out (it is @everyone or managed by an integration).');
    }
    const actor = interaction.member;
    if (guild.ownerId !== interaction.user.id && actor?.roles?.highest && actor.roles.highest.comparePositionTo(role) <= 0) {
        return interaction.editReply(`You can only give roles below your own highest role, and **${role.name}** is not.`);
    }
    if (!role.editable) {
        return interaction.editReply(`I can't manage **${role.name}** — it is at or above my highest role (or I lack Manage Roles).`);
    }

    const member = await guild.members.fetch(targetUser.id).catch(() => null);
    if (!member) return interaction.editReply('That user is not in this server.');

    if (/^(off|cancel|stop|none|permanent)$/i.test(String(durationStr).trim())) {
        const cancelled = await cancelTempRole(guild.id, member.id, role.id, `timer cancelled by ${interaction.user.tag}`);
        if (!cancelled) return interaction.editReply(`${member.user.tag} has no timer running for **${role.name}**.`);
        const modLogChannelId = await postModNote(guild, {
            kind: 'role_add',
            title: 'Temporary role made permanent',
            fields: [
                { name: 'Member', value: `${member.user.tag} (${member.id})`, inline: true },
                { name: 'Role', value: `${role.name} (${role.id})`, inline: true },
                { name: 'Moderator', value: `${interaction.user.tag} (${interaction.user.id})`, inline: true },
            ],
        });
        void logFeatureEvent(() => (guild), 'moderation.tempRoleEnded', () => ({
            title: '⌛ Temporary Role Made Permanent',
            fields: [
                ['Member', userLabel(member)],
                ['Role', `<@&${role.id}>`],
                ['Moderator', userLabel(interaction.user)],
                ['How', 'Cancelled — the timer was stopped and they keep the role'],
            ],
            avoidChannelIds: [modLogChannelId],
        }));
        return interaction.editReply(`Timer stopped — ${member.user.tag} keeps **${role.name}**.`);
    }

    const parsed = parseModerationDuration(durationStr, TEMP_ROLE_LIMITS);
    if (!parsed.ok) return interaction.editReply(`${parsed.error} (Use \`off\` to stop a running timer.)`);

    try {
        const result = await grantTempRole({ member, role, moderator: interaction.user, seconds: parsed.ms / 1000, reason });
        if (!result.ok) return interaction.editReply(result.error);

        const until = unixSeconds(Date.now() + parsed.ms);
        const modLogChannelId = await postModNote(guild, {
            kind: 'role_add',
            title: result.extended ? 'Temporary role timer reset' : 'Temporary role given',
            fields: [
                { name: 'Member', value: `${member.user.tag} (${member.id})`, inline: true },
                { name: 'Role', value: `${role.name} (${role.id})`, inline: true },
                { name: 'Moderator', value: `${interaction.user.tag} (${interaction.user.id})`, inline: true },
                { name: 'Removed', value: `<t:${until}:f> (<t:${until}:R>)` },
                { name: 'Reason', value: reason || 'No reason provided' },
            ],
        });
        void logFeatureEvent(() => (guild), 'moderation.tempRole', () => ({
            title: '⏳ Temporary Role Given',
            fields: [
                ['Member', userLabel(member)],
                ['Role', `<@&${role.id}>`],
                ['Moderator', userLabel(interaction.user)],
                ['Removed', `<t:${until}:f> (<t:${until}:R>)`],
                ['Timer', result.extended ? 'Reset — they already had it on a timer' : null],
                ['Reason', reason || 'No reason given', false],
            ],
            avoidChannelIds: [modLogChannelId],
        }));

        const replyEmbed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'success'))
            .setDescription(result.extended
                ? `${member.user.tag} already had **${role.name}** on a timer — it now ends <t:${until}:f> (<t:${until}:R>).`
                : `Gave **${role.name}** to ${member.user.tag}. It will be removed <t:${until}:f> (<t:${until}:R>).`);
        await interaction.editReply({ embeds: [replyEmbed] });
    } catch (error) {
        logger.error('[TempRole Command] Error', { guildId: guild.id, userId: member.id, roleId: role.id, code: error.code, error: error.message, stack: error.stack });
        await interaction.editReply('Could not give the role. Check that I have Manage Roles and that the role is below my highest role.');
    }
}

export async function handleAnnounce(interaction) {
    await interaction.deferReply({ ephemeral: true });

    const channel = interaction.options.getChannel('channel');
    const message = interaction.options.getString('message');
    const title = interaction.options.getString('title');
    let color = interaction.options.getString('color');
    const mentionRole = interaction.options.getRole('mention');

    if (color && !/^#([A-Fa-f0-9]{6}|[A-Fa-f0-9]{3})$/.test(color)) {
        return interaction.editReply({ content: 'Invalid color format. Please use a valid hex color code (e.g., #3498DB).' });
    }
    const no = await refusePostBy(interaction, channel);
    if (no) return interaction.editReply({ content: no });

    try {
        const announcementContent = {
            content: mentionRole ? `${mentionRole}` : undefined,
        };

        if (title) {
            const embed = new EmbedBuilder()
                .setTitle(title)
                .setDescription(message)
                .setColor(color || '#5865F2')
                .setTimestamp();

            announcementContent.embeds = [embed];
        } else {
            announcementContent.content = `${announcementContent.content || ''} ${message}`.trim();
        }

        // It pings what the person announcing may ping there themselves (core/ping-rules.js).
        const typed = pingsIn(announcementContent.content);
        const pings = await pingsOf(announcementContent.content, { guild: interaction.guild, channel, authorId: interaction.user.id });
        const held = pings.parse.length < typed.parse.length || pings.roles.length < typed.roles.length;
        await channel.send({ ...announcementContent, allowedMentions: pings });

        await interaction.editReply(`Announcement successfully sent to ${channel}.${held ? ' It did not ping, because you may not use that ping in the channel yourself.' : ''}`);

    } catch (error) {
        logger.error('[Announce Command] Error', { error: error.message, stack: error.stack });
        await interaction.editReply('Failed to send the announcement. Please check my permissions for that channel.');
    }
}
