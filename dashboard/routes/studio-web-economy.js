/*
 * Studio Web Wave G (2026-11-23, wave-g-report.md): point games and the economy. The page (signed in; its script reads the API
 * below) and the API (runs in the bot process: cf-edge sends /stream/bot/api there).
 *
 *   GET  /studio/web/economy                                  the page
 *   GET  /stream/bot/api/economy                              settings, the game fields, what is running, store items' delivery,
 *                                                             deliveries waiting, tier grants, the season pass leaders
 *   PUT  /stream/bot/api/economy                              save the settings (games, drops, tiers, reset, pass, link, trade)
 *   POST /stream/bot/api/economy/seed                         add the chat commands as switched-off automations (never twice)
 *   POST /stream/bot/api/economy/drop                         { amount } drop points in chat now
 *   POST /stream/bot/api/economy/pool/:action                 open { text } | close | settle { option } | cancel  (the bet pool)
 *   PUT  /stream/bot/api/economy/items/:id                    { delivery, restockTo, restockHours } a store item's delivery and refill
 *   POST /stream/bot/api/economy/deliveries/:id/:action       delivered | refund   (a store item waiting to be handed over)
 *   POST /stream/bot/api/economy/grants                       { login, platform, tier, days } give a loyalty tier
 *   DELETE /stream/bot/api/economy/grants/:id                 take it back
 *   POST /stream/bot/api/economy/season                       start a new season of the pass now
 *   POST /stream/bot/api/economy/reset                        { confirm: 'RESET', keepPercent } reset everyone's points now
 *   GET  /stream/bot/api/economy/inventory                    ?login=&platform= one viewer's inventory
 *
 * Session on every API route (401 JSON without one); CSRF on writes through the site's middleware and /js/csrf.js. No profile id
 * is read from a request. Rate limits per user: reads 60 a minute, saves 30. Literal paths before /:param; no router.use.
 * Loyalty points only: there is no route that buys points or turns them into anything else. Tested in tests/wave-g-routes.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { GAME_SPECS, GAME_KEYS, LIMITS, PASS_REWARD_KINDS } from '../../core/stream-bot/economy/settings.js';
import { ECONOMY_DRAFTS } from '../../core/stream-bot/economy/register.js';
import { DELIVERY } from '../../core/stream-bot/economy/store.js';
import { FISH_TIERS, fishExpectedReturn, TIER_BASES } from '../../core/stream-bot/economy/rules.js';
import { YT_POINTS_NOTE } from '../../core/stream-bot/youtube/policy.js';

const LOG = '[StudioWebEconomy]';
const DASHBOARD_URL = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');
const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);
const idOf = (v) => (/^\d{1,12}$/.test(String(v || '')) ? Number(v) : null);

function needPage(req, res, next) {
    if (signedIn(req)) return next();
    return res.redirect('/auth/discord?returnTo=' + encodeURIComponent('/studio/web/economy'));
}
function needApi(req, res, next) {
    if (signedIn(req)) return next();
    return res.status(401).json({ ok: false, error: 'signed_out', message: 'You are signed out. Sign in again and retry.' });
}

/** What the page needs to draw each game's form, without the settings. */
export function gameSpecsView() {
    return GAME_KEYS.map((k) => ({ key: k, label: GAME_SPECS[k].label, word: GAME_SPECS[k].word, help: GAME_SPECS[k].help, words: !!GAME_SPECS[k].words, questions: !!GAME_SPECS[k].questions,
        fields: GAME_SPECS[k].fields.map(([name, label, [min, max], def, unit]) => ({ name, label, min, max, def, unit, step: name === 'payout' ? 0.05 : 1 })) }));
}

