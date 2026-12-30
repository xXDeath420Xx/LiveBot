/*
 * Studio Web Wave D (2026-11-23, wave-d-report.md): clips and media overlays. Pages (signed in; their scripts read the API below)
 * and the API (runs in the bot process: cf-edge sends /stream/bot/api there). The overlays themselves are made and styled on the
 * Overlays page like every other overlay; these pages hold the chat-side rules and the live controls.
 *
 *   Pages
 *     GET /studio/web/clips         the clip browser (your Twitch clips by date, featured, most watched or newest; play one on stream),
 *                                   shoutout clips (!so), automatic clips when chat floods with your emotes, clips pasted in chat
 *     GET /studio/web/media         GIFs from chat (!gif), the word vote (start, stop, clear; Top words overlay), !gameinfo
 *     GET /studio/web/widget-api    the custom widget JavaScript API and the "Run a function in a custom widget" step (documentation)
 *   API (session; 401 JSON without one; CSRF on writes through the site's middleware and /js/csrf.js)
 *     GET  /stream/bot/api/media                 settings, the Wave D overlays you have, the word vote, recent automatic clips, what is set up
 *     PUT  /stream/bot/api/media                 settings { shoutout, autoClip, pasted, gif, topWords, gameInfo }
 *     GET  /stream/bot/api/media/clips           your clips from Twitch (?from&to&featured=1&sort=views|newest&after=)
 *     GET  /stream/bot/api/media/clips/file      ?id=&shape=upright|wide  opened as a page: on to the video file of one of your clips at
 *                                                Twitch (it never runs through here), or a page that says why there is none
 *     POST /stream/bot/api/media/clips/play      { id } one of your clips on your open Clip players
 *     POST /stream/bot/api/media/clips/channel   { channel } a channel's clip, as a shoutout would pick it (a test of !so)
 *     POST /stream/bot/api/media/words           { what: start | stop | clear, seconds }
 *     POST /stream/bot/api/media/gif             { words } a GIF on your open GIFs overlays (a test of !gif)
 *     GET  /stream/bot/api/media/places?q=       places for the Weather overlay (Open-Meteo geocoding)
 *
 * A missing permission never fails silently: automatic clips need clips:edit on the Stream bot grant and the page shows
 * "Reconnect Twitch to enable automatic clips" (scope-plan reconnectPrompt). No profile id is read from a request. Rate limits per
 * user: reads 60 a minute, saves and plays 30. Literal paths before /:param; no router.use. Tested in tests/wave-d-routes.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { reconnectPrompt } from '../../core/stream-bot/scope-plan.js';
import { RECONNECT_HREF } from '../../core/stream-bot/channel-grant.js';
import { MEDIA_LIMITS, WHO_LABEL, PASTED_LABEL } from '../../core/stream-bot/media/settings.js';
import { CLIP_PICK_LABEL } from '../../core/stream-bot/media/clips.js';
import { WIDGET_API } from '../../core/stream-bot/wave4b/widgets.js';
import { MEDIA_TYPES } from '../../core/stream-bot/media/plugin.js';

const LOG = '[StudioWebMedia]';
const PAGES = Object.freeze(['clips', 'media', 'widget-api']);
const CLIP_SCOPE = 'clips:edit';
const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CLIP_ID = /^[A-Za-z0-9_-]{6,128}$/;

function needPage(req, res, next) {
    if (signedIn(req)) return next();
    const m = String(req.path || '').match(/^\/studio\/web\/([a-z-]+)$/);
    return res.redirect('/auth/discord?returnTo=' + encodeURIComponent(m && PAGES.includes(m[1]) ? `/studio/web/${m[1]}` : '/studio/web'));
}
function needApi(req, res, next) {
    if (signedIn(req)) return next();
    return res.status(401).json({ ok: false, error: 'signed_out', message: 'You are signed out. Sign in again and retry.' });
}

export function createMediaRouter({ getSb = getStreamBot, limits = {} } = {}) {
    const router = express.Router();
    const lim = { read: 60, save: 30, file: 20, ...limits };
    const userKey = (req) => `u:${String(req.user?.id || 'anon')}`;
    const limiter = (max, message) => rateLimit({ windowMs: 60_000, max, standardHeaders: true, legacyHeaders: false, keyGenerator: userKey, message: { ok: false, error: 'rate_limited', message } });
    const readLimiter = limiter(lim.read, 'Too many requests. Wait a minute.');
    const saveLimiter = limiter(lim.save, 'Too many changes. Wait a minute.');

    const route = (fn) => async (req, res) => {
        try {
            const sb = await getSb();
            if (!sb.media) return res.status(503).json({ ok: false, error: 'not_loaded', message: 'Clips and media are not loaded on this server yet. Try again in a minute.' });
            const p = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
            const profile = (await sb.store.getProfile(p.id).catch(() => null)) || p;
            await fn(req, res, { sb, m: sb.media, profile });
        } catch (err) {
            logger.error(`${LOG} failed`, { path: req.path, method: req.method, error: err?.message });
            if (!res.headersSent) res.status(500).json({ ok: false, error: 'server_error', message: 'Something went wrong. Try again.' });
        }
        return undefined;
    };
    const bad = (res, v, status = 400) => res.status(status).json({ ok: false, error: 'invalid', message: v.errors?.[0] || v.message || 'Check the form.', errors: v.errors || [] });

    // ── pages ──
    for (const p of PAGES) {
        router.get(`/studio/web/${p}`, needPage, (req, res) => {
            try {
                res.setHeader('Cache-Control', 'no-store');
                if (p === 'clips') {
                    // The clip browser previews clips in Twitch's own player.
                    const csp = res.getHeader('Content-Security-Policy');
                    if (typeof csp === 'string' && /(^|;)\s*frame-src /.test(csp)) res.setHeader('Content-Security-Policy', csp.replace(/(^|;)(\s*)frame-src /, '$1$2frame-src https://clips.twitch.tv '));
                }
                res.render(`studio-web-${p === 'widget-api' ? 'widget-api' : p}`, { user: req.user, limits: MEDIA_LIMITS, who: WHO_LABEL, pasted: PASTED_LABEL, picks: CLIP_PICK_LABEL, api: WIDGET_API });
            } catch (err) {
                logger.error(`${LOG} page failed`, { page: p, error: err?.message });
                if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user, error: 'This Studio Web page could not be loaded. Try again in a minute.' });
            }
        });
    }

    // ── the video file of a clip (opened in a new tab by "Download upright" on Clips and Highlights) ──
    const sayNo = (req, res, status, title, error, action = null) => res.status(status).set('Cache-Control', 'no-store').render('error-tailwind', { user: req.user, title, error, action });
    const fileLimiter = rateLimit({ windowMs: 60_000, max: lim.file, standardHeaders: true, legacyHeaders: false, keyGenerator: userKey, handler: (req, res) => sayNo(req, res, 429, 'Too many downloads at once', 'Wait a minute, then try again.') });
    router.get('/stream/bot/api/media/clips/file', needPage, fileLimiter, async (req, res) => {
        const id = String(req.query?.id || '');
        const upright = req.query?.shape !== 'wide';
        const self = (shape) => `/stream/bot/api/media/clips/file?id=${encodeURIComponent(id)}&shape=${shape}`;
        try {
            if (!CLIP_ID.test(id)) return sayNo(req, res, 404, 'That is not a clip', 'Open the download from the Clips page or from Highlights.', { href: '/studio/web/clips', label: 'Clips' });
            const sb = await getSb();
            if (!sb?.helix?.clipFiles) return sayNo(req, res, 503, 'Not ready yet', 'Clips are not loaded on this server yet. Try again in a minute.', { href: self(upright ? 'upright' : 'wide'), label: 'Try again' });
            const profile = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
            const f = await sb.helix.clipFiles(profile.id, id);
            const url = upright ? f.upright : f.wide;
            if (url) return res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }).redirect(302, url);
            if (!f.wide) return sayNo(req, res, 409, 'Twitch is still making this clip', 'That takes up to a minute after a clip was made. Then try again.', { href: self(upright ? 'upright' : 'wide'), label: 'Try again' });
            return sayNo(req, res, 409, 'No upright version of this clip', 'Twitch makes one of every new clip, but has none of this one. On Twitch, open the Clips Manager in your Creator Dashboard, press the scissors next to the clip and save the upright layout. Then try again.', { href: self('wide'), label: 'Download the wide version' });
        } catch (err) {
            if (err?.code === 'missing_scope' || err?.code === 'no_grant' || err?.code === 'needs_reauth') return sayNo(req, res, 409, 'Twitch has to be reconnected first', 'Downloading a clip needs the permission to manage your clips. Reconnect Twitch on Connections, then try again.', { href: RECONNECT_HREF, label: 'Connections' });
            if (err?.status === 404) return sayNo(req, res, 404, 'Twitch does not have this clip', 'It is not a clip of your channel, or it was deleted.', { href: '/studio/web/clips', label: 'Clips' });
            logger.warn(`${LOG} clip file failed`, { status: err?.status, error: err?.message });
            return sayNo(req, res, 502, 'Twitch did not answer', 'Try again in a minute.', { href: CLIP_ID.test(id) ? self(upright ? 'upright' : 'wide') : '/studio/web/clips', label: 'Try again' });
        }
    });

    // ── API ──
    router.get('/stream/bot/api/media', needApi, readLimiter, route(async (req, res, { sb, m, profile }) => {
        const settings = m.settings(profile);
        const overlays = sb.overlays?.ostore ? (await sb.overlays.ostore.list(profile.id).catch(() => [])).filter((o) => MEDIA_TYPES.includes(o.type)).map((o) => ({ id: o.id, type: o.type, name: o.name })) : [];
        const status = sb.overlays?.service?.status ? sb.overlays.service.status(profile.id) : {};
        const chans = await sb.store.listChannels(profile.id).catch(() => []);
        const twitch = chans.find((c) => c.platform === 'twitch') || null;
        const grant = twitch ? await sb.store.getTwitchGrant(profile.id).catch(() => null) : null;
        const clipPrompt = twitch ? (grant?.status === 'active' ? reconnectPrompt('twitch', 'automatic clips', CLIP_SCOPE, grant.scopes) : 'Reconnect Twitch to enable automatic clips.') : null;
        const auto = m.autoClips(profile.id);
        res.json({
            ok: true, settings,
            overlays: overlays.map((o) => ({ ...o, open: (status[o.id]?.online || 0) > 0 })),
            words: m.wordView(profile.id),
            autoClips: { recent: auto.recent, error: auto.error },
            twitch: twitch ? { login: twitch.login || null } : null,
            permissions: { autoClip: clipPrompt ? { ok: false, message: clipPrompt, reconnectHref: RECONNECT_HREF } : { ok: true } },
            available: { gifs: !!m.gifs?.available?.(), steam: !!m.steam?.available?.() },
        });
    }));

    router.put('/stream/bot/api/media', needApi, saveLimiter, route(async (req, res, { m, profile }) => {
        const v = await m.saveSettings(profile, req.body || {});
        if (!v.ok) return bad(res, v);
        res.json({ ok: true, settings: v.value });
    }));

    router.get('/stream/bot/api/media/clips', needApi, readLimiter, route(async (req, res, { m, profile }) => {
        const q = req.query || {};
        const from = DATE.test(String(q.from || '')) ? `${q.from}T00:00:00Z` : null;
        const to = DATE.test(String(q.to || '')) ? `${q.to}T23:59:59Z` : null;
        if (from && to && from > to) return res.status(400).json({ ok: false, error: 'invalid', message: 'The start date is after the end date.' });
        const after = /^[A-Za-z0-9=_-]{1,400}$/.test(String(q.after || '')) ? String(q.after) : null;
        try {
            const r = await m.browse(profile, { from, to, featured: q.featured === '1', sort: q.sort === 'newest' ? 'newest' : 'views', after, first: 20 });
            if (!r.ok) return res.status(409).json({ ok: false, error: r.error, message: r.message });
            res.json({ ok: true, clips: r.clips, cursor: r.cursor });
        } catch (err) {
            logger.warn(`${LOG} clip list failed`, { error: err?.message });
            res.status(502).json({ ok: false, error: 'twitch', message: 'Twitch did not answer. Try again in a minute.' });
        }
    }));

    router.post('/stream/bot/api/media/clips/play', needApi, saveLimiter, route(async (req, res, { m, profile }) => {
        const id = String(req.body?.id || '');
        if (!CLIP_ID.test(id)) return res.status(400).json({ ok: false, error: 'invalid', message: 'That is not a clip.' });
        const own = await m.twitchIdOf(profile.id);
        const [clip] = await m.clipSource.byIds([id]).catch(() => []);
        if (!clip || !own || clip.broadcasterId !== own) return res.status(404).json({ ok: false, error: 'not_found', message: 'That clip is not one of your channel\'s.' });
        const n = m.overlays.playClip(profile.id, clip, { reason: 'manual' });
        res.json({ ok: true, sent: n, message: n ? `Playing on ${n} clip player${n === 1 ? '' : 's'}.` : 'No Clip player overlay is open. Add one on the Overlays page and open it in OBS (or its preview).' });
    }));

    router.post('/stream/bot/api/media/clips/channel', needApi, saveLimiter, route(async (req, res, { m, profile }) => {
        const login = String(req.body?.channel || '').trim().replace(/^@/, '').toLowerCase();
        if (!/^[a-z0-9_]{3,25}$/.test(login)) return res.status(400).json({ ok: false, error: 'invalid', message: 'Enter a Twitch channel name.' });
        const r = await m.playChannel(profile, login, { reason: 'manual' });
        if (r.ok) return res.json({ ok: true, sent: 1, message: r.detail.replace(/^./, (c) => c.toUpperCase()) + '.' });
        res.json({ ok: true, sent: 0, message: String(r.error || 'Nothing played.').replace(/^./, (c) => c.toUpperCase()) + '.' });
    }));

    router.post('/stream/bot/api/media/words', needApi, saveLimiter, route(async (req, res, { m, profile }) => {
        const what = ['start', 'stop', 'clear'].includes(req.body?.what) ? req.body.what : null;
        if (!what) return res.status(400).json({ ok: false, error: 'invalid', message: 'Unknown action.' });
        const seconds = Math.min(3600, Math.max(0, Math.round(Number(req.body?.seconds) || 0)));
        const r = await m.words(profile, what, { seconds, by: 'you' });
        res.status(r.ok ? 200 : 409).json(r.ok ? { ok: true, message: r.detail, words: m.wordView(profile.id) } : { ok: false, error: 'not_open', message: r.error });
    }));

    router.post('/stream/bot/api/media/gif', needApi, saveLimiter, route(async (req, res, { m, profile }) => {
        const words = String(req.body?.words || '').trim().slice(0, 60);
        if (!words) return res.status(400).json({ ok: false, error: 'invalid', message: 'Type something to search for.' });
        const r = await m.gif(profile, { words, name: 'You (test)' });
        res.json({ ok: true, sent: r.ok ? 1 : 0, message: r.ok ? r.detail.replace(/^./, (c) => c.toUpperCase()) + '.' : String(r.error).replace(/^./, (c) => c.toUpperCase()) + '.' });
    }));

    router.get('/stream/bot/api/media/places', needApi, readLimiter, route(async (req, res, { m }) => {
        const q = String(req.query?.q || '').trim().slice(0, 80);
        if (q.length < 2) return res.status(400).json({ ok: false, error: 'invalid', message: 'Type at least two letters.', places: [] });
        const places = await m.weather.geocode(q).catch(() => []);
        res.json({ ok: true, places, message: places.length ? null : 'Nothing found. Try the nearest larger town.' });
    }));

    return router;
}

export default createMediaRouter();
