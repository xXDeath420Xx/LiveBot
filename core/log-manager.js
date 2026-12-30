import { registerInvalidator, publishInvalidate } from './cache-bus.js';
import logger from '../utils/logger.js';
import { openSecret } from '../utils/secret-field.js';
import db from '../utils/db.js';
import { ChannelType, EmbedBuilder, WebhookClient, MessageFlags } from 'discord.js';
import { safeJsonArray } from '../utils/safeJson.js';
import configCache from '../utils/configCache.js';
import { getMessageById, markMessagesDeleted, withheldAuthor, saveMessage, CAPTURE_ALL_SINCE } from '../utils/message-cache.js';
import { attributeDeletion } from './delete-attribution-live.js';
import { describeDeleter, whyNotStored, snowflakeTime, isSelfCleanup, SELF_CLEANUP_WINDOW_MS } from './delete-attribution.js';
import { previousVersion } from './message-revisions.js';
import { summarizeEmbeds, renderEmbedSummary } from '../utils/embed-summary.js';
import { themeColor } from './guild-theme.js';
import { isQuietRoleChange } from './quiet-role-changes.js';
import { redactSecrets } from './secret-scan-logic.js';
import { recordBotMessage } from './bot-messages.js';
import { categoryOn } from './log-actions.js';
import { messageJumpUrl, withJumpLink } from './log-links.js';
import { isMessageLoggingOptedOut } from './privacy-settings.js';
import { preserveDeletedAttachments, describeAttachments, getEvidenceConfig } from './evidence-capture.js';
import { embedToContainer } from '../utils/log-v2-wrap.js';
import { nameEmbedMentions } from './embed-user-names.js';
import { goneName } from './gone-names.js';
import { asks, whoDid, whoMoved, whoFields, whoNamed, whoMeta } from './log-who.js';
import { channelChanges, roleChanges, serverChanges, threadChanges } from './log-words.js';
import { onlyCounterChanged } from './counter-channels.js';
import { ROOM_FEATURE } from './action-notes.js';

/**
 * Resolve whether a guild wants its modlog rendered as Components V2.
 * Soft-fails to the default (legacy embeds) if the column is missing — the
 * migration adding it is 359 and this cache stops a hot modlog path hitting
 * the DB on every log send.
 */
const _modlogV2Cache = new Map();  // guildId -> { on: boolean, expiresAt: number }
async function usesModlogV2(guildId) {
    if (!guildId) return false;
    const cached = _modlogV2Cache.get(guildId);
    if (cached && cached.expiresAt > Date.now()) return cached.on;
    let on = false;
    try {
        const [rows] = await db.execute(
            'SELECT modlog_components_v2 FROM guild_config WHERE guild_id = ? LIMIT 1',
            [guildId]
        );
        on = !!rows?.[0]?.modlog_components_v2;
    } catch { /* column/table missing — fall through as off */ }
    _modlogV2Cache.set(guildId, { on, expiresAt: Date.now() + 60_000 });
    if (_modlogV2Cache.size > 2000) _modlogV2Cache.clear();  // crude bound
    return on;
}
function _invalidateModlogV2CacheInProcess(guildId) { _modlogV2Cache.delete(guildId); }
import {
    lookupJoinSource, fetchJoinSourceWithRetry, bypassedApplication, requiresApplication, findApprovalForJoin,
    claimForPosting, decidedByText, answerFields,
} from './join-request-tracker.js';
import { riskFieldForJoin } from './member-insight.js';
import { diffAfterJoin, cachedInvite } from './invite-cache.js';
import { channelName, channelTag, visibilityChanged } from './hidden-channels.js';
import {
    resolveInvite, joinMethodText, inviteFields, historyField, profileField, statusField, verificationState,
    gatherJoinFacts,
} from './join-log-details.js';

// ===========================
// HELPER FUNCTIONS
// ===========================

/**
 * The webhook link this server saved for one of its log channels, or null: then the bot posts itself. Only its own: a link that another
 * server saved for the same channel id would send this server's log there.
 */
async function getLogWebhookClient(guildId, channelId) {
    try {
        const [rows] = await db.execute(
            'SELECT webhook_url FROM channel_settings WHERE channel_id = ? AND guild_id = ?',
            [channelId, guildId]
        );

        if (rows && rows.length > 0 && rows[0].webhook_url) {
            logger.info(`[Log Webhook] Using custom webhook for channel ${channelId}`);
            // Sealed at rest (utils/secret-field.js, privacy 2026-11-22).
            return new WebhookClient({ url: await openSecret(rows[0].webhook_url) });
        }

        // Fallback: return null to use regular channel.send()
        return null;
    } catch (error) {
        logger.error('[Log Webhook] Error fetching webhook', { channelId, error: error.message });
        return null;
    }
}

/**
 * Send a log embed to the configured Discord channel
 */
/**
 * Where (and whether) a log event of this type goes for a guild: logging_config (master switch,
 * enabled_events, default channel) then log_event_config (per-event switch, channel override).
 * Returns null when the event is not logged.
 *
 * log_event_config.embed_color (legacy, one colour per category) is deliberately NOT read: applying it
 * painted every action in a category the same (voice join/leave/move all yellow). Colours are per action
 * now — log_action_colors, applied in sendLogEmbed.
 * @returns {Promise<null | { channelId: string }>}
 */
async function resolveLogTarget(guildId, eventType) {
    // Get logging configuration for this guild
    const [configRows] = await db.execute(
        'SELECT log_channel_id, enabled_events, enabled, events_saved_at FROM logging_config WHERE guild_id = ?',
        [guildId]
    );

    if (!configRows || configRows.length === 0) {
        logger.debug(`[sendLogEmbed] No logging config found for guild ${guildId}`);
        return null;
    }

    const config = configRows[0];

    // Check if logging is globally disabled for this guild
    if (config.enabled === 0) {
        logger.debug(`[sendLogEmbed] Logging disabled for guild ${guildId}`);
        return null;
    }

    const enabledEvents = safeJsonArray(config.enabled_events, 'logging enabled_events');

    // The rule is categoryOn (core/log-actions.js), the same one the page's switches show.
    const choice = { list: enabledEvents, savedAt: config.events_saved_at };
    if (!categoryOn(eventType, choice)) {
        logger.debug(`[sendLogEmbed] Event type '${eventType}' is off for guild ${guildId}. Saved list: ${enabledEvents.join(', ') || 'none'}`);
        return null;
    }

    logger.debug(`[sendLogEmbed] Event type '${eventType}' is enabled for guild ${guildId}`);

    // Check for category-specific channel override
    const [eventConfigRows] = await db.execute(
        'SELECT log_channel_id, enabled FROM log_event_config WHERE guild_id = ? AND event_type = ?',
        [guildId, eventType]
    );

    let targetChannelId = config.log_channel_id;

    if (eventConfigRows && eventConfigRows.length > 0) {
        const eventConfig = eventConfigRows[0];

        // If event is explicitly disabled in log_event_config, don't log
        if (!categoryOn(eventType, { ...choice, row: eventConfig })) {
            logger.debug(`[sendLogEmbed] Event '${eventType}' explicitly disabled in log_event_config for guild ${guildId}`);
            return null;
        }

        // Use category override channel if set
        if (eventConfig.log_channel_id) {
            targetChannelId = eventConfig.log_channel_id;
            logger.debug(`[sendLogEmbed] Using override channel ${targetChannelId} for event ${eventType}`);
        }
    }

    if (!targetChannelId) {
        logger.debug(`[sendLogEmbed] No target channel configured for guild ${guildId}, event ${eventType}`);
        return null;
    }

    return { channelId: targetChannelId };
}

// Colours a server picked per log action on the Logging page (core/log-actions.js), cached briefly per guild.
// The dashboard runs in this process and drops a guild's entry when it saves.
const ACTION_COLOR_TTL_MS = 60_000;
// The same cache holds the actions the server switched off (log_action_disabled, migration 413) and the
// actions with a channel of their own (log_action_channels, migration 558).
const actionColorCache = new Map(); // guildId -> { at, colors: Map<action, '#RRGGBB'>, disabled: Set<action>, channels: Map<action, id> }

async function actionSettings(guildId) {
    let entry = actionColorCache.get(guildId);
    if (!entry || Date.now() - entry.at > ACTION_COLOR_TTL_MS) {
        let colors = new Map();
        let disabled = new Set();
        let channels = new Map();
        try {
            const [rows] = await db.execute('SELECT action, channel_id FROM log_action_channels WHERE guild_id = ?', [guildId]);
            channels = new Map(rows.map(r => [r.action, String(r.channel_id)]));
        } catch (error) {
            logger.debug(`[sendLogEmbed] Log action channels unavailable for guild ${guildId}: ${error.message}`);
        }
        try {
            const [rows] = await db.execute('SELECT action, color FROM log_action_colors WHERE guild_id = ?', [guildId]);
            colors = new Map(rows.map(r => [r.action, r.color]));
        } catch (error) {
            logger.debug(`[sendLogEmbed] Log action colours unavailable for guild ${guildId}: ${error.message}`);
        }
        try {
            const [rows] = await db.execute('SELECT action FROM log_action_disabled WHERE guild_id = ?', [guildId]);
            disabled = new Set(rows.map(r => r.action));
        } catch (error) {
            logger.debug(`[sendLogEmbed] Switched-off log actions unavailable for guild ${guildId}: ${error.message}`);
        }
        entry = { at: Date.now(), colors, disabled, channels };
        actionColorCache.set(guildId, entry);
    }
    return entry;
}

async function actionChannel(guildId, action) {
    return (await actionSettings(guildId)).channels.get(action) || null;
}

async function customActionColor(guildId, action) {
    return (await actionSettings(guildId)).colors.get(action) || null;
}

async function isLogActionDisabled(guildId, action) {
    return (await actionSettings(guildId)).disabled.has(action);
}

function invalidateLogActionColorsInProcess(guildId) {
    actionColorCache.delete(guildId);
}

/**
 * The Logging page's ignore lists (logging_config.ignored_channels / ignored_roles / ignore_bots,
 * migration 420). They apply only to what members do in channels — the categories below — and only
 * when the caller names the subject (sendLogEmbed's 5th argument). Moderation, security and server
 * logs are never hidden by them: ignoring a channel must not hide a ban.
 *
 * log_counter_channels (migration 785) is the switch below them: also log the renames of counter channels
 * (core/counter-channels.js), off unless the server turns it on. log_voice_rooms (migration 788) is the same for temporary voice
 * channels (isRoomNoise).
 */
const IGNORABLE_LOG_EVENTS = new Set([
    'messageDelete', 'messageUpdate', 'channelPinsUpdate',
    'reactionAdd', 'reactionRemove', 'reactionRemoveAll', 'reactionRemoveEmoji',
    'pollVoteAdd', 'pollVoteRemove',
    'memberUpdate',
    'voiceUpdate', 'voiceStream', 'voiceVideo', 'voiceSelfMute',
    'commandUsage',
]);

const NO_LOG_IGNORES = Object.freeze({ channels: new Set(), roles: new Set(), bots: false, any: false, counters: false, rooms: false });

/** A guild's ignore lists, cached through utils/configCache.js (dropped when the dashboard saves). */
async function logIgnoreFilters(guildId) {
    try {
        return await configCache.get('logging_ignores', guildId, async () => {
            const [rows] = await db.execute('SELECT * FROM logging_config WHERE guild_id = ?', [guildId]);
            const row = rows?.[0];
            if (!row) return NO_LOG_IGNORES;
            const channels = new Set(safeJsonArray(row.ignored_channels, 'logging ignored_channels').map(String));
            const roles = new Set(safeJsonArray(row.ignored_roles, 'logging ignored_roles').map(String));
            const bots = !!row.ignore_bots;
            return { channels, roles, bots, any: bots || channels.size > 0 || roles.size > 0, counters: !!row.log_counter_channels, rooms: !!row.log_voice_rooms };
        });
    } catch (error) {
        // Columns missing (migration 420 not applied) or the DB is unreachable: log as before.
        logger.debug(`[sendLogEmbed] Log ignore lists unavailable for guild ${guildId}: ${error.message}`);
        return NO_LOG_IGNORES;
    }
}

/**
 * Whether a log about this subject is hidden by the guild's ignore lists.
 * @param {import('discord.js').Guild} guild
 * @param {string} eventType  the log category
 * @param {{ channel?: any, channelId?: string, channels?: Array<any>, member?: any, user?: any, userId?: string, bot?: boolean }} subject
 *        channel(s): where it happened (a thread or channel also matches through its parent channel and category);
 *        member / user / userId: who did it.
 */
