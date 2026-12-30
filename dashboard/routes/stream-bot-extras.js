/*
 * Stream bot wave 3 dashboard (core/stream-bot/extras): the More games page and two overlay helpers.
 *
 *   GET  /stream/bot/community/more              auctions, emote bingo, vote kick, extra currencies, emote combos; what runs now
 *   POST /stream/bot/api/extras/settings         save them (core/stream-bot/extras/settings.js validateExtras)
 *   POST /stream/bot/api/extras/commands         add the chat commands as automations (switched off)
 *   GET  /stream/bot/api/extras/status           { auction, bingo } that run now
 *   POST /stream/bot/api/extras/auction/open     { item, seconds }     .../auction/close (the highest bid that can still pay wins)
 *   POST /stream/bot/api/extras/bingo/start      { prize }             .../bingo/stop      each is said in Twitch and Kick chat
 *   POST /stream/bot/api/overlays/:id/look       { look } apply a ready-made look (core/stream-bot/overlays/gallery.js) and save
 *   POST /stream/bot/api/overlays/:id/boss       { action: 'reset' } a Stream Boss starts again with the first boss
 * Session only, the signed-in user's own profile; CSRF on writes (global middleware). Literal paths before /:id paths.
 * Wave 4b's pages (viewer groups, phone decks, custom widget frames, the widgets owner page) are mounted from here as well:
 * dashboard/routes/stream-bot-wave4b.js.
 */
import express from 'express';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { validateExtras, extrasWithDefaults, LIMITS } from '../../core/stream-bot/extras/settings.js';
import { extraDrafts, seedExtraCommands } from '../../core/stream-bot/extras/seed.js';
import { madeList } from '../../core/stream-bot/ready-made.js';
import { applyLook } from '../../core/stream-bot/overlays/gallery.js';
import { validateConfig } from '../../core/stream-bot/overlays/config.js';
import wave4bRouter from './stream-bot-wave4b.js';

const router = express.Router();
const LOG = '[StreamBotExtras]';
const json = express.json({ limit: '16kb' });
const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);
const idOf = (v) => (/^\d{1,15}$/.test(String(v ?? '')) ? Number(v) : null);

function needPage(req, res, next) {
    if (signedIn(req)) return next();
    return res.redirect('/auth/discord?returnTo=' + encodeURIComponent('/stream/bot/community/more'));
}
function needApi(req, res, next) {
    if (signedIn(req)) return next();
    return res.status(401).json({ ok: false, error: 'You are signed out. Sign in again and retry.' });
}
const apiRoute = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (err) {
        logger.error(`${LOG} api failed`, { path: req.path, method: req.method, error: err?.message });
        if (!res.headersSent) res.status(500).json({ ok: false, error: 'Something went wrong. Try again.' });
    }
};
async function load(req) {
    const sb = await getStreamBot();
    const profile = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
    return { sb, profile, x: sb.extras || null };
}
const commandState = async (sb, profile, settings) => madeList(extraDrafts(settings), await sb.store.listAutomations(profile.id));

router.get('/stream/bot/community/more', needPage, async (req, res) => {
    try {
        const { sb, profile, x } = await load(req);
        const settings = x ? await x.games.settingsOf(profile.id) : extrasWithDefaults(null);
        let currency = 'points';
        try { currency = (await sb.viewers?.service?.settingsFor(profile.id))?.currency || 'points'; } catch { /* default */ }
        res.render('stream-bot/community-more', {
            user: req.user, active: 'community', section: 'more', ready: !!x, currenciesReady: !!(x && await x.cstore.available()),
            settings, limits: LIMITS, currency, status: x ? x.games.status(profile.id) : { auction: null, bingo: null },
            commands: await commandState(sb, profile, settings),
        });
    } catch (err) {
        logger.error(`${LOG} page failed`, { error: err?.message });
        if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user, error: 'The More games page could not be loaded. Try again in a minute.' });
    }
});

