import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, AttachmentBuilder, OverwriteType } from 'discord.js';
import pool from '../utils/db.js';
import { ticketLabel, ticketNumber } from './ticket-number.js';
import logger from '../utils/logger.js';
import { guildChannel } from '../utils/guild-channel.js';
import { generateTranscript } from '../utils/transcript-generator.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { themeColor } from './guild-theme.js';
import { updateChallengeProgress } from './daily-challenges-manager.js';
import { logFeatureEvent, userLabel } from './feature-log.js';
import { rememberTicketChannel } from './ticket-activity.js';
import {
    closePath, flagOn, panelStaffRoleIds, staffRoleIdsFor, ticketAccessPlan, ticketChannelNameFor,
    renamesOnStateChange, ticketButtonId, splitExistingRoles,
} from './ticket-rules.js';
import { UPLOAD_LIMIT } from './upload-limit.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TRANSCRIPT_DIR = path.join(__dirname, '..', 'transcripts');
const OPEN_ALLOW = { ViewChannel: true, SendMessages: true, ReadMessageHistory: true };
// A channel rename is limited to 2 per 10 minutes. discord.js waits out the limit, so a rename or move is
// not awaited past this: it still happens, the person pressing the button just does not wait for it.
const EDIT_WAIT_MS = 8000;

// Discord's "Unknown Channel": the channel is already gone.
const UNKNOWN_CHANNEL = 10003;

// Website Stream Team applications have user_id '0' (no Discord account).
const hasOwner = (ticket) => !!(ticket.user_id && ticket.user_id !== '0');

/**
 * The panel's staff roles that still exist in the server. A deleted role in support_role_ids would make
 * every overwrite call for it fail (and a channel create throw), so it is dropped and logged.
 */
function liveStaffRoleIds(panel, guild) {
    const { kept, dropped } = splitExistingRoles(panelStaffRoleIds(panel), guild);
    if (dropped.length) {
        logger.warn(`[ticket] staff role(s) no longer in the server, skipped: ${dropped.join(', ')}`,
            { guildId: guild?.id, panelId: panel?.panel_id, category: 'tickets' });
    }
    return kept;
}

/**
 * Claim the close of an archive-path ticket before anything is posted or built: only an open ticket is
 * closed, so a second Close press (or /ticket close racing the button) learns it lost and says so instead
 * of announcing a second close. Returns true when this call closed it.
 */
async function claimArchiveClose(ticketId, closerId, db = pool) {
    const [res] = await db.execute(
        "UPDATE tickets SET status = 'closed', closed_at = NOW(), closed_by_id = ? WHERE id = ? AND status = 'open'",
        [closerId, ticketId]);
    return !!res?.affectedRows;
}

/**
 * Undo claimArchiveClose when the close did not get as far as archiving the channel (the announcement or
 * the transcript failed), so the ticket is open again and Close works on the next try. Only the close
 * this closer made is undone (closed_by_id), never one made by someone else. Never throws.
 */
async function releaseArchiveClose(ticketId, closerId, db = pool) {
    await db.execute(
        "UPDATE tickets SET status = 'open', closed_at = NULL, closed_by_id = NULL WHERE id = ? AND status = 'closed' AND closed_by_id = ?",
        [ticketId, String(closerId)])
        .catch((err) => logger.warn(`[ticket] could not reopen ticket #${ticketId} after a failed close: ${err.message}`));
}

/** The ticket's panel row, or null (one-panel setup, or the panel was deleted). */
async function loadTicketPanel(ticket, db = pool) {
    if (!ticket?.panel_id) return null;
    const [[panel]] = await db.execute('SELECT * FROM ticket_panels WHERE panel_id = ? AND guild_id = ?', [ticket.panel_id, ticket.guild_id])
        .catch(() => [[null]]);
    return panel || null;
}

/** The server's one-panel setup (ticket_config), or null. */
async function loadGuildTicketConfig(guildId, db = pool) {
    const [[row]] = await db.execute('SELECT * FROM ticket_config WHERE guild_id = ?', [guildId]).catch(() => [[null]]);
    return row || null;
}

/**
 * Everything a staff check needs for a ticket: its panel, the server's ticket_config row, and the staff
 * roles (the panel's support_role_id + support_role_ids, plus ticket_config's role).
 */
async function ticketStaffContext(ticket, db = pool) {
    const [panel, guildConfig] = await Promise.all([loadTicketPanel(ticket, db), loadGuildTicketConfig(ticket.guild_id, db)]);
    return { panel, guildConfig, staffRoleIds: staffRoleIdsFor(panel, guildConfig) };
}

/** Every message in the channel, oldest first. */
async function fetchAllMessages(channel) {
    const all = [];
    let before;
    for (;;) {
        const options = { limit: 100 };
        if (before) options.before = before;
        const messages = await channel.messages.fetch(options);
        if (!messages.size) break;
        all.push(...messages.values());
        before = messages.last()?.id;
    }
    return all.reverse();
}

/**
 * Build the ticket's transcript from the channel. With `save` it is also written where the site serves it
 * (transcripts/transcript-<id>-<guild>.html, opener or server admins only) and as the encrypted copy the
 * dashboard viewer reads. Returns { html, url (null unless saved), messageCount }.
 */