async function isLogSubjectIgnored(guild, eventType, subject) {
    if (!guild?.id || !subject || !IGNORABLE_LOG_EVENTS.has(eventType)) return false;
    const filters = await logIgnoreFilters(guild.id);
    if (!filters.any) return false;

    if (filters.channels.size) {
        const places = [subject.channel, subject.channelId, ...(Array.isArray(subject.channels) ? subject.channels : [])];
        for (const place of places) {
            if (!place) continue;
            const channel = typeof place === 'string' ? guild.channels?.cache?.get(place) : place;
            const ids = [typeof place === 'string' ? place : place.id, channel?.parentId, channel?.parent?.parentId];
            if (ids.some(id => id && filters.channels.has(String(id)))) return true;
        }
    }

    const userId = subject.userId ?? subject.member?.id ?? subject.user?.id ?? null;
    const member = subject.member?.roles?.cache ? subject.member : (userId ? guild.members?.cache?.get(userId) : null);
    const user = subject.user ?? member?.user ?? (userId ? guild.client?.users?.cache?.get(userId) : null);
    if (filters.bots && (subject.bot === true || user?.bot)) return true;
    if (filters.roles.size && member?.roles?.cache?.some(role => filters.roles.has(role.id))) return true;
    return false;
}

/**
 * @param action  the log's action key in core/log-actions.js. A category with one action uses the category
 *                key (the default); one with several (voiceUpdate: join / leave / move) passes its own.
 * @param subject where it happened and who did it, for the Logging page's ignore lists (isLogSubjectIgnored).
 *                Omit it for logs those lists must never hide.
 */
async function sendLogEmbed(guild, eventType, embed, action = eventType, subject = null) {
    try {
        // Never log emoji / sticker / soundboard changes — the owner does not
        // want these categories logged in any guild.
        if (/^(emoji|sticker|soundboard)/i.test(eventType || '')) return;

        // The Logging page's ignored channels, roles and bots (see isLogSubjectIgnored).
        if (subject && await isLogSubjectIgnored(guild, eventType, subject)) {
            logger.debug(`[sendLogEmbed] '${eventType}' skipped by the ignore lists for guild ${guild.id}`);
            return;
        }

        // This one action switched off on the Logging page (its category can still be on).
        if (await isLogActionDisabled(guild.id, action)) {
            logger.debug(`[sendLogEmbed] Action '${action}' switched off for guild ${guild.id}`);
            return;
        }

        const target = await resolveLogTarget(guild.id, eventType);
        if (!target) return;
        // An action can post to a channel of its own (log_action_channels, migration 558) while its event
        // stays on; a channel that is gone falls back to the event's, so a deleted channel never loses logs.
        const ownChannel = action !== eventType ? await actionChannel(guild.id, action) : null;
        const targetChannelId = ownChannel && guild.channels?.cache?.has(ownChannel) ? ownChannel : target.channelId;

        // A colour the server chose for this action; otherwise the embed keeps the colour its action gave it.
        const customColor = await customActionColor(guild.id, action);
        if (customColor) embed.setColor(customColor);
        // <@id> in an embed draws as @unknown-user on any app that has not loaded that member, and <#id> as # unknown once the channel
        // is gone: names instead.
        await nameEmbedMentions(embed, guild, { places: true });

        logger.debug(`[sendLogEmbed] Attempting to send ${eventType} log to channel ${targetChannelId} for guild ${guild.id}`);

        // Build the payload once. Guilds opted into Components V2 receive the
        // container form; everyone else gets the legacy embed. Both payload
        // shapes are accepted by both webhook.send and channel.send.
        const v2 = await usesModlogV2(guild.id);
        // allowedMentions: a log repeats what members wrote, and the text of a container can ping.
        const payload = v2
            ? { components: [embedToContainer(embed)], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } }
            : { embeds: [embed] };

        // Try to use webhook first (respects custom webhooks from dashboard)
        const webhookClient = await getLogWebhookClient(guild.id, targetChannelId);

        if (webhookClient) {
            try {
                const posted = await webhookClient.send(payload);
                recordBotMessage({
                    guildId: guild.id, channelId: targetChannelId,
                    messageId: posted?.id || null, templateKey: action, feature: 'log',
                });
                logger.debug(`[sendLogEmbed] Sent via webhook to channel ${targetChannelId}`);
                // A handle for editLogEmbed (the join log fills in late fields). Callers that ignore it lose nothing.
                return posted?.id ? { channelId: targetChannelId, messageId: posted.id, webhook: webhookClient, message: null, action } : undefined;
            } catch (webhookError) {
                logger.warn('[sendLogEmbed] Webhook send failed, falling back to channel.send()', {
                    error: webhookError.message
                });
            }
        }

        // Fallback: Send via regular channel
        const logChannel = await guild.channels.fetch(targetChannelId).catch((err) => {
            logger.warn(`[sendLogEmbed] Failed to fetch channel ${targetChannelId}:`, err.message);
            return null;
        });

        if (!logChannel || !logChannel.isTextBased()) {
            logger.debug(`[sendLogEmbed] Channel ${targetChannelId} not found or not text-based for guild ${guild.id}`);
            return;
        }

        const sent = await logChannel.send(payload);
        recordBotMessage({
            guildId: guild.id, channelId: targetChannelId,
            messageId: sent?.id || null, templateKey: action, feature: 'log',
        });
        logger.debug(`[sendLogEmbed] Successfully sent via channel.send() to channel ${targetChannelId}`);
        return sent?.id ? { channelId: targetChannelId, messageId: sent.id, webhook: null, message: sent, action } : undefined;
    } catch (error) {
        logger.error('[sendLogEmbed] Error sending log embed', {
            guildId: guild.id,
            eventType,
            error: error.message
        });
    }
}

/**
 * Replace the embed of a log post sendLogEmbed made (its returned handle), in the same shape it was posted
 * (Components V2 container or legacy embed) and with the server's colour for the action. Edits only our own
 * post: through the webhook that sent it, or the bot's own message. Returns true when it edited.
 */
async function editLogEmbed(guild, handle, embed) {
    if (!handle?.messageId) return false;
    try {
        const customColor = await customActionColor(guild.id, handle.action);
        if (customColor) embed.setColor(customColor);
        // <@id> in an embed draws as @unknown-user on any app that has not loaded that member, and <#id> as # unknown once the channel
        // is gone: names instead.
        await nameEmbedMentions(embed, guild, { places: true });
        const v2 = await usesModlogV2(guild.id);
        const payload = v2
            ? { components: [embedToContainer(embed)], flags: MessageFlags.IsComponentsV2 }
            : { embeds: [embed] };
        const edited = v2 ? { components: payload.components, allowedMentions: { parse: [] } } : payload;
        if (handle.webhook) {
            await handle.webhook.editMessage(handle.messageId, edited);
        } else if (handle.message?.edit) {
            await handle.message.edit(edited);
        } else {
            const channel = await guild.channels.fetch(handle.channelId);
            const msg = await channel.messages.fetch(handle.messageId);
            if (msg.author?.id !== guild.client.user?.id) return false;
            await msg.edit(edited);
        }
        return true;
    } catch (error) {
        logger.warn(`[editLogEmbed] could not edit log ${handle.messageId} in ${guild.id}: ${error.message}`);
        return false;
    }
}

/**
 * One row of the Action log.
 * @param who  who did it, from core/log-who.js whoDid(). Fills moderator_id and the reason where the caller has none, for_user_id (for
 *             whom one of our bots acted) and metadata.by. The log waited for the audit log to say so: the row keeps the
 *             time it happened.
 */
async function saveAuditLog(
    guildId,
    eventType,
    userId,
    targetId,
    moderatorId,
    channelId,
    action,
    reason,
    oldValue,
    newValue,
    metadata = {},
    who = null
) {
    const columns = ['guild_id', 'event_type', 'user_id', 'target_id', 'moderator_id', 'channel_id', 'action', 'reason', 'old_value', 'new_value', 'metadata'];
    const values = [guildId, eventType, userId || null, targetId || null, moderatorId || who?.id || null, channelId || null,
        action, reason || who?.reason || null, oldValue || null, newValue || null, JSON.stringify({ ...metadata, ...whoMeta(who) })];
    const marks = columns.map(() => '?');
    const late = who?.at ? Math.round((Date.now() - who.at) / 1000) : 0;
    if (late > 0) { columns.push('`timestamp`'); marks.push('NOW() - INTERVAL ? SECOND'); values.push(late); }
    const insert = (extra = [], more = []) => db.execute(
        `INSERT INTO audit_logs (${[...columns, ...extra].join(', ')}) VALUES (${[...marks, ...extra.map(() => '?')].join(', ')})`, [...values, ...more]);
    try {
        // for_user_id came with migration 786: without it the row is kept as before.
        if (who?.forId) await insert(['for_user_id'], [who.forId]).catch((error) => (error?.code === 'ER_BAD_FIELD_ERROR' ? insert() : Promise.reject(error)));
        else await insert();
    } catch (error) {
        logger.error(`[AUDIT LOG] Failed to save audit log: ${error.message}`, { guildId, eventType, error: error.message });
    }
}

// ===========================
// EXISTING LOG FUNCTIONS
// ===========================

// ---------------------------------------------------------------- message deletes (2026-11-22)
//
// Every guild message is stored (utils/message-cache.js), so a delete log says what it said, when it was sent, when it
// was deleted and WHO deleted it: one of our bots and the feature (core/rest-delete-hook.js), a moderator (audit log),
// or the author (core/delete-attribution-live.js). Bot-authored messages are logged too (stale go-live removal), except
// our own log posts in the delete-log channel and log posts recorded in bot_messages, so a cleanup of log posts never
// becomes more log posts. A "not stored" line says why (core/delete-attribution.js#whyNotStored).

// When every message started being stored: when migration 488 ran (it is applied just before the code that uses it
// is promoted), else the constant in utils/message-cache.js.
let _captureSince = { at: 0, value: CAPTURE_ALL_SINCE };
async function captureAllSince() {
    if (Date.now() - _captureSince.at < 3_600_000) return _captureSince.value;
    _captureSince.at = Date.now();
    try {
        const [rows] = await db.execute("SELECT executed_at FROM migrations WHERE name = '488_message_logs_delete_attribution.js' LIMIT 1");
        const t = rows?.[0]?.executed_at ? new Date(rows[0].executed_at).getTime() : NaN;
        if (Number.isFinite(t)) _captureSince.value = t;
    } catch { /* keep the constant */ }
    return _captureSince.value;
}
const _retentionCache = new Map();   // guildId -> { days, exp }

/** The window message copies are kept for in this guild: the bot-wide policy if enabled, else the server's own, else null. */
async function messageRetentionDays(guildId) {
    const hit = _retentionCache.get(guildId);
    if (hit && hit.exp > Date.now()) return hit.days;
    let days = null;
    try {
        const [g] = await db.execute(
            "SELECT retain_days FROM data_retention_policy WHERE table_name = 'message_logs' AND enabled = 1 AND retain_days > 0");
        if (g?.[0]?.retain_days) days = Number(g[0].retain_days);
        const [s] = await db.execute(
            "SELECT message_logs_days FROM log_retention_policy WHERE guild_id = ? AND event_type = 'guild' AND message_logs_days IS NOT NULL", [guildId]);
        const own = Number(s?.[0]?.message_logs_days);
        if (Number.isFinite(own) && own > 0 && (!days || own < days)) days = own;
    } catch { /* tables missing: no limit known */ }
    _retentionCache.set(guildId, { days, exp: Date.now() + 10 * 60_000 });
    if (_retentionCache.size > 5000) _retentionCache.clear();
    return days;
}

/** Why there is no stored copy of this message, in words (never "sent before bot restart"). */
async function notStoredReason(guild, channel, messageId) {
    const me = guild.members?.me;
    let readable = true;
    try { readable = channel?.permissionsFor?.(me)?.has?.(['ViewChannel', 'ReadMessageHistory']) ?? true; } catch { readable = true; }
    const since = await captureAllSince();
    return whyNotStored({
        messageId,
        botJoinedAt: me?.joinedTimestamp || null,
        retentionDays: await messageRetentionDays(guild.id),
        formerRetention: { days: 90, until: since },
        captureAllSince: since,
        processStartedAt: Date.now() - Math.round(process.uptime() * 1000),
        channelReadable: readable,
    }).text;
}

/**
 * A deleted bot/webhook message that is one of our own log posts: in this guild's delete-log channel, or recorded
 * in bot_messages as a log. Logging those would turn a cleanup of log posts into more log posts.
 */
async function isOwnLogPost(guild, channelId, messageId, { isBot, authorKnown }) {
    if (authorKnown && !isBot) return false;
    try {
        const target = await resolveLogTarget(guild.id, 'messageDelete');
        if (target?.channelId && target.channelId === channelId) return true;
    } catch { /* no target: fall through */ }
    if (!messageId) return false;
    try {
        const [rows] = await db.execute(
            "SELECT 1 FROM bot_messages WHERE guild_id = ? AND message_id = ? AND feature = 'log' LIMIT 1", [guild.id, messageId]);
        return rows.length > 0;
    } catch { return false; }
}

function deletionForRow(a) {
    if (!a) return null;
    const reason = a.source === 'bot'
        ? [a.label, a.file, a.reason].filter(Boolean).join(' | ')
        : (a.reason || a.why || null);
    return { byId: a.byId || null, byTag: a.byTag || null, source: a.source || 'unknown', reason };
}

