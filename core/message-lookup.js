/*
 * Message lookup (2026-11-22): the dashboard's Logging > Message lookup page. A server's staff paste a message ID or
 * link and see what CertiFried stored about it: author, channel, sent time, text and embed text, attachments (with
 * re-hosted evidence links), every edit version (message_revisions) and the deletion (when, who, source, reason).
 *
 * Scope: one server only. Every query carries guild_id = the server whose page this is, and a link to another server
 * is refused before any lookup, so a message from another server is never shown, nor whether it exists. Within the
 * server, `mayRead` (core/staff-rights.js canReadChannel) keeps messages of channels the person cannot open in Discord
 * from them: private staff channels, tickets. Members who used /privacy opt-out show as withheld: no author, text,
 * embeds, attachments or versions.
 *
 * parseMessageQuery and shapeLookup are pure (tests/message-lookup.test.js); lookupMessage does the reads.
 */
import realPool from '../utils/db.js';
import { parseEmbedSummary } from '../utils/embed-summary.js';
import { snowflakeTime } from './delete-attribution.js';
import { revisionsFor } from './message-revisions.js';
import { isMessageLoggingOptedOut } from './privacy-settings.js';
import { rowName } from './hidden-channels.js';

let pool = realPool;
/** Tests: use a fake pool (query/execute), or the real one again with no argument. */
export function _setDbForTests(next) { pool = next || realPool; }