async function buildTicketTranscript(client, guild, channel, ticket, { save = true } = {}) {
    const allMessages = await fetchAllMessages(channel);
    const html = generateTranscript(allMessages);
    if (!save) return { html, url: null, messageCount: allMessages.length };

    if (!fs.existsSync(TRANSCRIPT_DIR)) fs.mkdirSync(TRANSCRIPT_DIR, { recursive: true });
    const fileName = `transcript-${ticket.id}-${guild.id}.html`;
    fs.writeFileSync(path.join(TRANSCRIPT_DIR, fileName), html);
    const url = `https://certifriedmultitool.com/transcripts/${fileName}`;
    logger.info(`Ticket #${ticket.id} transcript saved`, { guildId: guild.id, category: 'tickets' });

    // Also save an encrypted JSON blob to ticket_transcripts for the dashboard viewer
    // (/transcripts/:guildId/ticket/:id). Fire-and-forget so a save failure doesn't
    // block ticket close.
    try {
        const { saveTranscript: saveEnc } = await import('./ticket-transcripts.js');
        const jsonMessages = allMessages.map(m => ({
            author_id: m.author?.id, author_tag: m.author?.tag,
            author_type: m.author?.id === client.user?.id ? 'system'
                         : (m.member?.permissions?.has?.('ManageMessages') ? 'staff' : 'user'),
            content: m.content, timestamp: m.createdAt?.toISOString() ?? null,
            attachments: [...(m.attachments?.values?.() || [])].map(a => a.url),
        }));
        saveEnc({
            guildId: guild.id, kind: 'ticket', sourceId: ticket.id,
            channelId: channel.id, userId: ticket.user_id,
            transcript: { title: `Ticket ${ticketLabel(ticket)} — ${ticket.subject || 'Support'}`, messages: jsonMessages },
        }).catch(() => {});
    } catch (encErr) {
        logger.warn(`[ticket] encrypted transcript save failed: ${encErr.message}`);
    }
    return { html, url, messageCount: allMessages.length };
}

/** The transcript as a file for a direct message, or null when it is too big to send (it goes by link only then). */
function transcriptAttachment(ticket, html) {
    const buffer = Buffer.from(html || '', 'utf8');
    if (!buffer.length || buffer.length > UPLOAD_LIMIT) return null;
    return new AttachmentBuilder(buffer, { name: `ticket-${ticketNumber(ticket)}-transcript.html` });
}

/** Resolves when `promise` settles or after `ms`, whichever is first (the promise keeps running). */
function settleWithin(promise, ms) {
    let timer;
    return Promise.race([
        promise.finally(() => clearTimeout(timer)),
        new Promise((resolve) => { timer = setTimeout(() => resolve('pending'), ms); timer.unref?.(); }),
    ]);
}

/**
 * Give / take the channel as `plan` (core/ticket-rules.js ticketAccessPlan) says. Each overwrite on its
 * own, so one that fails (a member who left, a deleted role) does not stop the rest. Never throws.
 */
async function applyTicketAccess(channel, plan, reason) {
    const overwrites = channel?.permissionOverwrites;
    if (!overwrites) return;
    for (const o of plan.allow) {
        await overwrites.edit(o.id, OPEN_ALLOW, { type: o.type === 'role' ? OverwriteType.Role : OverwriteType.Member, reason })
            .catch((err) => logger.warn(`[ticket access] could not allow ${o.type} ${o.id}: ${err.message}`, { channelId: channel.id }));
    }
    for (const o of plan.remove) {
        if (overwrites.cache && !overwrites.cache.has(o.id)) continue;
        await overwrites.delete(o.id, reason)
            .catch((err) => logger.warn(`[ticket access] could not remove ${o.type} ${o.id}: ${err.message}`, { channelId: channel.id }));
    }
}

// The last name / parent asked for per channel, while that edit is still in flight. A rename can sit in
// discord.js's queue for minutes (2 renames per 10 minutes), so channel.name is not yet the name it is
// about to get: compare with what was last asked for instead.
const pendingEdits = new Map();   // channel id -> { name?, parent? }

function requested(channelId, key, fallback) {
    const pending = pendingEdits.get(channelId);
    return pending && pending[key] !== undefined ? pending[key] : fallback;
}

function trackEdit(channelId, key, value, promise) {
    const entry = pendingEdits.get(channelId) || {};
    entry[key] = value;
    pendingEdits.set(channelId, entry);
    if (pendingEdits.size > 2000) pendingEdits.delete(pendingEdits.keys().next().value);
    const clear = () => {
        const now = pendingEdits.get(channelId);
        if (now && now[key] === value) {
            delete now[key];
            if (!Object.keys(now).length) pendingEdits.delete(channelId);
        }
    };
    return promise.finally(clear);
}

/**
 * Move the channel to `parent` and/or rename it. Separate edits, the move first: a rename can wait out
 * Discord's rename limit, and a move should not wait behind it. Never throws.
 * @returns {Promise<{ move: string, rename: string }>} each 'done' | 'pending' | 'failed' | 'unchanged'
 */