const ts = (ms, style = 'f') => `<t:${Math.floor(ms / 1000)}:${style}>`;

/** @returns {Promise<{ source:string, optedOut:boolean }|undefined>} who deleted it (core/delete-attribution-live.js), for core/deleted-pings.js */
async function logMessageDelete(message) {
    if (!message.guild) return;

    const guild = message.guild;
    const guildId = guild.id;
    const channelId = message.channel?.id ?? message.channelId;
    const messageId = message.id;
    const live = message.author ? message : null;   // discord.js still held the message

    const cached = live ? null : await getMessageById(messageId);
    const authorId = live?.author?.id ?? cached?.author_id ?? withheldAuthor(messageId) ?? null;
    const authorTag = live?.author?.tag ?? cached?.author_tag ?? null;
    const isBot = !!(live ? (live.author.bot || live.webhookId) : (cached?.is_bot || cached?.webhook_id));
    const webhookId = live?.webhookId ?? cached?.webhook_id ?? null;

    // Our own log posts are never logged as deleted (no feedback loop).
    if (await isOwnLogPost(guild, channelId, messageId, { isBot, authorKnown: !!authorId })) {
        logger.debug(`[logMessageDelete] Skipped our own log post ${messageId} in ${channelId}`);
        await markMessagesDeleted([messageId], 'DELETE');
        return;
    }

    // /privacy opt-out message-logging: the bot keeps no copy of this member's messages and writes no content to its
    // own log files or evidence channel. The server's log embed still shows what discord.js held in memory.
    const optedOut = authorId ? await isMessageLoggingOptedOut(authorId) : false;

    let content;
    let embedText = null;
    // A bot token, webhook URL or API key never goes into a log post or the bot's log lines (core/secret-scanner.js
    // deletes such messages; the stored copy was redacted when it was saved).
    if (live) {
        content = redactSecrets(live.content) || null;
        embedText = redactSecrets(renderEmbedSummary(summarizeEmbeds(live), 1024));
    } else if (cached) {
        content = cached.content || null;
        embedText = renderEmbedSummary(cached.embeds_json, 1024);
    } else if (optedOut || withheldAuthor(messageId)) {
        content = '[withheld: author opted out of message logging]';
    } else {
        content = await notStoredReason(guild, message.channel, messageId);
    }
    const stored = !!(live || cached);
    if (stored && !content && !embedText) content = '(no text content)';

    const authorInfo = authorId
        ? `${authorTag || 'Unknown'} (${authorId})${webhookId ? ' · webhook' : isBot ? ' · bot' : ''}`
        : 'Unknown (not stored)';

    // Who deleted it.
    let attribution = null;
    try {
        attribution = await attributeDeletion(guild, {
            messageIds: [messageId], channelId, authorId, kind: 'single',
            interactionId: live?.interactionMetadata?.id ?? null,
        });
    } catch (error) {
        attribution = { source: 'unknown', why: `attribution failed: ${error.message}` };
    }
    const deletedBy = describeDeleter(attribution);
    const deletedAt = Date.now();
    const sentAt = snowflakeTime(messageId);

    // A bot's own short-lived reply that the same bot removed within SELF_CLEANUP_WINDOW_MS (cooldown notices,
    // "needs a subcommand" hints, ephemeral-style cleanups): stored with who deleted it, but no log post. Go-live and
    // announcement posts, and anything a person deleted, are always logged (core/delete-attribution.js#isSelfCleanup).
    if (isSelfCleanup({ isBot, authorId, webhookId, attribution, sentAt, deletedAt, content: live ? live.content : cached?.content, embedText })) {
        logger.info(`[logMessageDelete] Not posted (self-cleanup within ${SELF_CLEANUP_WINDOW_MS / 1000}s): ${authorTag || authorId} removed its own message ${messageId} in #${message.channel?.name || channelId} after ${Math.round((deletedAt - sentAt) / 1000)}s (${attribution?.label || attribution?.source || 'unknown'})`, {
            guildId, channelId, messageId, deleteSource: attribution?.source || 'unknown', deleteFeature: attribution?.label || null,
            botId: message.client.botId || 'default', category: 'messageDelete', suppressed: 'self_cleanup',
        });
        if (live) await saveMessage(live);
        await markMessagesDeleted([messageId], 'DELETE', deletionForRow(attribution));
        return;
    }

    const botIdentifier = message.client.isDefaultBot
        ? 'Default Bot'
        : `Custom Bot ${message.client.botId}`;

    // Metadata only: the text and the author's name never go into the bot's own log files (winston, pm2, Loki),
    // which /privacy delete and a server's retention cannot reach. The copy lives in message_logs. (privacy 2026-11-22)
    const contentLength = optedOut ? null : String(content || embedText || '').length;
    logger.info(`[${botIdentifier}] Message deleted in ${channelId} (author ${authorId}, ${contentLength === null ? 'withheld: author opted out' : `${contentLength} chars`}) — deleted by ${attribution?.byId || attribution?.source || 'unknown'}`, {
        guildId,
        channelId,
        userId: authorId,
        messageId,
        contentLength,
        deletedBy: attribution?.byId || null,
        deleteSource: attribution?.source || 'unknown',
        deleteFeature: attribution?.label || null,
        botId: message.client.botId || 'default',
        category: 'messageDelete'
    });

    // Attachments: what discord.js held, else the URLs we cached. With deleted-image evidence on,
    // images are re-hosted so the links below keep working after Discord removes the originals.
    const liveAttachments = live?.attachments?.size ? live.attachments : null;
    const logSubject = { channel: message.channel, member: message.member, userId: authorId, bot: isBot };
    const ignored = await isLogSubjectIgnored(guild, 'messageDelete', logSubject);
    let evidence = null;
    if (!optedOut && !ignored && !isBot && (await getEvidenceConfig(guildId)).enabled) {
        const target = await resolveLogTarget(guildId, 'messageDelete').catch((error) => {
            logger.error('[logMessageDelete] Could not resolve the delete-log channel', { guildId, error: error.message });
            return null;
        });
        evidence = await preserveDeletedAttachments({
            guild,
            sourceChannelId: channelId,
            messageId,
            authorId,
            authorTag,
            liveAttachments,
            logRow: cached,
            fallbackChannelId: target?.channelId || null,
        }).catch((error) => {
            logger.error('[logMessageDelete] Evidence capture failed', { guildId, messageId, error: error.message });
            return null;
        });
    }
    const fallbackAttachments = liveAttachments
        ? [...liveAttachments.values()].map(a => ({ name: a.name, url: a.url }))
        : (optedOut ? [] : cachedAttachmentList(cached));

    const channelLabel = message.channel?.name ? `${message.channel}` : `<#${channelId}>`;
    const embed = new EmbedBuilder()
        .setColor(themeColor(guildId, 'danger'))
        .setTitle(isBot ? '💬 Bot Message Deleted' : '💬 Message Deleted')
        .setDescription(`Message${authorTag ? ` by ${authorTag}` : ''} was deleted in ${channelLabel}`)
        .addFields(
            { name: 'Author', value: authorInfo.slice(0, 1024), inline: true },
            { name: 'Channel', value: `${message.channel?.name || goneName(channelId) || channelId}`, inline: true },
            { name: 'Message ID', value: messageId, inline: true },
            { name: 'Sent', value: sentAt ? `${ts(sentAt)} (${ts(sentAt, 'R')})` : 'Unknown', inline: true },
            { name: 'Deleted', value: `${ts(deletedAt)} (${ts(deletedAt, 'R')})`, inline: true },
            { name: 'Deleted by', value: deletedBy.slice(0, 1024), inline: false },
        )
        .setTimestamp(deletedAt);
    if (content) embed.addFields({ name: 'Content', value: content.substring(0, 1024), inline: false });
    if (embedText && !optedOut) embed.addFields({ name: 'Embed', value: embedText, inline: false });
    if (stored && !optedOut) {
        const { versions } = await previousVersion(messageId, Number.MAX_SAFE_INTEGER);
        if (versions > 1) embed.addFields({ name: 'Edit history', value: `Edited ${versions - 1} time${versions === 2 ? '' : 's'}; every version is stored. Paste the message ID into Message lookup on the dashboard (Logging) to see them.`, inline: false });
    }

    const attachmentText = describeAttachments(evidence, fallbackAttachments);
    if (attachmentText) {
        embed.addFields({ name: 'Attachments', value: attachmentText, inline: false });
    }
    const firstImage = evidence?.items?.find(i => i.status === 'rehosted' && i.storedUrl);
    if (firstImage) embed.setImage(firstImage.storedUrl);
    if (optedOut) embed.setFooter({ text: 'Author has opted out of message logging — nothing from this message was stored by the bot.' });

    if (!ignored) await sendLogEmbed(guild, 'messageDelete', embed, 'messageDelete', logSubject);

    // The cached copy is now evidence of a deleted message rather than plain cache, with who deleted it. A message
    // only discord.js held (sent before full capture, or not saved) is stored first, so the record exists.
    if (live) await saveMessage(live);
    await markMessagesDeleted([messageId], 'DELETE', deletionForRow(attribution));
    return { source: attribution?.source ?? 'unknown', optedOut };
}

/** Attachment names/URLs from a message_logs row (JSON array of URLs). */
function cachedAttachmentList(row) {
    if (!row?.attachment_urls) return [];
    try {
        const urls = JSON.parse(row.attachment_urls);
        if (!Array.isArray(urls)) return [];
        return urls.filter(u => typeof u === 'string').map(url => {
            let name = 'attachment';
            try { name = decodeURIComponent(new URL(url).pathname.split('/').pop() || name); } catch { /* keep default */ }
            return { name, url };
        });
    } catch {
        return [];
    }
}

/**
 * Log an automatic moderation action (spam filter, pattern match, heat threshold).
 *
 * The automod paths used to punish silently — they deleted messages and applied
 * timeouts but only ever wrote to Winston, so a guild watching its log channels saw
 * nothing while members were being muted. Routed through sendLogEmbed so the guild's
 * normal logging_config / log_event_config wiring applies.
 *
 * @param {import('discord.js').Guild} guild
 * @param {import('discord.js').User} user - the member acted on
 * @param {string} action - 'Delete' | 'Warn' | 'Mute' | 'Kick' | 'Ban'
 * @param {string} reason - human-readable trigger description
 * @param {Object} [details] - optional extra fields
 * @param {number} [details.durationMinutes] - timeout length, if any
 * @param {string} [details.source] - which subsystem acted, e.g. 'Anti-Spam Filter'
 * @param {import('discord.js').GuildChannel} [details.channel] - where it happened
 */
async function logAutomodAction(guild, user, action, reason, details = {}) {
    if (!guild || !user) return;

    const severity = (action === 'Kick' || action === 'Ban') ? 'danger'
        : (action === 'Mute') ? 'warning'
        : 'primary';

    const embed = new EmbedBuilder()
        .setColor(themeColor(guild.id, severity))
        .setTitle(`🤖 Automod: ${action}`)
        .addFields(
            { name: 'User', value: `${user.tag ?? user.username} (${user.id})`, inline: true },
            { name: 'Action', value: action, inline: true }
        )
        .setTimestamp();

    if (details.source) embed.addFields({ name: 'Triggered By', value: details.source, inline: true });
    if (details.channel) embed.addFields({ name: 'Channel', value: `${details.channel}`, inline: true });
    if (details.durationMinutes) {
        embed.addFields({ name: 'Duration', value: `${details.durationMinutes} minute(s)`, inline: true });
    }
    embed.addFields({ name: 'Reason', value: String(reason || 'No reason provided').substring(0, 1024) });

    // The Logging page's toggle for this is "automodAction"; only a couple of older configs
    // carry "automod". Posting under "automod" alone dropped every bot automod action — mutes
    // included — for guilds that had ticked the toggle, leaving a bare "Member Timed Out" with no why.
    if (await resolveLogTarget(guild.id, 'automod').catch(() => null)) {
        await sendLogEmbed(guild, 'automod', embed,
            severity === 'danger' ? 'automod.removed' : severity === 'warning' ? 'automod.muted' : 'automod.other');
    } else {
        await sendLogEmbed(guild, 'automodAction', embed,
            severity === 'danger' ? 'automod.removed' : severity === 'warning' ? 'automod.muted' : 'automod.other');
    }
}

// A real edit's gateway event lands within milliseconds. Anything claiming to be
// older than this is Discord replaying a long-settled state, not a live edit.
const EDIT_FRESHNESS_MS = 5 * 60 * 1000;

