/**
 * Server tune-up API — `/api/guilds/:guildId/tune-up/*` (2026-12-28).
 *
 * The parent router applied apiCheckGuildAdmin + botContext, so `req.botClient` is the bot serving this server.
 *
 *   GET  /scan                     findings with their evidence (core/tune-up), notes, settings; read-only
 *   POST /apply   { items: [{ id, fp }] }      backup, then the ticked findings; a run you can undo
 *   GET  /runs                     the last 50 runs (tune-ups and builds)
 *   POST /runs/:runId/undo         reverse exactly what that run changed
 *   GET  /build/questions          the questions
 *   POST /build/layouts { answers }            up to 3 layouts, marked with what the server already has
 *   POST /build/apply { answers, layout, exclude }   backup, then make what is missing
 *   POST /settings { weekly, channelId }       the weekly re-scan (off by default; it never changes anything)
 *
 * Findings marked ownerOnly (powers taken from @everyone, Administrator replaced) need the server owner.
 */
import express from 'express';
import pool from '../../../../utils/db.js';
import logger from '../../../../utils/logger.js';
import { isSuperAdmin } from '../../../../utils/constants.js';
import { scan } from '../../../../core/tune-up/tune-up-model.js';
import { applyFindings, applyBuild, undoRun, listRuns } from '../../../../core/tune-up/tune-up-apply.js';
import { QUESTIONS, layouts, markExisting, buildPlan } from '../../../../core/tune-up/build-layouts.js';
import { getSettings, saveSettings } from '../../../../core/tune-up/tune-up-watch.js';
import { findingKeys } from '../../../../core/tune-up/tune-up-logic.js';
import { visibleChannels } from '../../../../core/hidden-channels.js';
import { pickerChannels } from '../../../services/channel-picker.js';
import { jobBoard } from '../../../../core/job-progress.js';

const router = express.Router({ mergeParams: true });
const runs = jobBoard('tune-up');   // an apply / build / undo in progress, in either dashboard process
const lastScan = new Map();      // guildId -> { at, findings } (for "start the weekly re-scan from what I just saw")

function resolveGuild(req, res) {
    const guild = req.botClient?.guilds?.cache?.get(req.params.guildId);
    if (!guild) { res.status(503).json({ error: 'The bot is not connected to this server right now.' }); return null; }
    return guild;
}
const isOwner = (req, guild) => req.user?.id === guild.ownerId || isSuperAdmin(req.user?.id);

async function exclusive(guildId, res, fn) {
    const run = await runs.start(guildId);
    if (!run) return res.status(409).json({ error: 'A tune-up is already running on this server. Wait for it to finish.' });
    try { return await fn(); } finally { await runs.finish(guildId, run); }
}

const publicFinding = (f) => ({ id: f.id, fp: f.fp, kind: f.kind, severity: f.severity, recommended: f.recommended, ownerOnly: f.ownerOnly, blocked: f.blocked || null,
    title: f.title, target: f.target, before: f.before, after: f.after, reason: f.reason, evidence: f.evidence });

router.get('/scan', async (req, res) => {
    const guild = resolveGuild(req, res);
    if (!guild) return;
    try {
        const result = await scan(guild, { db: pool });
        lastScan.set(guild.id, { at: Date.now(), findings: result.findings });
        if (lastScan.size > 500) lastScan.clear();
        const settings = await getSettings(guild.id).catch(() => null);
        const channels = (await pickerChannels(guild, c => c.isTextBased?.() && !c.isThread?.() && !c.isVoiceBased?.())).map(c => ({ id: c.id, name: c.name }));
        const heldRoles = new Set(guild.members.cache.get(req.user?.id)?.roles?.cache?.keys?.() || []);
        res.set('Cache-Control', 'no-store').json({
            findings: result.findings.map(f => ({ ...publicFinding(f), youHold: f.target?.type === 'role' && heldRoles.has(f.target.id) })),
            notes: result.notes, summary: result.summary, isOwner: isOwner(req, guild),
            settings: settings ? { weekly: settings.weekly, channelId: settings.channelId, lastScanAt: settings.lastScanAt } : null,
            channels,
        });
    } catch (err) {
        logger.error('[TuneUp] scan failed', { guildId: guild.id, error: err.message });
        res.status(500).json({ error: 'The scan failed. Try again in a minute.' });
    }
});

/** "6 changes", for the list of recent changes. */
const counted = (items) => { const n = (items || []).filter((i) => i.status === 'applied').length; return `${n} ${n === 1 ? 'change' : 'changes'}`; };

