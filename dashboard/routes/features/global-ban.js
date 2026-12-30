import express from 'express';
import pool from '../../../utils/db.js';
import { ensureAuth, ensureGuildPerms } from '../api.js';
import logger from '../../../utils/logger.js';
import configCache from '../../../utils/configCache.js';
import { normaliseMode, normaliseThreshold, DEFAULT_THRESHOLD } from '../../../core/global-ban-confidence.js';
import { logFeatureEvent, userLabel } from '../../../core/feature-log.js';
import { liveConfigAccess } from '../../../core/protection-exempt.js';
import { actorIn, refuseAction } from '../../../core/staff-rights.js';
import { ENTRY_COLUMNS, entryForServer, evidenceTexts, withoutServer } from '../../../core/global-ban-privacy.js';
import { appealsFor, reportPerson } from '../../../core/global-ban-reports.js';
import { resolvePeople } from '../../../core/user-resolve.js';
import { MAX_RESOLVE } from '../../../core/user-display.js';

/*
 * Global Ban page API. Since migration 329: the server's mode (protect | alert | feed) and confidence
 * threshold, a privacy-safe network check for one user (/check/:userId — the same as `/globalban check`)
 * and network stats (/network — the same as `/globalban stats`). Config saves are partial: a field the
 * request leaves out keeps its value (the page used to wipe the exempt roles on every save).
 *
 * Reports and appeals are the ones of `/globalban report`, `vote` and `appeals` (core/global-ban-reports.js). Never the reporter's id or
 * name, or the server that reported: the page promises that both stay private, so whatever shows an entry, a report or an appeal goes
 * through core/global-ban-privacy.js.
 */
const router = express.Router();
const SNOWFLAKE = /^\d{15,25}$/;
const ACTIONS = ['ban', 'kick', 'alert', 'none'];
const managerFor = (req) => req.guildObject?.client?.globalBanManager || null;

/**
 * GET /:guildId/global-ban/config
 * Get guild's global ban configuration
 */
router.get('/:guildId/global-ban/config', ensureAuth, ensureGuildPerms, async (req, res) => {
    try {
        const [rows] = await pool.execute(
            'SELECT * FROM global_ban_config WHERE guild_id = ?',
            [req.guildId]
        );

        res.json({
            success: true,
            config: rows[0] || {
                enabled: false,
                action_critical: 'ban',
                action_high: 'ban',
                action_medium: 'kick',
                action_low: 'alert',
                alert_channel_id: null,
                check_on_join: true,
                check_on_message: false,
                auto_aggregate_opt_in: true,
                exempt_roles: '[]',
                mode: 'protect',
                confidence_threshold: DEFAULT_THRESHOLD
            }
        });
    } catch (error) {
        logger.error('[API GlobalBan Config GET] Error:', error);
        res.status(500).json({ error: 'Failed to fetch global ban config' });
    }
});

/**
 * PUT /:guildId/global-ban/config
 * Update guild's global ban configuration
 */
