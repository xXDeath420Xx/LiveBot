import { queryWithRetry as realQueryWithRetry } from './db.js';
import realPool from './db.js';
import logger from './logger.js';
import { ChannelType } from 'discord.js';
import { isMessageLoggingOptedOut as realIsOptedOut, MESSAGE_LOGGING_BUS } from '../core/privacy-settings.js';
import { registerInvalidator } from '../core/cache-bus.js';
import { captureAttachments } from '../core/evidence-capture.js';
import { shouldIgnoreGuild } from './custom-bot-check.js';
import { summarizeEmbeds, serializeEmbedSummary } from './embed-summary.js';
import { noteInteractionMessage } from '../core/rest-delete-hook.js';
import { redactSecrets } from '../core/secret-scan-logic.js';

/*
 * message_logs is a cache of recent messages so delete/edit logs can show what a message said
 * after discord.js has forgotten it. Rows with event_type NULL are plain cache; rows marked
 * 'DELETE' / 'BULK_DELETE' (markMessagesDeleted) are messages that were deleted and logged —
 * moderation evidence, kept even if the author asks /privacy delete.
 *
 * Since 2026-11-22 (migration 488) EVERY guild message is stored, bots and webhooks included (go-live posts, our own
 * posts, other bots), with a compact copy of its embeds (embeds_json), and a deleted row records who deleted it
 * (deleted_at / deleted_by_* / delete_source / delete_reason). Several of our bots in one guild save the same message;
 * the unique message_id makes that one row. There is no global time limit any more (owner decision 2026-11-22); a
 * server's own shorter retention (guild_log_retention.message_logs_days) and the departed-guild purge (7 days after the
 * last of our bots leaves a server, core/departed-message-purge.js) still apply. Edits keep every earlier version in
 * message_revisions (core/message-revisions.js), which goes wherever its message_logs row goes (ON DELETE CASCADE).
 *
 * Members who ran /privacy opt-out message-logging are never written here (and their existing
 * cache rows are purged when they opt out). Their message ids are remembered in memory only (withheldAuthor), so a
 * delete log can say "withheld: author opted out" instead of "not stored".
 *
 * Write-behind buffer (2026-11-22, data-handling work): messageCreate stores through queueMessage(), which collects rows
 * and writes them as ONE multi-row INSERT ... ON DUPLICATE KEY UPDATE every FLUSH_MS (1 s) or FLUSH_ROWS (200 rows),
 * whichever comes first. saveMessage() stays an immediate single-row write (callers that need the row id: edits for
 * message_revisions, the delete paths). Ordering with edits, revisions and deletes: every read or write here that
 * names a message (saveMessage, getMessageById, getMessagesByIds, markMessagesDeleted, updateMessageContent) first
 * waits for that message if it is still buffered or in a flush that has not finished (settle()), so a delete or edit
 * always sees the row. A failed batch is retried row by row. Members' messages with attachments skip the buffer
 * (evidence capture needs the row id and to know it was the first save). The buffer is flushed on shutdown
 * (index.js shutdown(), SIGINT/SIGTERM, which is pm2's graceful stop). Counters for the per-minute perf line:
 * takeMessageCacheStats().
 */

let queryWithRetry = realQueryWithRetry;
let pool = realPool;
let isMessageLoggingOptedOut = realIsOptedOut;
/** Tests: a fake { queryWithRetry, pool, isOptedOut }, or the real ones again with no argument. */
export function _setDbForTests(next) {
    queryWithRetry = next?.queryWithRetry || realQueryWithRetry;
    pool = next?.pool || realPool;
    isMessageLoggingOptedOut = next?.isOptedOut || realIsOptedOut;
}

/** When every message (bots, webhooks, command messages) started being stored: older ones only if they were human. */
export const CAPTURE_ALL_SINCE = Date.parse('2026-11-22T06:00:00Z');

// Columns from migration 488. Until it has run (staging, a fresh DB) the legacy column list is used.
let extendedColumns = true;
function isMissingColumn(error) {
    return error?.code === 'ER_BAD_FIELD_ERROR' || /Unknown column/i.test(error?.message || '');
}

