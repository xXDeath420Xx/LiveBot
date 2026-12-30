/*
 * Full edit history (2026-11-22): every version of an edited message, in message_revisions (migration 491).
 *
 * message_logs holds the latest version of each message. When a message is edited, messageUpdate
 * (events/messageUpdate.js) reads the stored copy BEFORE overwriting it, then records here:
 *   - the version before the edit (only the first time: later edits already have it as their newest row), and
 *   - the new version, keyed by its edited timestamp.
 * Several of our bots in one server receive the same edit; UNIQUE (message_id, version_at) keeps one row per version.
 *
 * What counts as an edit: Discord's edited_timestamp is set and the text, embeds or attachments really changed.
 * MESSAGE_UPDATE also fires for link unfurls, pins and re-signed attachment URLs on old posts (our own startup seed
 * provokes those); a version identical to the stored one, ignoring URL signatures, is not recorded.
 *
 * Bots edit their own posts a lot (go-live embeds refresh their viewer count), so a bot- or webhook-authored message
 * keeps at most BOT_REVISION_CAP versions (one of our own bots' OWN_BOT_REVISION_CAP): past that, the newest row is replaced by the latest version (the first
 * versions and the latest are kept). People's messages keep every version.
 *
 * Retention is message_logs' own: each row hangs off its message_logs row (ON DELETE CASCADE), so a server's shorter
 * retention window, /privacy opt-out (purges the member's copies), /privacy delete (removes copies of messages that
 * were not deleted) and the departed-server purge remove the versions with the message. Opted-out members' edits are
 * never stored (utils/message-cache.js#saveMessage stores nothing for them, and nothing here runs without its row).
 *
 * The editor: only the author can change a message's text in Discord, so the editor is the author (the webhook for a
 * webhook post). Pure planning is in planEditRevisions (tests/message-revisions.test.js).
 */
import realPool from '../utils/db.js';
import logger from '../utils/logger.js';
import { messageRow } from '../utils/message-cache.js';

let pool = realPool;
/** Tests: use a fake pool (query/execute), or the real one again with no argument. */
export function _setDbForTests(next) { pool = next || realPool; }

export const BOT_REVISION_CAP = 25;
/** Our own bots refresh their live posts and counters all day: three quarters of all versions (8 MB a day) were theirs. */
export const OWN_BOT_REVISION_CAP = 5;
/** Asks for the bots of every process: a custom bot runs in a worker, its messages are seen everywhere. */
export const isOwnBot = (id, botManager = global.botManager) => !!id && [...(botManager?.allClientEntries?.() || [])].some(([botId, c]) => botId === id || c?.user?.id === id);
/** Without a stored copy to compare with, an edit older than this is Discord restating an old edit, not a new one. */
export const EDIT_FRESHNESS_MS = 5 * 60_000;

const DISCORD_EPOCH = 1420070400000n;
function sentAtOf(messageId) {
    return /^\d{17,20}$/.test(String(messageId ?? '')) ? Number((BigInt(messageId) >> 22n) + DISCORD_EPOCH) : null;
}

