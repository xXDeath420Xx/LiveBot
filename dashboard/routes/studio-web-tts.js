/*
 * Studio Web Wave F (2026-11-23, wave-f-report.md): text to speech 2 and remote overlay controls. Pages, the API (runs in the bot
 * process: cf-edge sends /stream/bot/api and /stream/bot/overlay there), the public TTS guide, the Media Share page's sound bites
 * and status widget, and the backend of the Twitch extension's TTS panel.
 *
 *   Pages (signed in)
 *     GET /studio/web/tts               Text to speech: controls, review queue, sources and minimums, caps, voices and sound bites,
 *                                       commands, blocklist, saved viewer voices, guide and panel images, extension, try a message
 *     GET /studio/web/overlay-remote    Overlay remote: hide, show or reload each overlay page open in OBS; TTS controls
 *   API (session; 401 JSON without one; CSRF on writes through the site's middleware and /js/csrf.js)
 *     GET    /stream/bot/api/tts                 settings, library, sound bites, queue state, Media Share page, guide, permissions
 *     PUT    /stream/bot/api/tts                 save settings
 *     POST   /stream/bot/api/tts/control         { action, value, id }   pause resume skip mute unmute clear replay approve reject volume
 *     POST   /stream/bot/api/tts/try             { text, read }   how a message would be read; read: true plays it on the Media Share page
 *     GET    /stream/bot/api/tts/viewers         ?q= saved viewer voices     DELETE /stream/bot/api/tts/viewers/:id
 *     GET    /stream/bot/api/overlay-remote      the overlays with pages open and hidden or not
 *     POST   /stream/bot/api/overlay-remote      { overlay, action }   hide | show | toggle | reload
 *   Public (no sign-in; only while the public channel page is on and text to speech 2 is on)
 *     GET /stream/bot/page/:key/tts                 the TTS guide: enabled voices and sounds with previews, minimums, caps, syntax
 *     GET /stream/bot/page/:key/tts/voice/:id       a voice's prebuilt preview (only an enabled voice)
 *     GET /stream/bot/page/:key/tts/sound/:id       a sound bite (only an enabled one)
 *   OBS (no session: the Media Share key in the path is the credential; GET only)
 *     GET /stream/bot/overlay/mediashare/:key/sound/:id    a sound bite the TTS queue asked the page to play
 *     GET /stream/bot/overlay/mediashare/:key/status       the TTS status widget (on, paused, muted, waiting)
 *   Twitch extension (no session: the extension JWT in Authorization is the credential; CORS for <client>.ext-twitch.tv only;
 *   CSRF-exempt because no cookie is used)
 *     GET  /stream/bot/api/ext/tts/config     what the panel shows: voices, caps, price, the viewer's balance
 *     POST /stream/bot/api/ext/tts/send       { text, voice }   loyalty points only, never Bits
 *
 * No profile id is read from a request. Literal paths before /:param; no router.use. Tested in tests/wave-f-routes.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import realPool from '../../utils/db.js';
import { reconnectPrompt } from '../../core/stream-bot/scope-plan.js';
import { RECONNECT_HREF } from '../../core/stream-bot/channel-grant.js';
import { profileByPageKey } from '../../core/stream-bot/channel-basics/public-page.js';
import { isMediaKeyShape } from '../../core/stream-bot/community/media.js';
import { TTS2_LIMITS, WHO_LABEL, APPROVAL_LABEL, ttsPlusOf } from '../../core/stream-bot/tts/settings.js';
import { TTS_ACTIONS, OVERLAY_ACTIONS } from '../../core/stream-bot/tts/remote.js';
import { createExtVerifier } from '../../core/stream-bot/tts/ext.js';
import { extPreflight, extToken, linkedProfile } from '../../core/stream-bot/ext-panel/request.js';
import { extExample } from '../../core/stream-bot/ext-panel/example.js';
import { extRelease, extPageUrl } from '../../core/stream-bot/ext-panel/release.js';
import { plainText } from '../../core/stream-bot/tts/parse.js';
import { setOverlayHeaders } from '../../core/stream-bot/overlays/http.js';
import { YT_POINTS_REPLY } from '../../core/stream-bot/youtube/policy.js';
import { alsoAnswers } from '../../core/stream-bot/chat-words.js';
import { getVoiceInfo } from '../../utils/piper-tts.js';

const LOG = '[StudioWebTTS]';
const PAGES = Object.freeze({ tts: 'studio-web-tts', 'overlay-remote': 'studio-web-overlay-remote' });
const DASHBOARD_URL = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);
const SOUND_ID = /^[0-9a-f]{16}$/;
const VOICE_ID = /^[a-z0-9_-]{1,50}$/i;

function needPage(req, res, next) {
    if (signedIn(req)) return next();
    const m = String(req.path || '').match(/^\/studio\/web\/([a-z-]+)$/);
    return res.redirect('/auth/discord?returnTo=' + encodeURIComponent(m && PAGES[m[1]] ? `/studio/web/${m[1]}` : '/studio/web'));
}
function needApi(req, res, next) {
    if (signedIn(req)) return next();
    return res.status(401).json({ ok: false, error: 'signed_out', message: 'You are signed out. Sign in again and retry.' });
}
function sendFile(res, file, mime) {
    fs.stat(file || '', (err, st) => {
        if (err || !st.isFile()) { if (!res.headersSent) res.status(404).end(); return; }
        res.status(200).set({ 'Content-Type': mime || 'application/octet-stream', 'Content-Length': String(st.size), 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' });
        const s = fs.createReadStream(file);
        s.on('error', () => { try { res.destroy(); } catch { /* gone */ } });
        s.pipe(res);
    });
}