router.post('/stream/bot/api/extras/settings', needApi, json, apiRoute(async (req, res) => {
    const { profile, x } = await load(req);
    if (!x) return res.status(503).json({ ok: false, error: 'This starts after the next CertiFried update.' });
    const v = validateExtras(req.body || {});
    if (!v.ok) return res.status(400).json({ ok: false, errors: v.errors });
    await x.games.saveSettings(profile.id, v.value);
    res.json({ ok: true, settings: await x.games.settingsOf(profile.id) });
}));

router.post('/stream/bot/api/extras/commands', needApi, apiRoute(async (req, res) => {
    const { sb, profile, x } = await load(req);
    if (!x) return res.status(503).json({ ok: false, error: 'This starts after the next CertiFried update.' });
    const settings = await x.games.settingsOf(profile.id);
    const r = await seedExtraCommands(sb.store, profile.id, settings);
    res.json({ ok: true, ...r, commands: await commandState(sb, profile, settings) });
}));

router.get('/stream/bot/api/extras/status', needApi, apiRoute(async (req, res) => {
    const { profile, x } = await load(req);
    res.json({ ok: true, status: x ? x.games.status(profile.id) : { auction: null, bingo: null } });
}));
const LIVE = {
    'auction/open': (games, profile, req) => games.openAuction(profile, { item: req.body?.item, seconds: req.body?.seconds }, req.user.global_name || req.user.username || undefined),
    'auction/close': (games, profile) => games.closeAuction(profile),
    'bingo/start': (games, profile, req) => games.startBingo(profile, { prize: req.body?.prize }),
    'bingo/stop': (games, profile) => games.stopBingo(profile),
};
for (const [path, act] of Object.entries(LIVE)) {
    router.post(`/stream/bot/api/extras/${path}`, needApi, json, apiRoute(async (req, res) => {
        const { profile, x } = await load(req);
        if (!x) return res.status(503).json({ ok: false, error: 'This starts after the next CertiFried update.' });
        const r = await act(x.games, profile, req);
        res.status(r.ok ? 200 : 409).json({ ok: r.ok, error: r.error, message: r.text, status: x.games.status(profile.id) });
    }));
}

router.post('/stream/bot/api/overlays/:id/look', needApi, json, apiRoute(async (req, res) => {
    const id = idOf(req.params.id);
    const { sb, profile } = await load(req);
    const ov = sb.overlays;
    const o = id && ov ? await ov.ostore.get(profile.id, id) : null;
    if (!o) return res.status(404).json({ ok: false, error: 'That overlay does not exist.' });
    const next = applyLook(o.type, o.config, String(req.body?.look || ''));
    if (!next) return res.status(400).json({ ok: false, error: 'Pick one of the looks.' });
    const [mediaList, soundList] = await Promise.all([ov.media.list(profile.id), sb.sounds.list(profile.id).catch(() => [])]);
    const v = validateConfig(o.type, next, { mediaIds: new Set(mediaList.map((m) => m.id)), soundIds: new Set(soundList.map((x) => x.id)) });
    if (!v.ok) return res.status(400).json({ ok: false, error: v.errors.join(' ') });
    await ov.ostore.update(profile.id, o.id, { config: v.value });
    ov.service.invalidate(o.id, { profileId: profile.id }).catch(() => {});
    res.json({ ok: true });
}));

router.post('/stream/bot/api/overlays/:id/boss', needApi, json, apiRoute(async (req, res) => {
    const id = idOf(req.params.id);
    const { sb, profile } = await load(req);
    const ov = sb.overlays;
    const o = id && ov ? await ov.ostore.get(profile.id, id) : null;
    if (!o || o.type !== 'boss') return res.status(404).json({ ok: false, error: 'That Stream Boss does not exist.' });
    if (req.body?.action !== 'reset') return res.status(400).json({ ok: false, error: 'Nothing to do.' });
    const r = await ov.service.resetBoss(profile.id, o.id);
    if (!r.ok) return res.status(404).json({ ok: false, error: r.error });
    res.json({ ok: true, boss: r.boss });
}));

// Wave 4b (dashboard/routes/stream-bot-wave4b.js): viewer groups, phone decks, custom widget frames, the widgets owner page.
router.use(wave4bRouter);

export default router;
