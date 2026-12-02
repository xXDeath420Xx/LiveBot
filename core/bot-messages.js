/**
 * bot_messages registry — Sapphire-style universal message editor backing store.
 *
 * recordBotMessage() is called at known template-send chokepoints (log-manager,
 * welcome-manager, stream-live announcer, etc.). listBotMessages() + editBotMessage()
 * power the dashboard /messages page.
 *
 * Writes are fire-and-forget: a failed registry write must never block the
 * actual Discord send. Reads are DB-bound only.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { classifyMessages } from './bot-message-editor.js';

/**
 * Record a successfully-sent bot message. All params required except sourceJson.
 * @param {{guildId: string, channelId: string, messageId: string, templateKey: string,
 *         feature?: string, sourceJson?: object}} opts
 */
export function recordBotMessage(opts) {
    const guildId    = opts?.guildId     && String(opts.guildId);
    const channelId  = opts?.channelId   && String(opts.channelId);
    const messageId  = opts?.messageId   && String(opts.messageId);
    const templateKey = opts?.templateKey && String(opts.templateKey);
    if (!guildId || !channelId || !messageId || !templateKey) return;
    const feature = opts.feature ? String(opts.feature) : null;
    const srcJson = opts.sourceJson ? JSON.stringify(opts.sourceJson).slice(0, 60_000) : null;
    pool.execute(
        `INSERT INTO bot_messages (guild_id, channel_id, message_id, template_key, feature, source_json)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE template_key = VALUES(template_key), feature = VALUES(feature), source_json = VALUES(source_json)`,
        [guildId, channelId, messageId, templateKey, feature, srcJson],
    ).catch(err => logger.debug(`[bot-messages] record failed: ${err.message}`));
}

/** LIKE pattern for a search box: the words are matched literally (%, _ and the backslash are escaped). */
export function likePattern(q) {
    const s = String(q ?? '').trim().slice(0, 60);
    return s ? `%${s.replace(/[\\%_]/g, c => '\\' + c)}%` : null;
}

/** The search clause list and count share: the template key (log.member_join) or the feature name. */
function searchWhere(where, args, q) {
    const like = likePattern(q);
    if (!like) return;
    where.push('(template_key LIKE ? OR feature LIKE ?)');
    args.push(like, like);
}

/** List recent bot messages for a guild, newest first. */
export async function listBotMessages(guildId, { limit = 50, offset = 0, feature = null, q = null } = {}) {
    const where = ['guild_id = ?'];
    const args = [String(guildId)];
    if (feature) { where.push('feature = ?'); args.push(String(feature)); }
    searchWhere(where, args, q);
    const [rows] = await pool.execute(
        `SELECT id, channel_id, message_id, template_key, feature, source_json,
                last_edited_by, last_edited_at, created_at
           FROM bot_messages
          WHERE ${where.join(' AND ')}
          ORDER BY created_at DESC
          LIMIT ? OFFSET ?`,
        [...args, Math.min(200, Math.max(1, Number(limit) || 50)), Math.max(0, Number(offset) || 0)]);
    return rows;
}

/** Count rows for a guild (dashboard pagination). */
export async function countBotMessages(guildId, { feature = null, q = null } = {}) {
    const where = ['guild_id = ?'];
    const args = [String(guildId)];
    if (feature) { where.push('feature = ?'); args.push(String(feature)); }
    searchWhere(where, args, q);
    const [[row]] = await pool.execute(
        `SELECT COUNT(*) AS n FROM bot_messages WHERE ${where.join(' AND ')}`, args);
    return Number(row?.n || 0);
}

/** Get one record by id (dashboard edit flow). */
export async function getBotMessage(guildId, botMessagesId) {
    const [[row]] = await pool.execute(
        `SELECT id, guild_id, channel_id, message_id, template_key, feature, source_json,
                last_edited_by, last_edited_at, created_at
           FROM bot_messages WHERE id = ? AND guild_id = ?`,
        [Number(botMessagesId), String(guildId)]);
    return row || null;
}

/** Mark edited after a successful Discord-side edit. */
export async function markEdited(botMessagesId, editorUserId) {
    await pool.execute(
        'UPDATE bot_messages SET last_edited_by = ?, last_edited_at = NOW() WHERE id = ?',
        [String(editorUserId), Number(botMessagesId)]);
}

/** Mark a recorded message edited when it was found by channel or link (no row id on hand). No row: nothing to mark. */
export async function markEditedByMessage(guildId, messageId, editorUserId) {
    await pool.execute(
        'UPDATE bot_messages SET last_edited_by = ?, last_edited_at = NOW() WHERE guild_id = ? AND message_id = ?',
        [String(editorUserId), String(guildId), String(messageId)]);
}

export const MESSAGES_PAGE_SIZE = 50;

/**
 * Everything the Messages page's recorded list needs: one page of rows (search and feature filter applied), the
 * counts for paging, and for each row whether the bot rewrites that message itself (so the page can show it read-only).
 * @param {string} guildId
 * @param {{ feature?: string, q?: string, p?: string|number }} query  the page's query string
 */
export async function loadMessagesPage(guildId, query = {}, { classify = classifyMessages, store = { count: countBotMessages, list: listBotMessages, features: listFeatures } } = {}) {
    const filter = query.feature ? String(query.feature).slice(0, 40) : null;
    const q = query.q ? String(query.q).trim().slice(0, 60) : '';
    const wanted = Math.max(1, Math.min(100000, parseInt(query.p, 10) || 1));
    const total = await store.count(guildId, { feature: filter, q });
    const pages = Math.max(1, Math.ceil(total / MESSAGES_PAGE_SIZE));
    const page = Math.min(wanted, pages);
    const [rows, features] = await Promise.all([
        store.list(guildId, { limit: MESSAGES_PAGE_SIZE, offset: (page - 1) * MESSAGES_PAGE_SIZE, feature: filter, q }),
        store.features(guildId),
    ]);
    const live = await classify(guildId, rows.map(r => r.message_id));
    const items = rows.map(r => ({ ...r, lock: live.get(String(r.message_id)) || null }));
    const everything = features.reduce((n, f) => n + Number(f.n || 0), 0);
    return { items, total, features, filter, q, page, pages, pageSize: MESSAGES_PAGE_SIZE, everything };
}

/** Distinct feature list (for the filter dropdown). */
export async function listFeatures(guildId) {
    const [rows] = await pool.execute(
        `SELECT feature, COUNT(*) AS n FROM bot_messages WHERE guild_id = ? AND feature IS NOT NULL
          GROUP BY feature ORDER BY n DESC`, [String(guildId)]);
    return rows;
}
