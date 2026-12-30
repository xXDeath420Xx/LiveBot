/*
 * Studio Web Wave H (gap #60): the leaderboard and viewer card in the CertiFried Twitch extension panel (from its version 1.1.0 on).
 * Loyalty points and watch time only; no Bits anywhere. Off until the streamer switches it on, here or in the extension's config view
 * on Twitch (studio-web-ext-setup.js).
 *
 *   Page (signed in)
 *     GET /studio/web/ext-board                 "Extension panel: leaderboard": switch, periods, lists, list size, warnings on cards
 *   API (session; 401 JSON without one; CSRF on writes through the site's middleware and /js/csrf.js)
 *     GET /stream/bot/api/ext-board              the settings, a preview of the first list and which version of the extension is out
 *     PUT /stream/bot/api/ext-board              save them
 *   Twitch extension (no session: the extension JWT in Authorization is the credential, checked with the extension secret by the
 *   same verifier as the Wave F text to speech panel; CORS only for https://<client id>.ext-twitch.tv; CSRF-exempt: no cookie)
 *     GET /stream/bot/api/ext/board/config       { enabled, periods[], kinds[], labels }
 *     GET /stream/bot/api/ext/board/leaders      ?period=stream|week|month|all&kind=points|watch → { list: [{ place, name, platform, value }] }
 *     GET /stream/bot/api/ext/board/me           the viewer's own card (needs the viewer to share their Twitch identity)
 *
 * The channel always comes from the token's channel_id, never from the query; the viewer from its user_id. No profile id is read
 * from a request. Lists carry a display name, the platform and the number only. Literal paths only; no router.use.
 * Rate limits: page and API per user (60 reads, 30 saves a minute); the extension per token and address (60 a minute).
 * Tested in tests/wave-h-ext-board.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../utils/logger.js';
import realPool from '../../utils/db.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { createExtVerifier } from '../../core/stream-bot/tts/ext.js';
import { extPreflight, extToken, linkedProfile } from '../../core/stream-bot/ext-panel/request.js';
import { extExample } from '../../core/stream-bot/ext-panel/example.js';
import { extRelease, extPageUrl } from '../../core/stream-bot/ext-panel/release.js';
import { BOARD_PERIODS, BOARD_KINDS, PERIOD_LABELS, KIND_LABELS, boardOf, cleanBoard, periodSince, createBoardReader } from '../../core/stream-bot/ext-board/index.js';
import { DEFAULT_IGNORE } from '../../core/stream-bot/viewers/settings.js';

const LOG = '[StudioWebExtBoard]';
const EXT_PATHS = ['/stream/bot/api/ext/board/config', '/stream/bot/api/ext/board/leaders', '/stream/bot/api/ext/board/me'];
const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);
const BOT_LOGINS = [process.env.TWITCH_BOT_USERNAME, process.env.TWITCH_USERNAME].filter(Boolean);

function needPage(req, res, next) {
    if (signedIn(req)) return next();
    return res.redirect('/auth/discord?returnTo=' + encodeURIComponent('/studio/web/ext-board'));
}
function needApi(req, res, next) {
    if (signedIn(req)) return next();
    return res.status(401).json({ ok: false, error: 'signed_out', message: 'You are signed out. Sign in again and retry.' });
}

export function createExtBoardRouter({ getSb = getStreamBot, db = realPool, limits = {}, verifyExt = null, example = extExample, release = extRelease, now = () => Date.now() } = {}) {
    const router = express.Router();
    const lim = { read: 60, save: 30, ext: 60, ...limits };
    const userKey = (req) => `u:${String(req.user?.id || 'anon')}`;
    const ipKey = (req) => req.headers['cf-connecting-ip'] || req.ip;
    const limiter = (max, message, keyGenerator = userKey) => rateLimit({ windowMs: 60_000, max, standardHeaders: true, legacyHeaders: false, keyGenerator, message: { ok: false, error: 'rate_limited', message } });
    const readLimiter = limiter(lim.read, 'Too many requests. Wait a minute.');
    const saveLimiter = limiter(lim.save, 'Too many changes. Wait a minute.');
    const extLimiter = limiter(lim.ext, 'Too many tries. Wait a minute.', (req) => `xb:${String(req.headers.authorization || '').slice(-40)}:${ipKey(req)}`);
    const ext = verifyExt || createExtVerifier();
    let reader = null;
    const readerOf = (sb) => (reader ||= createBoardReader({ db, prefix: sb.store?.prefix || 'stream_bot_', now }));

    async function excludeFor(sb, profileId) {
        let ignore = [...DEFAULT_IGNORE];
        try { ignore = (await sb.viewers?.service?.settingsFor(profileId))?.ignore || ignore; } catch { /* defaults */ }
        return [...BOT_LOGINS, ...ignore];
    }
    async function currencyOf(sb, profileId) {
        try { return (await sb.viewers?.service?.settingsFor(profileId))?.currency || 'points'; } catch { return 'points'; }
    }
    async function startedAt(sb, profileId) {
        try {
            const chans = (await sb.io?.channelsFor?.(profileId)) || [];
            for (const c of chans.filter((x) => x.platform === 'twitch')) {
                const i = await sb.io.streamInfo?.(profileId, { platform: 'twitch', channelId: c.platform_user_id });
                if (i?.live && i.startedAt) return i.startedAt;
            }
        } catch { /* not live */ }
        return null;
    }

    // ── the page ──
    router.get('/studio/web/ext-board', needPage, (req, res) => {
        try {
            res.setHeader('Cache-Control', 'no-store');
            res.render('studio-web-ext-board', { user: req.user, extUrl: extPageUrl(), periods: BOARD_PERIODS.map((k) => [k, PERIOD_LABELS[k]]), kinds: BOARD_KINDS.map((k) => [k, KIND_LABELS[k]]) });
        } catch (err) {
            logger.error(`${LOG} page failed`, { error: err?.message });
            if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user, error: 'This Studio Web page could not be loaded. Try again in a minute.' });
        }
    });

    // ── the streamer's settings ──
    const route = (fn) => async (req, res) => {
        try {
            const sb = await getSb();
            const p = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
            const profile = (await sb.store.getProfile(p.id).catch(() => null)) || p;
            await fn(req, res, { sb, profile });
        } catch (err) {
            logger.error(`${LOG} failed`, { path: req.path, method: req.method, error: err?.message });
            if (!res.headersSent) res.status(500).json({ ok: false, error: 'server_error', message: 'Something went wrong. Try again.' });
        }
        return undefined;
    };
    async function view(sb, profile) {
        const s = boardOf(profile);
        const chans = await sb.store.listChannels(profile.id).catch(() => []);
        let preview = [];
        try { preview = await readerOf(sb).leaders(profile.id, { kind: s.kinds[0], since: periodSince('all'), exclude: await excludeFor(sb, profile.id), limit: Math.min(5, s.size) }); } catch { preview = []; }
        return { ok: true, settings: s, twitchLinked: chans.some((c) => c.platform === 'twitch'), currency: await currencyOf(sb, profile.id), preview,
            labels: { periods: PERIOD_LABELS, kinds: KIND_LABELS }, release: await release.current() };
    }
    router.get('/stream/bot/api/ext-board', needApi, readLimiter, route(async (req, res, { sb, profile }) => res.json(await view(sb, profile))));
    router.put('/stream/bot/api/ext-board', needApi, saveLimiter, express.json({ limit: '4kb' }), route(async (req, res, { sb, profile }) => {
        const v = cleanBoard(req.body || {});
        if (!v.ok) return res.status(400).json({ ok: false, error: 'invalid', message: v.errors[0], errors: v.errors });
        await sb.store.setSettingsKey(profile.id, 'extBoard', v.value);
        const fresh = (await sb.store.getProfile(profile.id).catch(() => null)) || { ...profile, settings: { ...(profile.settings || {}), extBoard: v.value } };
        return res.json(await view(sb, fresh));
    }));

    // ── the extension ──
    router.options(EXT_PATHS, extPreflight('GET, OPTIONS'));
    async function extContext(req, res) {
        const t = extToken(req, res, { verify: ext, methods: 'GET, OPTIONS' });
        if (!t) return null;
        const sb = await getSb();
        const profile = await linkedProfile(sb, t.channelId);
        const room = profile ? null : example.get(t.channelId);   // example data for Twitch's reviewers
        if (!profile && !room) { res.status(404).json({ ok: false, error: 'not_set_up', message: 'This channel does not use the CertiFried leaderboard.' }); return null; }
        return { sb, profile, room, s: profile ? boardOf(profile) : { enabled: true }, t };
    }
    const extRoute = (fn) => async (req, res) => {
        try {
            const c = await extContext(req, res);
            if (!c) return undefined;
            if (!c.s.enabled) return res.json({ ok: true, enabled: false });
            return await fn(req, res, c);
        } catch (err) {
            logger.warn(`${LOG} extension request failed`, { path: req.path, error: err?.message });
            if (!res.headersSent) res.status(500).json({ ok: false, error: 'server_error' });
        }
        return undefined;
    };
    router.get('/stream/bot/api/ext/board/config', extLimiter, extRoute(async (req, res, { sb, profile, room, s, t }) => res.json(room ? room.boardConfig(t) : {
        ok: true, enabled: true, periods: s.periods, kinds: s.kinds, size: s.size, needsIdentity: !t.userId, currency: await currencyOf(sb, profile.id),
        labels: { periods: Object.fromEntries(s.periods.map((k) => [k, PERIOD_LABELS[k]])), kinds: Object.fromEntries(s.kinds.map((k) => [k, KIND_LABELS[k]])) },
        note: 'Lists show viewers seen in the period, ranked by their totals on this channel.',
    })));
    router.get('/stream/bot/api/ext/board/leaders', extLimiter, extRoute(async (req, res, { sb, profile, room, s }) => {
        if (room) return res.json(room.leaders({ period: String(req.query.period), kind: String(req.query.kind) }));
        const period = s.periods.includes(String(req.query.period)) ? String(req.query.period) : s.periods[0];
        const kind = s.kinds.includes(String(req.query.kind)) ? String(req.query.kind) : s.kinds[0];
        const since = periodSince(period, { now: now(), startedAt: period === 'stream' ? await startedAt(sb, profile.id) : null });
        const list = await readerOf(sb).leaders(profile.id, { kind, since, exclude: await excludeFor(sb, profile.id), limit: s.size });
        return res.json({ ok: true, period, kind, list: list.map(({ place, name, platform, value }) => ({ place, name, platform, value })) });
    }));
    router.get('/stream/bot/api/ext/board/me', extLimiter, extRoute(async (req, res, { sb, profile, room, s, t }) => {
        if (!t.userId) return res.status(403).json({ ok: false, error: 'needs_identity', message: 'Share your Twitch identity with the panel to see your card.' });
        if (room) return res.json(await room.card(t));
        const c = await readerOf(sb).card(profile.id, t.userId, { exclude: await excludeFor(sb, profile.id), warnings: s.showWarnings });
        if (!c) return res.json({ ok: true, known: false, message: 'Say something in chat first, so the channel knows you.' });
        let tier = null;
        try {
            const row = c.viewerRow;
            const t2 = await sb.economy?.loyalty?.tierOf?.(profile.id, { id: Number(row.id), personId: row.person_id == null ? null : Number(row.person_id) });
            tier = t2?.name || null;
        } catch { tier = null; }
        const card = { name: c.name, points: c.points, watchMinutes: c.watchMinutes, place: c.place, watchPlace: c.watchPlace, rank: c.rank, tier, firstSeenAt: c.firstSeenAt };
        if (s.showWarnings) card.warnings = c.warnings || 0;
        return res.json({ ok: true, known: true, currency: await currencyOf(sb, profile.id), card });
    }));

    return router;
}

export default createExtBoardRouter();