router.post('/apply', async (req, res) => {
    const guild = resolveGuild(req, res);
    if (!guild) return;
    const items = (Array.isArray(req.body?.items) ? req.body.items : []).filter(i => typeof i?.id === 'string' && i.id.length < 200)
        .map(i => ({ id: i.id, fp: typeof i.fp === 'string' ? i.fp.slice(0, 40) : null }));
    if (!items.length) return res.status(400).json({ error: 'Tick at least one change' });
    await exclusive(guild.id, res, async () => {
        try {
            const result = await applyFindings(guild, { db: pool, selected: items, by: req.user?.id ?? null, byOwner: isOwner(req, guild) });
            lastScan.delete(guild.id);
            res.locals.changeSummary = `Applied ${counted(result.items)} from Server tune-up`;
            res.json(result);
        } catch (err) {
            logger.warn('[TuneUp] apply failed', { guildId: guild.id, error: err.message });
            res.status(500).json({ error: err.message });
        }
    });
});

router.get('/runs', async (req, res) => {
    const guild = resolveGuild(req, res);
    if (!guild) return;
    try { res.set('Cache-Control', 'no-store').json({ runs: await listRuns(pool, guild.id) }); }
    catch (err) { res.status(500).json({ error: 'Could not load the history' }); }
});

router.post('/runs/:runId/undo', async (req, res) => {
    const guild = resolveGuild(req, res);
    if (!guild) return;
    if (!/^\d+$/.test(req.params.runId)) return res.status(400).json({ error: 'Bad run id' });
    await exclusive(guild.id, res, async () => {
        res.locals.changeSummary = `Undid run #${req.params.runId} of Server tune-up`;
        try { res.json(await undoRun(guild, { db: pool, runId: Number(req.params.runId), by: req.user?.id ?? null })); }
        catch (err) { res.status(err.status || 500).json({ error: err.message }); }
    });
});

router.get('/build/questions', (req, res) => res.json({ questions: QUESTIONS }));

function liveModel(guild) {
    return {
        channels: [...visibleChannels(guild).values()].map(c => ({ id: c.id, name: c.name, type: c.type, parentId: c.parentId || null, threadParentId: c.isThread?.() ? c.parentId : null })),
        roles: [...guild.roles.cache.values()].map(r => ({ id: r.id, name: r.name })),
    };
}

router.post('/build/layouts', (req, res) => {
    const guild = resolveGuild(req, res);
    if (!guild) return;
    const { answers, layouts: list } = layouts(req.body?.answers || {});
    const model = liveModel(guild);
    res.json({ answers, layouts: list.map(l => markExisting(l, model)), community: (guild.features || []).includes('COMMUNITY') });
});

router.post('/build/apply', async (req, res) => {
    const guild = resolveGuild(req, res);
    if (!guild) return;
    const { layouts: list } = layouts(req.body?.answers || {});
    const layout = list.find(l => l.key === req.body?.layout);
    if (!layout) return res.status(400).json({ error: 'Pick a layout' });
    const exclude = (Array.isArray(req.body?.exclude) ? req.body.exclude : []).filter(k => typeof k === 'string').slice(0, 500);
    const plan = buildPlan(layout, liveModel(guild), exclude);
    if (!plan.create.length) return res.status(400).json({ error: 'The server already has everything in this layout' });
    await exclusive(guild.id, res, async () => {
        try {
            const result = await applyBuild(guild, { db: pool, plan, by: req.user?.id ?? null });
            res.locals.changeSummary = `Built the ${String(layout.name || layout.key).toLowerCase()} layout: ${counted(result.items)}`;
            res.json(result);
        }
        catch (err) { logger.warn('[TuneUp] build failed', { guildId: guild.id, error: err.message }); res.status(500).json({ error: err.message }); }
    });
});

router.post('/settings', async (req, res) => {
    const guild = resolveGuild(req, res);
    if (!guild) return;
    try {
        const current = await getSettings(guild.id);
        const weekly = req.body?.weekly === true;
        const channelId = req.body?.channelId && guild.channels.cache.has(String(req.body.channelId)) ? String(req.body.channelId) : null;
        const next = { ...current, weekly, channelId };
        // Switching it on: what the admin is looking at now is not "new" next week.
        const seen = lastScan.get(guild.id);
        if (weekly && !current.weekly && seen && Date.now() - seen.at < 30 * 60_000) { next.lastKeys = findingKeys(seen.findings); next.lastScanAt = new Date().toISOString(); }
        const saved = await saveSettings(guild.id, next, req.user?.id ?? null);
        res.json({ weekly: saved.weekly, channelId: saved.channelId, lastScanAt: saved.lastScanAt });
    } catch (err) {
        res.status(500).json({ error: 'Could not save the setting' });
    }
});

export default router;