export function createTtsRouter({ getSb = getStreamBot, db = realPool, limits = {}, verifyExt = null, example = extExample, release = extRelease } = {}) {
    const router = express.Router();
    const lim = { read: 60, save: 30, control: 60, test: 10, page: 30, file: 120, ext: 30, ...limits };
    const userKey = (req) => `u:${String(req.user?.id || 'anon')}`;
    const ipKey = (req) => req.headers['cf-connecting-ip'] || req.ip;
    const limiter = (max, message, keyGenerator = userKey) => rateLimit({ windowMs: 60_000, max, standardHeaders: true, legacyHeaders: false, keyGenerator, message: { ok: false, error: 'rate_limited', message } });
    const readLimiter = limiter(lim.read, 'Too many requests. Wait a minute.');
    const saveLimiter = limiter(lim.save, 'Too many changes. Wait a minute.');
    const controlLimiter = limiter(lim.control, 'Too many presses. Wait a minute.');
    const testLimiter = limiter(lim.test, 'That is a lot of tries. Wait a minute.');
    const pageLimiter = limiter(lim.page, 'Too many requests.', ipKey);
    const fileLimiter = limiter(lim.file, 'Too many requests.', ipKey);
    const ext = verifyExt || createExtVerifier();
    const extLimiter = rateLimit({ windowMs: 60_000, max: lim.ext, standardHeaders: true, legacyHeaders: false,
        keyGenerator: (req) => `x:${String(req.headers.authorization || '').slice(-40)}:${ipKey(req)}`, message: { ok: false, error: 'rate_limited', message: 'Too many tries. Wait a minute.' } });

    const route = (fn) => async (req, res) => {
        try {
            const sb = await getSb();
            if (!sb.tts) return res.status(503).json({ ok: false, error: 'not_loaded', message: 'Text to speech is not loaded on this server yet. Try again in a minute.' });
            const p = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
            const profile = (await sb.store.getProfile(p.id).catch(() => null)) || p;
            await fn(req, res, { sb, tts: sb.tts, profile });
        } catch (err) {
            logger.error(`${LOG} failed`, { path: req.path, method: req.method, error: err?.message });
            if (!res.headersSent) res.status(500).json({ ok: false, error: 'server_error', message: 'Something went wrong. Try again.' });
        }
        return undefined;
    };

    // ── pages ──
    for (const [p, view] of Object.entries(PAGES)) {
        router.get(`/studio/web/${p}`, needPage, (req, res) => {
            try {
                res.setHeader('Cache-Control', 'no-store');
                res.render(view, { user: req.user, extUrl: extPageUrl(), limits: TTS2_LIMITS, who: WHO_LABEL, approval: APPROVAL_LABEL });
            } catch (err) {
                logger.error(`${LOG} page failed`, { page: p, error: err?.message });
                if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user, error: 'This Studio Web page could not be loaded. Try again in a minute.' });
            }
        });
    }

    // ── the TTS API ──
    async function permissions(sb, profile, s) {
        const chans = await sb.store.listChannels(profile.id).catch(() => []);
        const out = {};
        if (chans.some((c) => c.platform === 'twitch')) {
            const grant = await sb.store.getTwitchGrant(profile.id).catch(() => null);
            const ask = (feature, scope) => {
                const m = grant?.status === 'active' ? reconnectPrompt('twitch', feature, scope, grant.scopes) : `Reconnect Twitch to enable ${feature}.`;
                return m ? { ok: false, message: m, reconnectHref: RECONNECT_HREF } : { ok: true };
            };
            out.points = ask('channel point text to speech', 'channel:manage:redemptions');
            out.bits = ask('text to speech from Bits', 'bits:read');
            out.resub = ask('text to speech from resub messages', 'channel:read:subscriptions');
        }
        out.channels = chans.filter((c) => ['twitch', 'kick', 'youtube'].includes(c.platform)).map((c) => ({ platform: c.platform, login: c.login || null }));
        void s;
        return out;
    }
    router.get('/stream/bot/api/tts', needApi, readLimiter, route(async (req, res, { sb, tts, profile }) => {
        const s = tts.settings(profile);
        const lib = await tts.libraryFor(profile, s);
        const m = sb.community?.media || null;
        const ts = m ? await m.ttsSettingsOf(profile.id) : null;
        let statusUrl = null;
        try { if (m && profile.settings?.mediashare?.overlay?.keyEnc) statusUrl = `${m.pageUrl(await m.pageKey(profile.id))}/status`; } catch { /* no address yet */ }
        res.json({
            ok: true, settings: s, limits: TTS2_LIMITS, tablesReady: tts.tablesReady, statusUrl,
            voices: lib.voices.map((v) => ({ id: v.id, label: v.label, engine: v.engine, gender: v.gender, licence: v.licence, licenceLabel: v.licenceLabel, tag: v.tag, on: v.on, premium: v.premium, defaultOn: v.defaultOn })),
            sounds: lib.sounds, defaultVoice: lib.defaultVoice,
            queue: tts.view(profile.id),
            volume: ts?.volume ?? null, mask: ts ? ts.mask : null,
            mediaPage: { open: m ? m.pageCount(profile.id) : 0, settingsHref: '/stream/bot/community/media' },
            guideUrl: tts.guideUrl(profile), publicPageOn: profile.settings?.publicPage?.public === true,
            conflicts: await alsoAnswers({ db, store: sb.store, profile }, { tts: s }),
            permissions: await permissions(sb, profile, s),
            youtubeNote: YT_POINTS_REPLY,
            extension: { release: await release.current() },
        });
    }));
    router.put('/stream/bot/api/tts', needApi, saveLimiter, route(async (req, res, { tts, profile }) => {
        const v = await tts.saveSettings(profile, req.body || {});
        if (!v.ok) return res.status(400).json({ ok: false, error: 'invalid', message: v.errors[0], errors: v.errors });
        res.json({ ok: true, settings: v.value });
    }));
    router.post('/stream/bot/api/tts/control', needApi, controlLimiter, route(async (req, res, { tts, profile }) => {
        const action = String(req.body?.action || '');
        if (![...TTS_ACTIONS, 'approve', 'reject'].includes(action)) return res.status(400).json({ ok: false, error: 'invalid', message: 'Unknown action.' });
        const id = /^t[a-z0-9]{1,12}$/.test(String(req.body?.id || '')) ? String(req.body.id) : null;
        const r = await tts.control(profile, action, { value: req.body?.value, id, by: 'the streamer' });
        if (!r.ok) return res.status(409).json({ ok: false, error: 'not_done', message: r.error });
        res.json({ ok: true, message: r.detail, queue: tts.view(profile.id) });
    }));
    router.post('/stream/bot/api/tts/try', needApi, testLimiter, route(async (req, res, { tts, profile }) => {
        const text = String(req.body?.text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 600);
        if (!text) return res.status(400).json({ ok: false, error: 'invalid', message: 'Type a message.' });
        const t = await tts.tryMessage(profile, text);
        const lib = await tts.libraryFor(profile);
        const parts = t.parsed.parts.map((p) => (p.kind === 'sound' ? { kind: 'sound', tag: p.tag } : { kind: 'speech', voice: lib.tagOf(p.voice) || p.voice, text: p.text }));
        let read = null;
        if (req.body?.read === true) {
            const r = await tts.say(profile, text);
            read = r.ok ? { ok: true, status: r.status } : { ok: false, message: r.error || r.reason };
        }
        res.json({ ok: true, parts, premium: t.premium, ignoredVoices: t.parsed.ignoredVoices, ignoredSounds: t.parsed.ignoredSounds, truncated: t.parsed.truncated, plain: plainText(t.parsed), read });
    }));
    router.get('/stream/bot/api/tts/viewers', needApi, readLimiter, route(async (req, res, { tts, profile }) => {
        if (!tts.tablesReady) return res.json({ ok: true, viewers: [], tablesReady: false });
        const lib = await tts.libraryFor(profile);
        const rows = await tts.store.listVoices(profile.id, { search: String(req.query.q || ''), limit: 100 });
        res.json({ ok: true, tablesReady: true, viewers: rows.map((r) => ({ id: r.id, platform: r.platform, login: r.login, voice: lib.tagOf(r.voice) || r.voice, enabled: lib.enabled(r.voice), updatedAt: r.updatedAt })) });
    }));
    router.delete('/stream/bot/api/tts/viewers/:id', needApi, saveLimiter, route(async (req, res, { tts, profile }) => {
        if (!/^\d{1,15}$/.test(String(req.params.id))) return res.status(400).json({ ok: false, error: 'invalid', message: 'Unknown viewer.' });
        const n = tts.tablesReady ? await tts.store.removeVoiceRow(profile.id, Number(req.params.id)) : 0;
        res.json({ ok: true, removed: n });
    }));

    // ── overlay remote ──
    router.get('/stream/bot/api/overlay-remote', needApi, readLimiter, route(async (req, res, { sb, tts, profile }) => {
        const list = await sb.overlays?.ostore?.list(profile.id).catch(() => []) || [];
        const status = sb.overlays?.service?.status?.(profile.id) || {};
        res.json({ ok: true, overlays: list.map((o) => ({ id: o.id, name: o.name, type: o.type, online: status[o.id]?.online || 0, hidden: tts.remote.isHidden(o.id) })), queue: tts.view(profile.id) });
    }));
    router.post('/stream/bot/api/overlay-remote', needApi, controlLimiter, route(async (req, res, { tts, profile }) => {
        const action = String(req.body?.action || '');
        const overlay = /^\d{1,15}$/.test(String(req.body?.overlay ?? '')) ? Number(req.body.overlay) : null;
        if (!OVERLAY_ACTIONS.includes(action) || !overlay) return res.status(400).json({ ok: false, error: 'invalid', message: 'Pick an overlay and what to do.' });
        const r = await tts.overlayControl(profile, overlay, action);
        if (!r.ok) return res.status(404).json({ ok: false, error: 'not_found', message: r.error });
        res.json({ ok: true, hidden: r.hidden, pages: r.pages, action: r.action });
    }));

    // ── the public guide ──
    async function guideProfile(req) {
        const sb = await getSb();
        const profile = await profileByPageKey(db, String(req.params.key), sb.store.prefix || 'stream_bot_');
        if (!profile || !sb.tts) return null;
        const s = ttsPlusOf(profile);
        if (!s.enabled) return null;
        const full = (await sb.store.getProfile(profile.id).catch(() => null)) || profile;
        return { sb, profile: full, s };
    }
    const publicHeaders = (res) => { res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Robots-Tag', 'noindex, nofollow'); res.setHeader('Referrer-Policy', 'no-referrer'); };
    router.get('/stream/bot/page/:key/tts', pageLimiter, async (req, res) => {
        publicHeaders(res);
        try {
            const g = await guideProfile(req);
            if (!g) return res.status(404).render('error-tailwind', { user: req.user || null, error: 'This page does not exist or is switched off.' });
            const { sb, profile, s } = g;
            const lib = await sb.tts.libraryFor(profile, s);
            const chans = await sb.store.listChannels(profile.id);
            let currency = 'points';
            try { currency = (await sb.viewers?.service?.settingsFor(profile.id))?.currency || 'points'; } catch { /* default */ }
            const key = encodeURIComponent(String(req.params.key));
            const view = {
                name: profile.displayName || chans[0]?.display_name || chans[0]?.login || 'This channel',
                pageUrl: `${DASHBOARD_URL}/stream/bot/page/${key}`, base: `/stream/bot/page/${key}/tts`, currency,
                voices: lib.voices.filter((v) => v.on).map((v) => ({ id: v.id, tag: v.tag, label: v.label, premium: v.premium, licence: v.licence, licenceLabel: v.licenceLabel, isDefault: v.id === lib.defaultVoice })),
                sounds: lib.sounds.filter((x) => x.on).map((x) => ({ id: x.id, tag: x.tag })),
                s, youtubeLinked: chans.some((c) => c.platform === 'youtube'), kickLinked: chans.some((c) => c.platform === 'kick'),
            };
            return res.render('stream-bot-public-tts', { user: req.user || null, view });
        } catch (err) {
            logger.error(`${LOG} guide failed`, { error: err?.message });
            if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user || null, error: 'This page could not be loaded. Try again in a minute.' });
        }
        return undefined;
    });
    router.get('/stream/bot/page/:key/tts/voice/:id', fileLimiter, async (req, res) => {
        publicHeaders(res);
        try {
            const id = String(req.params.id || '').replace(/\.wav$/, '');
            if (!VOICE_ID.test(id)) return res.status(404).end();
            const g = await guideProfile(req);
            if (!g) return res.status(404).end();
            const lib = await g.sb.tts.libraryFor(g.profile, g.s);
            if (!lib.enabled(id)) return res.status(404).end();
            let file = path.join(ROOT, 'piper_models', 'previews', `${id}.wav`);
            if (id.startsWith('kokoro_')) {
                const k = await import('../../utils/kokoro-tts.js');
                file = k.available() ? await k.kokoroPreviewFile(id).catch(() => null) : null;
            }
            if (!file) return res.status(404).end();
            // The streamer's own voice (only their own library has it): the clip carries its hidden mark.
            if (getVoiceInfo(id)?.ownerId) {
                const { markedPreview } = await import('../../core/voice-clone/personal-voices.js');
                return res.status(200).set({ 'Content-Type': 'audio/wav', 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' }).send(await markedPreview(id, file));
            }
            return sendFile(res, file, 'audio/wav');
        } catch (err) {
            logger.warn(`${LOG} voice preview failed`, { error: err?.message });
            if (!res.headersSent) res.status(500).end();
        }
        return undefined;
    });
    router.get('/stream/bot/page/:key/tts/sound/:id', fileLimiter, async (req, res) => {
        publicHeaders(res);
        try {
            const id = String(req.params.id || '');
            if (!SOUND_ID.test(id)) return res.status(404).end();
            const g = await guideProfile(req);
            if (!g) return res.status(404).end();
            const lib = await g.sb.tts.libraryFor(g.profile, g.s);
            if (!lib.sounds.some((x) => x.id === id && x.on)) return res.status(404).end();
            const sound = await g.sb.sounds.get(g.profile.id, id);
            if (!sound) return res.status(404).end();
            return sendFile(res, g.sb.sounds.filePath(g.profile.id, sound), sound.mime);
        } catch (err) {
            logger.warn(`${LOG} sound preview failed`, { error: err?.message });
            if (!res.headersSent) res.status(500).end();
        }
        return undefined;
    });

    // ── the Media Share page: sound bites and the status widget ──
    async function mediaProfile(req, res) {
        setOverlayHeaders(res);
        const key = String(req.params.key || '');
        if (!isMediaKeyShape(key)) return null;
        const sb = await getSb();
        if (!sb.community) return null;
        const pid = await sb.community.media.profileForKey(key);
        return pid ? { sb, pid } : null;
    }
    router.get('/stream/bot/overlay/mediashare/:key/sound/:id', fileLimiter, async (req, res) => {
        try {
            const hit = await mediaProfile(req, res);
            const id = String(req.params.id || '');
            if (!hit || !SOUND_ID.test(id)) return res.status(404).end();
            const sound = await hit.sb.sounds.get(hit.pid, id);
            if (!sound) return res.status(404).end();
            return sendFile(res, hit.sb.sounds.filePath(hit.pid, sound), sound.mime);
        } catch (err) {
            logger.warn(`${LOG} media sound failed`, { error: err?.message });
            if (!res.headersSent) res.status(500).end();
        }
        return undefined;
    });
    router.get('/stream/bot/overlay/mediashare/:key/status', pageLimiter, async (req, res) => {
        try {
            const hit = await mediaProfile(req, res);
            if (!hit) return res.status(404).type('text/plain').send('This address is not in use. Copy the current one from Studio Web, Text to speech.');
            return res.render('stream-bot/tts-status-overlay', {});
        } catch (err) {
            logger.warn(`${LOG} status page failed`, { error: err?.message });
            if (!res.headersSent) res.status(500).type('text/plain').send('Try again in a minute.');
        }
        return undefined;
    });

    // ── the Twitch extension panel (gap #70) ──
    const EXT_METHODS = 'GET, POST, OPTIONS';
    router.options(['/stream/bot/api/ext/tts/config', '/stream/bot/api/ext/tts/send'], extPreflight(EXT_METHODS));
    async function extContext(req, res) {
        const t = extToken(req, res, { verify: ext, methods: EXT_METHODS });
        if (!t) return null;
        const sb = await getSb();
        const profile = await linkedProfile(sb, t.channelId);
        const room = profile ? null : example.get(t.channelId);   // example data for Twitch's reviewers
        if (!room && (!profile || !sb.tts)) { res.status(404).json({ ok: false, error: 'not_set_up', message: 'This channel does not use CertiFried text to speech.' }); return null; }
        const s = ttsPlusOf(profile);
        return { sb, profile, room, s, t, on: room ? room.on.tts : s.enabled && s.sources.extension.on };
    }
    router.get('/stream/bot/api/ext/tts/config', extLimiter, async (req, res) => {
        try {
            const c = await extContext(req, res);
            if (!c) return undefined;
            const { sb, profile, room, s, t, on } = c;
            if (!on) return res.json({ ok: true, enabled: false });
            if (room) return res.json(room.ttsConfig(t));
            const lib = await sb.tts.libraryFor(profile, s);
            let balance = null;
            let currency = 'points';
            try { currency = (await sb.viewers?.service?.settingsFor(profile.id))?.currency || 'points'; } catch { /* default */ }
            if (t.userId) {
                const v = await sb.viewers?.vstore?.byAccount(profile.id, 'twitch', t.userId).catch(() => null);
                balance = v ? v.points : null;
            }
            return res.json({
                ok: true, enabled: true, needsIdentity: !t.userId, known: balance != null, balance, currency,
                cost: s.sources.extension.cost, premiumCost: s.sources.extension.premiumCost, caps: { chars: s.caps.chars, voices: s.caps.voices, sounds: s.caps.sounds },
                voices: lib.voices.filter((v) => v.on).map((v) => ({ tag: v.tag, label: v.label, premium: v.premium, isDefault: v.id === lib.defaultVoice })),
                sounds: lib.sounds.filter((x) => x.on).map((x) => x.tag), review: s.review.approval !== 'none' || s.review.holdSec > 0,
            });
        } catch (err) {
            logger.warn(`${LOG} ext config failed`, { error: err?.message });
            if (!res.headersSent) res.status(500).json({ ok: false, error: 'server_error' });
        }
        return undefined;
    });
    router.post('/stream/bot/api/ext/tts/send', extLimiter, express.json({ limit: '4kb' }), async (req, res) => {
        try {
            const c = await extContext(req, res);
            if (!c) return undefined;
            const { sb, profile, room, s, t, on } = c;
            if (!on) return res.status(409).json({ ok: false, error: 'off', message: 'Text to speech from this panel is switched off.' });
            if (!t.userId) return res.status(403).json({ ok: false, error: 'needs_identity', message: 'Share your Twitch identity with the panel so your points can be used.' });
            if (room) { const r = await room.send(t, { text: req.body?.text, voice: String(req.body?.voice || '') }); return res.status(r.ok ? 200 : 409).json(r); }
            const text = String(req.body?.text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, s.caps.chars);
            if (!text) return res.status(400).json({ ok: false, error: 'invalid', message: 'Type a message.' });
            const lib = await sb.tts.libraryFor(profile, s);
            const voice = String(req.body?.voice || '').toLowerCase();
            if (voice && !lib.byTag(voice)) return res.status(400).json({ ok: false, error: 'invalid', message: 'Pick one of the voices in the list.' });
            const viewer = await sb.viewers?.vstore?.byAccount(profile.id, 'twitch', t.userId).catch(() => null);
            if (!viewer) return res.status(409).json({ ok: false, error: 'unknown_viewer', message: 'Say something in chat first, so CertiFried knows you.' });
            // Who moderates here is what Twitch says now. The viewer's record is as old as their last chat line: somebody who was a
            // moderator then does not skip the check today.
            const roles = ['broadcaster', 'moderator'].includes(t.role) ? [t.role] : (viewer.roles || []).filter((r) => !['broadcaster', 'moderator'].includes(r));
            const r = await sb.tts.accept(profile, { source: 'extension', platform: 'twitch', channelId: String(t.channelId),
                user: { id: String(t.userId), login: viewer.login, name: viewer.name, roles }, text: voice ? `${voice}: ${text}` : text });
            if (!r.ok) {
                const msg = { points: r.error, blocked: 'That message cannot be read.', full: 'The queue is full. Try again in a minute.', off: 'Text to speech is switched off.' }[r.reason] || 'That message cannot be read.';
                return res.status(409).json({ ok: false, error: r.reason, message: msg.charAt(0).toUpperCase() + msg.slice(1) });
            }
            const after = await sb.viewers?.vstore?.byAccount(profile.id, 'twitch', t.userId).catch(() => null);
            return res.json({ ok: true, status: r.status, cost: r.cost, balance: after ? after.points : null });
        } catch (err) {
            logger.warn(`${LOG} ext send failed`, { error: err?.message });
            if (!res.headersSent) res.status(500).json({ ok: false, error: 'server_error' });
        }
        return undefined;
    });

    return router;
}

export default createTtsRouter();
