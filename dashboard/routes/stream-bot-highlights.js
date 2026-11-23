/*
 * Stream bot Highlights (/stream/bot/highlights; core/highlights, migration 485): the ranked moments of the profile's last
 * Twitch and Kick streams, with a "watch at this moment" link and, on Twitch, a one-click clip from the VOD.
 *
 *   GET  /stream/bot/highlights                       the page (?stream=<id> picks a broadcast)
 *   POST /stream/bot/api/highlights/settings          { enabled }   switch highlights on or off for this profile
 *   POST /stream/bot/api/highlights/:momentId/clip    Create Clip From VOD (Twitch, channel:manage:clips)
 *   POST /stream/bot/api/highlights/streams/:id/rank  rank this broadcast again now
 *
 * Signed in only; every query carries the signed-in user's profile id. Writes need the CSRF token (global middleware).
 * Literal paths before /:param paths.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { CLIP_SCOPE } from '../../core/highlights/twitch.js';

const router = express.Router();
const LOG = '[StreamBotHighlights]';
const json = express.json({ limit: '4kb' });
const clipLimit = rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => `hlclip:${req.user?.id || 'anon'}` });
const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);
const idOf = (v) => (/^\d{1,15}$/.test(String(v ?? '')) ? Number(v) : null);

function needPage(req, res, next) {
    if (signedIn(req)) return next();
    return res.redirect('/auth/discord?returnTo=' + encodeURIComponent('/stream/bot/highlights'));
}
function needApi(req, res, next) {
    if (signedIn(req)) return next();
    return res.status(401).json({ ok: false, error: 'You are signed out. Sign in again and retry.' });
}
async function load(req) {
    const sb = await getStreamBot();
    const profile = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
    return { sb, profile, hl: sb.highlights || null };
}
const api = (fn) => async (req, res) => {
    try {
        const ctx = await load(req);
        if (!ctx.hl) return res.status(503).json({ ok: false, error: 'Highlights start after the next CertiFried update.' });
        const out = await fn(ctx, req, res);
        if (!res.headersSent) res.set('Cache-Control', 'no-store').json({ ok: true, ...(out || {}) });
    } catch (err) {
        if (err?.status && err.status < 500) return res.status(err.status).json({ ok: false, error: err.message });
        logger.error(`${LOG} api failed`, { path: req.path, error: err?.message });
        if (!res.headersSent) res.status(500).json({ ok: false, error: 'Something went wrong. Try again.' });
    }
};

router.get('/stream/bot/highlights', needPage, async (req, res) => {
    try {
        const { sb, profile, hl } = await load(req);
        const data = hl ? await hl.service.page(profile, { streamId: idOf(req.query.stream) }) : { ready: false, settings: { enabled: false }, streams: [], current: null, moments: [] };
        let grant = null;
        try { grant = await sb.store.getTwitchGrant(profile.id); } catch { grant = null; }
        const channels = await sb.store.listChannels(profile.id).catch(() => []);
        const hasTwitch = channels.some((c) => c.platform === 'twitch');
        res.set('Cache-Control', 'no-store').render('stream-bot/highlights', {
            user: req.user, active: 'highlights', pageTitle: 'Highlights', running: !!hl, ...data,
            hasTwitch, hasKick: channels.some((c) => c.platform === 'kick'),
            clipScope: !!(grant && grant.status === 'active' && (grant.scopes || []).includes(CLIP_SCOPE)), hasGrant: !!grant, clipScopeName: CLIP_SCOPE,
        });
    } catch (err) {
        logger.error(`${LOG} page failed`, { error: err?.message });
        res.status(500).render('error-tailwind', { user: req.user, error: 'The Highlights page could not be loaded. Try again in a minute.' });
    }
});

router.post('/stream/bot/api/highlights/settings', needApi, json, api(async ({ profile, hl }, req) => hl.service.setEnabled(profile, req.body?.enabled === true, req.user.id)));

router.post('/stream/bot/api/highlights/streams/:id/rank', needApi, clipLimit, api(async ({ profile, hl }, req) => {
    const id = idOf(req.params.id);
    const s = id ? await hl.store.streamById(id) : null;
    if (!s || s.profileId !== Number(profile.id)) throw Object.assign(new Error('That stream is not in your list.'), { status: 404 });
    if (!s.endedAt) throw Object.assign(new Error('This stream has not ended yet.'), { status: 400 });
    return hl.service.rankStream(s.id, { notifyReady: false });
}));

router.post('/stream/bot/api/highlights/:momentId/clip', needApi, clipLimit, api(async ({ profile, hl }, req) => {
    const id = idOf(req.params.momentId);
    if (!id) throw Object.assign(new Error('Unknown moment.'), { status: 404 });
    return hl.service.createClip(profile, id);
}));

export default router;