async function moveAndRename(channel, { parent = null, name = null, reason } = {}) {
    const outcome = { move: 'unchanged', rename: 'unchanged' };
    if (parent && requested(channel.id, 'parent', channel.parentId) !== parent) {
        const edit = channel.edit({ parent, lockPermissions: false, reason }).then(() => 'done', (err) => {
            logger.warn(`[ticket] could not move the channel to ${parent}: ${err.message}`, { channelId: channel.id });
            return 'failed';
        });
        outcome.move = await settleWithin(trackEdit(channel.id, 'parent', parent, edit), EDIT_WAIT_MS);
    }
    if (name && requested(channel.id, 'name', channel.name) !== name) {
        const edit = channel.edit({ name, reason }).then(() => 'done', (err) => {
            logger.warn(`[ticket] could not rename the channel to ${name}: ${err.message}`, { channelId: channel.id });
            return 'failed';
        });
        outcome.rename = await settleWithin(trackEdit(channel.id, 'name', name, edit), EDIT_WAIT_MS);
    }
    return outcome;
}

/** What to tell staff when a move to a category failed, or null. */
function moveWarning(outcome, where) {
    if (outcome?.move !== 'failed') return null;
    return `The ticket channel could not be moved to the ${where} category. It may be full (a category holds 50 channels) or `
        + 'deleted, or the bot may lack Manage Channels there. Free up space or choose another category on the dashboard\'s '
        + 'Tickets page, then move this channel by hand.';
}

/** Name facts for the opener: username (if Discord still knows them), id and the ticket's number. */
async function nameFacts(client, ticket, user = null) {
    const owner = user || (hasOwner(ticket) ? await client?.users?.fetch?.(ticket.user_id).catch(() => null) : null);
    return { username: owner?.username, userId: ticket.user_id, number: ticketNumber(ticket) };
}

/** "Support team ticket controls" on a closed (archived) ticket: Transcript / Reopen / Delete, staff only. */
function staffControlsMessage(guild, ticket, closer) {
    const embed = new EmbedBuilder()
        .setColor(themeColor(guild?.id, 'danger'))
        .setTitle('Support team ticket controls')
        .setDescription(`Ticket ${ticketLabel(ticket)} was closed${closer ? ` by ${closer}` : ''}. Only the support team can use these buttons.`)
        .setTimestamp();
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(ticketButtonId('tr', ticket.id)).setLabel('Transcript').setStyle(ButtonStyle.Secondary).setEmoji('📄'),
        new ButtonBuilder().setCustomId(ticketButtonId('reo', ticket.id)).setLabel('Reopen').setStyle(ButtonStyle.Success).setEmoji('🔓'),
        new ButtonBuilder().setCustomId(ticketButtonId('del', ticket.id)).setLabel('Delete').setStyle(ButtonStyle.Danger).setEmoji('⛔'),
    );
    return { embeds: [embed], components: [row], allowedMentions: { parse: [] } };
}

/**
 * Close a ticket and generate transcript
 * @param {Client} client - Discord client
 * @param {Guild} guild - Guild object
 * @param {TextChannel} channel - Ticket channel
 * @param {Object} ticket - Ticket database row
 * @param {User} closer - User who closed the ticket
 * @param {Object|null} panelConfig - Panel configuration (null for default behavior)
 * @param {string|null} [reason=null] - Why it was closed (/ticket close reason), for the server log
 * @param {{ db?: { execute: Function }, preClaimed?: boolean }} [deps] - the database (tests pass a fake);
 *   preClaimed: the caller already closed the row with claimArchiveClose (archive path), before announcing
 * @returns {Promise<{ success: boolean, path?: 'archive'|'delete', transcriptUrl?: string|null, error?: Error,
 *   alreadyClosed?: boolean, warning?: string|null }>}
 *   path 'archive': the panel has a closed category, so the channel was kept (renamed, moved, opener's view
 *   removed, staff controls posted). 'delete': the channel is deleted in 5 seconds, as it always was.
 *   A failed archive must not be cleaned up by deleting the channel (callers check `path`). `warning`: the
 *   close worked but part of the archive did not (the move to the closed category); tell whoever closed it.
 */
