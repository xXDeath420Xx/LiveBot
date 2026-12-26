/*
 * Owner console: CertiFried updates (core/cf-updates.js, migration 559).
 *
 *   GET  /super-admin/updates                  drafts (filled from shipped commits on every visit), published updates,
 *                                              where they are posted, and how many servers receive them
 *   POST /super-admin/updates/sync             look for newly shipped changes now
 *   POST /super-admin/updates/settings         { source_guild_id, source_channel_id }  the CertiFried server's channel
 *   POST /super-admin/updates/new              { kind }  an empty draft to write by hand
 *   POST /super-admin/updates/:id/save         { kind, title, body, action: save | publish | discard }
 *   POST /super-admin/updates/:id/resend       send again to servers that have not received it
 *
 * Plain forms (CSRF token in a hidden field), redirecting back with ?ok= or ?error=. Super admins only.
 * Publishing is the only way an update is posted anywhere.
 */
import express from 'express';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { checkAuth, checkSuperAdmin } from '../middleware/auth.js';
import {
    syncShippedCommits, rebuildDraftBody, getSettings, saveSettings, publishUpdate, sendToServers,
    TITLE_MAX, BODY_MAX, DEFAULT_TITLE, clip,
} from '../../core/cf-updates.js';

const router = express.Router();
const PAGE = '/super-admin/updates';
const LOG = '[CfUpdates]';
const siteUrl = () => process.env.DASHBOARD_URL || '';

export const UPDATE_MESSAGES = Object.freeze({
    ok: {
        synced: 'Checked for new changes.', nothing_new: 'No new changes since the last check.', saved: 'Draft saved.',
        published: 'Published. It is posted in the CertiFried server and on /changelog; the servers that chose a channel get it over the next minute.',
        discarded: 'Draft discarded.', created: 'New draft started.', settings: 'Saved where updates are posted.', resending: 'Sending to the servers that have not received it.',
    },
    error: {
        failed: 'That did not work. Try again in a minute.', not_draft: 'That draft was already published or discarded.',
        empty: 'Write something in the update first.', no_source: 'Set where updates are posted first (the section at the top).',
        source_failed: 'Posting in the CertiFried server failed, so nothing was published. Check the channel ID and that the bot can post there.',
        bad_ids: 'Enter a server ID and a channel ID (17 to 20 digits each).',
    },
});

export function updatesNotice(query = {}) {
    const has = (o, k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k);
    if (typeof query.error === 'string') return { tone: 'error', text: has(UPDATE_MESSAGES.error, query.error) ? UPDATE_MESSAGES.error[query.error] : UPDATE_MESSAGES.error.failed };
    if (has(UPDATE_MESSAGES.ok, query.ok)) return { tone: 'ok', text: UPDATE_MESSAGES.ok[query.ok] };
    return null;
}

const back = (res, q) => res.redirect(303, `${PAGE}?${new URLSearchParams(q)}`);
const idParam = (req) => { const n = Number(req.params.id); return Number.isInteger(n) && n > 0 ? n : null; };
const kindOf = (v) => (v === 'major' ? 'major' : 'roundup');

router.get(PAGE, checkAuth, checkSuperAdmin, async (req, res) => {
    let syncError = null;
    try { await syncShippedCommits(pool); } catch (err) { syncError = String(err?.message || err).slice(0, 200); logger.warn(`${LOG} sync failed`, { error: syncError }); }
    try {
        const settings = await getSettings(pool);
        const [drafts] = await pool.query("SELECT * FROM cf_updates WHERE status = 'draft' ORDER BY id DESC");
        const [commits] = drafts.length
            ? await pool.query('SELECT update_id, sha, subject, committed_at FROM cf_update_commits WHERE update_id IN (?) ORDER BY committed_at', [drafts.map(d => d.id)])
            : [[]];
        const [published] = await pool.query(
            `SELECT u.id, u.kind, u.title, u.published_at,
                    SUM(p.status = 'sent') AS sent, SUM(p.status = 'failed') AS failed
             FROM cf_updates u LEFT JOIN cf_update_posts p ON p.update_id = u.id
             WHERE u.status = 'published' GROUP BY u.id ORDER BY u.published_at DESC LIMIT 15`);
        const [[{ servers }]] = await pool.query('SELECT COUNT(*) AS servers FROM guilds WHERE cf_updates_channel_id IS NOT NULL');
        res.set('Cache-Control', 'no-store').render('super-admin-updates', {
            user: req.user, notice: updatesNotice(req.query), syncError, settings, servers: Number(servers) || 0,
            drafts: drafts.map(d => ({ ...d, commits: commits.filter(c => c.update_id === d.id) })),
            published: published.map(p => ({ ...p, sent: Number(p.sent) || 0, failed: Number(p.failed) || 0 })),
            titleMax: TITLE_MAX, bodyMax: BODY_MAX, siteUrl: siteUrl(),
        });
    } catch (err) {
        logger.error(`${LOG} page failed`, { error: err?.message });
        res.status(500).render('error', { user: req.user, error: 'The updates page could not load. Try again in a minute.' });
    }
});

