/*
 * Studio Web Wave C (2026-11-23, wave-c-report.md): channel points and viewer effects. Pages (signed in; their scripts read the
 * API below), the public Effect board, and the API (runs in the bot process: cf-edge sends /stream/bot/api there).
 *
 *   Pages
 *     GET /studio/web/effects        the Effect board: open / pause / close, the queue with refunds, the effects, the log (72 h)
 *     GET /studio/web/rewards        channel point rewards on Twitch and Kick: create, change, delete; rules and groups
 *     GET /studio/web/votes          the game vote (!gamevote) and native YouTube polls
 *     GET /studio/web/game-bridge    how desktop Studio reaches game servers, emulators and game mods, and what it reports now
 *     GET /stream/bot/page/:key/effects   the public board: no sign-in, read-only, only while the public channel page and the
 *                                    board's "list it on the public page" are on and it has effects. Everyone can see it, YouTube
 *                                    viewers too.
 *   API (session; 401 JSON without one; CSRF on writes through the site's middleware and /js/csrf.js)
 *     GET  /stream/bot/api/effects                         board settings, effect list, live view, automations, rewards to link
 *     PUT  /stream/bot/api/effects/board                   board settings
 *     PUT  /stream/bot/api/effects/list                    the effect list { effects }
 *     POST /stream/bot/api/effects/control                 { what: open | close | pause | resume | clear }
 *     POST /stream/bot/api/effects/test/:effectId          run one now, free (the streamer's test)
 *     GET  /stream/bot/api/effects/log                     requests in the last 72 hours
 *     POST /stream/bot/api/effects/requests/:id/refund     a waiting request, or one that ran (loyalty points, 72 h)
 *     POST /stream/bot/api/effects/requests/:id/replay     run it again, free
 *     POST /stream/bot/api/effects/:effectId/reward/:platform   make a channel point reward for the effect and link it
 *     GET  /stream/bot/api/rewards                         both platforms' rewards, the rules, and what each sign-in allows
 *     POST /stream/bot/api/rewards/:platform               create          PATCH|DELETE /stream/bot/api/rewards/:platform/:id
 *     POST /stream/bot/api/rewards/:platform/:id/copy      another app's reward made again by CertiFried, switched off; automations
 *                                                          that waited for the first answer to both
 *     PUT  /stream/bot/api/rewards-rules                   the rules, groups and the chat switch
 *     POST /stream/bot/api/rewards-groups/:group           { on } switch a group now
 *     GET  /stream/bot/api/votes                           the game vote and the YouTube poll state
 *     POST /stream/bot/api/votes/game, /game/end, /youtube, /youtube/end
 *     GET  /stream/bot/api/game-bridge                     which connected Studio can do what (capabilities only)
 *
 * A missing permission never fails silently: the Twitch reward routes check the Stream bot grant for channel:manage:redemptions
 * (channel-grant.js) and answer 409 with "Reconnect Twitch to enable channel point rewards"; Kick answers come from the channel
 * bot sign-in check. No profile id is read from a request. Rate limits per user: reads 60 a minute, saves 30. Literal paths
 * before /:param; no router.use. Tested in tests/wave-c-routes.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import realPool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { profileByPageKey } from '../../core/stream-bot/channel-basics/public-page.js';
import { grantFor, RECONNECT_HREF } from '../../core/stream-bot/channel-grant.js';
import { reconnectPrompt } from '../../core/stream-bot/scope-plan.js';
import { boardOf, rulesOf, EFFECT_LIMITS, RULE_MODES, VOTE_LIMITS } from '../../core/stream-bot/effects/settings.js';
import { REWARD_LIMITS, followReward } from '../../core/stream-bot/effects/rewards.js';
import { YT_EFFECTS_REPLY } from '../../core/stream-bot/effects/board.js';

const LOG = '[StudioWebEffects]';
const DASHBOARD_URL = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');
const PAGES = Object.freeze(['effects', 'rewards', 'votes', 'game-bridge']);
const REWARDS_SCOPE = 'channel:manage:redemptions';
const KICK_REWARDS_SCOPE = 'channel:rewards:write';
const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);
const platformOf = (p) => (p === 'twitch' || p === 'kick' ? p : null);
const rewardIdOf = (v) => (/^[A-Za-z0-9-]{1,64}$/.test(String(v || '')) ? String(v) : null);

function needPage(req, res, next) {
    if (signedIn(req)) return next();
    const m = String(req.path || '').match(/^\/studio\/web\/([a-z-]+)$/);
    return res.redirect('/auth/discord?returnTo=' + encodeURIComponent(m && PAGES.includes(m[1]) ? `/studio/web/${m[1]}` : '/studio/web'));
}
function needApi(req, res, next) {
    if (signedIn(req)) return next();
    return res.status(401).json({ ok: false, error: 'signed_out', message: 'You are signed out. Sign in again and retry.' });
}

export function createEffectsRouter({ getSb = getStreamBot, db = realPool, limits = {} } = {}) {
    const router = express.Router();
    const lim = { read: 60, save: 30, page: 60, ...limits };
    const userKey = (req) => `u:${String(req.user?.id || 'anon')}`;
    const limiter = (max, message) => rateLimit({ windowMs: 60_000, max, standardHeaders: true, legacyHeaders: false, keyGenerator: userKey, message: { ok: false, error: 'rate_limited', message } });
    const readLimiter = limiter(lim.read, 'Too many requests. Wait a minute.');
    const saveLimiter = limiter(lim.save, 'Too many changes. Wait a minute.');
    const pageLimiter = rateLimit({ windowMs: 60_000, max: lim.page, standardHeaders: true, legacyHeaders: false });

    const route = (fn) => async (req, res) => {
        try {
            const sb = await getSb();
            if (!sb.effects) return res.status(503).json({ ok: false, error: 'not_loaded', message: 'The Effect board is not loaded on this server yet. Try again in a minute.' });
            const profile = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
            await fn(req, res, { sb, fx: sb.effects, profile: await fresh(sb, profile) });
        } catch (err) {
            logger.error(`${LOG} failed`, { path: req.path, method: req.method, error: err?.message });
            if (!res.headersSent) res.status(500).json({ ok: false, error: 'server_error', message: 'Something went wrong. Try again.' });
        }
        return undefined;
    };
    /** The profile with its settings as saved right now (ensureProfile may be cached). */
    async function fresh(sb, profile) { return (await sb.store.getProfile(profile.id).catch(() => null)) || profile; }
    const bad = (res, v, status = 400) => res.status(status).json({ ok: false, error: 'invalid', message: v.errors?.[0] || v.message || 'Check the form.', errors: v.errors || [] });

    /** What the reward sign-ins allow: { twitch: { ok, message, reconnectHref, prompt }, kick: {...} } (null when that platform is not linked). */
    async function abilities(sb, profile) {
        const chans = await sb.store.listChannels(profile.id);
        const out = { twitch: null, kick: null };
        const tw = chans.find((c) => c.platform === 'twitch');
        if (tw) {
            const g = await grantFor({ store: sb.store, broadcasterId: tw.platform_user_id, scope: REWARDS_SCOPE });
            const grant = await sb.store.getTwitchGrant(profile.id).catch(() => null);
            out.twitch = { ok: g.ok, state: g.state, message: g.ok ? null : (reconnectPrompt('twitch', 'channel point rewards', REWARDS_SCOPE, grant?.scopes) || g.message), reconnectHref: RECONNECT_HREF };
        }
        if (chans.some((c) => c.platform === 'kick')) out.kick = { ok: true, message: null, reconnectHref: '/tokes-bot/auth/kick?returnTo=/stream/bot/connections' };
        return out;
    }

    // ── pages ──
    for (const p of PAGES) {
        router.get(`/studio/web/${p}`, needPage, (req, res) => {
            try {
                res.setHeader('Cache-Control', 'no-store');
                res.render(`studio-web-${p}`, { user: req.user, site: DASHBOARD_URL, limits: { effects: EFFECT_LIMITS, rewards: REWARD_LIMITS, votes: VOTE_LIMITS }, ruleModes: RULE_MODES });
            } catch (err) {
                logger.error(`${LOG} page failed`, { page: p, error: err?.message });
                if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user, error: 'This Studio Web page could not be loaded. Try again in a minute.' });
            }
        });
    }

    // ── the public board ──
    router.get('/stream/bot/page/:key/effects', pageLimiter, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
        res.setHeader('Referrer-Policy', 'no-referrer');
        try {
            const sb = await getSb();
            const profile = await profileByPageKey(db, String(req.params.key), sb.store.prefix || 'stream_bot_');
            const { board, effects } = profile ? boardOf(profile) : { board: null, effects: [] };
            if (!profile || !board?.publicBoard || !effects.length || !sb.effects) return res.status(404).render('error-tailwind', { user: req.user || null, error: 'This page does not exist or is switched off.' });
            const live = sb.effects.view(profile);
            const chans = await sb.store.listChannels(profile.id);
            const view = {
                name: profile.displayName || chans[0]?.display_name || chans[0]?.login || 'This channel',
                pageUrl: `${DASHBOARD_URL}/stream/bot/page/${encodeURIComponent(String(req.params.key))}`,
                open: board.on && !board.paused, paused: board.paused, on: board.on, when: board.when, command: board.command,
                surprise: board.surprise.on ? board.surprise.price : null,
                effects: live.effects.filter((e) => e.enabled && e.visible).map((e) => ({ key: e.key, name: e.name, description: e.description, price: e.pointsOn ? e.price : null, reward: e.reward,
                    options: e.options, maxQuantity: e.maxQuantity, cooldownLeft: e.cooldownLeft, available: e.selectable && !(e.sessionMax && e.usedThisStream >= e.sessionMax) })),
                queued: live.queue.length + (live.running ? 1 : 0),
                youtubeLinked: chans.some((c) => c.platform === 'youtube'), youtubeNote: YT_EFFECTS_REPLY,
            };
            return res.render('stream-bot-public-effects', { user: req.user || null, view });
        } catch (err) {
            logger.error(`${LOG} public board failed`, { error: err?.message });
            if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user || null, error: 'This page could not be loaded. Try again in a minute.' });
        }
        return undefined;
    });

    // ── the Effect board ──
    router.get('/stream/bot/api/effects', needApi, readLimiter, route(async (req, res, { sb, fx, profile }) => {
        const { board, effects } = boardOf(profile);
        const automations = (await sb.store.listAutomations(profile.id)).map((a) => ({ id: a.id, name: a.name, enabled: !!a.enabled }));
        const pp = profile.settings?.publicPage;
        res.json({
            ok: true, board, effects, live: fx.view(profile), automations, limits: EFFECT_LIMITS, tablesReady: fx.tablesReady,
            publicUrl: pp?.public === true && pp.key ? `${DASHBOARD_URL}/stream/bot/page/${pp.key}/effects` : null,
            studio: { connected: sb.hub.hasDevice(profile.id, 'studio'), games: sb.hub.hasDevice(profile.id, 'studio', 'gameserver') },
            youtubeNote: YT_EFFECTS_REPLY,
        });
    }));
    router.put('/stream/bot/api/effects/board', needApi, saveLimiter, route(async (req, res, { fx, profile }) => {
        const v = await fx.saveBoard(profile, req.body || {});
        if (!v.ok) return bad(res, v);
        return res.json({ ok: true, board: v.value });
    }));
    router.put('/stream/bot/api/effects/list', needApi, saveLimiter, route(async (req, res, { sb, fx, profile }) => {
        const ids = new Set((await sb.store.listAutomations(profile.id)).map((a) => Number(a.id)));
        const v = await fx.saveEffects(profile, Array.isArray(req.body?.effects) ? req.body.effects : [], { automationIds: ids });
        if (!v.ok) return bad(res, v);
        logger.info(`${LOG} effects saved`, { profileId: profile.id, count: v.value.length });
        return res.json({ ok: true, effects: v.value });
    }));
    router.post('/stream/bot/api/effects/control', needApi, saveLimiter, route(async (req, res, { fx, profile }) => {
        const what = String(req.body?.what || '');
        if (!['open', 'close', 'pause', 'resume', 'clear'].includes(what)) return res.status(400).json({ ok: false, error: 'invalid', message: 'Choose open, close, pause, resume or clear.' });
        const r = await fx.control(profile, what, 'you (Studio Web)');
        return r.ok ? res.json({ ok: true, message: r.detail }) : res.status(400).json({ ok: false, error: 'failed', message: r.error });
    }));
    router.get('/stream/bot/api/effects/log', needApi, readLimiter, route(async (req, res, { fx, profile }) => {
        res.json({ ok: true, requests: await fx.log(profile, { hours: 72, limit: 100, status: ['queued', 'running', 'done', 'refunded', 'failed'].includes(req.query.status) ? req.query.status : '' }) });
    }));
    router.post('/stream/bot/api/effects/test/:effectId', needApi, saveLimiter, route(async (req, res, { fx, profile }) => {
        const id = String(req.params.effectId || '');
        if (!/^[a-f0-9]{12}$/.test(id)) return res.status(404).json({ ok: false, error: 'not_found', message: 'That effect does not exist.' });
        const r = await fx.test(profile, id, { option: String(req.body?.option || '').slice(0, 40), quantity: Math.min(EFFECT_LIMITS.quantity, Math.max(1, Number(req.body?.quantity) || 1)) });
        return r.ok ? res.json({ ok: true, id: r.id, position: r.position }) : res.status(409).json({ ok: false, error: r.code || 'refused', message: r.message });
    }));
    router.post('/stream/bot/api/effects/requests/:id/refund', needApi, saveLimiter, route(async (req, res, { fx, profile }) => {
        const r = await fx.board.refund(profile, String(req.params.id).slice(0, 24), 'you (Studio Web)');
        return r.ok ? res.json({ ok: true }) : res.status(409).json({ ok: false, error: 'refused', message: r.error || r.detail || 'It could not be refunded.' });
    }));
    router.post('/stream/bot/api/effects/requests/:id/replay', needApi, saveLimiter, route(async (req, res, { fx, profile }) => {
        const r = await fx.board.replay(profile, String(req.params.id).slice(0, 24), 'you (Studio Web)');
        return r.ok ? res.json({ ok: true, id: r.id }) : res.status(409).json({ ok: false, error: 'refused', message: r.error || r.message || 'It could not be replayed.' });
    }));
    router.post('/stream/bot/api/effects/:effectId/reward/:platform', needApi, saveLimiter, route(async (req, res, { sb, fx, profile }) => {
        const platform = platformOf(req.params.platform);
        const { effects } = boardOf(profile);
        const effect = effects.find((e) => e.id === String(req.params.effectId));
        if (!platform || !effect) return res.status(404).json({ ok: false, error: 'not_found', message: 'That effect does not exist.' });
        const ab = (await abilities(sb, profile))[platform];
        if (!ab) return res.status(400).json({ ok: false, error: 'no_channel', message: `Link a ${platform === 'kick' ? 'Kick' : 'Twitch'} channel on Connections first.` });
        if (!ab.ok) return res.status(409).json({ ok: false, error: 'scope_missing', message: ab.message, reconnectHref: ab.reconnectHref });
        const r = await fx.rewards.create(profile, platform, {
            title: String(req.body?.title || effect.name).slice(0, REWARD_LIMITS[platform].title), cost: Number(req.body?.cost) || Math.max(1, effect.price || 100),
            prompt: effect.description || `Starts "${effect.name}" on stream.`, userInput: effect.options.length > 0, skipQueue: false, enabled: true,
        });
        if (!r.ok) return res.status(r.status || 400).json({ ok: false, error: r.error, message: r.message, reconnectHref: r.reconnectHref });
        const list = effects.map((e) => (e.id === effect.id ? { ...e, [platform === 'kick' ? 'kickRewardId' : 'twitchRewardId']: r.reward.id } : e));
        const v = await fx.saveEffects(profile, list);
        if (!v.ok) return bad(res, v);
        return res.json({ ok: true, reward: r.reward });
    }));

    // ── channel point rewards ──
    router.get('/stream/bot/api/rewards', needApi, readLimiter, route(async (req, res, { sb, fx, profile }) => {
        const ab = await abilities(sb, profile);
        const lists = await fx.rewards.list(profile);
        if (ab.twitch && !ab.twitch.ok && lists.twitch && !lists.twitch.ok) lists.twitch.message = ab.twitch.message;
        res.json({ ok: true, abilities: ab, twitch: lists.twitch, kick: lists.kick, rules: rulesOf(profile), limits: REWARD_LIMITS, modes: RULE_MODES });
    }));
    router.put('/stream/bot/api/rewards-rules', needApi, saveLimiter, route(async (req, res, { fx, profile }) => {
        const v = await fx.saveRules(profile, req.body || {});
        if (!v.ok) return bad(res, v);
        return res.json({ ok: true, rules: v.value });
    }));
    router.post('/stream/bot/api/rewards-groups/:group', needApi, saveLimiter, route(async (req, res, { fx, profile }) => {
        const g = String(req.params.group || '').toLowerCase();
        if (!/^[a-z0-9_-]{1,30}$/.test(g)) return res.status(404).json({ ok: false, error: 'not_found', message: 'That group does not exist.' });
        const r = await fx.setGroup(profile, g, req.body?.on === true || req.body?.on === 'true');
        return r.ok ? res.json({ ok: true, message: r.detail, failed: r.failed }) : res.status(400).json({ ok: false, error: 'failed', message: r.error });
    }));
    async function rewardGate(sb, profile, platform, res) {
        const ab = (await abilities(sb, profile))[platform];
        if (!ab) { res.status(400).json({ ok: false, error: 'no_channel', message: `Link a ${platform === 'kick' ? 'Kick' : 'Twitch'} channel on Connections first.` }); return false; }
        if (!ab.ok) { res.status(409).json({ ok: false, error: 'scope_missing', message: ab.message, reconnectHref: ab.reconnectHref }); return false; }
        return true;
    }
    router.post('/stream/bot/api/rewards/:platform', needApi, saveLimiter, route(async (req, res, { sb, fx, profile }) => {
        const platform = platformOf(req.params.platform);
        if (!platform) return res.status(404).json({ ok: false, error: 'not_found', message: 'Twitch or Kick only.' });
        if (!(await rewardGate(sb, profile, platform, res))) return undefined;
        const r = await fx.rewards.create(profile, platform, req.body || {});
        if (!r.ok) return res.status(r.status || 400).json({ ok: false, error: r.error, message: r.message, errors: r.errors, reconnectHref: r.reconnectHref });
        return res.json({ ok: true, reward: r.reward });
    }));
    router.post('/stream/bot/api/rewards/:platform/:id/copy', needApi, saveLimiter, route(async (req, res, { sb, fx, profile }) => {
        const platform = platformOf(req.params.platform);
        const id = rewardIdOf(req.params.id);
        if (!platform || !id) return res.status(404).json({ ok: false, error: 'not_found', message: 'That reward does not exist.' });
        if (!(await rewardGate(sb, profile, platform, res))) return undefined;
        const r = await fx.rewards.copy(profile, platform, id);
        if (!r.ok) return res.status(r.status || 400).json({ ok: false, error: r.error, message: r.message, errors: r.errors, reconnectHref: r.reconnectHref });
        const { changed, tied } = await followReward(sb.store, profile.id, id, String(r.reward.id), { also: true });
        return res.json({ ok: true, reward: r.reward, automations: changed, tied });
    }));
    router.patch('/stream/bot/api/rewards/:platform/:id', needApi, saveLimiter, route(async (req, res, { sb, fx, profile }) => {
        const platform = platformOf(req.params.platform);
        const id = rewardIdOf(req.params.id);
        if (!platform || !id) return res.status(404).json({ ok: false, error: 'not_found', message: 'That reward does not exist.' });
        if (!(await rewardGate(sb, profile, platform, res))) return undefined;
        const r = await fx.rewards.update(profile, platform, id, req.body || {});
        return r.ok ? res.json({ ok: true }) : res.status(r.status || 400).json({ ok: false, error: r.error, message: r.message, errors: r.errors, reconnectHref: r.reconnectHref });
    }));
    router.delete('/stream/bot/api/rewards/:platform/:id', needApi, saveLimiter, route(async (req, res, { sb, fx, profile }) => {
        const platform = platformOf(req.params.platform);
        const id = rewardIdOf(req.params.id);
        if (!platform || !id) return res.status(404).json({ ok: false, error: 'not_found', message: 'That reward does not exist.' });
        if (!(await rewardGate(sb, profile, platform, res))) return undefined;
        const r = await fx.rewards.remove(profile, platform, id);
        if (!r.ok) return res.status(r.status || 400).json({ ok: false, error: r.error, message: r.message, reconnectHref: r.reconnectHref });
        // An effect linked to the deleted reward is unlinked.
        const { effects } = boardOf(profile);
        const key = platform === 'kick' ? 'kickRewardId' : 'twitchRewardId';
        const other = platform === 'kick' ? 'twitchRewardId' : 'kickRewardId';
        if (effects.some((e) => e[key] === id)) await fx.saveEffects(profile, effects.map((e) => (e[key] === id ? { ...e, [key]: null, pointsOn: e.pointsOn || !e[other] } : e)));
        return res.json({ ok: true });
    }));

    // ── votes ──
    router.get('/stream/bot/api/votes', needApi, readLimiter, route(async (req, res, { sb, fx, profile }) => {
        const yt = sb.youtube?.service || null;
        const ytStatus = yt ? yt.status(profile.id) : null;
        res.json({ ok: true, game: fx.votes.view(profile), limits: VOTE_LIMITS,
            youtube: yt ? { linked: !!ytStatus?.channels?.length, live: !!ytStatus?.channels?.some((c) => c.live), poll: yt.openPoll?.(profile.id) || null } : { linked: false, live: false, poll: null, off: true } });
    }));
    router.post('/stream/bot/api/votes/game', needApi, saveLimiter, route(async (req, res, { fx, profile }) => {
        const r = await fx.startVote(profile, req.body || {});
        return r.ok ? res.json({ ok: true, id: r.id }) : bad(res, r, 409);
    }));
    router.post('/stream/bot/api/votes/game/end', needApi, saveLimiter, route(async (req, res, { fx, profile }) => {
        const r = await fx.endVote(profile, req.body?.status);
        return r.ok ? res.json({ ok: true, winner: r.winner }) : res.status(409).json({ ok: false, error: 'none', message: r.error });
    }));
    router.post('/stream/bot/api/votes/youtube', needApi, saveLimiter, route(async (req, res, { sb, profile }) => {
        const yt = sb.youtube?.service;
        if (!yt?.createPoll) return res.status(409).json({ ok: false, error: 'no_youtube', message: 'YouTube is not set up on this server.' });
        const question = String(req.body?.question || '').trim().slice(0, 100);
        const choices = (Array.isArray(req.body?.choices) ? req.body.choices : String(req.body?.choices || '').split(/\r?\n/)).map((x) => String(x).trim().slice(0, 35)).filter(Boolean);
        if (!question) return res.status(400).json({ ok: false, error: 'invalid', message: 'Enter the question.' });
        if (choices.length < 2 || choices.length > 4) return res.status(400).json({ ok: false, error: 'invalid', message: 'A YouTube poll has 2 to 4 choices.' });
        const r = await yt.createPoll({ profileId: profile.id, question, options: choices });
        return r.ok ? res.json({ ok: true }) : res.status(409).json({ ok: false, error: 'refused', message: `YouTube: ${r.error}` });
    }));
    router.post('/stream/bot/api/votes/youtube/end', needApi, saveLimiter, route(async (req, res, { sb, profile }) => {
        const yt = sb.youtube?.service;
        if (!yt?.closePoll) return res.status(409).json({ ok: false, error: 'no_youtube', message: 'YouTube is not set up on this server.' });
        const r = await yt.closePoll({ profileId: profile.id });
        return r.ok ? res.json({ ok: true }) : res.status(409).json({ ok: false, error: 'refused', message: `YouTube: ${r.error}` });
    }));

    // ── the game bridge (desktop Studio) ──
    router.get('/stream/bot/api/game-bridge', needApi, readLimiter, route(async (req, res, { sb, profile }) => {
        const has = (cap) => sb.hub.hasDevice(profile.id, 'studio', cap);
        res.json({ ok: true, studio: has(null), gameserver: has('gameserver'), emulator: has('emulator'), gameconnector: has('gameconnector') });
    }));

    return router;
}

export default createEffectsRouter();