async function logMessageUpdate(oldMessage, newMessage, { prior = undefined } = {}) {
    if (!newMessage.guild) return;

    if (newMessage.author && newMessage.author.bot) return;

    // Skip if we don't have author information (partial message)
    if (!newMessage.author) return;

    // Discord fires MESSAGE_UPDATE for plenty of things a human never touched:
    // link embeds finishing their unfurl, pins, flag changes, and — the big one —
    // re-signing attachment CDN URLs on old posts, which our own message-cache seed
    // provokes every startup by fetching message history. None of those are edits,
    // and only a genuine user edit sets edited_timestamp.
    if (!newMessage.editedTimestamp) return;

    // An edited_timestamp from months ago rode in on one of those re-broadcasts —
    // the message was edited once, long ago, and Discord is just restating it.
    if (Date.now() - newMessage.editedTimestamp > EDIT_FRESHNESS_MS) return;

    const guildId = newMessage.guild.id;
    const channelId = newMessage.channel.id;
    const userId = newMessage.author.id;
    const messageId = newMessage.id;
    const newContent = redactSecrets(newMessage.content);

    // oldMessage is a clone of whatever discord.js had cached. For a message posted
    // before this process started there is no cached copy, so its content is null —
    // which is not the same as "the message was empty". Fall back to our own
    // message_logs copy (messageUpdate.js only overwrites it after we run).
    const optedOut = await isMessageLoggingOptedOut(userId);

    // The version this edit replaced: discord.js's copy, else the newest stored version older than this edit
    // (message_revisions; right even when another of our bots already stored the new text), else our stored copy
    // (read by events/messageUpdate.js before it is overwritten).
    let oldContent = oldMessage && !oldMessage.partial ? redactSecrets(oldMessage.content) : null;
    let history = { previous: null, versions: 0 };
    if (!optedOut) history = await previousVersion(messageId, newMessage.editedTimestamp);
    if ((oldContent === null || oldContent === undefined) && !optedOut) {
        if (history.previous) {
            oldContent = history.previous.content ?? null;
        } else {
            const cached = prior !== undefined ? prior : await getMessageById(messageId);
            oldContent = cached ? cached.content : null;
        }
    }

    // Content genuinely unchanged — an attachment or embed changed, not the text.
    if (oldContent !== null && oldContent === newContent) return;

    const botIdentifier = newMessage.client.isDefaultBot
        ? 'Default Bot'
        : `Custom Bot ${newMessage.client.botId}`;

    // Metadata only: no message text and no author name in the bot's own log files (see logMessageDelete).
    const oldLength = oldContent === null ? null : String(oldContent).length;
    const newLength = newContent == null ? 0 : String(newContent).length;
    logger.info(`[${botIdentifier}] Message edited in ${channelId} by ${userId} (${optedOut ? 'author opted out' : `${oldLength === null ? 'not cached' : `${oldLength} chars`} -> ${newLength} chars`})`, {
        guildId,
        channelId,
        userId,
        messageId,
        oldLength: optedOut ? null : oldLength,
        newLength: optedOut ? null : newLength,
        botId: newMessage.client.botId || 'default',
        category: 'messageUpdate'
    });

    const embed = new EmbedBuilder()
        .setColor(0xFEE75C)
        .setTitle('✏️ Message Edited')
        .setDescription(withJumpLink(`Message by ${newMessage.author} was edited in ${newMessage.channel}`, messageJumpUrl(guildId, channelId, messageId)))
        .addFields(
            { name: 'Author', value: `${newMessage.author.tag} (${newMessage.author.id})`, inline: true },
            { name: 'Channel', value: `${newMessage.channel.name}`, inline: true },
            { name: 'Before', value: oldContent === null ? (optedOut ? '*Not stored — author opted out of message logging*' : '*Not cached*') : (oldContent ? oldContent.substring(0, 1024) : 'No content'), inline: false },
            { name: 'After', value: newContent ? newContent.substring(0, 1024) : 'No content', inline: false }
        )
        .setTimestamp();
    // Every earlier version is kept (message_revisions); this edit adds one more.
    if (!optedOut && history.versions > 0) {
        embed.addFields({ name: 'Edit history', value: `${history.versions} earlier version${history.versions === 1 ? '' : 's'} stored. Paste the message ID (${messageId}) into Message lookup on the dashboard (Logging) to see every version.`, inline: false });
    }

    await sendLogEmbed(newMessage.guild, 'messageUpdate', embed, 'messageUpdate',
        { channel: newMessage.channel, member: newMessage.member, user: newMessage.author });
}

async function logMemberUpdate(oldMember, newMember) {
    if (oldMember.partial || newMember.partial) return;

    const guildId = newMember.guild.id;
    const userId = newMember.id;

    if (oldMember.nickname !== newMember.nickname) {
        logger.info(`Member ${newMember.user.tag} nickname changed from "${oldMember.nickname || 'None'}" to "${newMember.nickname || 'None'}".`, {
            guildId,
            userId,
            oldNickname: oldMember.nickname,
            newNickname: newMember.nickname,
            category: 'memberUpdate'
        });

        const embed = new EmbedBuilder()
            .setColor(themeColor(guildId, 'primary'))
            .setTitle('👤 Nickname Changed')
            .setDescription(`${newMember} updated their nickname`)
            .addFields(
                { name: 'User', value: `${newMember.user.tag} (${newMember.id})`, inline: false },
                { name: 'Before', value: oldMember.nickname || 'None', inline: true },
                { name: 'After', value: newMember.nickname || 'None', inline: true }
            )
            .setTimestamp();

        await sendLogEmbed(newMember.guild, 'memberUpdate', embed, 'memberUpdate.nickname', { member: newMember });
    }

    const oldRoles = oldMember.roles.cache.map(r => r.id);
    const newRoles = newMember.roles.cache.map(r => r.id);

    const addedRoles = newRoles.filter(roleId => !oldRoles.includes(roleId));
    const removedRoles = oldRoles.filter(roleId => !newRoles.includes(roleId));

    if (addedRoles.length > 0) {
        const roleNames = addedRoles.map(id => newMember.guild.roles.cache.get(id)?.name || id).join(', ');
        logger.info(`Roles added to ${newMember.user.tag}: ${roleNames}.`, {
            guildId,
            userId,
            addedRoles,
            category: 'memberUpdate'
        });

        const embed = new EmbedBuilder()
            .setColor(themeColor(guildId, 'success'))
            .setTitle('🎭 Roles Added')
            .setDescription(`${newMember} received new roles`)
            .addFields(
                { name: 'User', value: `${newMember.user.tag} (${newMember.id})`, inline: false },
                { name: 'Roles Added', value: roleNames, inline: false }
            )
            .setTimestamp();

        await sendLogEmbed(newMember.guild, 'memberUpdate', embed, 'memberUpdate.rolesAdded', { member: newMember });
    }

    if (removedRoles.length > 0) {
        const roleNames = removedRoles.map(id => newMember.guild.roles.cache.get(id)?.name || id).join(', ');
        logger.info(`Roles removed from ${newMember.user.tag}: ${roleNames}.`, {
            guildId,
            userId,
            removedRoles,
            category: 'memberUpdate'
        });

        const embed = new EmbedBuilder()
            .setColor(themeColor(guildId, 'danger'))
            .setTitle('🎭 Roles Removed')
            .setDescription(`${newMember} lost roles`)
            .addFields(
                { name: 'User', value: `${newMember.user.tag} (${newMember.id})`, inline: false },
                { name: 'Roles Removed', value: roleNames, inline: false }
            )
            .setTimestamp();

        await sendLogEmbed(newMember.guild, 'memberUpdate', embed, 'memberUpdate.rolesRemoved', { member: newMember });
    }
}

async function logVoiceStateUpdate(oldState, newState) {
    // FIX: Add null checks for member and guild
    if (!newState.member || !newState.guild) return;

    const guildId = newState.guild.id;
    const userId = newState.member.id;

    // FIX: Add null checks for oldState.channel and newState.channel
    const oldChannelName = channelTag(oldState.channel, 'Unknown Channel');
    const newChannelName = channelTag(newState.channel, 'Unknown Channel');

    if (!oldState.channelId && newState.channelId) {
        logger.info(`Member ${newState.member.user.tag} joined voice channel ${newChannelName}.`, {
            guildId,
            userId,
            channelId: newState.channelId,
            category: 'voiceUpdate'
        });
    }
    else if (oldState.channelId && !newState.channelId) {
        logger.info(`Member ${newState.member.user.tag} left voice channel ${oldChannelName}.`, {
            guildId,
            userId,
            channelId: oldState.channelId,
            category: 'voiceUpdate'
        });
    }
    else if (oldState.channelId && newState.channelId && oldState.channelId !== newState.channelId) {
        logger.info(`Member ${newState.member.user.tag} switched voice channel from ${oldChannelName} to ${newChannelName}.`, {
            guildId,
            userId,
            oldChannelId: oldState.channelId,
            newChannelId: newState.channelId,
            category: 'voiceUpdate'
        });
    }
}

// ===========================
// MEMBER EVENT HANDLERS
// ===========================

/**
 * The "Member Joined" embed from everything known so far. Pure apart from themeColor; logMemberJoin
 * calls it again when late facts arrive (members-search index lag, roles given after the log) and edits
 * the post when the result differs.
 */
function buildMemberJoinEmbed(member, s) {
    const guild = member.guild;
    const source = s.source || null;
    const invite = resolveInvite({ source, diff: s.diff, lookupInvite: code => cachedInvite(guild.id, code) });
    const method = joinMethodText({ source, diff: s.diff });
    const bypassed = bypassedApplication(guild, source, member);
    const forbiddenBot = !invite && s.diff?.forbidden && !source?.inviteCode && source?.type !== 6
        ? (guild.client?.user?.username || 'The bot') : null;

    const joinedTimestamp = Math.floor((member.joinedTimestamp ?? Date.now()) / 1000);
    const embed = new EmbedBuilder()
        .setColor(themeColor(guild?.id, 'success'))
        .setTitle('👋 Member Joined')
        .setDescription(`${member} joined the server`)
        .addFields(
            { name: 'User', value: `${member.user.tag} (${member.id})`, inline: true },
            { name: 'Account Created', value: `<t:${Math.floor(member.user.createdTimestamp / 1000)}:R>`, inline: true },
            { name: 'Joined At', value: `<t:${joinedTimestamp}:f>`, inline: true }
        )
        .setThumbnail(member.user.displayAvatarURL({ dynamic: true }))
        .setTimestamp(member.joinedAt || new Date());

    const inv = inviteFields(invite, { forbiddenBot, ambiguous: s.diff?.candidates || [] });
    if (inv.length) embed.addFields(...inv);
    if (method) embed.addFields({ name: 'Join Method', value: method, inline: true });

    const f = s.facts || {};
    embed.addFields(historyField({ joins: f.joins, lastLeftAt: f.lastLeftAt, previousJoinAt: f.previousJoinAt }));
    embed.addFields(profileField({ user: member.user, bannerURL: f.bannerURL, flagHistory: f.flagHistory, showBadges: !s.insight }));
    const roleIds = s.roleIds || [...(member.roles?.cache?.keys?.() || [])];
    embed.addFields(statusField({
        guildId: guild.id, roleIds, pending: s.pending ?? !!member.pending,
        verification: member.user.bot ? null : verificationState(f.verifyCfg, roleIds),
    }));

    // Risk insight (core/member-insight.js): account age against the server's threshold, default avatar,
    // Discord's spammer flag, the global ban network, rejoins, earlier protection hits, badges, and a
    // low / medium / high verdict. Per server on/off on the Logging page; never blocks the log.
    if (s.insight) embed.addFields({ name: s.insight.field.name, value: s.insight.field.value, inline: false });
    if (s.application) {
        embed.addFields(
            { name: 'Application Approved By', value: decidedByText(s.application), inline: false },
            ...answerFields(s.application)
        );
    }
    if (bypassed) {
        embed.setColor(themeColor(guild?.id, 'danger'))
            .setTitle('⚠️ Member Joined Without an Application')
            .addFields({
                name: 'Bypassed Apply-to-Join',
                value: `This server requires an approved application, but Discord records this join as **${source.label}**.`
                    + (source.type === 2 ? ' Check the server\'s linked integrations (Server Settings → Integrations).' : '')
            });
    }
    return { embed, invite, bypassed };
}

/** invite_tracker_logs gets one 'join' row per member per join, whenever the invite becomes known. */
async function recordInviteUse(member, s, invite) {
    if (!invite?.code || s.inviteLogged === invite.code) return;
    s.inviteLogged = invite.code;
    await db.execute(
        `INSERT INTO invite_tracker_logs (guild_id, user_id, inviter_id, invite_code, event_type)
         VALUES (?, ?, ?, ?, 'join')`,
        [member.guild.id, member.id, invite.inviterId || 'unknown', invite.code]
    ).catch(err => logger.debug(`[MemberJoin] invite_tracker_logs insert failed: ${err.message}`));
}

const JOIN_SETTLE_MS = 8_000;
const sleepUnref = ms => new Promise(resolve => { const t = setTimeout(resolve, ms); t.unref?.(); });

/**
 * After the post: keep asking members-search (2 s, 8 s, 30 s) while Discord has not indexed the member yet,
 * then re-read roles and screening, and edit the post if anything changed. Never throws.
 */