router.put('/:guildId/global-ban/config', ensureAuth, ensureGuildPerms, async (req, res) => {
    try {
        // Judged live (owner, Administrator, Manage Server or a bot-manager role), not from the login.
        if (!req.isSuperAdmin && req.guildObject) {
            const a = await liveConfigAccess(req.guildObject, req.user.id);
            if (!a.ok) return res.status(403).json({ error: 'You need Manage Server, Administrator or a bot-manager role in this server.' });
        }
        const b = req.body || {};
        const sets = [];
        const vals = [];
        const put = (col, val) => { sets.push(`${col} = ?`); vals.push(val); };
        const flag = (v) => (v ? 1 : 0);

        if (b.enabled !== undefined) put('enabled', flag(b.enabled));
        for (const col of ['action_critical', 'action_high', 'action_medium', 'action_low']) {
            if (b[col] !== undefined) {
                if (!ACTIONS.includes(b[col])) return res.status(400).json({ error: `Unknown action for ${col}.` });
                put(col, b[col]);
            }
        }
        if (b.alert_channel_id !== undefined) {
            const ch = b.alert_channel_id ? String(b.alert_channel_id) : null;
            if (ch && !SNOWFLAKE.test(ch)) return res.status(400).json({ error: 'Bad alert channel.' });
            put('alert_channel_id', ch);
        }
        if (b.check_on_join !== undefined) put('check_on_join', flag(b.check_on_join));
        if (b.check_on_message !== undefined) put('check_on_message', flag(b.check_on_message));
        if (b.auto_aggregate_opt_in !== undefined) put('auto_aggregate_opt_in', flag(b.auto_aggregate_opt_in));
        if (b.exempt_roles !== undefined) {
            const roles = Array.isArray(b.exempt_roles) ? b.exempt_roles.map(String).filter(r => SNOWFLAKE.test(r)) : [];
            put('exempt_roles', JSON.stringify(roles));
        }
        if (b.mode !== undefined) put('mode', normaliseMode(b.mode));
        if (b.confidence_threshold !== undefined) put('confidence_threshold', normaliseThreshold(b.confidence_threshold));
        if (!sets.length) return res.status(400).json({ error: 'Nothing to save.' });

        const [[before]] = await pool.execute('SELECT mode, confidence_threshold FROM global_ban_config WHERE guild_id = ?', [req.guildId]);
        await pool.execute('INSERT IGNORE INTO global_ban_config (guild_id) VALUES (?)', [req.guildId]);
        await pool.execute(`UPDATE global_ban_config SET ${sets.join(', ')} WHERE guild_id = ?`, [...vals, req.guildId]);
        configCache.invalidate('global_ban_config', req.guildId);
        configCache.invalidate('global_ban_config_any', req.guildId);

        const [[after]] = await pool.execute('SELECT mode, confidence_threshold FROM global_ban_config WHERE guild_id = ?', [req.guildId]);
        if (req.guildObject && after && (!before || before.mode !== after.mode || before.confidence_threshold !== after.confidence_threshold)) {
            void logFeatureEvent(() => (req.guildObject), 'moderation.globalBanSettings', () => ({
                title: '🌐 Global Ban Mode Changed',
                fields: [['Mode', after.mode], ['Threshold', after.mode === 'protect' ? String(after.confidence_threshold) : null],
                    ['By', `${userLabel(req.user.id)} (dashboard)`]],
            }));
        }
        logger.info(`[API GlobalBan Config PUT] ${req.user.username} saved ${sets.length} setting(s) in ${req.guildId}`);
        res.json({ success: true, message: 'Global ban config updated' });
    } catch (error) {
        logger.error('[API GlobalBan Config PUT] Error:', error);
        res.status(500).json({ error: 'Failed to update global ban config' });
    }
});

/**
 * GET /:guildId/global-ban/entries
 * Get paginated global ban entries (read-only for guild admins)
 */
router.get('/:guildId/global-ban/entries', ensureAuth, ensureGuildPerms, async (req, res) => {
    try {
        const { page = 1, limit = 25, severity, category, search } = req.query;
        const offset = (parseInt(page) - 1) * parseInt(limit);

        let query = 'SELECT * FROM global_ban_entries WHERE active = 1';
        const params = [];

        if (severity) {
            query += ' AND severity = ?';
            params.push(severity);
        }
        if (category) {
            query += ' AND category = ?';
            params.push(category);
        }
        if (search) {
            query += ' AND user_id = ?';
            params.push(search);
        }

        // Get total count
        const countQuery = query.replace('SELECT *', 'SELECT COUNT(*) as total');
        const [countResult] = await pool.execute(countQuery, params);

        query = query.replace('SELECT *', `SELECT ${ENTRY_COLUMNS}`) + ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
        params.push(parseInt(limit), offset);

        const [entries] = await pool.execute(query, params);

        res.json({
            success: true,
            entries: entries.map(entryForServer),
            pagination: {
                page: parseInt(page),
                limit: parseInt(limit),
                total: countResult[0].total,
                pages: Math.ceil(countResult[0].total / parseInt(limit))
            }
        });
    } catch (error) {
        logger.error('[API GlobalBan Entries GET] Error:', error);
        res.status(500).json({ error: 'Failed to fetch global ban entries' });
    }
});

/**
 * GET /:guildId/global-ban/action-log
 * Get action log for this guild
 */