export function createEconomyRouter({ getSb = getStreamBot, limits = {} } = {}) {
    const router = express.Router();
    const lim = { read: 60, save: 30, ...limits };
    const userKey = (req) => `u:${String(req.user?.id || 'anon')}`;
    const limiter = (max, message) => rateLimit({ windowMs: 60_000, max, standardHeaders: true, legacyHeaders: false, keyGenerator: userKey, message: { ok: false, error: 'rate_limited', message } });
    const readLimiter = limiter(lim.read, 'Too many requests. Wait a minute.');
    const saveLimiter = limiter(lim.save, 'Too many changes. Wait a minute.');

    const route = (fn) => async (req, res) => {
        try {
            const sb = await getSb();
            if (!sb.economy) return res.status(503).json({ ok: false, error: 'not_loaded', message: 'Points games are not loaded on this server yet. Try again in a minute.' });
            const profile = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
            await fn(req, res, { sb, eco: sb.economy, profile: (await sb.store.getProfile(profile.id).catch(() => null)) || profile });
        } catch (err) {
            logger.error(`${LOG} failed`, { path: req.path, method: req.method, error: err?.message });
            if (!res.headersSent) res.status(500).json({ ok: false, error: 'server_error', message: 'Something went wrong. Try again.' });
        }
        return undefined;
    };
    const bad = (res, message, status = 400, extra = {}) => res.status(status).json({ ok: false, error: 'invalid', message, ...extra });
    const needTables = async (eco, res) => {
        if (await eco.estore.available().catch(() => false)) return true;
        res.status(409).json({ ok: false, error: 'not_migrated', message: 'This starts after the next CertiFried update (its database tables are not there yet).' });
        return false;
    };
    async function sayAll(sb, profile, text) {
        for (const c of (await sb.store.listChannels(profile.id).catch(() => [])).filter((x) => ['twitch', 'kick'].includes(x.platform))) {
            await sb.io.sendChat({ profileId: profile.id, platform: c.platform, channelId: c.platform_user_id, login: c.login, text: String(text).slice(0, 480) }).catch(() => null);
        }
    }

    router.get('/studio/web/economy', needPage, (req, res) => {
        try {
            res.setHeader('Cache-Control', 'no-store');
            res.render('studio-web-economy', { user: req.user, site: DASHBOARD_URL, ytNote: YT_POINTS_NOTE });
        } catch (err) {
            logger.error(`${LOG} page failed`, { error: err?.message });
            if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user, error: 'This Studio Web page could not be loaded. Try again in a minute.' });
        }
    });

    router.get('/stream/bot/api/economy/inventory', needApi, readLimiter, route(async (req, res, { sb, eco, profile }) => {
        if (!(await needTables(eco, res))) return undefined;
        const login = String(req.query.login || '').trim().replace(/^@/, '').toLowerCase().slice(0, 40);
        if (!/^[a-z0-9_.-]{1,40}$/.test(login)) return bad(res, 'Type the viewer\'s name.');
        const platform = ['twitch', 'kick'].includes(req.query.platform) ? req.query.platform : null;
        const row = await sb.viewers?.vstore?.byLogin(profile.id, login, platform);
        if (!row) return res.status(404).json({ ok: false, error: 'not_found', message: `No viewer called ${login} has been seen on your channels.` });
        return res.json({ ok: true, viewer: { name: row.name, platform: row.platform }, items: await eco.estore.inventory(profile.id, row.personId || row.id) });
    }));

    router.get('/stream/bot/api/economy', needApi, readLimiter, route(async (req, res, { sb, eco, profile }) => {
        const settings = await eco.settingsOf(profile.id);
        const status = await eco.status(profile);
        const ready = status.tablesReady;
        const names = new Set((await sb.store.listAutomations(profile.id).catch(() => [])).map((a) => a.name));
        const cur = await sb.viewers?.service?.settingsFor(profile.id).then((s) => s.currency).catch(() => 'points') || 'points';
        let passTop = [];
        if (ready && settings.pass.enabled && status.season?.key) passTop = await eco.estore.passTop(profile.id, status.season.key, 10).catch(() => []);
        return res.json({
            ok: true, settings, status, currency: cur, specs: gameSpecsView(), limits: LIMITS, rewardKinds: PASS_REWARD_KINDS, tierBases: TIER_BASES, delivery: DELIVERY,
            fish: { tiers: FISH_TIERS.map((t) => ({ tier: t.tier, chance: t.chance, min: t.min, max: t.max })), expectedReturn: Math.round(fishExpectedReturn() * 100) / 100 },
            commands: { total: ECONOMY_DRAFTS.length, added: ECONOMY_DRAFTS.filter((d) => names.has(d.name)).length, list: ECONOMY_DRAFTS.map((d) => ({ name: d.name, word: d.trigger_config.match.text, added: names.has(d.name) })) },
            items: ready ? await eco.estore.itemOptions(profile.id) : [],
            deliveries: ready ? await eco.estore.pendingDeliveries(profile.id).catch(() => []) : [],
            grants: ready ? await eco.estore.listGrants(profile.id).catch(() => []) : [],
            passTop,
        });
    }));

    router.put('/stream/bot/api/economy', needApi, saveLimiter, express.json({ limit: '64kb' }), route(async (req, res, { eco, profile }) => {
        const v = await eco.saveSettings(profile.id, req.body || {});
        if (!v.ok) return bad(res, v.errors[0], 400, { errors: v.errors });
        logger.info(`${LOG} saved`, { profileId: profile.id, on: GAME_KEYS.filter((k) => v.value.games[k].enabled) });
        return res.json({ ok: true, settings: v.value, message: 'Saved. Chat picks it up within 15 seconds.' });
    }));

    router.post('/stream/bot/api/economy/seed', needApi, saveLimiter, route(async (req, res, { eco, profile }) => {
        const r = await eco.seed(profile.id);
        return res.json({ ok: true, ...r, message: r.created ? `Added ${r.created} chat command${r.created === 1 ? '' : 's'}, switched off. Turn on the ones you want on Automations.` : 'They are all there already.' });
    }));

    router.post('/stream/bot/api/economy/drop', needApi, saveLimiter, express.json({ limit: '1kb' }), route(async (req, res, { eco, profile }) => {
        const amount = req.body?.amount == null || req.body.amount === '' ? null : Number(req.body.amount);
        if (amount != null && !(Number.isInteger(amount) && amount >= 1 && amount <= 1_000_000)) return bad(res, 'The amount is a whole number from 1 to 1,000,000.');
        const r = await eco.drops.drop(profile, { amount, by: 'the streamer (Studio Web)' });
        return r.ok ? res.json({ ok: true, ...r, message: `Dropped ${r.amount} points: the first ${r.claimers} to type ${r.word} get them.` }) : res.status(409).json({ ok: false, error: 'busy', message: r.error });
    }));

    router.post('/stream/bot/api/economy/pool/:action', needApi, saveLimiter, express.json({ limit: '2kb' }), route(async (req, res, { sb, eco, profile }) => {
        const a = String(req.params.action);
        if (!['open', 'close', 'settle', 'cancel'].includes(a)) return bad(res, 'Unknown action.', 404);
        if (!(await needTables(eco, res))) return undefined;
        if (a === 'open' && !(await eco.settingsOf(profile.id)).games.pool.enabled) return bad(res, 'Turn the bet pool on first (and save).', 409);
        const r = a === 'open' ? await eco.games.pool.open(profile, String(req.body?.text || '').slice(0, 400), 'the streamer') : a === 'close' ? await eco.games.pool.close(profile)
            : a === 'settle' ? await eco.games.pool.settle(profile, req.body?.option) : await eco.games.pool.cancel(profile);
        if (!r.ok) return bad(res, r.error, 409);
        if (a !== 'settle') await sayAll(sb, profile, r.text);   // settling announces itself
        return res.json({ ok: true, message: r.text, status: await eco.status(profile) });
    }));

    router.put('/stream/bot/api/economy/items/:id', needApi, saveLimiter, express.json({ limit: '1kb' }), route(async (req, res, { eco, profile }) => {
        if (!(await needTables(eco, res))) return undefined;
        const id = idOf(req.params.id);
        const b = req.body || {};
        if (!id || !DELIVERY.includes(b.delivery)) return bad(res, 'Pick how the item is delivered.');
        const to = b.restockTo === '' || b.restockTo == null ? null : Number(b.restockTo);
        const hrs = b.restockHours === '' || b.restockHours == null ? null : Number(b.restockHours);
        if ((to == null) !== (hrs == null)) return bad(res, 'For a refill, give both the stock to refill to and how often (or neither).');
        if (to != null && !(Number.isInteger(to) && to >= 1 && to <= 1_000_000 && Number.isInteger(hrs) && hrs >= 1 && hrs <= 720)) return bad(res, 'Refill to 1 to 1,000,000, every 1 to 720 hours.');
        const ok = await eco.estore.setItemOptions(profile.id, id, { delivery: b.delivery, restockTo: to, restockHours: hrs });
        return ok ? res.json({ ok: true, message: 'Saved.' }) : res.status(404).json({ ok: false, error: 'not_found', message: 'That store item does not exist.' });
    }));

    router.post('/stream/bot/api/economy/deliveries/:id/:action', needApi, saveLimiter, route(async (req, res, { sb, eco, profile }) => {
        if (!(await needTables(eco, res))) return undefined;
        const id = idOf(req.params.id);
        const a = String(req.params.action);
        if (!id || !['delivered', 'refund'].includes(a)) return bad(res, 'Unknown action.', 404);
        if (a === 'delivered') {
            const ok = await eco.estore.markDelivered(profile.id, id, 'the streamer');
            return ok ? res.json({ ok: true, message: 'Marked as delivered.' }) : res.status(404).json({ ok: false, error: 'not_found', message: 'That delivery is not waiting any more.' });
        }
        const shop = sb.community?.shop;
        if (!shop) return res.status(503).json({ ok: false, error: 'not_loaded', message: 'The loyalty store is not loaded yet.' });
        const r = await shop.refund(profile, id, 'the streamer');
        return r.ok ? res.json({ ok: true, message: r.note || 'Refunded: the points went back.' }) : bad(res, r.error, 409);
    }));

    router.post('/stream/bot/api/economy/grants', needApi, saveLimiter, express.json({ limit: '1kb' }), route(async (req, res, { sb, eco, profile }) => {
        if (!(await needTables(eco, res))) return undefined;
        const b = req.body || {};
        const login = String(b.login || '').trim().replace(/^@/, '').toLowerCase().slice(0, 40);
        if (!/^[a-z0-9_.-]{1,40}$/.test(login)) return bad(res, 'Type the viewer\'s name.');
        const platform = ['twitch', 'kick'].includes(b.platform) ? b.platform : null;
        const days = b.days === '' || b.days == null || Number(b.days) === 0 ? null : Number(b.days);
        if (days != null && !(Number.isInteger(days) && days >= 1 && days <= 3650)) return bad(res, 'Days: 1 to 3650, or 0 for no end.');
        const row = await sb.viewers?.vstore?.byLogin(profile.id, login, platform);
        if (!row) return res.status(404).json({ ok: false, error: 'not_found', message: `No viewer called ${login} has been seen on your channels.` });
        const r = await eco.loyalty.grant(profile, row, String(b.tier || ''), days, `streamer (Studio Web)`);
        return r.ok ? res.json({ ok: true, message: `${row.name} is now ${r.tier.name}${r.until ? ` until ${r.until.toISOString().slice(0, 10)}` : ''}.`, grants: await eco.estore.listGrants(profile.id) }) : bad(res, r.error, 409);
    }));

    router.delete('/stream/bot/api/economy/grants/:id', needApi, saveLimiter, route(async (req, res, { eco, profile }) => {
        if (!(await needTables(eco, res))) return undefined;
        const id = idOf(req.params.id);
        const ok = id ? await eco.estore.revokeGrant(profile.id, id) : false;
        return ok ? res.json({ ok: true, message: 'Taken back.', grants: await eco.estore.listGrants(profile.id) }) : res.status(404).json({ ok: false, error: 'not_found', message: 'That tier was already taken back.' });
    }));

    router.post('/stream/bot/api/economy/season', needApi, saveLimiter, route(async (req, res, { eco, profile }) => {
        if (!(await needTables(eco, res))) return undefined;
        if (!(await eco.settingsOf(profile.id)).pass.enabled) return bad(res, 'Turn the season pass on first (and save).', 409);
        const se = await eco.loyalty.newSeason(profile);
        return res.json({ ok: true, season: se, message: `A new season started. It ends ${new Date(se.endsAt).toISOString().slice(0, 10)}.` });
    }));

    router.post('/stream/bot/api/economy/reset', needApi, saveLimiter, express.json({ limit: '1kb' }), route(async (req, res, { eco, profile }) => {
        if (!(await needTables(eco, res))) return undefined;
        if (req.body?.confirm !== 'RESET') return bad(res, 'Type RESET to confirm. Everyone\'s points go down and this cannot be undone.');
        const keep = req.body?.keepPercent == null || req.body.keepPercent === '' ? null : Number(req.body.keepPercent);
        if (keep != null && !(Number.isInteger(keep) && keep >= 0 && keep <= 90)) return bad(res, 'Keep 0 to 90 percent.');
        const r = await eco.loyalty.resetNow(profile, 'the streamer (Studio Web)', { keepPercent: keep });
        if (!r.ok) return bad(res, r.error, 409);
        logger.info(`${LOG} points reset by hand`, { profileId: profile.id, people: r.people });
        return res.json({ ok: true, message: `Done: ${r.people} viewer record${r.people === 1 ? '' : 's'} reset.` });
    }));

    return router;
}

export default createEconomyRouter();
