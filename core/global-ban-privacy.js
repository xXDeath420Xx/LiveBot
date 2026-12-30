/*
 * What one server may see of the shared ban list: never who reported somebody, and never in which server.
 *
 * That is more than leaving out the reporter's columns. Most evidence is a link to a Discord message, and such a link carries the id of
 * the server it is in; the log of the list says what other servers and the CertiFried team did, reporters' names included. Everything
 * that shows an entry, a report or an appeal to a server goes through here: the Global ban page, /globalban and the buttons under an
 * alert. The team's own console shows everything. Pure: no database, no Discord.
 */

/** The columns of global_ban_entries a server may see. */
export const ENTRY_COLUMNS = 'id, user_id, username, severity, category, reason, evidence, source, ban_count, verified, active, '
    + 'appealed, appeal_approved, created_at, updated_at, expires_at, confidence, signal_guilds';

const MESSAGE_LINK = /(?:https?:\/\/)?(?:[\w-]+\.)?discord(?:app)?\.com\/channels\/([^\s"'<>)\]]*)/gi;

/**
 * Text without links to messages in other servers.
 * @param {string} text
 * @param {{ own?: string|null, instead?: string }} [o]  own: links to messages in this server stay
 */
export const withoutServer = (text, { own = null, instead = 'a message in the server that reported them' } = {}) => String(text ?? '')
    .replace(MESSAGE_LINK, (link, path) => (own && path.startsWith(`${own}/`) ? link : `[${instead}]`));

/** What somebody gave as evidence (free text or links, stored as a JSON list or as plain text), as texts. */
export function evidenceTexts(raw, options) {
    let list = raw;
    try { list = JSON.parse(raw); } catch { /* plain text */ }
    return [].concat(list).filter((e) => typeof e === 'string' && e.trim()).map((e) => withoutServer(e, options));
}

/** An entry as a server may see it; `evidence` becomes a list of texts. */
export const entryForServer = (row) => ({ ...row, reason: row.reason ? withoutServer(row.reason) : row.reason, evidence: evidenceTexts(row.evidence) });

export default { ENTRY_COLUMNS, withoutServer, evidenceTexts, entryForServer };
