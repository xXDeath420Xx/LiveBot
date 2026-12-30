/*
 * What members report with /engage report scammer and vendor, and the server's watchlist: read, decided and used in one place for the
 * review in Discord, the Trading page, /engage report check and a trader's reputation.
 *
 *   It is one server's own matter. Whom one moderator put on a watchlist is a scammer in that server and nowhere else; the list other
 *   servers use is the shared ban list, where it takes moderators of several servers (core/global-ban-reports.js).
 *   Who decides: somebody with Timeout Members, about somebody who ranks below them when that is a member, and never about themselves.
 *
 * scam_reports: report_type 'user' (reported_user_id, reported_username) or 'seedbank' for a shop or seller (entity_name, website). The
 * same table holds reports about web addresses, which core/domain-reports.js owns, so every query here keeps to TYPES.
 * scammer_watchlist: entity_type 'user' (user_id, username) or 'seedbank' / 'website'; report_count counts the confirmed reports.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { refuseAbout, refuseAction } from './staff-rights.js';

/** Kinds of scam, in words that fit every server. The keys are what is stored. */
export const SCAM_TYPES = Object.freeze({
    fake_seeds: 'Fake goods', payment_scam: 'Payment scam (never shipped)', bad_vendor: 'Bad shop or seller', trade_scam: 'Trade scam',
    impersonation: 'Identity theft or impersonation', phishing: 'Phishing or harmful links', other: 'Other',
});
/** What fits into one field of a Discord message, where members read the reason. */
export const MAX_REASON = 1024;
const TYPES = "('user', 'seedbank', 'website', 'other')";
const OPEN = "status IN ('pending', 'investigating')";
const no = (text) => ({ ok: false, text });

/** Whom or what a report or an entry of the watchlist is about, in words. */
export const subjectOf = (row) => row.reported_username || row.username || row.entity_name || row.reported_user_id || row.user_id || 'somebody';

/**
 * Open reports of a server: new ones first, then those somebody is looking into, the oldest first.
 * @param {{ notAbout?: string|null, limit?: number }} [o]  notAbout: leave out reports about this person, who does not get to see them
 */
export async function openReports(guildId, { notAbout = null, limit = 200 } = {}) {
    const mine = [String(guildId), String(notAbout ?? '')];
    const where = `FROM scam_reports WHERE guild_id = ? AND (reported_user_id IS NULL OR reported_user_id <> ?) AND ${OPEN} AND report_type IN ${TYPES}`;
    const [[count]] = await pool.execute(`SELECT COUNT(*) AS total ${where}`, mine);
    const [rows] = Number(count?.total) ? await pool.execute(`SELECT * ${where} ORDER BY (status = 'investigating'), created_at, id LIMIT ${Math.trunc(limit)}`, mine) : [[]];
    return { total: Number(count?.total) || 0, rows };
}

/** How many reports about somebody nobody has decided yet, in this server. */
export async function undecidedAbout(guildId, { userId = null, seller = null }) {
    const [[row]] = userId
        ? await pool.execute(`SELECT COUNT(*) AS n FROM scam_reports WHERE guild_id = ? AND reported_user_id = ? AND ${OPEN} AND report_type = 'user'`, [String(guildId), String(userId)])
        : await pool.execute(`SELECT COUNT(*) AS n FROM scam_reports WHERE guild_id = ? AND (LOWER(entity_name) LIKE LOWER(?) OR LOWER(website) LIKE LOWER(?)) AND ${OPEN} AND report_type <> 'user' AND report_type IN ${TYPES}`,
            [String(guildId), `%${seller}%`, `%${seller}%`]);
    return Number(row?.n) || 0;
}

/** The server's watchlist, the newest first. */
export async function watchlist(guildId, { limit = 500 } = {}) {
    const [rows] = await pool.execute(`SELECT * FROM scammer_watchlist WHERE guild_id = ? ORDER BY created_at DESC, id DESC LIMIT ${Math.trunc(limit)}`, [String(guildId)]);
    return rows;
}

/** This server's entry about a person, or about a shop or seller whose name or website contains `seller`; null when there is none. */
export async function onWatchlist(guildId, { userId = null, seller = null }) {
    const [[row]] = userId
        ? await pool.execute("SELECT * FROM scammer_watchlist WHERE guild_id = ? AND entity_type = 'user' AND user_id = ? ORDER BY id DESC LIMIT 1", [String(guildId), String(userId)])
        : await pool.execute("SELECT * FROM scammer_watchlist WHERE guild_id = ? AND entity_type <> 'user' AND (LOWER(entity_name) LIKE LOWER(?) OR LOWER(website) LIKE LOWER(?)) ORDER BY id DESC LIMIT 1",
            [String(guildId), `%${seller}%`, `%${seller}%`]);
    return row ?? null;
}

