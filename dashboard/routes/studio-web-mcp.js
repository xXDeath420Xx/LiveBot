/*
 * Studio Web, "AI tools on my PC" (Wave H, gap #61): the server-side switches for CertiFried Studio's local MCP server.
 *
 *   GET /studio/web/mcp                  the page (signed in); /js/studio-web/mcp.js reads the API below
 *   GET /stream/bot/api/mcp              { ok, settings: { enabled, write: { <tool>: bool } }, tools: [{ name, label, write, area }] }
 *   PUT /stream/bot/api/mcp              { enabled?, write?: { <tool>: bool } }   save (session; CSRF through the site's middleware)
 *
 * The MCP server itself runs in Studio 0.2.24 on the streamer's PC (127.0.0.1 only, its own token, a switch per tool there too).
 * These switches are the second lock: Studio's tool calls reach the server as 'mcp.call' (core/stream-bot/mcp) and are refused
 * while the master switch is off, and a tool that changes something is refused unless it is allowed here as well. Everything
 * starts off. Session on every API route (401 JSON without one); rate limits per user: reads 60 a minute, saves 30. Literal paths
 * only; no router.use. Tested in tests/wave-h-mcp.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { MCP_TOOLS, mcpSettingsOf, cleanMcpSettings } from '../../core/stream-bot/mcp/tools.js';

const LOG = '[StudioWebMcp]';
const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);

export function createMcpRouter({ getSb = getStreamBot, limits = {} } = {}) {
    const router = express.Router();
    const lim = { read: 60, save: 30, ...limits };
    const userKey = (req) => `u:${String(req.user?.id || 'anon')}`;
    const limiter = (max, message) => rateLimit({ windowMs: 60_000, max, standardHeaders: true, legacyHeaders: false, keyGenerator: userKey, message: { ok: false, error: 'rate_limited', message } });
    const readLimiter = limiter(lim.read, 'Too many requests. Wait a minute.');
    const saveLimiter = limiter(lim.save, 'Too many changes. Wait a minute.');

    function needPage(req, res, next) {
        if (signedIn(req)) return next();
        return res.redirect('/auth/discord?returnTo=' + encodeURIComponent('/studio/web/mcp'));
    }
    function needApi(req, res, next) {
        if (signedIn(req)) return next();
        return res.status(401).json({ ok: false, error: 'signed_out', message: 'You are signed out. Sign in again and retry.' });
    }
    const toolsView = () => MCP_TOOLS.map((t) => ({ name: t.name, label: t.label, write: t.write, area: t.area }));
    const route = (fn) => async (req, res) => {
        try {
            const sb = await getSb();
            const profile = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
            await fn(req, res, { sb, profile });
        } catch (err) {
            logger.error(`${LOG} failed`, { path: req.path, method: req.method, error: err?.message });
            if (!res.headersSent) res.status(500).json({ ok: false, error: 'server_error', message: 'Something went wrong. Try again.' });
        }
    };

    router.get('/studio/web/mcp', needPage, (req, res) => {
        try {
            res.setHeader('Cache-Control', 'no-store');
            res.render('studio-web-mcp', { user: req.user });
        } catch (err) {
            logger.error(`${LOG} page failed`, { error: err?.message });
            if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user, error: 'This Studio Web page could not be loaded. Try again in a minute.' });
        }
    });

    router.get('/stream/bot/api/mcp', needApi, readLimiter, route(async (req, res, { sb, profile }) => {
        const settings = mcpSettingsOf(await sb.store.getSettingsKey(profile.id, 'mcp').catch(() => null));
        return res.json({ ok: true, settings, tools: toolsView() });
    }));

    router.put('/stream/bot/api/mcp', needApi, saveLimiter, express.json({ limit: '8kb' }), route(async (req, res, { sb, profile }) => {
        const cur = await sb.store.getSettingsKey(profile.id, 'mcp').catch(() => null);
        const v = cleanMcpSettings(req.body || {}, cur);
        if (!v.ok) return res.status(400).json({ ok: false, error: 'invalid', message: v.error });
        await sb.store.setSettingsKey(profile.id, 'mcp', v.value);
        return res.json({ ok: true, settings: v.value });
    }));

    return router;
}

export default createMcpRouter();