async function closeTicket(client, guild, channel, ticket, closer, panelConfig = null, reason = null, { db = pool, preClaimed = false } = {}) {
    const archive = closePath(panelConfig) === 'archive';
    const pathTaken = archive ? 'archive' : 'delete';
    let claimedHere = false;
    let archived = false;
    try {
        // Archive path: close the row first, so a second press learns it lost before any work is done.
        if (archive && !preClaimed) {
            if (!(await claimArchiveClose(ticket.id, closer.id, db))) {
                return { success: false, path: pathTaken, alreadyClosed: true, error: new Error('This ticket is already closed.') };
            }
            claimedHere = true;
        }
        // No panel log channel (a ticket without a panel): fall back to the log channel set with
        // /support ticket setup, which used to be saved but never used.
        if (!panelConfig?.log_channel_id) {
            const [[legacy]] = await db.execute('SELECT log_channel_id FROM ticket_config WHERE guild_id = ?', [guild.id]).catch(() => [[null]]);
            if (legacy?.log_channel_id) panelConfig = { ...(panelConfig || {}), log_channel_id: legacy.log_channel_id };
        }
        // On unless the panel turned it off. The column comes back from MySQL as 0/1, so 0 is "off"
        // (comparing with false alone let a switched-off panel keep saving transcripts, H-119).
        const transcriptSetting = panelConfig?.save_transcripts;
        const saveTranscript = !(transcriptSetting === false || transcriptSetting === 0 || transcriptSetting === '0');
        // dm_transcript_on_close (migration 514): the close DM carries the transcript itself, so build it
        // even when the panel does not keep transcripts.
        const dmTranscript = flagOn(panelConfig?.dm_transcript_on_close) && hasOwner(ticket);
        let transcriptUrl = null;
        let transcriptHtml = null;

        if (saveTranscript || dmTranscript) {
            const built = await buildTicketTranscript(client, guild, channel, ticket, { save: saveTranscript });
            transcriptUrl = built.url;
            transcriptHtml = built.html;
        }
        if (!saveTranscript) {
            logger.info(`Ticket #${ticket.id} closed without transcript (save_transcripts disabled)`, { guildId: guild.id, category: 'tickets' });
        }

        // 4. Update database. The archive path closed the row already (claimArchiveClose), so only the
        // transcript link is written; the delete path closes it here, as it always did.
        if (archive) {
            await db.execute('UPDATE tickets SET transcript_url = ? WHERE id = ?', [transcriptUrl, ticket.id]);
        } else {
            await db.execute(
                'UPDATE tickets SET status = ?, closed_at = NOW(), closed_by_id = ?, transcript_url = ? WHERE id = ?',
                ['closed', closer.id, transcriptUrl, ticket.id]
            );
        }

        // Daily challenge "Helpful — help users via ticket/support" (type 'social'): credit whoever
        // handled the ticket (its claimer, else the closer) — never the member who opened it.
        // Fire-and-forget: a challenge hiccup must not affect closing the ticket.
        const staffUserId = ticket.claimed_by_id || closer.id;
        if (staffUserId && staffUserId !== ticket.user_id) {
            updateChallengeProgress(guild.id, staffUserId, 'social', 1)
                .catch(err => logger.warn('[DailyChallenges] social progress failed', { error: err.message, guildId: guild.id, ticketId: ticket.id }));
        }

        // 5. DM the user
        const ticketOwner = await client.users.fetch(ticket.user_id).catch(() => null);
        if (ticketOwner) {
            const dmEmbed = new EmbedBuilder()
                .setColor(themeColor(guild?.id, 'primary'))
                .setTitle('Ticket Closed')
                .setTimestamp();

            const file = dmTranscript ? transcriptAttachment(ticket, transcriptHtml) : null;
            if (saveTranscript && transcriptUrl) {
                dmEmbed.setDescription(`Your ticket in **${guild.name}** has been closed. A transcript has been saved for your records.\n\nPlease rate the support you received:`);
                dmEmbed.addFields({ name: 'View Transcript', value: `[Click here](${transcriptUrl})` });
                if (dmTranscript && !file) dmEmbed.addFields({ name: 'Transcript file', value: 'Too large to attach here; use the link above.' });
            } else if (file) {
                dmEmbed.setDescription(`Your ticket in **${guild.name}** has been closed. The transcript is attached for your records.\n\nPlease rate the support you received:`);
            } else if (dmTranscript) {
                // Too big to attach and not kept on the site: say so rather than send nothing.
                dmEmbed.setDescription(`Your ticket in **${guild.name}** has been closed. The transcript was too large to attach here; ask the server's staff if you need a copy.\n\nPlease rate the support you received:`);
            } else {
                dmEmbed.setDescription(`Your ticket in **${guild.name}** has been closed.\n\nPlease rate the support you received:`);
            }

            const feedbackRow = new ActionRowBuilder();
            for (let i = 1; i <= 5; i++) {
                feedbackRow.addComponents(
                    new ButtonBuilder()
                        .setCustomId(`ticket_feedback_${ticket.id}_${i}`)
                        .setLabel('⭐'.repeat(i))
                        .setStyle(ButtonStyle.Primary)
                );
            }
            await ticketOwner.send({ embeds: [dmEmbed], components: [feedbackRow], ...(file ? { files: [file] } : {}) }).catch(() => {});
        }

        // 6. Send close log to ticket-logs channel
        if (panelConfig?.log_channel_id) {
            try {
                const logChannel = await guildChannel(guild, panelConfig.log_channel_id);
                if (logChannel) {
                    const logEmbed = new EmbedBuilder()
                        .setColor(themeColor(guild?.id, 'danger'))
                        .setTitle('🔒 Ticket Closed')
                        .setDescription(`Ticket **${ticketLabel(ticket)}** has been closed.`)
                        .addFields(
                            { name: '👤 Opened By', value: ticketOwner ? `${ticketOwner}` : `<@${ticket.user_id}>`, inline: true },
                            { name: '🔒 Closed By', value: `${closer}`, inline: true },
                            { name: '📋 Panel', value: panelConfig.panel_name || 'Default', inline: true }
                        )
                        .setFooter({ text: `Ticket ${ticketLabel(ticket)}` })
                        .setTimestamp();

                    if (saveTranscript && transcriptUrl) {
                        logEmbed.addFields({ name: '📄 Transcript', value: `[View Transcript](${transcriptUrl})` });
                    }

                    await logChannel.send({ embeds: [logEmbed] });
                }
            } catch (logErr) {
                logger.warn('[Ticket Close Log] Failed to send log', { error: logErr.message, guildId: guild.id });
            }
        }

        // 7. Log, then archive or delete the channel
        logger.info(`Ticket #${ticket.id} closed by ${closer.tag}${archive ? ' (archived)' : ''}`, { guildId: guild.id, category: 'tickets' });

        void logFeatureEvent(() => (guild), 'tickets.closed', () => ({
            title: '🔒 Ticket Closed',
            fields: [
                ['Ticket', `#${channel.name} (${ticketLabel(ticket)})`], ['Opened By', hasOwner(ticket) ? userLabel(ticketOwner ?? ticket.user_id) : 'Website applicant'],
                ['Closed By', userLabel(closer)], ['Claimed By', ticket.claimed_by_id ? userLabel(ticket.claimed_by_id) : null],
                ['Panel', panelConfig?.panel_name || null], ['Reason', reason],
                ['Transcript', transcriptUrl ? `[View Transcript](${transcriptUrl})` : null],
                ['Channel', archive ? `Kept in the closed category: <#${channel.id}>` : null],
            ],
            avoidChannelIds: [panelConfig?.log_channel_id],
        }));

        if (archive) {
            archived = true;
            const warning = await archiveTicketChannel({ client, guild, channel, ticket, panel: panelConfig, closer, owner: ticketOwner });
            return { success: true, path: pathTaken, transcriptUrl, warning };
        }

        setTimeout(async () => {
            await channel.delete('Ticket closed and archived.').catch((err) => logger.warn(`[ticket] delete after close failed: ${err.message}`, { channelId: channel.id }));
        }, 5000);

        return { success: true, path: pathTaken, transcriptUrl };

    } catch (error) {
        logger.error(`Failed to close and archive ticket ${channel.id}:`, error);
        // Closed the row but failed before the archive started (transcript, DM, ...): open it again, so
        // the Close button works on the next try instead of saying "already closed" forever.
        if (archive && (claimedHere || preClaimed) && !archived) await releaseArchiveClose(ticket.id, closer.id, db);
        return { success: false, path: pathTaken, error: error };
    }
}