async function addToWatchlist(report, reason, by) {
    if (report.report_type !== 'user') {
        // One entry per name: UNIQUE (guild_id, entity_type, entity_name).
        await pool.execute(
            `INSERT INTO scammer_watchlist (guild_id, entity_type, entity_name, website, reason, added_by, report_id) VALUES (?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE reason = VALUES(reason), website = COALESCE(VALUES(website), website), report_count = report_count + 1, report_id = VALUES(report_id)`,
            [report.guild_id, report.report_type === 'website' ? 'website' : 'seedbank', report.entity_name, report.website ?? null, reason, by, report.id]);
        return;
    }
    // People by their id, because names change; entity_name stays empty.
    const before = await onWatchlist(report.guild_id, { userId: report.reported_user_id });
    if (before) {
        await pool.execute('UPDATE scammer_watchlist SET username = ?, reason = ?, report_count = report_count + 1, report_id = ? WHERE id = ?', [report.reported_username, reason, report.id, before.id]);
    } else {
        await pool.execute("INSERT INTO scammer_watchlist (guild_id, entity_type, user_id, username, reason, added_by, report_id) VALUES (?, 'user', ?, ?, ?, ?, ?)",
            [report.guild_id, report.reported_user_id, report.reported_username, reason, by, report.id]);
    }
}

/** Why this person may not decide about somebody (or about a shop, without userId), or null. */
async function refuse(actor, userId, own) {
    const right = refuseAction(actor, 'scam');
    if (right || !userId) return right;
    return String(userId) === actor.id ? own : refuseAbout(actor, 'scam', userId);
}

/**
 * Decide an open report. The first one to decide wins; a second one is told.
 * @param {{ guild: import('discord.js').Guild, actor: object|null, id: number, decision: 'confirmed'|'investigating'|'dismissed', reason?: string|null }} o
 *        actor: core/staff-rights.js actorIn(). reason, for confirmed: what members read when they check the person or shop; the
 *        reporter's words when it is left out, no reason at all when it is empty
 * @returns {Promise<{ ok: true, report: object, name: string } | { ok: false, text: string }>}
 */
export async function decideReport({ guild, actor, id, decision, reason = null }) {
    const right = refuseAction(actor, 'scam');
    if (right) return no(right);
    const [[report]] = await pool.execute(`SELECT * FROM scam_reports WHERE id = ? AND guild_id = ? AND report_type IN ${TYPES}`, [Number(id) || 0, String(guild.id)]);
    if (!report) return no('This report is not there any more.');
    const why = await refuse(actor, report.reported_user_id, 'This report is about you, so somebody else has to decide it.');
    if (why) return no(why);
    const text = String(reason ?? String(report.description ?? '').slice(0, MAX_REASON)).trim();
    if (text.length > MAX_REASON) return no(`Members read at most ${MAX_REASON} characters, which is what Discord shows in one field. It is ${text.length} now.`);

    const [claimed] = await pool.execute(
        `UPDATE scam_reports SET status = ?, resolved_by = ?, resolved_at = ${decision === 'investigating' ? 'NULL' : 'NOW()'} WHERE id = ? AND guild_id = ? AND ${OPEN}`,
        [decision, actor.id, report.id, String(guild.id)]);
    if (!claimed.affectedRows) return no(`Report #${report.id} was already handled by another staff member.`);
    if (decision === 'confirmed') {
        try {
            await addToWatchlist(report, text || null, actor.id);
        } catch (error) {
            // Open again, so that it can be confirmed once this is repaired.
            await pool.execute('UPDATE scam_reports SET status = ?, resolved_by = ?, resolved_at = NULL WHERE id = ?', [report.status, report.resolved_by ?? null, report.id])
                .catch((again) => logger.error('[ScamReports] Could not open a report again', { reportId: report.id, error: again.message }));
            throw error;
        }
    }
    logger.info(`[ScamReports] Report ${decision}`, { guildId: guild.id, reportId: report.id, by: actor.id });
    return { ok: true, report, name: subjectOf(report) };
}

/** Take a person or a shop off the watchlist. The reports about them stay as they were decided. */
export async function takeOffWatchlist({ guild, actor, id }) {
    const right = refuseAction(actor, 'scam');
    if (right) return no(right);
    const [[entry]] = await pool.execute('SELECT * FROM scammer_watchlist WHERE id = ? AND guild_id = ?', [Number(id) || 0, String(guild.id)]);
    if (!entry) return no('This entry is not there any more.');
    const why = await refuse(actor, entry.user_id, 'This entry is about you, so somebody else has to decide it.');
    if (why) return no(why);
    await pool.execute('DELETE FROM scammer_watchlist WHERE id = ? AND guild_id = ?', [entry.id, String(guild.id)]);
    logger.info('[ScamReports] Taken off the watchlist', { guildId: guild.id, entryId: entry.id, by: actor.id });
    return { ok: true, entry, name: subjectOf(entry) };
}

export default { SCAM_TYPES, MAX_REASON, subjectOf, openReports, undecidedAbout, watchlist, onWatchlist, decideReport, takeOffWatchlist };