const stripQuery = (u) => String(u).replace(/[?#].*$/, '');

/** A version's identity for "did anything change": text, embed summary and attachment paths, URL signatures ignored. */
export function versionFingerprint(v) {
    if (!v) return null;
    let att = [];
    try { att = (JSON.parse(v.attachment_urls || '[]') || []).map(stripQuery); } catch { att = []; }
    const embeds = String(v.embeds_json || '').replace(/(https?:\/\/[^"\s?#]+)[?#][^"\s]*/g, '$1');
    return JSON.stringify([v.content || '', embeds, att]);
}

/** A discord.js message (or a clone) as the version fields, or null when it has no guild/channel. */
export function versionFromMessage(message) {
    if (!message?.guild || !message.channel) return null;
    const row = messageRow(message);
    const edited = message.editedTimestamp || null;
    return {
        content: row.content, embeds_json: row.embeds_json, attachment_urls: row.attachment_urls,
        edited_at: edited, version_at: edited || sentAtOf(message.id),
    };
}

/**
 * What to write for one edit. Pure.
 * @param {object} p
 * @param {object|null} p.prior        the stored message_logs row read before this edit overwrote it
 * @param {object|null} p.previous     the version before the edit from discord.js (a non-partial oldMessage), if any
 * @param {object} p.next              the new version (versionFromMessage(newMessage))
 * @param {string} p.messageId
 * @param {number} p.existing          versions already in message_revisions for this message
 * @param {number|null} p.latestVersionAt  the newest one's version_at
 * @param {boolean} p.isBot            bot or webhook author
 * @param {number} [p.now]
 * @returns {{ skip: string } | { prior: object|null, next: object, mode: 'insert'|'replace-latest' }}
 */
export function planEditRevisions({ prior = null, previous = null, next, messageId, existing = 0, latestVersionAt = null, isBot = false, now = Date.now(), cap = BOT_REVISION_CAP }) {
    if (!next) return { skip: 'no_message' };
    if (!next.edited_at) return { skip: 'not_an_edit' };
    // The version before this edit: our stored copy (it is what the server saw last), else what discord.js held.
    let before = null;
    if (prior) {
        const oldEdited = previous?.edited_at && previous.edited_at < next.edited_at ? previous.edited_at : null;
        before = { content: prior.content ?? null, embeds_json: prior.embeds_json ?? null, attachment_urls: prior.attachment_urls ?? null,
            edited_at: oldEdited, version_at: oldEdited || sentAtOf(messageId) };
    } else if (previous) {
        before = { ...previous, version_at: previous.version_at || sentAtOf(messageId) };
    }
    if (before && versionFingerprint(before) === versionFingerprint(next)) return { skip: 'unchanged' };
    if (!before && now - next.edited_at > EDIT_FRESHNESS_MS) return { skip: 'stale' };
    if (existing > 0 && latestVersionAt !== null && Number(latestVersionAt) === Number(next.version_at)) return { skip: 'already_recorded' };
    const priorRow = existing === 0 && before && before.version_at && before.version_at < next.version_at ? before : null;
    const total = existing + (priorRow ? 1 : 0);
    const mode = isBot && total >= cap ? 'replace-latest' : 'insert';
    return { prior: priorRow, next, mode };
}

const INSERT = `INSERT IGNORE INTO message_revisions
    (message_log_id, message_id, guild_id, channel_id, author_id, version_at, content, embeds_json, attachment_urls, edited_at, editor_id, editor_tag)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const toDate = (ms) => (ms ? new Date(ms) : null);

/**
 * Record one edit (called from events/messageUpdate.js after saveMessage stored the new version). Never throws.
 * @param {import('discord.js').Message} oldMessage  discord.js's previous copy (may be partial)
 * @param {import('discord.js').Message} newMessage  the edited message (fetched if it was partial)
 * @param {{ prior: object|null, rowId: number|null }} ctx  the stored row read before the save, and its id
 * @returns {Promise<string>} what happened ('recorded', 'replaced', or the skip reason)
 */
export async function recordEdit(oldMessage, newMessage, { prior = null, rowId = null } = {}) {
    try {
        if (!rowId || !newMessage?.guild) return 'not_stored';
        // Most MESSAGE_UPDATEs are not edits (unfurls, pins, re-signed URLs): settle those without a query.
        if (!newMessage.editedTimestamp) return 'not_an_edit';
        const next = versionFromMessage(newMessage);
        const previous = oldMessage && !oldMessage.partial ? versionFromMessage(oldMessage) : null;
        if (prior && versionFingerprint({ content: prior.content, embeds_json: prior.embeds_json, attachment_urls: prior.attachment_urls }) === versionFingerprint(next)) return 'unchanged';
        const [[stat]] = await pool.query(
            'SELECT COUNT(*) AS n, MAX(version_at) AS latest FROM message_revisions WHERE message_id = ?', [newMessage.id]);
        const isBot = !!(newMessage.author?.bot || newMessage.webhookId);
        const plan = planEditRevisions({
            prior, previous, next, messageId: newMessage.id,
            existing: Number(stat?.n || 0), latestVersionAt: stat?.latest == null ? null : Number(stat.latest), isBot,
            cap: isOwnBot(newMessage.author?.id) ? OWN_BOT_REVISION_CAP : BOT_REVISION_CAP,
        });
        if (plan.skip) return plan.skip;
        const author = newMessage.author;
        const authorId = author?.id ?? newMessage.webhookId ?? '0';
        const editorId = newMessage.webhookId && !author?.bot ? newMessage.webhookId : (author?.id ?? null);
        const editorTag = String(author?.tag || author?.username || (newMessage.webhookId ? 'webhook' : '')).slice(0, 100) || null;
        const base = [rowId, newMessage.id, newMessage.guild.id, newMessage.channel.id, authorId];
        if (plan.prior) {
            const p = plan.prior;
            // The version before the first edit we saw; its editor is the author too, but its time is the send (or an
            // earlier edit we did not see), so no editor is claimed for it.
            await pool.query(INSERT, [...base, p.version_at, p.content, p.embeds_json, p.attachment_urls, toDate(p.edited_at), null, null]);
        }
        const n = plan.next;
        if (plan.mode === 'replace-latest') {
            await pool.query(
                `UPDATE message_revisions SET version_at = ?, content = ?, embeds_json = ?, attachment_urls = ?, edited_at = ?, editor_id = ?, editor_tag = ?,
                        collapsed = collapsed + 1
                  WHERE message_id = ? ORDER BY version_at DESC LIMIT 1`,
                [n.version_at, n.content, n.embeds_json, n.attachment_urls, toDate(n.edited_at), editorId, editorTag, newMessage.id]);
            return 'replaced';
        }
        await pool.query(INSERT, [...base, n.version_at, n.content, n.embeds_json, n.attachment_urls, toDate(n.edited_at), editorId, editorTag]);
        return 'recorded';
    } catch (error) {
        logger.error('[MessageRevisions] Failed to record an edit', { messageId: newMessage?.id, error: error.message });
        return 'error';
    }
}

/**
 * The newest stored version older than `beforeMs` (the version an edit replaced), with how many versions exist.
 * @returns {Promise<{ previous: object|null, versions: number }>}
 */
export async function previousVersion(messageId, beforeMs) {
    try {
        const [rows] = await pool.query(
            `SELECT content, embeds_json, attachment_urls, version_at, edited_at,
                    (SELECT COUNT(*) FROM message_revisions r2 WHERE r2.message_id = ?) AS versions
               FROM message_revisions WHERE message_id = ? AND version_at < ? ORDER BY version_at DESC LIMIT 1`,
            [messageId, messageId, Number(beforeMs) || Number.MAX_SAFE_INTEGER]);
        if (rows.length) return { previous: rows[0], versions: Number(rows[0].versions) };
        const [[c]] = await pool.query('SELECT COUNT(*) AS n FROM message_revisions WHERE message_id = ?', [messageId]);
        return { previous: null, versions: Number(c?.n || 0) };
    } catch {
        return { previous: null, versions: 0 };   // table missing (staging before migration 491)
    }
}

/** Every stored version of a message in ONE guild, oldest first (the dashboard's message lookup). */
export async function revisionsFor(guildId, messageId) {
    try {
        const [rows] = await pool.query(
            `SELECT version_at, content, embeds_json, attachment_urls, edited_at, editor_id, editor_tag, collapsed, captured_at
               FROM message_revisions WHERE guild_id = ? AND message_id = ? ORDER BY version_at ASC LIMIT 500`,
            [guildId, messageId]);
        return rows;
    } catch {
        return [];
    }
}

export default { recordEdit, previousVersion, revisionsFor, planEditRevisions, versionFingerprint, BOT_REVISION_CAP };