/**
 * The archive half of a close (panel with closed_category_id): the opener loses the channel, staff roles
 * keep it, it is renamed to closed_name_format (when set) and moved to the closed category, and the
 * staff controls are posted. Returns a warning for whoever closed it when the move failed, else null.
 */
async function archiveTicketChannel({ client, guild, channel, ticket, panel, closer, owner = null }) {
    const reason = `Ticket ${ticketLabel(ticket)} closed`;
    await applyTicketAccess(channel, ticketAccessPlan({
        state: 'closed', openerId: ticket.user_id, claimerId: ticket.claimed_by_id,
        lockOthers: flagOn(panel.claim_locks_others), staffRoleIds: liveStaffRoleIds(panel, guild),
    }), reason);
    const name = renamesOnStateChange(panel)
        ? ticketChannelNameFor(panel, { state: 'closed', ...(await nameFacts(client, ticket, owner)) })
        : null;
    const moved = await moveAndRename(channel, { parent: panel.closed_category_id, name, reason });
    const warnings = [moveWarning(moved, 'closed')];
    await channel.send(staffControlsMessage(guild, ticket, closer)).catch((err) => {
        logger.warn(`[ticket] staff controls not posted: ${err.message}`, { guildId: guild.id, ticketId: ticket.id });
        warnings.push('The staff controls (Transcript / Reopen / Delete) could not be posted in the channel.');
    });
    const warning = warnings.filter(Boolean).join('\n') || null;
    if (warning) logger.warn(`[ticket] archive of ticket #${ticket.id} incomplete: ${warning}`, { guildId: guild.id, category: 'tickets' });
    return warning;
}

/**
 * Reopen an archived ticket (staff controls "Reopen"): status open again, the opener gets the channel
 * back (staff as before, or the claim lock), the open (or claimed) name, back to the open category.
 * A ticket whose channel is being deleted (Delete pressed, channel_deleted_at set) is not reopened.
 * @returns {Promise<{ ok: boolean, error?: string, warning?: string|null }>}
 */