const SNOWFLAKE = /^\d{17,20}$/;
const LINK = /^(?:<)?https?:\/\/(?:(?:www|ptb|canary)\.)?discord(?:app)?\.com\/channels\/(\d{17,20}|@me)\/(\d{17,20})\/(\d{17,20})\/?(?:[?#].*)?(?:>)?$/i;

export const WITHHELD = 'Withheld: the author opted out of message logging (/privacy opt-out).';

/**
 * What was pasted.
 * @returns {{ ok: true, messageId: string, channelId: string|null } | { ok: false, error: string, code: string }}
 */
export function parseMessageQuery(input, guildId) {
    const q = String(input ?? '').trim();
    if (!q) return { ok: false, code: 'empty', error: 'Paste a message ID or a message link.' };
    if (SNOWFLAKE.test(q)) return { ok: true, messageId: q, channelId: null };
    const m = q.match(LINK);
    if (m) {
        if (m[1] !== String(guildId)) return { ok: false, code: 'other_guild', error: 'That link is for a message in another server (or a DM). Only this server\'s messages can be looked up here.' };
        return { ok: true, messageId: m[3], channelId: m[2] };
    }
    // "channelId-messageId" (Discord's "Copy ID" with Shift held)
    const pair = q.match(/^(\d{17,20})-(\d{17,20})$/);
    if (pair) return { ok: true, messageId: pair[2], channelId: pair[1] };
    return { ok: false, code: 'invalid', error: 'That is not a message ID or a message link. In Discord, right-click a message and choose Copy Message Link or Copy Message ID.' };
}

function urlList(json) {
    try { const v = JSON.parse(json || '[]'); return Array.isArray(v) ? v.filter((u) => typeof u === 'string') : []; } catch { return []; }
}
function nameFromUrl(url) {
    try { return decodeURIComponent(new URL(url).pathname.split('/').pop() || 'attachment'); } catch { return 'attachment'; }
}
const iso = (v) => (v ? new Date(v).toISOString() : null);

/**
 * The page's view of one stored message. Pure.
 * @param {object} p
 * @param {object} p.row              message_logs row (this guild's)
 * @param {object[]} [p.attachments]  message_attachments rows
 * @param {object[]} [p.revisions]    message_revisions rows, oldest first
 * @param {boolean} [p.withheld]      the author opted out
 * @param {(id: string) => string|null} [p.channelName]
 */
export function shapeLookup({ row, attachments = [], revisions = [], withheld = false, channelName = () => null }) {
    const sentAt = snowflakeTime(row.message_id);
    const deleted = !!(row.deleted_at || row.event_type === 'DELETE' || row.event_type === 'BULK_DELETE');
    const deletion = deleted ? {
        at: iso(row.deleted_at),
        kind: row.event_type === 'BULK_DELETE' ? 'bulk' : 'single',
        byId: row.deleted_by_id || null,
        byTag: row.deleted_by_tag || null,
        source: row.delete_source || 'unknown',
        reason: row.delete_reason || null,
    } : null;
    const base = {
        messageId: String(row.message_id),
        channelId: String(row.channel_id),
        channelName: channelName(String(row.channel_id)) || null,
        sentAt: sentAt ? new Date(sentAt).toISOString() : null,
        storedAt: iso(row.timestamp),
        deleted, deletion,
    };
    if (withheld) {
        return { ...base, withheld: true, notice: WITHHELD, author: null, content: null, embeds: null, attachments: [], versions: [] };
    }
    const byAttachment = attachments.map((a) => ({
        name: a.filename || nameFromUrl(a.original_url || a.stored_url || ''),
        size: a.file_size ?? null,
        type: a.file_type || null,
        evidenceUrl: a.stored_url || null,     // re-hosted copy (deleted-image evidence)
        originalUrl: a.original_url || null,   // Discord's CDN link (expires; gone once the message is deleted)
        rehostedAt: iso(a.rehosted_at),
    }));
    const listed = byAttachment.length ? byAttachment : urlList(row.attachment_urls).map((u) => ({
        name: nameFromUrl(u), size: null, type: null, evidenceUrl: null, originalUrl: u, rehostedAt: null,
    }));
    const versions = revisions.map((r, i) => ({
        n: i + 1,
        at: r.edited_at ? iso(r.edited_at) : (Number(r.version_at) ? new Date(Number(r.version_at)).toISOString() : null),
        edited: !!r.edited_at,
        editorId: r.editor_id || null,
        editorTag: r.editor_tag || null,
        content: r.content ?? null,
        embeds: parseEmbedSummary(r.embeds_json),
        attachments: urlList(r.attachment_urls).map(nameFromUrl),
        collapsed: Number(r.collapsed || 0),
    }));
    return {
        ...base,
        withheld: false,
        author: {
            id: String(row.author_id),
            tag: row.author_tag || null,
            bot: !!row.is_bot,
            webhookId: row.webhook_id || null,
        },
        content: row.content ?? null,
        embeds: parseEmbedSummary(row.embeds_json),
        attachments: listed,
        versions,
    };
}

/**
 * Look a message up in ONE server.
 * @param {string} guildId     the server whose dashboard page asks
 * @param {string} input       what was pasted
 * @param {{ guild?: import('discord.js').Guild, mayRead?: (channelId: string) => Promise<boolean> }} [ctx]
 *        guild: for channel names; mayRead: whether the person asking can read that channel
 * @returns {Promise<{ ok: true, message: object } | { ok: false, code: string, error: string }>}
 */
export async function lookupMessage(guildId, input, { guild = null, mayRead = null, isOptedOut = isMessageLoggingOptedOut } = {}) {
    const q = parseMessageQuery(input, guildId);
    if (!q.ok) return q;
    const [rows] = await pool.query(
        `SELECT * FROM message_logs WHERE message_id = ? AND guild_id = ? LIMIT 1`, [q.messageId, String(guildId)]);
    const row = rows[0];
    if (!row || (q.channelId && String(row.channel_id) !== q.channelId)) {
        const sent = snowflakeTime(q.messageId);
        return { ok: false, code: 'not_found', sentAt: sent ? new Date(sent).toISOString() : null,
            error: 'CertiFried has no stored copy of that message in this server. It may predate CertiFried here, be in a channel the bot cannot read, be from a member who opted out of message logging, or have been removed by this server\'s retention setting.' };
    }
    if (mayRead && !await mayRead(String(row.channel_id))) {
        return { ok: false, code: 'hidden_channel', error: 'That message is in a channel you cannot open in Discord, or one that no longer exists. The server owner and administrators can look it up.' };
    }
    // Unknown opt-out state is treated as opted out: withheld is the safe answer.
    const withheld = row.author_id ? await Promise.resolve(isOptedOut(String(row.author_id))).catch(() => true) : false;
    let attachments = [];
    let revisions = [];
    if (!withheld) {
        const [atts] = await pool.query(
            `SELECT filename, file_size, file_type, original_url, stored_url, rehosted_at
               FROM message_attachments WHERE message_log_id = ? ORDER BY id LIMIT 50`, [row.id]);
        attachments = atts;
        revisions = await revisionsFor(String(guildId), q.messageId);
    }
    const channelName = (id) => rowName(guild?.channels?.cache?.get(id));
    return { ok: true, message: shapeLookup({ row, attachments, revisions, withheld, channelName }) };
}

export default { parseMessageQuery, shapeLookup, lookupMessage, WITHHELD };
