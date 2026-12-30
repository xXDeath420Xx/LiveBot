/*
 * Stream bot: what can be done with an automation besides saving it, for the list (/stream/bot/automations) and the editor's Test button.
 *
 *   POST /stream/bot/api/automations/:id/test   { dryRun, overrides: { amount?, message?, reward?, roles? } }   once, with a made-up event,
 *                                               marked as a test (core/stream-bot/by-hand.js testEvent)
 *   POST /stream/bot/api/automations/:id/run    now and for real, without conditions, as from a dock or a phone deck; only while it is on
 *   POST /stream/bot/api/automations/:id/copy   the same again under another name, switched off → { id }
 *
 * The signed-in user's own profile only; no profile id is read from a request. There is no router.use.
 * Tested in tests/stream-bot-automation-tools.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { LIMITS } from '../../core/stream-bot/actions.js';
import { eventType } from '../../core/stream-bot/events.js';
import { cleanTyped, testEvent, handEvent } from '../../core/stream-bot/by-hand.js';
import { copyName } from '../../core/stream-bot/copy-name.js';
import { newHookKey } from '../../core/stream-bot/extras/hooks.js';

const LOG = '[StreamBotUI]';
const GONE = 'That automation does not exist.';
const idOf = (v) => (/^\d{1,15}$/.test(String(v ?? '')) ? Number(v) : null);

function needApi(req, res, next) {
    if (req.isAuthenticated?.() && req.user?.id) return next();
    return res.status(401).json({ ok: false, error: 'You are signed out. Sign in again and retry.' });
}

/** The run, or null when it is still going after `ms` (it goes on). */
async function within(ms, running) {
    let t;
    try { return await Promise.race([running, new Promise((r) => { t = setTimeout(() => r(null), ms); t.unref?.(); })]); } finally { clearTimeout(t); }
}

export function createAutomationToolsRouter({ getSb = getStreamBot, waitMs = 10_000, runsPerMinute = 30 } = {}) {
    const router = express.Router();
    const runLimiter = rateLimit({ windowMs: 60_000, max: runsPerMinute, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => `u:${String(req.user?.id || 'anon')}`,
        message: { ok: false, error: 'Too many runs. Wait a minute.' } });
    const route = (fn) => async (req, res) => {
        try {
            const id = idOf(req.params.id);
            const sb = await getSb();
            const profile = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
            const a = id ? await sb.store.getAutomation(profile.id, id) : null;
            if (!a) return res.status(404).json({ ok: false, error: GONE });
            return await fn(req, res, { sb, profile, a });
        } catch (err) {
            logger.error(`${LOG} api failed`, { path: req.path, method: req.method, error: err?.message });
            return res.headersSent ? undefined : res.status(500).json({ ok: false, error: 'Something went wrong. Try again.' });
        }
    };
    const start = (sb, profile, a, ev, o) => {
        const running = sb.engine.runAutomation(profile, a, ev, o);
        running.catch((err) => logger.warn(`${LOG} ${o.source} run failed`, { profileId: profile.id, id: a.id, error: err?.message }));
        return within(waitMs, running);
    };

    router.post('/stream/bot/api/automations/:id/test', needApi, route(async (req, res, { sb, profile, a }) => {
        if (!eventType(a.trigger_type)) return res.status(400).json({ ok: false, error: 'This automation has no valid trigger.' });
        const ev = testEvent(a, await sb.store.listChannels(profile.id), cleanTyped(req.body?.overrides));
        if (!ev) return res.status(400).json({ ok: false, error: 'There is no sample event for this trigger.' });
        const dryRun = !!req.body?.dryRun;
        const eventId = await sb.ingest.recordTest(profile, ev);
        const result = await start(sb, profile, a, ev, { source: 'test', eventId, test: true, dryRun, skipTrigger: true });
        if (!result) return res.json({ ok: true, status: 'running', eventId });
        const run = result.runId ? await sb.store.getRun(profile.id, result.runId) : null;
        return res.json({
            ok: true, runId: result.runId, status: result.status, dryRun, eventId,
            steps: run?.steps || result.steps || [], checks: run?.checks || [], skipReason: run?.skipReason || null, error: result.error ? 'The run stopped with an error.' : null,
        });
    }));

    router.post('/stream/bot/api/automations/:id/run', needApi, runLimiter, route(async (req, res, { sb, profile, a }) => {
        if (!a.enabled) return res.status(409).json({ ok: false, error: 'It is switched off. Switch it on first, or open it and use Test.' });
        const result = await start(sb, profile, a, handEvent(a, 'dashboard'), { source: 'dashboard', manual: true });
        return res.json({ ok: true, runId: result?.runId ?? null, status: result ? result.status : 'running' });
    }));

    router.post('/stream/bot/api/automations/:id/copy', needApi, route(async (req, res, { sb, profile, a }) => {
        const list = await sb.store.listAutomations(profile.id);
        if (list.length >= LIMITS.automations) return res.status(400).json({ ok: false, error: `You have ${LIMITS.automations} automations, the most a profile can have. Delete one first.` });
        // The address a webhook comes in on belongs to one automation: the copy gets its own.
        const hook = a.trigger_config?.hook, own = hook ? { hook: { key: newHookKey(), ...(hook.secret ? { secret: newHookKey() } : {}) } } : {};
        const id = await sb.store.createAutomation(profile.id, { name: copyName(a.name, list.map((x) => x.name)), enabled: false, trigger_type: a.trigger_type,
            trigger_config: { ...(a.trigger_config || {}), ...own }, conditions: a.conditions || [], actions: a.actions || [] });
        try { sb.hub.notify(profile.id, 'studio', { type: 'automations_changed' }); } catch { /* no Studio connected */ }
        logger.info(`${LOG} automation copied`, { profileId: profile.id, from: a.id, id });
        return res.json({ ok: true, id });
    }));

    return router;
}

export default createAutomationToolsRouter();
