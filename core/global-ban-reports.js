/*
 * Reporting somebody to the shared ban list, and the appeals a server may look at. The same for /globalban and the Global ban page.
 *
 *   Who reports   somebody with Timeout Members, about somebody who ranks below them when that person is a member. Members report a
 *                 scammer to their own server's staff (/engage report), who decide whether to pass it on.
 *   What it does  nothing by itself: the list takes approvals from at least two servers (core/global-ban-manager.js voteOnReport).
 *   Appeals       a server sees those of people who have to do with it: members, people banned here, people the list acted on here. It
 *                 accepts one for itself only (core/global-ban-manager.js acceptAppealHere); the CertiFried team decides for all.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { isProtectedFromBanCommands } from '../utils/owner-protection.js';
import { refuseAbout, refuseAction } from './staff-rights.js';
import { evidenceTexts, withoutServer } from './global-ban-privacy.js';

export const CATEGORIES = Object.freeze({
    phishing: 'Phishing', scam: 'Scam', spam: 'Spam', raid: 'Raid', harassment: 'Harassment', selfbot: 'Self-Bot', mass_dm: 'Mass DM', impersonation: 'Impersonation', other: 'Other',
});
export const SEVERITIES = Object.freeze({
    critical: 'Critical — Confirmed phishing/scam', high: 'High — Raid organizer, repeat offender', medium: 'Medium — Spam, nuisance', low: 'Low — Single incident',
});
/** What fits into one field of a Discord message, which is where moderators read it. */
export const MAX_REASON = 1024;
const SNOWFLAKE = /^\d{17,20}$/;
const no = (text) => ({ ok: false, text });

/**
 * @param {{ guild: import('discord.js').Guild, manager: object, actor: object|null, userId: string, category: string, severity: string, reason: string, evidence: string|string[] }} report
 *        manager: the client's globalBanManager. actor: core/staff-rights.js actorIn(). evidence: one text, or one per line
 * @returns {Promise<{ ok: true, id: number, user: import('discord.js').User } | { ok: false, text: string }>}
 */
export async function reportPerson({ guild, manager, actor, userId, category, severity, reason, evidence }) {
    const right = refuseAction(actor, 'report');
    if (right) return no(right);
    const id = String(userId ?? '');
    const what = String(reason ?? '').trim();
    const proof = [].concat(evidence ?? []).flatMap((e) => String(e).split('\n')).map((e) => e.trim()).filter(Boolean);
    if (!SNOWFLAKE.test(id)) return no('Choose the person first.');
    if (!Object.hasOwn(CATEGORIES, category) || !Object.hasOwn(SEVERITIES, severity)) return no('Choose what they did and how bad it is.');
    if (!what || !proof.length) return no('Say what happened and what shows it. The moderators of other servers have nothing else to go by.');
    if (what.length > MAX_REASON) return no(`Say what happened in at most ${MAX_REASON} characters: that is what Discord shows in one field. It is ${what.length} now.`);
    if (id === actor.id) return no('You cannot report yourself.');
    if (isProtectedFromBanCommands(id)) {
        logger.warn('[GlobalBan Report] Blocked report against protected bot owner', { guildId: guild.id, actor: actor.id, target: id });
        return no('This user is the bot owner / developer and cannot be reported through this bot.');
    }
    const user = await guild.client.users.fetch(id).catch(() => null);
    if (!user) return no('Discord knows nobody with this ID.');
    if (user.bot) return no('You cannot report bots.');
    const rank = await refuseAbout(actor, 'report', id);
    if (rank) return no(rank);
    const saved = await manager.reportUser(actor.id, String(guild.id), id, category, severity, proof, what);
    return saved?.success ? { ok: true, id: saved.reportId, user } : no(saved?.message || 'The report could not be saved. Try again in a moment.');
}

const PENDING = `SELECT a.id, a.user_id, a.reason, a.evidence, a.created_at, e.severity, e.category,
        EXISTS(SELECT 1 FROM global_ban_action_log l WHERE l.user_id = a.user_id AND l.guild_id = ?) AS here
     FROM global_ban_appeals a JOIN global_ban_entries e ON a.global_ban_entry_id = e.id
     WHERE a.status IN ('pending', 'under_review') ORDER BY a.created_at, a.id LIMIT 200`;

/**
 * Open appeals of people who have to do with this server: the list acted on them here, they are a member, or they are banned here. Asked
 * live, because a server's member list in memory may be incomplete. The texts are the person's own words.
 * @returns {Promise<Array<{ id: number, userId: string, severity: string, category: string, reason: string, evidence: string[], at: Date }>>}
 */
export async function appealsFor(guild) {
    const [rows] = await pool.execute(PENDING, [String(guild.id)]);
    const others = rows.filter((a) => !Number(a.here)).map((a) => String(a.user_id));
    const tied = new Set();
    for (let i = 0; i < others.length; i += 100) {   // Discord answers for at most 100 people at once
        const members = await guild.members.fetch({ user: others.slice(i, i + 100) }).catch(() => null);
        for (const id of members?.keys?.() ?? []) tied.add(String(id));
    }
    if (others.some((id) => !tied.has(id))) for (const id of (await guild.bans.fetch().catch(() => null))?.keys?.() ?? []) tied.add(String(id));
    const said = { own: String(guild.id), instead: 'a message in another server' };
    return rows.filter((a) => Number(a.here) || tied.has(String(a.user_id))).map((a) => ({
        id: a.id, userId: String(a.user_id), severity: a.severity, category: a.category, reason: withoutServer(a.reason, said), evidence: evidenceTexts(a.evidence, said), at: a.created_at,
    }));
}

export default { CATEGORIES, SEVERITIES, MAX_REASON, reportPerson, appealsFor };