router.post(`${PAGE}/sync`, checkAuth, checkSuperAdmin, async (req, res) => {
    try {
        const r = await syncShippedCommits(pool);
        back(res, { ok: r.added ? 'synced' : 'nothing_new' });
    } catch (err) {
        logger.warn(`${LOG} sync failed`, { error: err?.message });
        back(res, { error: 'failed' });
    }
});

router.post(`${PAGE}/settings`, checkAuth, checkSuperAdmin, async (req, res) => {
    try {
        const s = await saveSettings(pool, { sourceGuildId: String(req.body?.source_guild_id || '').trim(), sourceChannelId: String(req.body?.source_channel_id || '').trim() });
        if (!s.sourceGuildId || !s.sourceChannelId) return back(res, { error: 'bad_ids' });
        logger.info(`${LOG} source channel set`, { by: req.user.id });
        back(res, { ok: 'settings' });
    } catch (err) {
        logger.warn(`${LOG} settings failed`, { error: err?.message });
        back(res, { error: 'failed' });
    }
});

router.post(`${PAGE}/new`, checkAuth, checkSuperAdmin, async (req, res) => {
    try {
        // A hand-written draft: body_edited = 1, so shipped commits never rewrite it.
        await pool.query("INSERT INTO cf_updates (kind, title, body, body_edited) VALUES (?, ?, '', 1)", [kindOf(req.body?.kind), DEFAULT_TITLE]);
        back(res, { ok: 'created' });
    } catch (err) {
        logger.warn(`${LOG} new draft failed`, { error: err?.message });
        back(res, { error: 'failed' });
    }
});

router.post(`${PAGE}/:id/save`, checkAuth, checkSuperAdmin, async (req, res) => {
    const id = idParam(req);
    if (!id) return back(res, { error: 'not_draft' });
    const action = ['publish', 'discard'].includes(req.body?.action) ? req.body.action : 'save';
    try {
        const [[cur]] = await pool.query("SELECT body FROM cf_updates WHERE id = ? AND status = 'draft'", [id]);
        if (!cur) return back(res, { error: 'not_draft' });
        if (action === 'discard') {
            await pool.query("UPDATE cf_updates SET status = 'discarded' WHERE id = ? AND status = 'draft'", [id]);
            logger.info(`${LOG} draft ${id} discarded`, { by: req.user.id });
            return back(res, { ok: 'discarded' });
        }
        const title = clip(String(req.body?.title || '').trim() || DEFAULT_TITLE, TITLE_MAX);
        const body = clip(String(req.body?.body ?? '').replace(/\r\n/g, '\n').trim(), BODY_MAX);
        const edited = body !== String(cur.body || '').trim();
        await pool.query(
            `UPDATE cf_updates SET kind = ?, title = ?, body = ?, body_edited = GREATEST(body_edited, ?) WHERE id = ? AND status = 'draft'`,
            [kindOf(req.body?.kind), title, body, edited ? 1 : 0, id]);
        if (action === 'save') return back(res, { ok: 'saved' });

        const r = await publishUpdate(pool, id, req.user.id, { siteUrl: siteUrl() });
        if (!r.ok) {
            logger.warn(`${LOG} publish ${id} failed`, { error: r.error, detail: r.detail });
            return back(res, { error: r.error });
        }
        logger.info(`${LOG} update ${id} published`, { by: req.user.id });
        sendToServers(pool, id, { siteUrl: siteUrl(), logger })
            .catch(err => logger.warn(`${LOG} sending update ${id} to servers stopped`, { error: err?.message }));
        back(res, { ok: 'published' });
    } catch (err) {
        logger.warn(`${LOG} save ${id} failed`, { error: err?.message });
        back(res, { error: 'failed' });
    }
});

router.post(`${PAGE}/:id/rebuild`, checkAuth, checkSuperAdmin, async (req, res) => {
    const id = idParam(req);
    if (!id) return back(res, { error: 'not_draft' });
    try {
        // Go back to the text built from the draft's changes, dropping the owner's own edits.
        await pool.query("UPDATE cf_updates SET body_edited = 0 WHERE id = ? AND status = 'draft'", [id]);
        await rebuildDraftBody(pool, id);
        back(res, { ok: 'saved' });
    } catch (err) {
        logger.warn(`${LOG} rebuild ${id} failed`, { error: err?.message });
        back(res, { error: 'failed' });
    }
});

router.post(`${PAGE}/:id/resend`, checkAuth, checkSuperAdmin, (req, res) => {
    const id = idParam(req);
    if (!id) return back(res, { error: 'failed' });
    sendToServers(pool, id, { siteUrl: siteUrl(), logger })
        .catch(err => logger.warn(`${LOG} resending update ${id} stopped`, { error: err?.message }));
    back(res, { ok: 'resending' });
});

export default router;