async function reopenTicket({ client, guild, channel, ticket, panel, actor, db = pool }) {
    const [res] = await db.execute(
        `UPDATE tickets SET status = 'open', closed_at = NULL, closed_by_id = NULL
          WHERE id = ? AND guild_id = ? AND status = 'closed' AND channel_deleted_at IS NULL`,
        [ticket.id, guild.id]);
    if (!res?.affectedRows) return { ok: false, error: 'This ticket is already open, or its channel is being deleted.' };
    rememberTicketChannel(channel.id, ticket.id, ticket.user_id);
    // The days of quiet start again (core/ticket-quiet.js); the column comes with migration 617.
    await db.execute('UPDATE tickets SET reopened_at = NOW() WHERE id = ?', [ticket.id]).catch(() => {});
    // A question from before the close must not close it again (core/ticket-ask-close.js, migration 663).
    await db.execute('UPDATE tickets SET close_asked_at = NULL, close_ask_message_id = NULL, close_due_at = NULL WHERE id = ?', [ticket.id]).catch(() => {});

    const reason = `Ticket ${ticketLabel(ticket)} reopened`;
    await applyTicketAccess(channel, ticketAccessPlan({
        state: 'open', openerId: ticket.user_id, claimerId: ticket.claimed_by_id,
        lockOthers: flagOn(panel?.claim_locks_others), staffRoleIds: liveStaffRoleIds(panel, guild),
    }), reason);
    const name = renamesOnStateChange(panel)
        ? ticketChannelNameFor(panel, { state: 'open', claimed: !!ticket.claimed_by_id, ...(await nameFacts(client, ticket)) })
        : null;
    const moved = await moveAndRename(channel, { parent: panel?.ticket_category_id || null, name, reason });
    const warning = moveWarning(moved, 'open');

    await channel.send({
        content: hasOwner(ticket) ? `<@${ticket.user_id}>` : undefined,
        embeds: [new EmbedBuilder().setColor(themeColor(guild.id, 'success')).setDescription(`🔓 This ticket was reopened by ${actor}.`)],
        allowedMentions: { users: hasOwner(ticket) ? [ticket.user_id] : [], roles: [], parse: [] },
    }).catch((err) => logger.warn(`[ticket] reopen notice failed: ${err.message}`, { guildId: guild.id, ticketId: ticket.id }));

    logger.info(`Ticket #${ticket.id} reopened by ${actor.id}`, { guildId: guild.id, category: 'tickets' });
    void logFeatureEvent(() => guild, 'tickets.reopened', () => ({
        title: '🔓 Ticket Reopened',
        fields: [['Ticket', `<#${channel.id}> (${ticketLabel(ticket)})`], ['Reopened By', userLabel(actor)],
            ['Opened By', hasOwner(ticket) ? userLabel(ticket.user_id) : 'Website applicant']],
        url: `https://discord.com/channels/${guild.id}/${channel.id}`,
    }));
    return { ok: true, warning };
}

/**
 * Delete an archived ticket's channel (staff controls "Delete"). The transcript is saved again first (when
 * the panel keeps them), so staff messages after the close are in it. The channel goes after 5 seconds.
 * The row is claimed first (channel_deleted_at set while it is still closed), so a Reopen pressed in those
 * 5 seconds is refused instead of reopening a ticket whose channel is about to disappear.
 * @returns {Promise<{ ok: boolean, error?: string, transcriptUrl?: string|null }>}
 */
async function deleteClosedTicket({ client, guild, channel, ticket, panel, actor, db = pool }) {
    if (ticket.status !== 'closed') return { ok: false, error: 'Close the ticket before deleting it.' };
    const [claimed] = await db.execute(
        "UPDATE tickets SET channel_deleted_at = NOW() WHERE id = ? AND status = 'closed' AND channel_deleted_at IS NULL",
        [ticket.id]);
    if (!claimed?.affectedRows) return { ok: false, error: 'This ticket was reopened, or is already being deleted.' };
    const transcriptSetting = panel?.save_transcripts;
    const save = !(transcriptSetting === false || transcriptSetting === 0 || transcriptSetting === '0');
    let transcriptUrl = ticket.transcript_url || null;
    if (save) {
        try {
            transcriptUrl = (await buildTicketTranscript(client, guild, channel, ticket, { save: true })).url || transcriptUrl;
            await db.execute('UPDATE tickets SET transcript_url = ? WHERE id = ?', [transcriptUrl, ticket.id]);
        } catch (err) {
            logger.warn(`[ticket] transcript before delete failed: ${err.message}`, { guildId: guild.id, ticketId: ticket.id });
        }
    }
    logger.info(`Ticket #${ticket.id} channel deleted by ${actor.id}`, { guildId: guild.id, category: 'tickets' });
    void logFeatureEvent(() => guild, 'tickets.deleted', () => ({
        title: '⛔ Ticket Deleted',
        fields: [['Ticket', `#${channel.name} (${ticketLabel(ticket)})`], ['Deleted By', userLabel(actor)],
            ['Opened By', hasOwner(ticket) ? userLabel(ticket.user_id) : 'Website applicant'],
            ['Transcript', transcriptUrl ? `[View Transcript](${transcriptUrl})` : null]],
    }));
    setTimeout(async () => {
        await channel.delete(`Ticket ${ticketLabel(ticket)} deleted by staff`).catch(async (err) => {
            if (err?.code === UNKNOWN_CHANNEL) return;   // already gone: channel_deleted_at is right
            // Still there (no Manage Channels, say): clear the mark, or Reopen and Delete stay refused forever.
            logger.warn(`[ticket] delete of ticket #${ticket.id} failed, channel kept: ${err.message}`, { guildId: guild.id, channelId: channel.id });
            await db.execute('UPDATE tickets SET channel_deleted_at = NULL WHERE id = ?', [ticket.id])
                .catch((e) => logger.warn(`[ticket] could not clear channel_deleted_at for ticket #${ticket.id}: ${e.message}`));
            await channel.send({
                content: `The channel could not be deleted (${err.message}). Check the bot's Manage Channels permission here, then press Delete again.`,
                allowedMentions: { parse: [] },
            }).catch(() => {});
        });
    }, 5000);
    return { ok: true, transcriptUrl };
}