async function followUpJoinLog(member, s, handle, firstStatus, opts = {}) {
    const guild = member.guild;
    const sleep = opts.sleep || sleepUnref;
    const before = JSON.stringify(buildMemberJoinEmbed(member, s).embed.toJSON());
    if (firstStatus !== 'ok' && firstStatus !== 'forbidden') {
        const r = await fetchJoinSourceWithRetry(guild, member.id, { delays: opts.delays, sleep, lookup: opts.lookup });
        if (r.status === 'ok') {
            s.source = r.source;
            logger.info(`[JOIN] members-search found ${member.user.tag} after ${r.attempts} attempt(s): ${r.source.label}${r.source.inviteCode ? ` via ${r.source.inviteCode}` : ''}`, {
                guildId: guild.id, userId: member.id, inviteCode: r.source.inviteCode, inviterId: r.source.inviterId, category: 'memberJoin',
            });
        } else {
            logger.info(`[JOIN] members-search had no record of ${member.user.tag} after ${r.attempts} attempt(s) (${r.status})`, {
                guildId: guild.id, userId: member.id, category: 'memberJoin',
            });
        }
    } else {
        await sleep(opts.settleMs ?? JOIN_SETTLE_MS);
    }
    const fresh = guild.members?.cache?.get(member.id) || member;
    s.roleIds = [...(fresh.roles?.cache?.keys?.() || [])];
    s.pending = !!fresh.pending;
    const built = buildMemberJoinEmbed(fresh, s);
    await (opts.record || recordInviteUse)(member, s, built.invite);
    if (JSON.stringify(built.embed.toJSON()) === before) return false;
    return (opts.edit || editLogEmbed)(guild, handle, built.embed);
}

/** Tests only (tests/join-log-invite.test.js). */
export const _joinLogInternals = { buildMemberJoinEmbed, followUpJoinLog };

/**
 * @param opts  tests only: { delays, sleep, settleMs, lookup, edit, record, awaitFollowUp }
 */
async function logMemberJoin(member, opts = {}) {
    if (!member.guild) return;
    const guild = member.guild;

    // Discord's own record of how they got in (exact, once the member is indexed), the invite-use diff
    // against this bot's snapshot of every invite (core/invite-cache.js), and the cheap extra facts.
    const [first, diff, facts] = await Promise.all([
        (opts.lookup || lookupJoinSource)(guild, member.id),
        diffAfterJoin(guild),
        gatherJoinFacts(member).catch(() => ({})),
    ]);
    const s = { source: first.source, diff, facts, application: null, insight: null, inviteLogged: null };

    s.application = requiresApplication(guild) && !member.user.bot
        && (!s.source || s.source.type === 7)
        ? await findApprovalForJoin(guild, member.id).catch(() => null)
        : null;
    // The join log announces the approval itself; the sync job skips a claimed row.
    if (s.application && !s.application.posted_at) await claimForPosting(s.application.request_id).catch(() => {});
    s.insight = member.user.bot ? null : await riskFieldForJoin(member);

    const { embed, invite, bypassed } = buildMemberJoinEmbed(member, s);
    await recordInviteUse(member, s, invite);

    logger.info(`[JOIN] ${member.user.tag} joined the server${invite ? ` (invited by ${invite.inviterTag || invite.inviterId} via ${invite.code}, ${invite.via})` : ''}`, {
        guildId: guild.id,
        userId: member.id,
        inviteCode: invite?.code,
        inviterId: invite?.inviterId,
        joinSearch: first.status,
        inviteDiff: diff?.forbidden ? 'forbidden' : (diff?.method || (diff?.seeded ? 'none' : 'unseeded')),
        category: 'memberJoin'
    });

    const handle = await sendLogEmbed(guild, 'memberJoin', embed, bypassed ? 'memberJoin.noApplication' : 'memberJoin.joined');

    await saveAuditLog(
        guild.id,
        'GUILD_MEMBER_JOIN',
        member.id,
        member.id,
        invite?.inviterId || null,
        null,
        'Member joined',
        null,
        null,
        null,
        {
            username: member.user.tag,
            createdAt: member.user.createdAt.toISOString(),
            inviteCode: invite?.code,
            invitedBy: invite?.inviterTag,
            joinMethod: s.source?.label || (diff?.method === 'vanity' ? 'Vanity URL' : undefined),
            ...(s.insight ? { risk: s.insight.risk.level, riskScore: s.insight.risk.score } : {})
        }
    );

    if (!handle) return;
    const follow = followUpJoinLog(member, s, handle, first.status, opts)
        .catch(err => logger.warn(`[JOIN] follow-up for ${member.id} in ${guild.id} failed: ${err.message}`));
    if (opts.awaitFollowUp) await follow;
}

async function logMemberLeave(member, opts) {
    // This is an alias for logGuildMemberRemove for consistency with event naming
    return logGuildMemberRemove(member, opts);
}

async function logMemberNicknameUpdate(oldMember, newMember) {
    if (oldMember.partial || newMember.partial) return;
    if (oldMember.nickname === newMember.nickname) return;

    const guildId = newMember.guild.id;
    const userId = newMember.id;
    const [before, after] = [oldMember.nickname || 'None', newMember.nickname || 'None'];
    const asked = whoDid(newMember.guild, asks.nickname(newMember));

    logger.info(`Member ${newMember.user.tag} nickname changed from "${before}" to "${after}".`, {
        guildId,
        userId,
        oldNickname: oldMember.nickname,
        newNickname: newMember.nickname,
        category: 'memberUpdate'
    });

    const embed = new EmbedBuilder()
        .setColor(themeColor(guildId, 'primary')) // Blurple
        .setTitle('✏️ Nickname Changed')
        .setDescription(`${newMember}'s nickname was changed`)
        .addFields(
            { name: 'User', value: `${newMember.user.tag} (${newMember.id})`, inline: false },
            { name: 'Old Nickname', value: before, inline: true },
            { name: 'New Nickname', value: after, inline: true }
        )
        .setTimestamp();

    const by = await asked;
    embed.addFields(whoFields(by, { aboutId: userId }));
    await sendLogEmbed(newMember.guild, 'memberUpdate', embed, 'memberUpdate.nickname', { member: newMember });

    await saveAuditLog(
        guildId,
        'MEMBER_NICKNAME_UPDATE',
        userId,
        userId,
        null,
        null,
        'Nickname updated',
        null,
        before,
        after,
        { username: newMember.user.tag },
        by
    );
}

async function logMemberRoleUpdate(oldMember, newMember) {
    if (oldMember.partial || newMember.partial) return;

    const guildId = newMember.guild.id;
    const userId = newMember.id;

    const oldRoles = oldMember.roles.cache.map(r => r.id);
    const newRoles = newMember.roles.cache.map(r => r.id);

    // Without what the bot itself does all day (core/quiet-role-changes.js).
    const addedRoles = newRoles.filter(roleId => !oldRoles.includes(roleId) && !isQuietRoleChange(guildId, userId, roleId));
    const removedRoles = oldRoles.filter(roleId => !newRoles.includes(roleId) && !isQuietRoleChange(guildId, userId, roleId));
    if (!addedRoles.length && !removedRoles.length) return;

    // The names now: a role that is deleted has none a moment later. One change has one entry, whether it gives, takes or both.
    const namesOf = (ids) => ids.map(id => newMember.guild.roles.cache.get(id)?.name || goneName(id) || id).join(', ');
    const [addedNames, removedNames] = [namesOf(addedRoles), namesOf(removedRoles)];
    const by = await whoDid(newMember.guild, asks.roles(newMember, addedRoles, removedRoles));

    if (addedRoles.length > 0) {
        const roleNames = addedNames;
        logger.info(`Roles added to ${newMember.user.tag}: ${roleNames}.`, {
            guildId,
            userId,
            addedRoles,
            category: 'memberUpdate'
        });

        const embed = new EmbedBuilder()
            .setColor(themeColor(guildId, 'success'))
            .setTitle('🎭 Roles Added')
            .setDescription(`${newMember} received new roles`)
            .addFields(
                { name: 'User', value: `${newMember.user.tag} (${newMember.id})`, inline: false },
                { name: 'Roles Added', value: roleNames, inline: false },
                ...whoFields(by, { aboutId: userId })
            )
            .setTimestamp(by.at);

        await sendLogEmbed(newMember.guild, 'memberUpdate', embed, 'memberUpdate.rolesAdded', { member: newMember });

        await saveAuditLog(
            guildId,
            'MEMBER_ROLES_ADDED',
            userId,
            userId,
            null,
            null,
            'Roles added',
            null,
            null,
            roleNames,
            { username: newMember.user.tag, roleIds: addedRoles },
            by
        );
    }

    if (removedRoles.length > 0) {
        const roleNames = removedNames;
        logger.info(`Roles removed from ${newMember.user.tag}: ${roleNames}.`, {
            guildId,
            userId,
            removedRoles,
            category: 'memberUpdate'
        });

        const embed = new EmbedBuilder()
            .setColor(themeColor(guildId, 'danger'))
            .setTitle('🎭 Roles Removed')
            .setDescription(`${newMember} lost roles`)
            .addFields(
                { name: 'User', value: `${newMember.user.tag} (${newMember.id})`, inline: false },
                { name: 'Roles Removed', value: roleNames, inline: false },
                ...whoFields(by, { aboutId: userId })
            )
            .setTimestamp(by.at);

        await sendLogEmbed(newMember.guild, 'memberUpdate', embed, 'memberUpdate.rolesRemoved', { member: newMember });

        await saveAuditLog(
            guildId,
            'MEMBER_ROLES_REMOVED',
            userId,
            userId,
            null,
            null,
            'Roles removed',
            null,
            roleNames,
            null,
            { username: newMember.user.tag, roleIds: removedRoles },
            by
        );
    }
}

async function logVoiceJoin(newState) {
    if (!newState.member || !newState.guild || !newState.channel) return;

    logger.info(`Member ${newState.member.user.tag} joined voice channel ${channelTag(newState.channel)}.`, {
        guildId: newState.guild.id,
        userId: newState.member.id,
        channelId: newState.channelId,
        category: 'voiceUpdate'
    });

    const embed = new EmbedBuilder()
        .setColor(0x57F287)
        .setTitle('🔊 Voice Channel Join')
        .setDescription(`${newState.member} joined ${newState.channel}`)
        .addFields(
            { name: 'User', value: `${newState.member.user.tag} (${newState.member.id})`, inline: true },
            { name: 'Channel', value: channelName(newState.channel), inline: true }
        )
        .setTimestamp();

    await sendLogEmbed(newState.guild, 'voiceUpdate', embed, 'voiceUpdate.join',
        { channel: newState.channel, member: newState.member });

    await saveAuditLog(
        newState.guild.id,
        'VOICE_JOIN',
        newState.member.id,
        newState.member.id,
        null,
        newState.channelId,
        'Joined voice channel',
        null,
        null,
        channelName(newState.channel),
        { username: newState.member.user.tag }
    );
}

/** A channel's name for a log written a moment later: from the channel, or the last name of one that is gone. */
const nameThen = (channel, id) => channelName(channel, goneName(id) ?? `Unknown Channel (${id})`);

/** @param opts.channel  the channel as it was when they left: a temporary one is deleted before this runs (core/voice-rooms.js) */
async function logVoiceLeave(oldState, { channel = oldState.channel } = {}) {
    // Only require guild and channelId - member might be partial
    if (!oldState.guild || !oldState.channelId) return;

    // Try to get member info, fallback to basic data
    const member = oldState.member || oldState.guild.members.cache.get(oldState.id);
    const left = nameThen(channel, oldState.channelId);
    const userName = member?.user?.tag || `Unknown User (${oldState.id})`;

    logger.info(`Member ${userName} left voice channel ${channelTag(channel, left)}.`, {
        guildId: oldState.guild.id,
        userId: oldState.id,
        channelId: oldState.channelId,
        category: 'voiceUpdate'
    });

    const embed = new EmbedBuilder()
        .setColor(themeColor(oldState.guild.id, 'danger'))
        .setTitle('🔇 Voice Channel Leave')
        .setDescription(`${member || `<@${oldState.id}>`} left ${channel || left}`)
        .addFields(
            { name: 'User', value: `${userName} (${oldState.id})`, inline: true },
            { name: 'Channel', value: left, inline: true }
        )
        .setTimestamp();

    const subject = { channel, channelId: oldState.channelId, member: oldState.member, userId: oldState.id };
    const by = await whoMoved(oldState.guild, oldState.id, null);
    embed.addFields(whoFields(by, { label: 'Disconnected by', aboutId: oldState.id }));
    await sendLogEmbed(oldState.guild, 'voiceUpdate', embed, 'voiceUpdate.leave', subject);

    // oldState.member can be uncached.
    await saveAuditLog(
        oldState.guild.id,
        'VOICE_LEAVE',
        oldState.id,
        oldState.id,
        null,
        oldState.channelId,
        'Left voice channel',
        null,
        left,
        null,
        { username: userName },
        by
    );
}