router.get('/:guildId/global-ban/action-log', ensureAuth, ensureGuildPerms, async (req, res) => {
    try {
        const { page = 1, limit = 25 } = req.query;
        const offset = (parseInt(page) - 1) * parseInt(limit);

        const [logs] = await pool.execute(
            `SELECT id, user_id, action, details, created_at FROM global_ban_action_log
             WHERE guild_id = ?
             ORDER BY created_at DESC LIMIT ? OFFSET ?`,
            [req.guildId, parseInt(limit), offset]
        );

        const [[countResult]] = await pool.execute(
            'SELECT COUNT(*) as total FROM global_ban_action_log WHERE guild_id = ?',
            [req.guildId]
        );

        res.json({
            success: true,
            logs,
            pagination: {
                page: parseInt(page),
                limit: parseInt(limit),
                total: countResult.total,
                pages: Math.ceil(countResult.total / parseInt(limit))
            }
        });
    } catch (error) {
        logger.error('[API GlobalBan ActionLog GET] Error:', error);
        res.status(500).json({ error: 'Failed to fetch action log' });
    }
});

/**
 * GET /:guildId/global-ban/stats
 * Get global ban statistics
 */
router.get('/:guildId/global-ban/stats', ensureAuth, ensureGuildPerms, async (req, res) => {
    try {
        const [[totalActive]] = await pool.execute('SELECT COUNT(*) as count FROM global_ban_entries WHERE active = 1');
        const [[pendingReports]] = await pool.execute('SELECT COUNT(*) as count FROM global_ban_reports WHERE status = "pending"');
        const [[pendingAppeals]] = await pool.execute('SELECT COUNT(*) as count FROM global_ban_appeals WHERE status IN ("pending","under_review")');
        const [[enabledGuilds]] = await pool.execute('SELECT COUNT(*) as count FROM global_ban_config WHERE enabled = 1');
        const [[guildActions]] = await pool.execute(
            'SELECT COUNT(*) as count FROM global_ban_action_log WHERE guild_id = ?',
            [req.guildId]
        );

        const [bySeverity] = await pool.execute(
            'SELECT severity, COUNT(*) as count FROM global_ban_entries WHERE active = 1 GROUP BY severity'
        );
        const [byCategory] = await pool.execute(
            'SELECT category, COUNT(*) as count FROM global_ban_entries WHERE active = 1 GROUP BY category ORDER BY count DESC LIMIT 5'
        );

        res.json({
            success: true,
            stats: {
                activeEntries: totalActive.count,
                pendingReports: pendingReports.count,
                pendingAppeals: pendingAppeals.count,
                enabledGuilds: enabledGuilds.count,
                guildActions: guildActions.count,
                bySeverity,
                byCategory
            }
        });
    } catch (error) {
        logger.error('[API GlobalBan Stats GET] Error:', error);
        res.status(500).json({ error: 'Failed to fetch stats' });
    }
});

/**
 * GET /:guildId/global-ban/lookup/:userId
 * Look up a specific user's global ban record
 */
router.get('/:guildId/global-ban/lookup/:userId', ensureAuth, ensureGuildPerms, async (req, res) => {
    try {
        const { userId } = req.params;

        const [entries] = await pool.execute(
            `SELECT ${req.isSuperAdmin ? '*' : ENTRY_COLUMNS} FROM global_ban_entries WHERE user_id = ? ORDER BY created_at DESC`,
            [userId]
        );
        const [reports] = await pool.execute(
            'SELECT * FROM global_ban_reports WHERE target_user_id = ? ORDER BY created_at DESC LIMIT 10',
            [userId]
        );
        const [aggregateData] = await pool.execute(
            `SELECT action_type, COUNT(DISTINCT guild_id) as guild_count, COUNT(*) as total
             FROM global_ban_auto_aggregate WHERE user_id = ?
             GROUP BY action_type`,
            [userId]
        );

        // Who reported is private to the network: only super-admins see reporters and their servers.
        const safeReports = req.isSuperAdmin ? reports : reports.map(r => ({
            id: r.id, category: r.category, severity: r.severity, status: r.status, created_at: r.created_at,
        }));
        res.json({
            success: true,
            record: { entries: req.isSuperAdmin ? entries : entries.map(entryForServer), reports: safeReports, aggregateData }
        });
    } catch (error) {
        logger.error('[API GlobalBan Lookup GET] Error:', error);
        res.status(500).json({ error: 'Failed to look up user' });
    }
});

/**
 * GET /:guildId/global-ban/check/:userId
 * Privacy-safe network check: confidence, independent servers, kinds of source and reasons, and what
 * this server's mode would do — never which servers reported or who moderated (as `/globalban check`).
 */
