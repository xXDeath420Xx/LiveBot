/**
 * What members reported with /engage report scammer and vendor, and the server's watchlist — `/api/guilds/:guildId/scam-reports`
 * (Trading page, _scam-reports.ejs).
 *
 *   GET                       the open reports and the watchlist, for moderators; anybody else gets the numbers
 *   POST   /:id               { decision: confirmed | investigating | dismissed, reason }
 *   DELETE /watchlist/:id     take somebody off
 *
 * The same functions and the same right as /engage report review (core/scam-reports.js): Timeout Members, asked of Discord at that moment.
 * Reporters are named to the staff of their own server only. Nobody gets to see a report about themselves.
 */
import express from 'express';
import logger from '../../../../utils/logger.js';
import { SCAM_TYPES, decideReport, openReports, subjectOf, takeOffWatchlist, watchlist } from '../../../../core/scam-reports.js';
import { actorIn, refuseAction } from '../../../../core/staff-rights.js';
import { MAX_RESOLVE } from '../../../../core/user-display.js';
import { nameOf, resolvePeople } from '../../../../core/user-resolve.js';

const router = express.Router({ mergeParams: true });
const route = (run) => async (req, res) => {
    try { await run(req, res, req.guildObject); } catch (error) {
        logger.error(`[API scam-reports] ${req.method} ${req.path} in ${req.guildObject?.id}: ${error.message}`, { stack: error.stack });
        if (!res.headersSent) res.status(503).json({ error: 'Discord or the database did not answer just now. Try again in a moment.' });
    }
};
const DECIDED = {
    confirmed: (name) => [`Put ${name} on the watchlist`, `${name} is on the watchlist.`],
    investigating: (name) => [`Looking into the report about ${name}`, 'Marked. It stays open until somebody decides.'],
    dismissed: (name) => [`Dismissed the report about ${name}`, 'Dismissed.'],
};

router.get('/', route(async (req, res, guild) => {
    const why = refuseAction(await actorIn(guild, req.user.id), 'scam');
    const [open, list] = await Promise.all([openReports(guild.id, { notAbout: req.user.id }), watchlist(guild.id)]);
    if (why) return res.json({ canDecide: false, why, open: open.total, onList: list.length, reports: [], watchlist: [] });
    const ids = [...open.rows.flatMap((r) => [r.reporter_id, r.reported_user_id, r.resolved_by]), ...list.flatMap((e) => [e.user_id, e.added_by])].filter((id) => /^\d{17,20}$/.test(id ?? ''));
    const { users } = await resolvePeople(guild, guild.client, [...new Set(ids)].slice(0, MAX_RESOLVE));
    // Somebody who left and whom Discord does not name any more keeps the name they had when they were reported.
    const person = (id, name) => (id ? { ...(users[id] ?? { id }), ...(nameOf(users[id]) ? {} : { username: name || null }) } : null);
    return res.json({
        canDecide: true, why: null, open: open.total, onList: list.length,
        reports: open.rows.map((r) => ({
            id: r.id, person: person(r.reported_user_id, r.reported_username), seller: r.report_type === 'user' ? null : r.entity_name || 'A shop or seller', website: r.website || null,
            type: SCAM_TYPES[r.scam_type] ?? null, text: r.description, evidence: String(r.evidence_urls ?? '').split('\n').map((l) => l.trim()).filter(Boolean), lost: r.loss_amount || null,
            by: person(r.reporter_id), at: r.created_at, handledBy: r.status === 'investigating' ? person(r.resolved_by) : null,
        })),
        watchlist: list.map((e) => ({
            id: e.id, person: person(e.user_id, e.username), seller: e.entity_type === 'user' ? null : subjectOf(e), website: e.website || null,
            reason: e.reason || null, reports: Number(e.report_count) || 1, by: person(e.added_by), at: e.created_at,
        })),
    });
}));

router.post('/:id', route(async (req, res, guild) => {
    const decision = req.body?.decision;
    if (!Object.hasOwn(DECIDED, decision)) return res.status(400).json({ error: 'Choose what to do with the report.' });
    const r = await decideReport({ guild, actor: await actorIn(guild, req.user.id), id: req.params.id, decision, reason: req.body?.reason });
    if (!r.ok) return res.status(400).json({ error: r.text });
    const [summary, message] = DECIDED[decision](r.name);
    res.locals.changeSummary = `${summary} (scam report ${r.report.id})`;
    return res.json({ message });
}));

router.delete('/watchlist/:id', route(async (req, res, guild) => {
    const r = await takeOffWatchlist({ guild, actor: await actorIn(guild, req.user.id), id: req.params.id });
    if (!r.ok) return res.status(400).json({ error: r.text });
    res.locals.changeSummary = `Took ${r.name} off the watchlist`;
    return res.json({ message: `${r.name} is off the watchlist.` });
}));

export default router;