/** @param opts  the two channels as they were when somebody moved */
async function logVoiceMove(oldState, newState, { from: left = oldState.channel, to: entered = newState.channel } = {}) {
    if (!newState.member || !newState.guild) return;
    const { guild, member, channelId } = newState;
    const [from, to] = [nameThen(left, oldState.channelId), nameThen(entered, channelId)];

    logger.info(`Member ${member.user.tag} switched voice channel from ${channelTag(left, from)} to ${channelTag(entered, to)}.`, {
        guildId: guild.id,
        userId: member.id,
        oldChannelId: oldState.channelId,
        newChannelId: channelId,
        category: 'voiceUpdate'
    });

    const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle('🔀 Voice Channel Move')
        .setDescription(`${member} moved voice channels`)
        .addFields(
            { name: 'User', value: `${member.user.tag} (${member.id})`, inline: false },
            { name: 'From', value: from, inline: true },
            { name: 'To', value: to, inline: true }
        )
        .setTimestamp();

    const subject = { channels: [left, entered].filter(Boolean), member };
    const by = await whoMoved(guild, member.id, channelId);
    embed.addFields(whoFields(by, { label: 'Moved by', aboutId: member.id }));
    await sendLogEmbed(guild, 'voiceUpdate', embed, 'voiceUpdate.move', subject);

    await saveAuditLog(
        guild.id,
        'VOICE_MOVE',
        member.id,
        member.id,
        null,
        channelId,
        'Switched voice channels',
        null,
        from,
        to,
        { username: member.user.tag },
        by
    );
}

// ===========================
// CHANNEL EVENT HANDLERS
// ===========================

/**
 * A temporary voice channel (core/voice-rooms.js) is made when somebody joins the channel for it and goes with the last one in it, and its
 * owner locks and renames it as they like. Nobody decided anything about the server, so that it was made, changed or deleted is not
 * logged, unless the server asks for it on the Logging page. What somebody else does to it, a moderator for example, is.
 * @param by  who did it, from whoDid(). What our bot did counts as done by whoever asked it to; for nobody means by itself
 */
async function isRoomNoise(channel, by) {
    if (channel?.type !== ChannelType.GuildVoice || (await logIgnoreFilters(channel.guild.id)).rooms) return false;
    if (by.ours && by.how === ROOM_FEATURE) return true;   // the bot itself, whether or not the room is on the list by now
    try {
        const { roomOwner } = await import('./voice-rooms.js');
        const owner = await roomOwner(channel.id);
        const who = by.ours ? by.forId : by.id;
        return !!owner && (!who || who === owner);
    } catch (error) {
        logger.debug(`[logs] whether ${channel.id} is a temporary channel is not known: ${error.message}`);
        return false;
    }
}

async function logChannelCreate(channel) {
    if (!channel.guild) return;

    logger.info(`[CHANNEL CREATE] #${channel.name} (${channel.type})`, {
        guildId: channel.guild.id,
        channelId: channel.id,
        category: 'channelCreate'
    });

    const embed = new EmbedBuilder()
        .setColor(0x57F287)
        .setTitle('➕ Channel Created')
        .setDescription(`${channel} was created`)
        .addFields(
            { name: 'Channel', value: `${channel.name} (${channel.id})`, inline: true },
            { name: 'Type', value: `${channel.type}`, inline: true }
        )
        .setTimestamp();

    await sendLogEmbed(channel.guild, 'channelCreate', embed);

    await saveAuditLog(
        channel.guild.id,
        'CHANNEL_CREATE',
        null,
        channel.id,
        null,
        channel.id,
        'Channel created',
        null,
        null,
        channel.name,
        { type: channel.type }
    );
}

async function logChannelDelete(channel) {
    if (!channel.guild) return;

    logger.info(`[CHANNEL DELETE] #${channel.name} (${channel.type})`, {
        guildId: channel.guild.id,
        channelId: channel.id,
        category: 'channelDelete'
    });

    const embed = new EmbedBuilder()
        .setColor(0xED4245)
        .setTitle('➖ Channel Deleted')
        .setDescription(`#${channel.name} was deleted`)
        .addFields(
            { name: 'Channel', value: `${channel.name} (${channel.id})`, inline: true },
            { name: 'Type', value: `${channel.type}`, inline: true }
        )
        .setTimestamp();

    await sendLogEmbed(channel.guild, 'channelDelete', embed);

    await saveAuditLog(
        channel.guild.id,
        'CHANNEL_DELETE',
        null,
        channel.id,
        null,
        channel.id,
        'Channel deleted',
        null,
        channel.name,
        null,
        { type: channel.type }
    );
}

async function logChannelUpdate(oldChannel, newChannel) {
    if (!newChannel.guild) return;
    // The bot gained or lost sight of the channel: its "new" name and permissions are no change anybody made.
    if (visibilityChanged(oldChannel, newChannel)) return;

    // Everything is read before the first wait: discord.js changes these objects when the next update comes.
    const { guild, id, name } = newChannel;
    const { lines: changes, keys, rules } = channelChanges(oldChannel, newChannel);
    const renamed = oldChannel.name !== name ? [oldChannel.name, name] : null;
    const ask = asks.channelChanged(newChannel, keys, rules);
    const settings = (channel) => JSON.stringify({
        name: channel.name,
        topic: 'topic' in channel ? channel.topic : null,
        nsfw: 'nsfw' in channel ? channel.nsfw : null,
        slowmode: 'rateLimitPerUser' in channel ? channel.rateLimitPerUser : null
    });
    const [before, after] = [settings(oldChannel), settings(newChannel)];
    const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle('🔧 Channel Updated')
        .setDescription(`${newChannel} was updated`)
        .setTimestamp();

    // Skip stat display channel renames (automated updates, not user actions)
    if (renamed) {
        const [statCh] = await db.execute(
            'SELECT 1 FROM stat_display_channels WHERE channel_id = ? LIMIT 1',
            [id]
        );
        if (statCh.length > 0) return;
    }
    if (changes.length === 0) return;

    const by = await whoDid(guild, ask);
    // A counter channel: a bot put a new number or time in its name, and changed nothing else (core/counter-channels.js).
    if (renamed && by.bot && changes.length === 1 && onlyCounterChanged(...renamed) && !(await logIgnoreFilters(guild.id)).counters) return;
    if (await isRoomNoise(newChannel, by)) return;

    logger.info(`[CHANNEL UPDATE] #${name}: ${changes.join(', ')}`, {
        guildId: guild.id,
        channelId: id,
        category: 'channelUpdate'
    });

    embed.addFields(
        { name: 'Channel', value: `${name} (${id})`, inline: false },
        { name: 'Changes', value: changes.join('\n').slice(0, 1024), inline: false },
        ...whoFields(by)
    );
    await sendLogEmbed(guild, 'channelUpdate', embed);

    await saveAuditLog(
        guild.id,
        'CHANNEL_UPDATE',
        null,
        id,
        null,
        id,
        'Channel updated',
        null,
        before,
        after,
        { changes },
        by
    );
}

// ===========================
// THREAD EVENT HANDLERS
// ===========================

async function logThreadCreate(thread) {
    if (!thread.guild) return;
    const { guild, id, name, parentId, ownerId } = thread;
    const parent = thread.parent?.name;
    const by = await whoDid(guild, asks.threadCreated(thread));

    logger.info(`[THREAD CREATE] ${name} in #${parent || 'Unknown'}`, {
        guildId: guild.id,
        threadId: id,
        category: 'threadCreate'
    });

    const embed = new EmbedBuilder()
        .setColor(0x57F287)
        .setTitle('🧵 Thread Created')
        .setDescription(`Thread **${name}** was created`)
        .addFields(
            { name: 'Thread', value: `${name} (${id})`, inline: false },
            { name: 'Parent Channel', value: parent || 'Unknown', inline: true },
            { name: 'Owner', value: ownerId ? `<@${ownerId}>` : 'Unknown', inline: true },
            // The owner made it. A bot of ours says for whom.
            ...(by.id && (by.id !== ownerId || by.forId || by.how) ? whoFields(by) : [])
        )
        .setTimestamp(by.at);

    await sendLogEmbed(guild, 'threadCreate', embed);

    await saveAuditLog(
        guild.id,
        'THREAD_CREATE',
        ownerId,
        id,
        null,
        parentId,
        'Thread created',
        null,
        null,
        name,
        { parentChannel: parent },
        by
    );
}

async function logThreadDelete(thread) {
    if (!thread.guild) return;
    const { guild, id, name, parentId, ownerId } = thread;
    const parent = thread.parent?.name ?? goneName(parentId);
    const by = await whoDid(guild, asks.threadDeleted(thread));

    logger.info(`[THREAD DELETE] ${name} in #${parent || 'Unknown'}`, {
        guildId: guild.id,
        threadId: id,
        category: 'threadDelete'
    });

    const embed = new EmbedBuilder()
        .setColor(0xED4245)
        .setTitle('🗑️ Thread Deleted')
        .setDescription(`Thread **${name}** was deleted`)
        .addFields(
            { name: 'Thread', value: `${name} (${id})`, inline: false },
            { name: 'Parent Channel', value: parent || 'Unknown', inline: true },
            { name: 'Owner', value: ownerId ? `<@${ownerId}>` : 'Unknown', inline: true },
            ...whoFields(by, { label: 'Deleted by' })
        )
        .setTimestamp(by.at);

    await sendLogEmbed(guild, 'threadDelete', embed);

    await saveAuditLog(
        guild.id,
        'THREAD_DELETE',
        ownerId,
        id,
        null,
        parentId,
        'Thread deleted',
        null,
        name,
        null,
        { parentChannel: parent },
        by
    );
}

async function logThreadUpdate(oldThread, newThread) {
    if (!newThread.guild) return;

    const { lines: changes, keys } = threadChanges(oldThread, newThread);
    if (changes.length === 0) return;
    const { guild, id, name, parentId, ownerId } = newThread;
    const state = (thread) => JSON.stringify({ name: thread.name, archived: thread.archived, locked: thread.locked });
    const [before, after] = [state(oldThread), state(newThread)];
    const by = await whoDid(guild, asks.threadChanged(newThread, keys));

    logger.info(`[THREAD UPDATE] ${name}: ${changes.join(', ')}`, {
        guildId: guild.id,
        threadId: id,
        category: 'threadUpdate'
    });

    const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle('📝 Thread Updated')
        .setDescription(`Thread **${name}** was updated`)
        .addFields(
            { name: 'Thread', value: `${name} (${id})`, inline: false },
            { name: 'Changes', value: changes.join('\n'), inline: false },
            ...whoFields(by)
        )
        .setTimestamp(by.at);

    await sendLogEmbed(guild, 'threadUpdate', embed);

    await saveAuditLog(
        guild.id,
        'THREAD_UPDATE',
        ownerId,
        id,
        null,
        parentId,
        'Thread updated',
        null,
        before,
        after,
        { changes },
        by
    );
}

// ===========================
// GUILD/SERVER EVENT HANDLERS
// ===========================

async function logGuildUpdate(oldGuild, newGuild) {
    const { lines: changes, keys } = serverChanges(oldGuild, newGuild);
    if (changes.length === 0) return;
    const state = (guild) => JSON.stringify({ name: guild.name, verification: guild.verificationLevel, contentFilter: guild.explicitContentFilter });
    const [before, after] = [state(oldGuild), state(newGuild)];
    const icon = newGuild.iconURL({ dynamic: true });
    const by = await whoDid(newGuild, asks.serverChanged(newGuild, keys));

    logger.info(`[GUILD UPDATE] ${newGuild.name}: ${changes.join(', ')}`, {
        guildId: newGuild.id,
        category: 'guildUpdate'
    });

    const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle('🏛️ Server Updated')
        .setDescription(`Server settings were updated`)
        .addFields(
            { name: 'Server', value: `${newGuild.name} (${newGuild.id})`, inline: false },
            { name: 'Changes', value: changes.join('\n'), inline: false },
            ...whoFields(by)
        )
        .setTimestamp(by.at);

    if (icon) embed.setThumbnail(icon);

    await sendLogEmbed(newGuild, 'guildUpdate', embed);

    await saveAuditLog(
        newGuild.id,
        'GUILD_UPDATE',
        null,
        newGuild.id,
        null,
        null,
        'Server updated',
        null,
        before,
        after,
        { changes },
        by
    );
}

/**
 * @param opts.entry           the ban's audit-log entry when the caller already read it (events/guildBanAdd.js)
 * @param opts.classification  core/global-ban-manager.js ingestBan's verdict (who / which protection),
 *                             kept in the audit row's metadata for the dashboard ban log
 */