router.get('/:guildId/global-ban/check/:userId', ensureAuth, ensureGuildPerms, async (req, res) => {
    const userId = String(req.params.userId || '').replace(/[<@!>]/g, '');
    if (!SNOWFLAKE.test(userId)) return res.status(400).json({ error: 'Give a user ID.' });
    const manager = managerFor(req);
    if (!manager) return res.status(503).json({ error: 'The global ban system is not running on this bot.' });
    try {
        const check = await manager.getNetworkCheck(userId, req.guildId);
        const user = await req.guildObject.client.users.fetch(userId).catch(() => null);
        res.json({
            success: true,
            user: user ? { id: user.id, username: user.username, avatar: user.displayAvatarURL({ size: 64 }) } : { id: userId },
            check,
        });
    } catch (error) {
        logger.error('[API GlobalBan Check GET] Error:', error);
        res.status(500).json({ error: 'Failed to check this user' });
    }
});

/**
 * GET /:guildId/global-ban/network
 * Network size, recent additions, modes in use, and this server's own contribution and actions.
 */
router.get('/:guildId/global-ban/network', ensureAuth, ensureGuildPerms, async (req, res) => {
    const manager = managerFor(req);
    if (!manager) return res.status(503).json({ error: 'The global ban system is not running on this bot.' });
    try {
        const stats = await manager.getNetworkStats(req.guildId);
        res.json({ success: true, stats });
    } catch (error) {
        logger.error('[API GlobalBan Network GET] Error:', error);
        res.status(500).json({ error: 'Failed to fetch network stats' });
    }
});

/** Why this person may not see open reports and vote on them here, or null: the right `/globalban vote` asks for, read live. */
async function refuseVote(req) {
    if (!req.guildObject) return 'The bot is not in this server right now.';
    return refuseAction(await actorIn(req.guildObject, req.user.id), 'mute');
}

/**
 * GET /:guildId/global-ban/reports
 * Reports nobody has decided yet, for people who may vote; anybody else gets the number only. Anyone signed in can file a report, so
 * reason and evidence are a stranger's words. Who reported and from which server is never sent, and nobody sees a report about themselves.
 */
router.get('/:guildId/global-ban/reports', ensureAuth, ensureGuildPerms, async (req, res) => {
    try {
        const why = await refuseVote(req);
        if (why) {
            const [[count]] = await pool.execute("SELECT COUNT(*) AS open FROM global_ban_reports WHERE status = 'pending'");
            return res.json({ success: true, canVote: false, why, open: Number(count?.open || 0), reports: [] });
        }
        const me = String(req.user.id);
        const [rows] = await pool.execute(
            `SELECT r.id, r.target_user_id, r.category, r.severity, r.evidence, r.reason, r.votes_approve, r.votes_deny, r.votes_required, r.created_at,
                    r.reporter_id = ? AS own, v.vote AS my_vote
             FROM global_ban_reports r LEFT JOIN global_ban_votes v ON v.report_id = r.id AND v.voter_id = ?
             WHERE r.status = 'pending' AND r.target_user_id <> ? ORDER BY r.id LIMIT 100`, [me, me, me]);
        res.json({
            success: true, canVote: true, open: rows.length,
            reports: rows.map((r) => ({
                id: r.id, user_id: r.target_user_id, category: r.category, severity: r.severity, created_at: r.created_at,
                reason: withoutServer(r.reason), evidence: evidenceTexts(r.evidence),
                approve: Number(r.votes_approve || 0), deny: Number(r.votes_deny || 0), needed: Number(r.votes_required || 3),
                own: !!Number(r.own), my_vote: r.my_vote || null,
            })),
        });
    } catch (error) {
        logger.error('[API GlobalBan Reports GET] Error:', error);
        res.status(500).json({ error: 'Failed to load the open reports' });
    }
});

/**
 * POST /:guildId/global-ban/reports { user, category, severity, reason, evidence }
 * Put somebody before the moderators of every server that uses the list. Who may do that: core/global-ban-reports.js reportPerson.
 */
router.post('/:guildId/global-ban/reports', ensureAuth, ensureGuildPerms, async (req, res) => {
    try {
        const guild = req.guildObject;
        const manager = managerFor(req);
        if (!guild || !manager) return res.status(503).json({ error: 'The global ban system is not running on this bot.' });
        const b = req.body || {};
        const r = await reportPerson({ guild, manager, actor: await actorIn(guild, req.user.id), userId: b.user, category: b.category, severity: b.severity, reason: b.reason, evidence: b.evidence });
        if (!r.ok) return res.status(400).json({ error: r.text });
        const name = r.user.globalName || r.user.username;
        res.locals.changeSummary = `Reported ${name} to the shared ban list (report ${r.id})`;   // this server's own history, nobody else's
        res.json({ success: true, message: `${name} is reported (report ${r.id}). Three approvals from at least two servers put them on the list.` });
    } catch (error) {
        logger.error('[API GlobalBan Report POST] Error:', error);
        res.status(500).json({ error: 'The report could not be saved. Try again in a moment.' });
    }
});