/**
 * After a claim, unclaim or transfer (ticket row already updated): rename to claimed_name_format (or back
 * to the open name) when the panel renames, and with claim_locks_others on hide the ticket from the other
 * staff roles (or give it back). Nothing changes for a panel with neither, as before.
 * @param {{ client, channel, ticket, panel, formerClaimerId?: string|null }} opts  ticket.claimed_by_id = new claimer or null
 */
async function syncClaimedChannel({ client, channel, ticket, panel, formerClaimerId = null }) {
    if (!channel || !panel) return;
    const reason = `Ticket ${ticketLabel(ticket)} ${ticket.claimed_by_id ? 'claimed' : 'unclaimed'}`;
    if (flagOn(panel.claim_locks_others)) {
        await applyTicketAccess(channel, ticketAccessPlan({
            state: 'open', openerId: ticket.user_id, claimerId: ticket.claimed_by_id, formerClaimerId,
            lockOthers: true, staffRoleIds: liveStaffRoleIds(panel, channel.guild),
        }), reason);
    }
    if (panel.claimed_name_format) {
        const name = ticketChannelNameFor(panel, { state: 'open', claimed: !!ticket.claimed_by_id, ...(await nameFacts(client, ticket)) });
        await moveAndRename(channel, { name, reason });
    }
}

/**
 * Claim an open ticket for a staff member (Claim button, /ticket claim). Only an unclaimed open ticket
 * is claimed, so two staff pressing at once cannot both get it.
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
async function claimTicket({ client, channel, ticket, panel, staffMember, db = pool }) {
    const [res] = await db.execute(
        "UPDATE tickets SET claimed_by_id = ? WHERE id = ? AND status = 'open' AND claimed_by_id IS NULL",
        [staffMember.id, ticket.id]);
    if (!res?.affectedRows) return { ok: false, error: 'This ticket was already claimed or closed.' };
    await syncClaimedChannel({ client, channel, ticket: { ...ticket, claimed_by_id: staffMember.id }, panel });
    return { ok: true };
}

/**
 * A ticket channel was deleted (channelDelete, or found missing): close its row if it was open and record
 * that the channel is gone, so the open-ticket limit never counts a ticket nobody can reach. Never throws.
 * `guildId`: only this server's tickets (for a channel that may exist elsewhere).
 * @returns {Promise<number>} rows changed
 */
async function markTicketChannelGone(channelId, db = pool, guildId = null) {
    if (!channelId) return 0;
    try {
        const [res] = await db.execute(
            `UPDATE tickets
                SET status = 'closed', closed_at = COALESCE(closed_at, NOW()), channel_deleted_at = COALESCE(channel_deleted_at, NOW())
              WHERE channel_id = ? AND (status = 'open' OR channel_deleted_at IS NULL)${guildId ? ' AND guild_id = ?' : ''}`,
            guildId ? [String(channelId), String(guildId)] : [String(channelId)]);
        return res?.affectedRows || 0;
    } catch (err) {
        if (err?.code !== 'ER_BAD_FIELD_ERROR') logger.warn(`[ticket] could not mark channel ${channelId} gone: ${err.message}`);
        return 0;
    }
}

/**
 * Close the open tickets of a member who left, from panels with close_on_member_leave on. The bot is the
 * closer. A ticket whose channel is already gone is just marked closed. Never throws.
 */
async function closeTicketsOnLeave(member) {
    const guild = member?.guild;
    if (!guild || !member.id) return 0;
    let rows = [];
    try {
        [rows] = await pool.execute(
            `SELECT t.*, p.panel_id AS leave_panel_id
               FROM tickets t
               JOIN ticket_panels p ON p.panel_id = t.panel_id AND p.guild_id = t.guild_id
              WHERE t.guild_id = ? AND t.user_id = ? AND t.status = 'open' AND p.close_on_member_leave = 1`,
            [guild.id, member.id]);
    } catch (err) {
        if (err?.code !== 'ER_BAD_FIELD_ERROR') logger.warn(`[ticket] leave lookup failed: ${err.message}`, { guildId: guild.id });
        return 0;
    }
    const client = member.client;
    let closed = 0;
    for (const ticket of rows) {
        try {
            const panel = await loadTicketPanel(ticket);
            const channel = await guildChannel(guild, ticket.channel_id);
            if (!channel) {
                await pool.execute(
                    "UPDATE tickets SET status = 'closed', closed_at = NOW(), closed_by_id = ? WHERE id = ? AND status = 'open'",
                    [client.user.id, ticket.id]);
                closed++;
                continue;
            }
            await channel.send({
                embeds: [new EmbedBuilder().setColor(themeColor(guild.id, 'danger'))
                    .setDescription(`🔒 ${userLabel(member.user ?? member.id)} left the server, so this ticket is being closed.`)],
                allowedMentions: { parse: [] },
            }).catch(() => {});
            const result = await closeTicket(client, guild, channel, ticket, client.user, panel, 'The member left the server');
            if (result.success) closed++;
            if (!result.success) logger.warn(`[ticket] close on leave failed for ticket #${ticket.id}: ${result.error?.message}`, { guildId: guild.id });
            else if (result.warning) logger.warn(`[ticket] close on leave, ticket #${ticket.id}: ${result.warning}`, { guildId: guild.id });
        } catch (err) {
            logger.warn(`[ticket] close on leave failed for ticket #${ticket.id}: ${err.message}`, { guildId: guild.id });
        }
    }
    return closed;
}