// Opted-out authors' message ids, in memory only (never the DB): messageId -> authorId.
const withheld = new Map();
const WITHHELD_MAX = 50_000;
function rememberWithheld(messageId, authorId) {
    withheld.delete(messageId);
    withheld.set(messageId, authorId);
    while (withheld.size > WITHHELD_MAX) withheld.delete(withheld.keys().next().value);
}
/** The author id if this message was posted by an opted-out member this process saw, else null. */
export function withheldAuthor(messageId) {
    return withheld.get(String(messageId)) ?? null;
}

/**
 * The row values for a message, shared by saveMessage, the startup seed and the edit history (core/message-revisions.js).
 * A bot token, webhook URL or API key in the text or embeds is replaced by "[removed: <kind> ending <last 4>]"
 * (core/secret-scan-logic.js): secrets are never stored, whoever posted them and whether or not the scanner is on.
 */
export function messageRow(message) {
    const attachmentUrls = message.attachments?.size > 0
        ? JSON.stringify([...message.attachments.values()].map(a => a.url))
        : null;
    const author = message.author;
    return {
        message_id: message.id,
        guild_id: message.guild.id,
        channel_id: message.channel.id,
        author_id: author?.id ?? message.webhookId ?? '0',
        author_tag: String(author?.tag || author?.username || (message.webhookId ? 'webhook' : 'unknown')).slice(0, 100),
        content: redactSecrets(message.content) || null,
        attachment_urls: attachmentUrls,
        embeds_json: redactSecrets(serializeEmbedSummary(summarizeEmbeds(message))),
        is_bot: (author?.bot || message.webhookId) ? 1 : 0,
        webhook_id: message.webhookId || null,
    };
}

const LEGACY_COLS = ['message_id', 'guild_id', 'channel_id', 'author_id', 'author_tag', 'content', 'attachment_urls'];
const EXTENDED_COLS = [...LEGACY_COLS, 'embeds_json', 'is_bot', 'webhook_id'];

/**
 * Save a message (any author: members, bots, webhooks) for later retrieval on deletion. Also called for edits, so the
 * stored copy (text, attachments, embeds) is the latest version. Never throws.
 * @returns {Promise<number|null>} the message_logs row id (for message_revisions), or null when nothing was stored
 */
export async function saveMessage(message) {
    try {
        if (!message?.guild || !message.channel) return null;
        // An interaction reply: remember which message it is, so deleteReply() (@original) can be attributed.
        if (message.interactionMetadata) noteInteractionMessage(message);
        if (message.author?.id && await isMessageLoggingOptedOut(message.author.id)) {
            rememberWithheld(message.id, message.author.id);
            return null;
        }
        const row = messageRow(message);
        // This write is the newest copy: a buffered older copy of the same message must not land after it.
        pending.delete(row.message_id);
        await settle([row.message_id]);
        stats.saves++;
        const result = await insertOne(row);

        // Deleted-image evidence (opt-in per guild; a no-op unless the guild turned it on). Only for members'
        // messages, and only on the first save: several of our bots save the same message (affectedRows 1 = insert).
        if (message.attachments?.size > 0 && result?.insertId && !row.is_bot && result.affectedRows === 1) {
            await captureAttachments(message, result.insertId);
        }
        return result?.insertId ? Number(result.insertId) : null;
    } catch (error) {
        logger.error('[MessageCache] Failed to save message', {
            messageId: message?.id,
            error: error.message
        });
        return null;
    }
}

/** One row, one statement (saveMessage, and the per-row fallback of a failed batch). */
async function insertOne(row) {
    // `id = LAST_INSERT_ID(id)` makes insertId the row id on the update path too, which the
    // attachment rows (message_attachments.message_log_id) need.
    const run = (cols) => {
        stats.statements++;
        return queryWithRetry(
            `INSERT INTO message_logs (${cols.join(', ')})
             VALUES (${cols.map(() => '?').join(', ')})
             ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id), content = VALUES(content), attachment_urls = VALUES(attachment_urls)${cols.includes('embeds_json') ? ', embeds_json = VALUES(embeds_json)' : ''}`,
            cols.map((c) => row[c])
        );
    };
    if (extendedColumns) {
        try { return await run(EXTENDED_COLS); } catch (error) {
            if (!isMissingColumn(error)) throw error;
            extendedColumns = false;
            logger.warn('[MessageCache] message_logs has no embeds/bot columns yet (migration 488); storing the legacy columns');
        }
    }
    return run(LEGACY_COLS);
}

