/*
 * Studio Web Wave H (gap #25): the cross-platform chat relay page and its API. core/stream-bot/relay does the work.
 *
 *   GET /studio/web/relay           the page (signed in); /js/studio-web/relay.js reads the API below
 *   GET /stream/bot/api/relay       { settings, routes, platforms (linked or not), stats, youtubeToday, note }
 *   PUT /stream/bot/api/relay       save the settings (relay/settings.js cleanRelay). With a Discord route on, the channel must be one the
 *                                   user can read in Discord, in a server they manage: asked live, not of the sign-in's server list
 * The Discord picker uses the existing /stream/bot/api/guilds and /stream/bot/api/guilds/:id/channels (dashboard/routes/stream-bot.js).
 * Session on every API route (401 JSON without one); CSRF on the save through the site's middleware and /js/csrf.js. Rate limits per
 * user: reads 60 a minute, saves 20. Literal paths only; no router.use. Off by default. Tested in tests/wave-h-relay.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { relayOf, cleanRelay, ROUTES, RELAY_PLATFORMS, PLATFORM_NAMES, YOUTUBE_NOTE, LIMITS } from '../../core/stream-bot/relay/settings.js';

const LOG = '[StudioWebRelay]';
const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);

export function createRelayRouter({ getSb = getStreamBot, limits = {} } = {}) {
    const router = express.Router();
    const lim = { read: 60, save: 20, ...limits };
    const userKey = (req) => `u:${String(req.user?.id || 'anon')}`;
    const limiter = (max, message) => rateLimit({ windowMs: 60_000, max, standardHeaders: true, legacyHeaders: false, keyGenerator: userKey, message: { ok: false, error: 'rate_limited', message } });
    const readLimiter = limiter(lim.read, 'Too many requests. Wait a minute.');
    const saveLimiter = limiter(lim.save, 'Too many changes. Wait a minute.');

    function needPage(req, res, next) {
        if (signedIn(req)) return next();
        return res.redirect('/auth/discord?returnTo=' + encodeURIComponent('/studio/web/relay'));
    }
    function needApi(req, res, next) {
        if (signedIn(req)) return next();
        return res.status(401).json({ ok: false, error: 'signed_out', message: 'You are signed out. Sign in again and retry.' });
    }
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

    router.get('/studio/web/relay', needPage, (req, res) => {
        try {
            res.setHeader('Cache-Control', 'no-store');
            res.render('studio-web-relay', { user: req.user, ytNote: YOUTUBE_NOTE, limits: LIMITS });
        } catch (err) {
            logger.error(`${LOG} page failed`, { error: err?.message });
            if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user, error: 'This Studio Web page could not be loaded. Try again in a minute.' });
        }
    });

    router.get('/stream/bot/api/relay', needApi, readLimiter, route(async (req, res, { sb, profile }) => {
        const settings = relayOf(await sb.store.getSettingsKey(profile.id, 'relay').catch(() => null));
        const linked = new Set((await sb.store.listChannels(profile.id).catch(() => [])).map((c) => c.platform));
        const platforms = RELAY_PLATFORMS.map((p) => ({ key: p, name: PLATFORM_NAMES[p], linked: p === 'discord' ? true : linked.has(p) }));
        return res.json({
            ok: true, settings, routes: ROUTES, platforms, limits: LIMITS, note: YOUTUBE_NOTE,
            loaded: !!sb.relay, stats: sb.relay?.stats(profile.id) || { sent: 0, dropped: {}, waiting: 0 },
            youtubeToday: sb.relay ? await sb.relay.youtubeToday(profile.id) : 0,
        });
    }));

    router.put('/stream/bot/api/relay', needApi, saveLimiter, express.json({ limit: '16kb' }), route(async (req, res, { sb, profile }) => {
        const v = cleanRelay(req.body || {});
        if (!v.ok) return res.status(400).json({ ok: false, error: 'invalid', message: v.errors[0], errors: v.errors });
        const usesDiscord = v.value.enabled && Object.entries(v.value.routes).some(([k, on]) => on && k.includes('discord'));
        if (usesDiscord && !(await sb.io.mayReadDiscord({ ownerId: String(req.user.id), ...v.value.discord }))) {
            return res.status(403).json({ ok: false, error: 'not_manager', message: 'Pick a channel you can read in Discord yourself, in a server you manage.' });
        }
        await sb.store.setSettingsKey(profile.id, 'relay', v.value);
        sb.relay?.clearCache?.(profile.id);
        return res.json({ ok: true, settings: v.value });
    }));

    return router;
}

export default createRelayRouter();