/**
 * GET /:guildId/global-ban/appeals
 * Open appeals of people who have to do with this server, for people who may accept them; anybody else gets no texts.
 */
router.get('/:guildId/global-ban/appeals', ensureAuth, ensureGuildPerms, async (req, res) => {
    try {
        const why = await refuseVote(req);
        if (why) return res.json({ success: true, canAccept: false, why, appeals: [] });
        const guild = req.guildObject;
        const appeals = await appealsFor(guild);
        const { users } = appeals.length ? await resolvePeople(guild, guild.client, [...new Set(appeals.map((a) => a.userId))].slice(0, MAX_RESOLVE)) : { users: {} };
        res.json({ success: true, canAccept: true, why: null, appeals: appeals.map(({ userId, ...a }) => ({ ...a, user: users[userId] ?? { id: userId } })) });
    } catch (error) {
        logger.error('[API GlobalBan Appeals GET] Error:', error);
        res.status(500).json({ error: 'Failed to load the appeals' });
    }
});

/**
 * POST /:guildId/global-ban/appeals/:appealId/accept { note }
 * For this server only, whoever asks. The process that runs the server's bot asks Discord for the rights (acceptAppealHere).
 */
router.post('/:guildId/global-ban/appeals/:appealId/accept', ensureAuth, ensureGuildPerms, async (req, res) => {
    const appealId = Number(req.params.appealId);
    if (!Number.isSafeInteger(appealId) || appealId < 1) return res.status(400).json({ error: 'Choose an appeal.' });
    try {
        const manager = managerFor(req);
        if (!manager) return res.status(503).json({ error: 'The global ban system is not running on this bot.' });
        const r = await manager.acceptAppealHere(String(req.user.id), appealId, String(req.guildId), String(req.body?.note ?? '').trim() || null);
        if (!r?.success) return res.status(400).json({ error: r?.message || 'The appeal could not be accepted. Try again in a moment.' });
        res.locals.changeSummary = `Accepted global ban appeal ${appealId} for this server`;
        res.json({ success: true, message: `Accepted for this server.${r.unbanned ? ' Their ban here is lifted.' : r.stillBanned ? ' Their ban here could not be lifted: give the bot the Ban Members permission, or unban them in Discord.' : ''}` });
    } catch (error) {
        logger.error('[API GlobalBan Appeal POST] Error:', error);
        res.status(500).json({ error: 'The appeal could not be accepted. Try again in a moment.' });
    }
});

/**
 * POST /:guildId/global-ban/reports/:reportId/vote { vote: 'approve' | 'deny' }
 * One vote per person, for this server (core/global-ban-manager.js voteOnReport, as `/globalban vote`).
 */
router.post('/:guildId/global-ban/reports/:reportId/vote', ensureAuth, ensureGuildPerms, async (req, res) => {
    const reportId = Number(req.params.reportId);
    const vote = req.body?.vote;
    if (!Number.isSafeInteger(reportId) || reportId < 1 || !['approve', 'deny'].includes(vote)) return res.status(400).json({ error: 'Choose a report and a vote.' });
    try {
        const why = await refuseVote(req);
        if (why) return res.status(403).json({ error: why });
        const manager = managerFor(req);
        if (!manager) return res.status(503).json({ error: 'The global ban system is not running on this bot.' });
        const result = await manager.voteOnReport(reportId, String(req.user.id), String(req.guildId), vote);
        if (!result?.success) return res.status(400).json({ error: result?.message || 'Your vote could not be saved.' });
        logger.info(`[API GlobalBan Vote] Report #${reportId}: ${vote} from ${req.guildId}`);
        res.json({ success: true, message: result.message, listed: !!result.promoted });
    } catch (error) {
        logger.error('[API GlobalBan Vote POST] Error:', error);
        res.status(500).json({ error: 'Your vote could not be saved. Try again in a moment.' });
    }
});

export default router;
