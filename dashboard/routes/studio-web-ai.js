/*
 * Studio Web Wave E (2026-11-23, wave-e-report.md): AI in chat. Pages (signed in; their scripts read the API below) and the API
 * (runs in the bot process: cf-edge sends /stream/bot/api there).
 *
 *   Pages
 *     GET /studio/web/ai-chat       AI replies (gap #4): the persona, where and who may ask, rate limits, channel facts, the
 *                                   output safety rules, Gemini (off by default), the mods' switch, recent replies, "Try a question"
 *     GET /studio/web/chat-guard    the spoiler, backseat and harassment guard (gap #22), recent actions, "Try a message"
 *   API (session; 401 JSON without one; CSRF on writes through the site's middleware and /js/csrf.js)
 *     GET  /stream/bot/api/ai-chat               settings, the switch, model status, today's counts, recent replies and guard actions,
 *                                                missing permissions ("Reconnect Twitch to enable …")
 *     PUT  /stream/bot/api/ai-chat               settings { reply, guard }
 *     POST /stream/bot/api/ai-chat/state         { what: pause | resume | off | on, minutes }
 *     POST /stream/bot/api/ai-chat/try           { question }   the real model chain and output gate; nothing is sent to chat
 *     POST /stream/bot/api/ai-chat/guard/try     { text, game } what the guard would do; nothing is removed
 *
 * No profile id is read from a request. Rate limits per user: reads 60 a minute, saves 30, tries 10. Literal paths before
 * /:param; no router.use. Tested in tests/wave-e-routes.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { reconnectPrompt } from '../../core/stream-bot/scope-plan.js';
import { RECONNECT_HREF } from '../../core/stream-bot/channel-grant.js';
import { AI_LIMITS, WHO_LABEL, GUARD_ACTION_LABEL } from '../../core/stream-bot/ai-chat/settings.js';
import { GUARD_SCOPES } from '../../core/stream-bot/ai-chat/index.js';

const LOG = '[StudioWebAI]';
const PAGES = Object.freeze({ 'ai-chat': 'studio-web-ai-chat', 'chat-guard': 'studio-web-chat-guard' });
const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);

function needPage(req, res, next) {
    if (signedIn(req)) return next();
    const m = String(req.path || '').match(/^\/studio\/web\/([a-z-]+)$/);
    return res.redirect('/auth/discord?returnTo=' + encodeURIComponent(m && PAGES[m[1]] ? `/studio/web/${m[1]}` : '/studio/web'));
}
function needApi(req, res, next) {
    if (signedIn(req)) return next();
    return res.status(401).json({ ok: false, error: 'signed_out', message: 'You are signed out. Sign in again and retry.' });
}

export function createAiRouter({ getSb = getStreamBot, limits = {} } = {}) {
    const router = express.Router();
    const lim = { read: 60, save: 30, test: 10, ...limits };
    const userKey = (req) => `u:${String(req.user?.id || 'anon')}`;
    const limiter = (max, message) => rateLimit({ windowMs: 60_000, max, standardHeaders: true, legacyHeaders: false, keyGenerator: userKey, message: { ok: false, error: 'rate_limited', message } });
    const readLimiter = limiter(lim.read, 'Too many requests. Wait a minute.');
    const saveLimiter = limiter(lim.save, 'Too many changes. Wait a minute.');
    const testLimiter = limiter(lim.test, 'That is a lot of tries. Wait a minute.');

    const route = (fn) => async (req, res) => {
        try {
            const sb = await getSb();
            if (!sb.ai) return res.status(503).json({ ok: false, error: 'not_loaded', message: 'AI in chat is not loaded on this server yet. Try again in a minute.' });
            const p = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
            const profile = (await sb.store.getProfile(p.id).catch(() => null)) || p;
            await fn(req, res, { sb, ai: sb.ai, profile });
        } catch (err) {
            logger.error(`${LOG} failed`, { path: req.path, method: req.method, error: err?.message });
            if (!res.headersSent) res.status(500).json({ ok: false, error: 'server_error', message: 'Something went wrong. Try again.' });
        }
        return undefined;
    };
    const bad = (res, v, status = 400) => res.status(status).json({ ok: false, error: 'invalid', message: v.errors?.[0] || v.message || 'Check the form.', errors: v.errors || [] });

    // ── pages ──
    for (const [p, view] of Object.entries(PAGES)) {
        router.get(`/studio/web/${p}`, needPage, (req, res) => {
            try {
                res.setHeader('Cache-Control', 'no-store');
                res.render(view, { user: req.user, limits: AI_LIMITS, who: WHO_LABEL, actions: GUARD_ACTION_LABEL });
            } catch (err) {
                logger.error(`${LOG} page failed`, { page: p, error: err?.message });
                if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user, error: 'This Studio Web page could not be loaded. Try again in a minute.' });
            }
        });
    }

    // ── API ──
    router.get('/stream/bot/api/ai-chat', needApi, readLimiter, route(async (req, res, { sb, ai, profile }) => {
        const chans = await sb.store.listChannels(profile.id).catch(() => []);
        const twitch = chans.find((c) => c.platform === 'twitch') || null;
        const grant = twitch ? await sb.store.getTwitchGrant(profile.id).catch(() => null) : null;
        const prompt = (feature, scope) => {
            if (!twitch) return null;
            const m = grant?.status === 'active' ? reconnectPrompt('twitch', feature, scope, grant.scopes) : `Reconnect Twitch to enable ${feature}.`;
            return m ? { ok: false, message: m, reconnectHref: RECONNECT_HREF } : { ok: true };
        };
        res.json({
            ok: true,
            settings: ai.settings(profile),
            state: ai.state(profile),
            status: await ai.status(),
            counters: ai.counters(profile.id),
            recent: ai.recent(profile.id),
            guardRecent: ai.guardRecent(profile.id),
            channels: chans.filter((c) => ['twitch', 'kick', 'youtube'].includes(c.platform)).map((c) => ({ platform: c.platform, login: c.login || null })),
            permissions: { guardDelete: prompt('removals by the AI chat guard', GUARD_SCOPES.delete), guardTimeout: prompt('timeouts by the AI chat guard', GUARD_SCOPES.timeout) },
        });
    }));

    router.put('/stream/bot/api/ai-chat', needApi, saveLimiter, route(async (req, res, { ai, profile }) => {
        const v = await ai.saveSettings(profile, req.body || {});
        if (!v.ok) return bad(res, v);
        res.json({ ok: true, settings: v.value });
    }));

    router.post('/stream/bot/api/ai-chat/state', needApi, saveLimiter, route(async (req, res, { ai, profile }) => {
        const what = ['pause', 'resume', 'off', 'on'].includes(req.body?.what) ? req.body.what : null;
        if (!what) return res.status(400).json({ ok: false, error: 'invalid', message: 'Unknown action.' });
        const r = await ai.setState(profile, what, { minutes: Number(req.body?.minutes) || 15, by: 'you (Studio Web)' });
        res.json({ ok: true, message: r.detail, state: r.state });
    }));

    router.post('/stream/bot/api/ai-chat/try', needApi, testLimiter, route(async (req, res, { ai, profile }) => {
        const question = String(req.body?.question || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300);
        if (question.length < 2) return res.status(400).json({ ok: false, error: 'invalid', message: 'Type a question.' });
        const r = await ai.tryAnswer(profile, question);
        res.json({
            ok: true, answered: !!r.text, said: r.text || null, answer: r.answer || null, blocked: !!r.blocked, reason: r.reason || r.why || null,
            provider: r.provider || null, model: r.model || null, tried: (r.tried || []).map((t) => ({ provider: t.provider, model: t.model, ok: t.ok, error: t.error || null })),
        });
    }));

    router.post('/stream/bot/api/ai-chat/guard/try', needApi, testLimiter, route(async (req, res, { ai, profile }) => {
        const text = String(req.body?.text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 500);
        if (text.length < 2) return res.status(400).json({ ok: false, error: 'invalid', message: 'Type a chat message.' });
        const game = String(req.body?.game || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80);
        const r = await ai.tryGuard(profile, { text, game });
        res.json({ ok: true, ...r });
    }));

    return router;
}

export default createAiRouter();