// ── write-behind buffer ──────────────────────────────────────────────────────

export const FLUSH_MS = 1000;
export const FLUSH_ROWS = 200;
/** Past this many buffered rows (the DB is down or very slow) new messages are dropped and counted, never queued. */
export const BUFFER_MAX = 5000;

const pending = new Map();          // message_id -> row, in arrival order (a later copy of the same message replaces it)
// Someone opted out of message logging in another process (the website, another bot worker): drop their messages that
// this process still holds to write. core/privacy-settings.js publishes it.
registerInvalidator(MESSAGE_LOGGING_BUS, (userId, optedOut) => {
    if (!optedOut) return;
    for (const [id, row] of pending) if (row.author_id === String(userId)) pending.delete(id);
});
let inFlight = null;                // the batch being written: { ids:Set<string>, done:Promise<void> }
let timer = null;
let stopped = false;
const stats = { queued: 0, saves: 0, statements: 0, batches: 0, batch_rows: 0, batch_max: 0, fallbacks: 0, dropped: 0, failed: 0 };

/**
 * Store a message through the buffer (messageCreate). Fire-and-forget: never throws, returns nothing.
 * Members' messages with attachments are written at once (saveMessage) for evidence capture.
 */
export function queueMessage(message) {
    try {
        if (!message?.guild || !message.channel) return;
        const human = !(message.author?.bot || message.webhookId);
        if (stopped || (human && message.attachments?.size > 0)) { void saveMessage(message); return; }
        if (message.interactionMetadata) noteInteractionMessage(message);
        const authorId = message.author?.id;
        // The opt-out list is in memory (core/privacy-settings.js); the first call may wait for its load.
        Promise.resolve(authorId ? isMessageLoggingOptedOut(authorId) : false).then((optedOut) => {
            if (optedOut) { rememberWithheld(message.id, authorId); return; }
            if (pending.size >= BUFFER_MAX && !pending.has(message.id)) {
                stats.dropped++;
                if (stats.dropped % 500 === 1) logger.error(`[MessageCache] write buffer full (${BUFFER_MAX} rows): message not stored`, { messageId: message.id, dropped: stats.dropped });
                return;
            }
            const row = messageRow(message);
            pending.delete(row.message_id);
            pending.set(row.message_id, row);
            stats.queued++;
            if (pending.size >= FLUSH_ROWS) void flushMessageBuffer();
            else if (!timer) { timer = setTimeout(() => { timer = null; void flushMessageBuffer(); }, FLUSH_MS); timer.unref?.(); }
        }).catch((error) => logger.error('[MessageCache] Failed to queue message', { messageId: message?.id, error: error.message }));
    } catch (error) {
        logger.error('[MessageCache] Failed to queue message', { messageId: message?.id, error: error.message });
    }
}

/** Wait until none of these message ids is buffered or being written. */
async function settle(ids) {
    for (let guard = 0; guard < 5; guard++) {
        const hit = ids.some((id) => pending.has(String(id)) || inFlight?.ids.has(String(id)));
        if (!hit) return;
        await flushMessageBuffer();
    }
}

/**
 * Write everything buffered now (one statement per FLUSH_ROWS rows). Concurrent calls queue behind the batch in
 * flight. Never throws. Called by the timer, at FLUSH_ROWS, before a lookup of a buffered message, and on shutdown.
 */