/**
 * Assign an open ticket to a staff member, or clear the assignment (staffMember = null).
 * Used by the dashboard's ticket details dialog; the slash commands (/ticket claim, unclaim,
 * transfer) do the same thing from inside the ticket channel. Only claimed_by_id changes:
 * tickets.status is enum('open','closed').
 * @param {Object} opts
 * @param {Guild} opts.guild
 * @param {Object} opts.ticket              tickets row (must be open)
 * @param {GuildMember|null} opts.staffMember  new assignee, or null to unassign
 * @param {User} opts.actor                 who made the change
 * @param {TextChannel|null} opts.channel   the ticket channel, for the notice (skipped if gone)
 * @returns {Promise<{ ok: boolean, error?: string, changed?: boolean }>}
 */
async function setTicketAssignee({ guild, ticket, staffMember, actor, channel = null }) {
    const newId = staffMember ? staffMember.id : null;
    const prevId = ticket.claimed_by_id || null;
    if (newId === prevId) return { ok: true, changed: false };
    const [res] = await pool.execute(
        "UPDATE tickets SET claimed_by_id = ? WHERE id = ? AND guild_id = ? AND status = 'open'",
        [newId, ticket.id, guild.id]);
    if (!res.affectedRows) return { ok: false, error: 'This ticket is already closed.' };

    // The panel's claimed name and claim lock follow the assignment, as they do for /ticket claim.
    if (channel) {
        const panel = await loadTicketPanel(ticket);
        await syncClaimedChannel({ client: channel.client, channel, ticket: { ...ticket, claimed_by_id: newId }, panel, formerClaimerId: prevId })
            .catch((err) => logger.warn(`[ticket assign] channel sync failed: ${err.message}`, { guildId: guild.id, ticketId: ticket.id }));
    }

    let text;
    if (!newId) text = `This ticket was unassigned by ${actor} from the dashboard and is open for anyone to handle.`;
    else if (prevId) text = `This ticket was moved from <@${prevId}> to ${staffMember} by ${actor} from the dashboard.`;
    else text = `This ticket was assigned to ${staffMember} by ${actor} from the dashboard.`;
    if (channel) {
        await channel.send({
            content: newId ? `<@${newId}>` : undefined,
            embeds: [new EmbedBuilder().setColor(themeColor(guild.id, newId ? 'warning' : 'primary')).setDescription(text)],
            allowedMentions: { users: newId ? [newId] : [], roles: [], parse: [] },
        }).catch(err => logger.warn(`[ticket assign] notice failed: ${err.message}`, { guildId: guild.id, ticketId: ticket.id }));
    }
    logger.info(`Ticket #${ticket.id} ${newId ? `assigned to ${newId}` : 'unassigned'} by ${actor.id} (dashboard)`, { guildId: guild.id, category: 'tickets' });
    const where = channel ? `<#${channel.id}> (${ticketLabel(ticket)})` : ticketLabel(ticket);
    const owner = ticket.user_id && ticket.user_id !== '0' ? userLabel(ticket.user_id) : 'Website applicant';
    if (!newId) {
        void logFeatureEvent(() => guild, 'tickets.unclaimed', () => ({
            title: 'Ticket Unclaimed',
            fields: [['Ticket', where], ['Unclaimed By', `${userLabel(actor)} (dashboard)`], ['Was Claimed By', userLabel(prevId)]],
        }));
    } else if (prevId) {
        void logFeatureEvent(() => guild, 'tickets.transferred', () => ({
            title: 'Ticket Transferred',
            fields: [['Ticket', where], ['To', userLabel(staffMember)], ['Previously Claimed By', userLabel(prevId)],
                ['Transferred By', `${userLabel(actor)} (dashboard)`]],
        }));
    } else {
        void logFeatureEvent(() => guild, 'tickets.claimed', () => ({
            title: 'Ticket Claimed',
            fields: [['Ticket', where], ['Claimed By', userLabel(staffMember)], ['Opened By', owner],
                ['Assigned By', `${userLabel(actor)} (dashboard)`]],
        }));
    }
    return { ok: true, changed: true };
}

export {
    closeTicket, setTicketAssignee, reopenTicket, deleteClosedTicket, claimTicket, syncClaimedChannel,
    closeTicketsOnLeave, buildTicketTranscript, transcriptAttachment, loadTicketPanel, loadGuildTicketConfig,
    ticketStaffContext, applyTicketAccess, staffControlsMessage, claimArchiveClose, releaseArchiveClose, markTicketChannelGone,
    liveStaffRoleIds, moveAndRename,
};