async function logGuildBanAdd(ban, { entry = undefined, classification = null } = {}) {
    if (!ban.guild) return;

    try {
        const banLog = entry !== undefined
            ? entry
            : (await ban.guild.fetchAuditLogs({ type: 22, limit: 1 })).entries.first();
        const moderator = banLog?.executor;
        const by = banLog ? await whoDid(ban.guild, asks.banned(ban), { entry: banLog }) : null;

        // Get reason from audit log first (most reliable), fallback to ban object
        const reason = banLog?.reason || ban.reason || 'No reason provided';

        logger.info(`[BAN] ${ban.user.tag} banned by ${moderator?.tag || 'Unknown'}. Reason: ${reason}`, {
            guildId: ban.guild.id,
            userId: ban.user.id,
            moderatorId: moderator?.id,
            category: 'ban'
        });

        const embed = new EmbedBuilder()
            .setColor(0xED4245)
            .setTitle('🔨 Member Banned')
            .setDescription(`${ban.user.tag} was banned from the server`)
            .addFields(
                { name: 'User', value: `${ban.user.tag} (${ban.user.id})`, inline: true },
                { name: 'Moderator', value: whoNamed(by), inline: true },
                { name: 'Reason', value: reason, inline: false }
            )
            .setThumbnail(ban.user.displayAvatarURL({ dynamic: true }))
            .setTimestamp();

        await sendLogEmbed(ban.guild, 'ban', embed);

        await saveAuditLog(
            ban.guild.id,
            'GUILD_BAN_ADD',
            ban.user.id,
            ban.user.id,
            moderator?.id || null,
            null,
            'Member banned',
            reason,
            null,
            null,
            {
                username: ban.user.tag,
                moderator: moderator?.tag,
                ...(moderator || by?.id ? { moderatorBot: moderator ? !!moderator.bot : by.bot } : {}),
                ...(classification ? { source: classification.source, protection: classification.context || null } : {}),
            },
            by
        );
    } catch (error) {
        logger.error(`[BAN] Failed to log ban: ${error.message}`);
    }
}

async function logGuildBanRemove(ban) {
    if (!ban.guild) return;

    try {
        // The entry of this very member: the newest unban of the server can be somebody else's.
        const by = await whoDid(ban.guild, asks.unbanned(ban));
        const moderator = by.entry?.executor;

        logger.info(`[UNBAN] ${ban.user.tag} unbanned by ${moderator?.tag || 'Unknown'}`, {
            guildId: ban.guild.id,
            userId: ban.user.id,
            moderatorId: moderator?.id,
            category: 'unban'
        });

        const embed = new EmbedBuilder()
            .setColor(0x57F287)
            .setTitle('🔓 Member Unbanned')
            .setDescription(`${ban.user.tag} was unbanned`)
            .addFields(
                { name: 'User', value: `${ban.user.tag} (${ban.user.id})`, inline: true },
                { name: 'Moderator', value: whoNamed(by), inline: true },
                ...(by.reason ? [{ name: 'Reason', value: by.reason.slice(0, 1024), inline: false }] : [])
            )
            .setThumbnail(ban.user.displayAvatarURL({ dynamic: true }))
            .setTimestamp(by.at);

        await sendLogEmbed(ban.guild, 'unban', embed);

        await saveAuditLog(
            ban.guild.id,
            'GUILD_BAN_REMOVE',
            ban.user.id,
            ban.user.id,
            moderator?.id || null,
            null,
            'Member unbanned',
            null,
            null,
            null,
            { username: ban.user.tag, moderator: moderator?.tag },
            by
        );
    } catch (error) {
        logger.error(`[UNBAN] Failed to log unban: ${error.message}`);
    }
}

/**
 * @param opts.kick  the audit-log entry of the kick where Discord had to be asked for it (events/guildMemberRemove.js, which
 *                   waits for it before this runs). One that came by itself is taken here, once: somebody who is kicked,
 *                   comes back and leaves was kicked once.
 */
async function logGuildMemberRemove(member, { kick = null } = {}) {
    if (!member.guild) return;

    try {
        const seen = await whoDid(member.guild, asks.kicked(member), { waitMs: 0 });
        const by = kick && !seen.id ? await whoDid(member.guild, asks.kicked(member), { entry: kick }) : seen;
        const kickLog = by.entry || (by.id ? { executor: null, reason: by.reason } : null);

        if (kickLog) {
            const moderator = kickLog.executor;
            logger.info(`[KICK] ${member.user.tag} kicked by ${moderator?.tag || 'Unknown'}. Reason: ${kickLog.reason || 'None'}`, {
                guildId: member.guild.id,
                userId: member.id,
                moderatorId: moderator?.id,
                category: 'kick'
            });

            const embed = new EmbedBuilder()
                .setColor(themeColor(member.guild?.id, 'danger'))
                .setTitle('🚪 Member Kicked')
                .setDescription(`${member.user.tag} was kicked from the server`)
                .addFields(
                    { name: 'User', value: `${member.user.tag} (${member.id})`, inline: true },
                    { name: 'Moderator', value: whoNamed(by), inline: true },
                    { name: 'Reason', value: kickLog.reason || 'No reason provided', inline: false }
                )
                .setThumbnail(member.user.displayAvatarURL({ dynamic: true }))
                .setTimestamp();

            await sendLogEmbed(member.guild, 'memberKick', embed);

            await saveAuditLog(
                member.guild.id,
                'GUILD_MEMBER_KICK',
                member.id,
                member.id,
                moderator?.id || null,
                null,
                'Member kicked',
                kickLog.reason,
                null,
                null,
                { username: member.user.tag, moderator: moderator?.tag },
                by
            );
        } else {
            logger.info(`[LEAVE] ${member.user.tag} left the server`, {
                guildId: member.guild.id,
                userId: member.id,
                category: 'memberLeave'
            });

            const embed = new EmbedBuilder()
                .setColor(0xFEE75C)
                .setTitle('👋 Member Left')
                .setDescription(`${member.user.tag} left the server`)
                .addFields(
                    { name: 'User', value: `${member.user.tag} (${member.id})`, inline: true },
                    { name: 'Member Count', value: `${member.guild.memberCount}`, inline: true }
                )
                .setThumbnail(member.user.displayAvatarURL({ dynamic: true }))
                .setTimestamp();

            await sendLogEmbed(member.guild, 'memberLeave', embed);

            await saveAuditLog(
                member.guild.id,
                'GUILD_MEMBER_LEAVE',
                member.id,
                member.id,
                null,
                null,
                'Member left',
                null,
                null,
                null,
                { username: member.user.tag }
            );
        }
    } catch (error) {
        logger.error(`[MEMBER REMOVE] Failed to log member removal: ${error.message}`);
    }
}

// ===========================
// ROLE EVENT HANDLERS
// ===========================

async function logRoleCreate(role) {
    if (!role.guild) return;
    const by = await whoDid(role.guild, asks.roleCreated(role));

    logger.info(`[ROLE CREATE] ${role.name}`, {
        guildId: role.guild.id,
        roleId: role.id,
        category: 'roleCreate'
    });

    const embed = new EmbedBuilder()
        .setColor(0x57F287)
        .setTitle('🎭 Role Created')
        .setDescription(`Role **${role.name}** was created`)
        .addFields(
            { name: 'Role', value: `${role.name} (${role.id})`, inline: false },
            { name: 'Color', value: role.hexColor || 'Default', inline: true },
            { name: 'Position', value: `${role.position}`, inline: true },
            ...whoFields(by)
        )
        .setTimestamp(by.at);

    await sendLogEmbed(role.guild, 'roleCreate', embed);

    await saveAuditLog(
        role.guild.id,
        'ROLE_CREATE',
        null,
        role.id,
        null,
        null,
        'Role created',
        null,
        null,
        role.name,
        { color: role.hexColor, permissions: role.permissions.bitfield.toString() },
        by
    );
}

/** @param opts.entry  the audit-log entry, from events/guildRoleDelete.js, which waited for it and asked Discord */
async function logRoleDelete(role, { entry = null } = {}) {
    if (!role.guild) return;
    const by = await whoDid(role.guild, asks.roleDeleted(role), { entry, waitMs: 0 });

    logger.info(`[ROLE DELETE] ${role.name}`, {
        guildId: role.guild.id,
        roleId: role.id,
        category: 'roleDelete'
    });

    const embed = new EmbedBuilder()
        .setColor(0xED4245)
        .setTitle('❌ Role Deleted')
        .setDescription(`Role **${role.name}** was deleted`)
        .addFields(
            { name: 'Role', value: `${role.name} (${role.id})`, inline: false },
            { name: 'Color', value: role.hexColor || 'Default', inline: true },
            ...whoFields(by)
        )
        .setTimestamp(by.at);

    await sendLogEmbed(role.guild, 'roleDelete', embed);

    await saveAuditLog(
        role.guild.id,
        'ROLE_DELETE',
        null,
        role.id,
        null,
        null,
        'Role deleted',
        null,
        role.name,
        null,
        { color: role.hexColor },
        by
    );
}

async function logRoleUpdate(oldRole, newRole) {
    if (!newRole.guild) return;

    // Skip position-only changes — too noisy (reordering roles fires for every role in the hierarchy). Who reordered
    // them is one line of its own (roleReorder, events/guildAuditLogEntryCreate.js).
    const { lines: changes, keys } = roleChanges(oldRole, newRole);
    if (changes.length === 0) return;
    const { guild, id, name } = newRole;
    const state = (role) => JSON.stringify({ name: role.name, color: role.hexColor, position: role.position });
    const [before, after] = [state(oldRole), state(newRole)];
    const by = await whoDid(guild, asks.roleChanged(newRole, keys));

    logger.info(`[ROLE UPDATE] ${name}: ${changes.join(', ')}`, {
        guildId: guild.id,
        roleId: id,
        category: 'roleUpdate'
    });

    const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle('🎨 Role Updated')
        .setDescription(`Role **${name}** was updated`)
        .addFields(
            { name: 'Role', value: `${name} (${id})`, inline: false },
            { name: 'Changes', value: changes.join('\n').slice(0, 1024), inline: false },
            ...whoFields(by)
        )
        .setTimestamp(by.at);

    await sendLogEmbed(guild, 'roleUpdate', embed);

    await saveAuditLog(
        guild.id,
        'ROLE_UPDATE',
        null,
        id,
        null,
        null,
        'Role updated',
        null,
        before,
        after,
        { changes },
        by
    );
}

// ===========================
// EMOJI EVENT HANDLERS
// ===========================

async function logEmojiCreate(emoji) {
    // These were switched off (2026-10) because the emoji cache was off (GuildEmojiManager: 0): with
    // nothing cached, discord.js treats every emoji in each GUILD_EMOJIS_UPDATE / GUILD_CREATE as new
    // and fired emojiCreate for all of them, a log storm, and never fired delete or update at all.
    // The cache is on again (core/bot-manager.js), so these events are real diffs. Belt and braces:
    // an emoji's id is minted when it is uploaded, so an "added" emoji older than ten minutes is a
    // cache artifact, not an upload.
    if (!emoji.guild) return;
    if (emoji.createdTimestamp && Date.now() - emoji.createdTimestamp > 10 * 60_000) return;

    logger.debug(`[EMOJI CREATE] :${emoji.name}: (${emoji.id})`, {
        guildId: emoji.guild.id,
        emojiId: emoji.id,
        category: 'emojiCreate'
    });

    const by = await whoDid(emoji.guild, asks.thing(emoji.guild, 'emoji', 'Create', emoji.id, { name: emoji.name }));
    const embed = new EmbedBuilder()
        .setColor(0x57F287)
        .setTitle('😀 Emoji Added')
        .setDescription(`Emoji :${emoji.name}: was added`)
        .addFields(
            { name: 'Name', value: emoji.name || 'unknown', inline: true },
            { name: 'ID', value: emoji.id, inline: true },
            { name: 'Animated', value: emoji.animated ? 'Yes' : 'No', inline: true }
        )
        .setThumbnail(emoji.url)
        .setTimestamp(by.at);
    embed.addFields(whoFields(by));

    await sendLogEmbed(emoji.guild, 'emojiCreate', embed);

    await saveAuditLog(
        emoji.guild.id,
        'EMOJI_CREATE',
        null,
        emoji.id,
        null,
        null,
        'Emoji created',
        null,
        null,
        emoji.name || 'unknown',
        { animated: emoji.animated },
        by
    );
}

async function logEmojiDelete(emoji) {
    if (!emoji.guild) return;

    logger.debug(`[EMOJI DELETE] :${emoji.name}: (${emoji.id})`, {
        guildId: emoji.guild.id,
        emojiId: emoji.id,
        category: 'emojiDelete'
    });

    const by = await whoDid(emoji.guild, asks.thing(emoji.guild, 'emoji', 'Delete', emoji.id));
    const embed = new EmbedBuilder()
        .setColor(0xED4245)
        .setTitle('😢 Emoji Removed')
        .setDescription(`Emoji :${emoji.name}: was removed`)
        .addFields(
            { name: 'Name', value: emoji.name || 'unknown', inline: true },
            { name: 'ID', value: emoji.id, inline: true },
            { name: 'Animated', value: emoji.animated ? 'Yes' : 'No', inline: true }
        )
        .setThumbnail(emoji.url)
        .setTimestamp(by.at);
    embed.addFields(whoFields(by));

    await sendLogEmbed(emoji.guild, 'emojiDelete', embed);

    await saveAuditLog(
        emoji.guild.id,
        'EMOJI_DELETE',
        null,
        emoji.id,
        null,
        null,
        'Emoji deleted',
        null,
        emoji.name || 'unknown',
        null,
        { animated: emoji.animated },
        by
    );
}