export async function flushMessageBuffer() {
    while (inFlight) await inFlight.done;
    if (timer) { clearTimeout(timer); timer = null; }
    if (!pending.size) return;
    const rows = [...pending.values()].slice(0, FLUSH_ROWS);
    for (const r of rows) pending.delete(r.message_id);
    const ids = new Set(rows.map((r) => r.message_id));
    const done = writeBatch(rows).finally(() => { if (inFlight?.ids === ids) inFlight = null; });
    inFlight = { ids, done };
    await done;
    if (pending.size) {
        if (pending.size >= FLUSH_ROWS || stopped) await flushMessageBuffer();
        else if (!timer) { timer = setTimeout(() => { timer = null; void flushMessageBuffer(); }, FLUSH_MS); timer.unref?.(); }
    }
}

async function writeBatch(rows) {
    // Same key order in every process: two bots' batches touching the same messages lock them in the same order.
    rows.sort((a, b) => (a.message_id.length - b.message_id.length) || (a.message_id < b.message_id ? -1 : a.message_id > b.message_id ? 1 : 0));
    const run = (cols) => {
        stats.statements++;
        // pool.query (text protocol): one statement text per batch size would fill the server's prepared-statement cache.
        return pool.query(
            `INSERT INTO message_logs (${cols.join(', ')}) VALUES ?
             ON DUPLICATE KEY UPDATE content = VALUES(content), attachment_urls = VALUES(attachment_urls)${cols.includes('embeds_json') ? ', embeds_json = VALUES(embeds_json)' : ''}`,
            [rows.map((r) => cols.map((c) => r[c]))]
        );
    };
    try {
        let done = false;
        if (extendedColumns) {
            try { await run(EXTENDED_COLS); done = true; } catch (error) {
                if (!isMissingColumn(error)) throw error;
                extendedColumns = false;
            }
        }
        if (!done) await run(LEGACY_COLS);
        stats.batches++;
        stats.batch_rows += rows.length;
        stats.batch_max = Math.max(stats.batch_max, rows.length);
    } catch (error) {
        // Deadlock, a bad row, a lost connection: write them one at a time (queryWithRetry retries transient errors).
        stats.fallbacks++;
        logger.warn(`[MessageCache] batch of ${rows.length} failed (${error.code || error.message}); writing row by row`);
        for (const row of rows) {
            try { await insertOne(row); } catch (e) {
                stats.failed++;
                logger.error('[MessageCache] Failed to save message', { messageId: row.message_id, error: e.message });
            }
        }
    }
}

/** Shutdown: stop buffering (later messages are written at once) and write what is buffered. Never throws. */
export async function shutdownMessageCache(timeoutMs = 5000) {
    stopped = true;
    try {
        await Promise.race([flushMessageBuffer(), new Promise((r) => setTimeout(r, timeoutMs).unref?.())]);
    } catch { /* never block shutdown */ }
    return pending.size;
}

/** The counters since the last call (and resets them): the per-minute perf line (core/perf/perf-metrics.js). */
export function takeMessageCacheStats() {
    const out = { ...stats, buffered: pending.size };
    for (const k of Object.keys(stats)) stats[k] = 0;
    return out;
}

/** Tests: empty the buffer and the counters, and allow buffering again. */
export function _resetMessageCacheForTests() {
    pending.clear(); inFlight = null; stopped = false;
    if (timer) { clearTimeout(timer); timer = null; }
    for (const k of Object.keys(stats)) stats[k] = 0;
}

/**
 * Update stored message content after an edit (kept for callers that only have the text; saveMessage is preferred).
 * Fire-and-forget — never throws.
 */
export async function updateMessageContent(messageId, newContent) {
    try {
        await settle([String(messageId)]);
        await queryWithRetry(
            'UPDATE message_logs SET content = ? WHERE message_id = ?',
            [redactSecrets(newContent) || null, messageId]
        );
    } catch (error) {
        logger.error('[MessageCache] Failed to update message content', {
            messageId,
            error: error.message
        });
    }
}

const SELECT_LEGACY = 'id, message_id, guild_id, channel_id, author_id, author_tag, content, attachment_urls, event_type, timestamp';
const SELECT_EXTENDED = `${SELECT_LEGACY}, embeds_json, is_bot, webhook_id, deleted_at, deleted_by_id, deleted_by_tag, delete_source, delete_reason`;
async function selectRows(where, params) {
    if (extendedColumns) {
        try { return await queryWithRetry(`SELECT ${SELECT_EXTENDED} FROM message_logs WHERE ${where}`, params); } catch (error) {
            if (!isMissingColumn(error)) throw error;
            extendedColumns = false;
        }
    }
    return queryWithRetry(`SELECT ${SELECT_LEGACY} FROM message_logs WHERE ${where}`, params);
}

/**
 * Look up a single message by ID.
 * Returns the row object or null.
 */
export async function getMessageById(messageId) {
    try {
        await settle([String(messageId)]);
        const rows = await selectRows('message_id = ?', [messageId]);
        return rows.length > 0 ? rows[0] : null;
    } catch (error) {
        logger.error('[MessageCache] Failed to get message', {
            messageId,
            error: error.message
        });
        return null;
    }
}

/**
 * Retroactively cache recent messages from all text channels on bot startup: the last 100 per channel (one request),
 * every author (bots and webhooks too), with embeds. Runs for every bot (each worker seeds its own custom bots'
 * servers); the default bot skips servers a custom bot serves. INSERT IGNORE keeps copies already stored.
 */
export async function seedMessageCache(client) {
    const startTime = Date.now();
    let totalCached = 0;
    let channelsProcessed = 0;
    let channelsSkipped = 0;

    for (const [, guild] of client.guilds.cache) {
        if (client.isDefaultBot && await shouldIgnoreGuild(guild.id).catch(() => false)) continue;
        const me = guild.members.me;
        if (!me) continue;
        const textChannels = guild.channels.cache.filter(
            c => (c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement) &&
                 c.permissionsFor(me)?.has(['ViewChannel', 'ReadMessageHistory'])
        );

        for (const [, channel] of textChannels) {
            try {
                const messages = await channel.messages.fetch({ limit: 100 });
                if (messages.size === 0) {
                    channelsSkipped++;
                    continue;
                }

                const rows = [];
                for (const [, msg] of messages) {
                    if (msg.author?.id && await isMessageLoggingOptedOut(msg.author.id)) {
                        rememberWithheld(msg.id, msg.author.id);
                        continue;
                    }
                    rows.push(messageRow(msg));
                }

                // Clear fetched messages from Discord.js cache — they're in the DB now
                channel.messages.cache.clear();

                if (rows.length === 0) {
                    channelsSkipped++;
                    continue;
                }

                const insert = (cols) => pool.execute(
                    `INSERT IGNORE INTO message_logs (${cols.join(', ')})
                     VALUES ${rows.map(() => `(${cols.map(() => '?').join(', ')})`).join(', ')}`,
                    rows.flatMap((r) => cols.map((c) => r[c]))
                );
                let done = false;
                if (extendedColumns) {
                    try { await insert(EXTENDED_COLS); done = true; } catch (error) {
                        if (!isMissingColumn(error)) throw error;
                        extendedColumns = false;
                    }
                }
                if (!done) await insert(LEGACY_COLS);

                totalCached += rows.length;
                channelsProcessed++;
            } catch (error) {
                channelsSkipped++;
                // Missing Access, etc. — silently skip
                if (!error.message.includes('Missing Access') && !error.message.includes('Missing Permissions')) {
                    logger.warn(`[MessageCache Seed] Error in #${channel.name} (${guild.name}): ${error.message}`);
                }
            }
        }
    }

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    logger.info(`[MessageCache Seed] ${client.user?.tag || 'bot'}: cached ${totalCached} messages from ${channelsProcessed} channels in ${elapsed}s (${channelsSkipped} skipped)`);
}

/**
 * Look up multiple messages by ID (for bulk delete enrichment).
 * Returns a Map<messageId, row>.
 */
export async function getMessagesByIds(messageIds) {
    if (!messageIds || messageIds.length === 0) return new Map();

    try {
        await settle(messageIds.map(String));
        const placeholders = messageIds.map(() => '?').join(',');
        const rows = await selectRows(`message_id IN (${placeholders})`, messageIds);

        const map = new Map();
        for (const row of rows) {
            map.set(row.message_id, row);
        }
        return map;
    } catch (error) {
        logger.error('[MessageCache] Failed to get messages in bulk', {
            count: messageIds.length,
            error: error.message
        });
        return new Map();
    }
}