async function logEmojiUpdate(oldEmoji, newEmoji) {
    if (!newEmoji.guild) return;

    if (oldEmoji.name === newEmoji.name) return;

    logger.debug(`[EMOJI UPDATE] :${oldEmoji.name}: → :${newEmoji.name}:`, {
        guildId: newEmoji.guild.id,
        emojiId: newEmoji.id,
        category: 'emojiUpdate'
    });

    const by = await whoDid(newEmoji.guild, asks.thing(newEmoji.guild, 'emoji', 'Update', newEmoji.id));
    const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle('😎 Emoji Updated')
        .setDescription(`Emoji was renamed`)
        .addFields(
            { name: 'Before', value: `:${oldEmoji.name}:`, inline: true },
            { name: 'After', value: `:${newEmoji.name}:`, inline: true },
            { name: 'ID', value: newEmoji.id, inline: true }
        )
        .setThumbnail(newEmoji.url)
        .setTimestamp(by.at);
    embed.addFields(whoFields(by));

    await sendLogEmbed(newEmoji.guild, 'emojiUpdate', embed);

    await saveAuditLog(
        newEmoji.guild.id,
        'EMOJI_UPDATE',
        null,
        newEmoji.id,
        null,
        null,
        'Emoji updated',
        null,
        oldEmoji.name || 'unknown',
        newEmoji.name || 'unknown',
        {},
        by
    );
}

// ===========================
// STICKER EVENT HANDLERS
// ===========================

async function logStickerCreate(sticker) {
    if (!sticker.guild) return;

    logger.info(`[STICKER CREATE] ${sticker.name} (${sticker.id})`, {
        guildId: sticker.guild.id,
        stickerId: sticker.id,
        category: 'stickerCreate'
    });

    const by = await whoDid(sticker.guild, asks.thing(sticker.guild, 'sticker', 'Create', sticker.id, { name: sticker.name, personId: sticker.user?.id }));
    const embed = new EmbedBuilder()
        .setColor(0x57F287)
        .setTitle('🏷️ Sticker Added')
        .setDescription(`Sticker **${sticker.name}** was added`)
        .addFields(
            { name: 'Name', value: sticker.name, inline: true },
            { name: 'ID', value: sticker.id, inline: true },
            { name: 'Description', value: sticker.description || 'No description', inline: false }
        )
        .setThumbnail(sticker.url)
        .setTimestamp(by.at);
    embed.addFields(whoFields(by));

    await sendLogEmbed(sticker.guild, 'stickerCreate', embed);

    await saveAuditLog(
        sticker.guild.id,
        'STICKER_CREATE',
        sticker.user?.id || null,
        sticker.id,
        null,
        null,
        'Sticker created',
        null,
        null,
        sticker.name,
        { description: sticker.description },
        by
    );
}

async function logStickerDelete(sticker) {
    if (!sticker.guild) return;

    logger.info(`[STICKER DELETE] ${sticker.name} (${sticker.id})`, {
        guildId: sticker.guild.id,
        stickerId: sticker.id,
        category: 'stickerDelete'
    });

    const by = await whoDid(sticker.guild, asks.thing(sticker.guild, 'sticker', 'Delete', sticker.id));
    const embed = new EmbedBuilder()
        .setColor(0xED4245)
        .setTitle('🗑️ Sticker Removed')
        .setDescription(`Sticker **${sticker.name}** was removed`)
        .addFields(
            { name: 'Name', value: sticker.name, inline: true },
            { name: 'ID', value: sticker.id, inline: true }
        )
        .setThumbnail(sticker.url)
        .setTimestamp(by.at);
    embed.addFields(whoFields(by));

    await sendLogEmbed(sticker.guild, 'stickerDelete', embed);

    await saveAuditLog(
        sticker.guild.id,
        'STICKER_DELETE',
        null,
        sticker.id,
        null,
        null,
        'Sticker deleted',
        null,
        sticker.name,
        null,
        {},
        by
    );
}

async function logStickerUpdate(oldSticker, newSticker) {
    if (!newSticker.guild) return;

    const changes = [];
    if (oldSticker.name !== newSticker.name) changes.push(`**Name:** ${oldSticker.name} → ${newSticker.name}`);
    if (oldSticker.description !== newSticker.description) changes.push(`**Description:** ${oldSticker.description || '(none)'} → ${newSticker.description || '(none)'}`);

    if (changes.length === 0) return;

    logger.info(`[STICKER UPDATE] ${newSticker.name}: ${changes.join(', ')}`, {
        guildId: newSticker.guild.id,
        stickerId: newSticker.id,
        category: 'stickerUpdate'
    });

    const by = await whoDid(newSticker.guild, asks.thing(newSticker.guild, 'sticker', 'Update', newSticker.id));
    const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle('✨ Sticker Updated')
        .setDescription(`Sticker **${newSticker.name}** was updated`)
        .addFields(
            { name: 'Sticker', value: `${newSticker.name} (${newSticker.id})`, inline: false },
            { name: 'Changes', value: changes.join('\n'), inline: false }
        )
        .setThumbnail(newSticker.url)
        .setTimestamp(by.at);
    embed.addFields(whoFields(by));

    await sendLogEmbed(newSticker.guild, 'stickerUpdate', embed);

    await saveAuditLog(
        newSticker.guild.id,
        'STICKER_UPDATE',
        null,
        newSticker.id,
        null,
        null,
        'Sticker updated',
        null,
        JSON.stringify({ name: oldSticker.name, description: oldSticker.description }),
        JSON.stringify({ name: newSticker.name, description: newSticker.description }),
        { changes },
        by
    );
}

// ===========================
// INVITE EVENT HANDLERS
// ===========================

async function logInviteCreate(invite) {
    if (!invite.guild) return;

    const inviter = invite.inviter;
    const channel = invite.channel;
    const by = await whoDid(invite.guild, asks.inviteCreated(invite));

    logger.info(`[INVITE CREATE] ${invite.code} by ${inviter?.tag || 'Unknown'}`, {
        guildId: invite.guild.id,
        inviteCode: invite.code,
        inviterId: inviter?.id,
        channelId: channel?.id,
        maxUses: invite.maxUses,
        maxAge: invite.maxAge,
        category: 'inviteCreate'
    });

    const expiresIn = invite.maxAge === 0 ? 'Never' : `${Math.round(invite.maxAge / 3600)}h`;
    const maxUses = invite.maxUses === 0 ? 'Unlimited' : invite.maxUses;

    const embed = new EmbedBuilder()
        .setColor(0x57F287)
        .setTitle('🔗 Invite Created')
        .setDescription(`New invite link was created`)
        .addFields(
            { name: 'Code', value: `\`${invite.code}\``, inline: true },
            // The inviter, and for one of our own bots also for whom.
            { name: 'Created By', value: by.bot || !inviter ? whoNamed(by) : `${inviter.tag} (${inviter.id})`, inline: true },
            { name: 'Channel', value: channel ? `${channel.name}` : 'Unknown', inline: true },
            { name: 'Max Uses', value: `${maxUses}`, inline: true },
            { name: 'Expires', value: expiresIn, inline: true },
            { name: 'Temporary', value: invite.temporary ? 'Yes' : 'No', inline: true }
        )
        .setTimestamp(by.at);

    if (inviter) {
        embed.setThumbnail(inviter.displayAvatarURL({ dynamic: true }));
    }

    await sendLogEmbed(invite.guild, 'inviteCreate', embed);

    await saveAuditLog(
        invite.guild.id,
        'INVITE_CREATE',
        inviter?.id || null,
        invite.code,
        null,
        channel?.id || null,
        'Invite created',
        null,
        null,
        invite.code,
        { maxUses: invite.maxUses, maxAge: invite.maxAge, temporary: invite.temporary },
        by
    );
}

async function logInviteDelete(invite) {
    if (!invite.guild) return;
    // An invite that ran out or was used up has no entry: nobody deleted it.
    const by = await whoDid(invite.guild, asks.inviteDeleted(invite));

    logger.info(`[INVITE DELETE] ${invite.code}`, {
        guildId: invite.guild.id,
        inviteCode: invite.code,
        category: 'inviteDelete'
    });

    const embed = new EmbedBuilder()
        .setColor(0xED4245)
        .setTitle('🗑️ Invite Deleted')
        .setDescription(by.id ? 'Invite link was deleted' : 'Invite link was deleted or expired')
        .addFields(
            { name: 'Code', value: `\`${invite.code}\``, inline: true },
            { name: 'Channel', value: invite.channel?.name ?? goneName(invite.channelId) ?? 'Unknown', inline: true },
            { name: 'Uses', value: `${invite.uses || 0}`, inline: true },
            ...whoFields(by, { label: 'Deleted by' })
        )
        .setTimestamp(by.at);

    await sendLogEmbed(invite.guild, 'inviteDelete', embed);

    await saveAuditLog(
        invite.guild.id,
        'INVITE_DELETE',
        null,
        invite.code,
        null,
        invite.channel?.id || null,
        'Invite deleted',
        null,
        invite.code,
        null,
        { uses: invite.uses },
        by
    );
}

// ===========================
// WEBHOOK/INTEGRATION HANDLERS
// ===========================

async function logWebhookUpdate(channel) {
    if (!channel.guild) return;

    logger.info(`[WEBHOOK UPDATE] Webhooks modified in ${channelTag(channel)}`, {
        guildId: channel.guild.id,
        channelId: channel.id,
        category: 'webhookUpdate'
    });

    const embed = new EmbedBuilder()
        .setColor(0xFEE75C)
        .setTitle('🔗 Webhook Modified')
        .setDescription(`Webhooks were modified in ${channel}`)
        .addFields(
            { name: 'Channel', value: `${channelName(channel)} (${channel.id})`, inline: false }
        )
        .setTimestamp();

    await sendLogEmbed(channel.guild, 'webhookUpdate', embed, 'webhookUpdate.modified');

    await saveAuditLog(
        channel.guild.id,
        'WEBHOOK_UPDATE',
        null,
        channel.id,
        null,
        channel.id,
        'Webhook updated',
        null,
        null,
        null,
        { channelName: channelName(channel) }
    );
}

async function logIntegrationUpdate(guild) {
    logger.info(`[INTEGRATION UPDATE] Integrations modified in ${guild.name}`, {
        guildId: guild.id,
        category: 'integrationUpdate'
    });

    const embed = new EmbedBuilder()
        .setColor(0xFEE75C)
        .setTitle('🤖 Integration Updated')
        .setDescription(`Server integrations were modified`)
        .addFields(
            { name: 'Server', value: `${guild.name} (${guild.id})`, inline: false }
        )
        .setTimestamp();

    await sendLogEmbed(guild, 'integrationUpdate', embed);

    await saveAuditLog(
        guild.id,
        'INTEGRATION_UPDATE',
        null,
        guild.id,
        null,
        null,
        'Integration updated',
        null,
        null,
        null,
        {}
    );
}

export {
    // Helper functions
    sendLogEmbed,
    editLogEmbed,
    resolveLogTarget,
    isLogSubjectIgnored,
    isRoomNoise,
    invalidateLogActionColors,
    saveAuditLog,
    logAutomodAction,

    // Message events
    logMessageDelete,
    logMessageUpdate,
    // shared with events/messageDeleteBulk.js
    notStoredReason,
    isOwnLogPost,
    deletionForRow,

    // Member events (existing)
    logMemberUpdate,

    // Member events (new)
    logMemberJoin,
    logMemberLeave,
    logMemberNicknameUpdate,
    logMemberRoleUpdate,

    // Voice events (existing)
    logVoiceStateUpdate,

    // Voice events (new)
    logVoiceJoin,
    logVoiceLeave,
    logVoiceMove,

    // Channel events
    logChannelCreate,
    logChannelDelete,
    logChannelUpdate,

    // Thread events
    logThreadCreate,
    logThreadDelete,
    logThreadUpdate,

    // Guild/Server events
    logGuildUpdate,
    logGuildBanAdd,
    logGuildBanRemove,
    logGuildMemberRemove,

    // Role events
    logRoleCreate,
    logRoleDelete,
    logRoleUpdate,

    // Emoji events
    logEmojiCreate,
    logEmojiDelete,
    logEmojiUpdate,

    // Sticker events
    logStickerCreate,
    logStickerDelete,
    logStickerUpdate,

    // Invite events
    logInviteCreate,
    logInviteDelete,

    // Webhook/Integration events
    logWebhookUpdate,
    logIntegrationUpdate
};

// Every process drops its copy when any process invalidates (cache bus (reliability phase 2), core/cache-bus.js).
function invalidateLogActionColors(...args) { const r = invalidateLogActionColorsInProcess(...args); publishInvalidate('core/log-manager.js#invalidateLogActionColors', args); return r; }
registerInvalidator('core/log-manager.js#invalidateLogActionColors', invalidateLogActionColorsInProcess);
export function _invalidateModlogV2Cache(...args) { const r = _invalidateModlogV2CacheInProcess(...args); publishInvalidate('core/log-manager.js#_invalidateModlogV2Cache', args); return r; }
registerInvalidator('core/log-manager.js#_invalidateModlogV2Cache', _invalidateModlogV2CacheInProcess);