/**
 * Mark cached messages as deleted-and-logged. Those rows become moderation evidence: /privacy
 * delete leaves them. With `deletion` the row also records when and who (migration 488 columns).
 * @param {string[]} messageIds
 * @param {'DELETE'|'BULK_DELETE'} eventType
 * @param {{ byId?: string|null, byTag?: string|null, source?: string|null, reason?: string|null }} [deletion]
 */
export async function markMessagesDeleted(messageIds, eventType = 'DELETE', deletion = null) {
    if (!messageIds?.length) return 0;
    try {
        await settle(messageIds.map(String));
        let marked = 0;
        for (let i = 0; i < messageIds.length; i += 500) {
            const ids = messageIds.slice(i, i + 500);
            const inList = ids.map(() => '?').join(',');
            let result = null;
            if (extendedColumns) {
                try {
                    result = await queryWithRetry(
                        `UPDATE message_logs
                            SET event_type = IF(event_type IS NULL OR event_type = 'EDIT', ?, event_type),
                                deleted_at = COALESCE(deleted_at, UTC_TIMESTAMP()),
                                deleted_by_id = COALESCE(?, deleted_by_id),
                                deleted_by_tag = COALESCE(?, deleted_by_tag),
                                delete_source = COALESCE(?, delete_source),
                                delete_reason = COALESCE(?, delete_reason)
                          WHERE message_id IN (${inList})`,
                        [eventType,
                         deletion?.byId ? String(deletion.byId).slice(0, 20) : null,
                         deletion?.byTag ? String(deletion.byTag).slice(0, 100) : null,
                         deletion?.source ? String(deletion.source).slice(0, 16) : null,
                         deletion?.reason ? String(deletion.reason).slice(0, 500) : null,
                         ...ids]
                    );
                } catch (error) {
                    if (!isMissingColumn(error)) throw error;
                    extendedColumns = false;
                }
            }
            if (!result) {
                result = await queryWithRetry(
                    `UPDATE message_logs SET event_type = ? WHERE event_type IS NULL AND message_id IN (${inList})`,
                    [eventType, ...ids]
                );
            }
            marked += result?.affectedRows || 0;
        }
        return marked;
    } catch (error) {
        logger.error('[MessageCache] Failed to mark messages deleted', { count: messageIds.length, error: error.message });
        return 0;
    }
}

/**
 * Forget the stored copies of these messages, their versions and attachment rows with them (ON DELETE CASCADE): erasing a former member
 * (core/member-purge.js) must not leave the text behind here. Callers remove cached picture files first.
 * @returns {Promise<number>} rows removed
 */
export async function forgetMessages(messageIds) {
    const ids = messageIds.map(String);
    await settle(ids);
    let total = 0;
    for (let i = 0; i < ids.length; i += 500) {
        const part = ids.slice(i, i + 500);
        const [result] = await pool.query(`DELETE FROM message_logs WHERE message_id IN (${part.map(() => '?').join(',')})`, part);
        total += result?.affectedRows || 0;
    }
    return total;
}

/**
 * Remove a member's cached (never-deleted) messages — /privacy opt-out and /privacy delete.
 * Batched so a prolific member cannot hold a long lock on message_logs. Attachment rows go
 * with them (ON DELETE CASCADE); callers purge cached image files first.
 * @returns {Promise<number>} rows removed
 */
export async function purgeCachedMessagesForUser(userId) {
    // A buffered message of theirs must not be written after the purge.
    for (const [id, row] of pending) if (row.author_id === String(userId)) pending.delete(id);
    if (inFlight) await flushMessageBuffer();
    let total = 0;
    for (let i = 0; i < 200; i++) {
        const [result] = await pool.query(
            'DELETE FROM message_logs WHERE author_id = ? AND event_type IS NULL LIMIT 5000',
            [userId]
        );
        total += result.affectedRows;
        if (result.affectedRows < 5000) break;
    }
    return total;
}
