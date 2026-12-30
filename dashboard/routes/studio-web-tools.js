/*
 * Studio Web hub, part 2 (2026-11-22): the APIs behind the hub's Chat filters, Giveaways, Stats, Stream labels and Tip links
 * pages (views/studio-web-{filters,giveaways,stats,labels,tips}.ejs, /js/studio-web/*.js). The pages themselves are GET
 * routes in dashboard/routes/studio-web.js; these run in the bot process (cf-edge BOT_ONLY sends /stream/bot/api there).
 *
 *   Chat filters (the channel bot's Twitch side; the rules are services/certifried-bot/kick-automod.js evaluateMessage)
 *     GET  /stream/bot/api/chat-filters                         your Twitch channels CertiFried's chat bot serves, each with its
 *                                                               filters (features_enabled.automod) and the emote-only switch
 *     PUT  /stream/bot/api/chat-filters/:channelId              { automod, emoteFilter }  (cleanAutomodSettings)
 *     POST /stream/bot/api/chat-filters/:channelId/try          { text, role, repeat }  what the saved filters would do with a message
 *     Part 3 (2026-11-22): automod.punish per rule (delete | timeout | escalate; services/certifried-bot/filter-punish.js). The
 *     list says per channel whether timeouts can run (`timeouts`, core/stream-bot/channel-grant.js: the streamer's Stream bot
 *     grant with moderator:manage:banned_users); a save that times out without it is refused with the reason (409). It also
 *     says whether that grant may remove messages (`removal`) and the last caught message nobody could remove (`trouble`).
 *   Giveaways (!join; services/certifried-bot/giveaway.js, tables tokes_giveaways / tokes_giveaway_entries)
 *     GET  /stream/bot/api/giveaways                            ?channel=<key>  the channels, the latest giveaway, history
 *                                                               key: the Twitch channel id, or kick-<Kick channel id>; in :channelId too.
 *                                                               Kick has everything but the follow rules (its API does not say who follows)
 *     POST /stream/bot/api/giveaways/:channelId/open            { title, keyword, rules }  rules.followersOnly needs the grant's
 *                                                               moderator:read:followers (`followGate` in the GET); refused (409) without it
 *     POST /stream/bot/api/giveaways/:channelId/:id/close       stop entries
 *     POST /stream/bot/api/giveaways/:channelId/:id/draw        { announce }  pick a winner (again); announce posts it in that chat
 *     Wave G modes (rules.mode keyword | chatters | number, dropInactive, claimSeconds, vipLuck, regularLuck): the same routes
 *   Stats and labels (the stream bot's event log; core/stream-bot/session.js)
 *     GET  /stream/bot/api/stats                                ?range=stream|7d|30d|90d&tz=   counts, tips, leaders, per day, streams
 *                                                               countedSince: [{ platform, since }] for each linked platform whose
 *                                                               data starts after the range does (countedSince(); "Counted since <date>")
 *     GET  /stream/bot/api/labels                               every label's value now, your Stream labels overlays and addresses
 *   Tip links (core/stream-bot/tip-links.js; profile settings 'tipLinks'; track-only, CertiFried never takes money)
 *     GET  /stream/bot/api/tip-links
 *     PUT  /stream/bot/api/tip-links                            { links, note, public, newKey }
 *   GET  /stream/bot/tips/:key                                  the public "where to tip me" page (no sign-in; only when switched on)
 *
 * Session on every /api route (401 JSON without one); CSRF on writes through the site's middleware and /js/csrf.js. The Twitch
 * channel in a URL must be one linked to the signed-in user's own stream bot profile with a channel bot row
 * (stream-bot-channel.js twitchChannelBots); no profile id is read from a request. Rate limits per user: reads 60 a minute,
 * saves 20, draws 20, tries 30. Literal paths before /:param ones; no router.use.
 * Tested in tests/studio-web-tools-api.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import realPool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { twitchChannelBots } from './stream-bot-channel.js';
import { channelBots } from './studio-web-basics.js';
import { cleanAutomodSettings, evaluateMessage, isExempt } from '../../services/certifried-bot/kick-automod.js';
import { makeGiveaways, cleanGiveaway, giveaways as liveGiveaways } from '../../services/certifried-bot/giveaway.js';
import { summarise, daily, streamsFrom, SESSION_TYPES } from '../../core/stream-bot/session.js';
import { youtubeAmong } from '../../core/stream-bot/youtube/policy.js';
import { cleanTipLinks, publicView, chatLine, TIP_SERVICES, TIP_LINK_LIMITS } from '../../core/stream-bot/tip-links.js';
import { createLiveTools } from '../../core/stream-bot/live-tools.js';
import { grantFor } from '../../core/stream-bot/channel-grant.js';
import { usesTimeouts, decidePunishment, punishText, RULE_LABELS, PUNISH_LIMITS, DELETE_SCOPE } from '../../services/certifried-bot/filter-punish.js';

const TIMEOUT_SCOPE = 'moderator:manage:banned_users';
const FOLLOW_SCOPE = 'moderator:read:followers';

const LOG = '[StudioWebTools]';
const DASHBOARD_URL = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');
const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);
function needApi(req, res, next) {
    if (signedIn(req)) return next();
    return res.status(401).json({ ok: false, error: 'signed_out', message: 'You are signed out. Sign in again and retry.' });
}
export const STATS_RANGES = Object.freeze({ stream: null, '7d': 7, '30d': 30, '90d': 90 });
const ROLES = Object.freeze(['viewer', 'sub', 'vip', 'mod']);
const parseJson = (v) => { if (v == null) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v) || {}; } catch { return {}; } };

/**
 * Stats: for each linked platform, when its data starts: the earlier of the channel's link and its earliest stored event
 * (the history backfill, core/stream-bot/backfill.js, copies older Twitch and Kick history in). Only platforms whose data
 * starts after `since` are listed, so the page can say "Counted since <date>" instead of a bare 0. Oldest first.
 */
export function countedSince(since, channels = [], earliest = {}) {
    const from = new Map();
    for (const c of channels || []) {
        const at = c?.linked_at ? new Date(c.linked_at).getTime() : NaN;
        if (!c?.platform || !Number.isFinite(at)) continue;
        from.set(c.platform, Math.min(from.get(c.platform) ?? Infinity, at));
    }
    for (const [platform, at] of from) {
        const e = earliest?.[platform] ? new Date(earliest[platform]).getTime() : NaN;
        if (Number.isFinite(e) && e < at) from.set(platform, e);
    }
    const start = new Date(since).getTime();
    return [...from.entries()].filter(([, at]) => Number.isFinite(start) && at > start)
        .sort((a, b) => a[1] - b[1]).map(([platform, at]) => ({ platform, since: new Date(at).toISOString() }));
}

export function createStudioToolsRouter({ getSb = getStreamBot, db = realPool, gw = null, limits = {}, now = () => Date.now(), clearFilterCache = null } = {}) {
    const router = express.Router();
    const lim = { read: 60, save: 20, draw: 20, try: 30, ...limits };
    const G = gw || (db === realPool ? liveGiveaways : makeGiveaways({ pool: db }));
    const userKey = (req) => `u:${String(req.user?.id || 'anon')}`;
    const limiter = (max, message) => rateLimit({ windowMs: 60_000, max, standardHeaders: true, legacyHeaders: false, keyGenerator: userKey, message: { ok: false, error: 'rate_limited', message } });
    const readLimiter = limiter(lim.read, 'Too many requests. Wait a minute.');
    const saveLimiter = limiter(lim.save, 'Too many changes. Wait a minute.');
    const drawLimiter = limiter(lim.draw, 'Too many giveaway actions. Wait a minute.');
    const tryLimiter = limiter(lim.try, 'Too many tries. Wait a minute.');
    const pageLimiter = rateLimit({ windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false });

    const route = (fn) => async (req, res) => {
        try {
            const sb = await getSb();
            const profile = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
            await fn(req, res, { sb, profile });
        } catch (err) {
            logger.error(`${LOG} failed`, { path: req.path, method: req.method, error: err?.message });
            if (!res.headersSent) res.status(500).json({ ok: false, error: 'server_error', message: 'Something went wrong. Try again.' });
        }
        return undefined;
    };
    const channelsOf = (sb, req) => twitchChannelBots({ store: sb.store, db, ownerId: req.user.id });
    const ownChannel = async (sb, req, channelId) => {
        if (!/^\d{1,20}$/.test(String(channelId || ''))) return null;
        return (await channelsOf(sb, req)).find((c) => c.channelId === String(channelId)) || null;
    };
    // Giveaways run on Kick too; its channels have their own key, because a Twitch and a Kick id can be the same number.
    const keyOf = (c) => (c.platform === 'kick' ? `kick-${c.channelId}` : c.channelId);
    const giveawayChannels = async (sb, req) => (await channelBots({ store: sb.store, db, ownerId: req.user.id })).map((c) => ({ ...c, key: keyOf(c) }));
    const ownGiveawayChannel = async (sb, req) => (await giveawayChannels(sb, req)).find((c) => c.key === String(req.params.channelId)) || null;
    const notYourChannel = (res) => res.status(404).json({ ok: false, error: 'not_found', message: 'That channel is not linked to your stream bot, or CertiFried\'s chat bot does not serve it.' });
    const KICK_FOLLOWS = Object.freeze({ ok: false, state: 'kick', message: 'Kick does not tell apps who follows a channel, so a giveaway there cannot be for followers only.' });
    const notYours = (res) => res.status(404).json({ ok: false, error: 'not_found', message: 'That Twitch channel is not linked to your stream bot, or CertiFried\'s chat bot does not serve it.' });
    async function featuresOf(rowId) {
        const [[row]] = await db.execute('SELECT channel_name, features_enabled FROM tokes_channels WHERE id = ?', [rowId]);
        return { name: row?.channel_name || '', features: parseJson(row?.features_enabled) };
    }
    const filtersView = (features) => {
        const am = features.automod && typeof features.automod === 'object' ? features.automod : {};
        return { automod: cleanAutomodSettings(am, am).value, emoteFilter: features.emote_filter !== false };
    };

    // ── chat filters ──
    router.get('/stream/bot/api/chat-filters', needApi, readLimiter, route(async (req, res, { sb }) => {
        const list = await channelsOf(sb, req);
        const channels = [];
        for (const c of list) {
            const { features } = await featuresOf(c.id);
            channels.push({ channelId: c.channelId, name: c.name, ...filtersView(features), trouble: features.filter_trouble || null,
                removal: await grantFor({ store: sb.store, broadcasterId: c.channelId, scope: DELETE_SCOPE }),
                timeouts: await grantFor({ store: sb.store, broadcasterId: c.channelId, scope: TIMEOUT_SCOPE }) });
        }
        res.json({ ok: true, channels, rules: RULE_LABELS, timeoutLimits: PUNISH_LIMITS.twitch });
    }));

    router.put('/stream/bot/api/chat-filters/:channelId', needApi, saveLimiter, express.json({ limit: '16kb' }), route(async (req, res, { sb }) => {
        const owned = await ownChannel(sb, req, req.params.channelId);
        if (!owned) return notYours(res);
        const { name, features } = await featuresOf(owned.id);
        const v = cleanAutomodSettings(req.body?.automod, features.automod);
        if (!v.ok) return res.status(400).json({ ok: false, error: 'invalid', errors: v.errors, message: v.errors[0] });
        if (usesTimeouts(v.value.punish)) {
            const g = await grantFor({ store: sb.store, broadcasterId: owned.channelId, scope: TIMEOUT_SCOPE });
            if (!g.ok) {
                return res.status(409).json({ ok: false, error: 'timeouts_unavailable', timeouts: g, reconnectHref: g.reconnectHref,
                    message: `Not saved: ${g.message} Until then, choose "Delete the message" for every rule.` });
            }
        }
        const emote = req.body?.emoteFilter !== false;
        // Only these two keys change; the rest of features_enabled (commands, games, welcome …) stays as it is.
        await db.execute(`UPDATE tokes_channels SET features_enabled = JSON_SET(COALESCE(features_enabled, '{}'), '$.automod', JSON_EXTRACT(?, '$'), '$.emote_filter', JSON_EXTRACT(?, '$')) WHERE id = ?`,
            [JSON.stringify(v.value), emote ? 'true' : 'false', owned.id]);
        try { (clearFilterCache || (await import('../../services/certifried-bot/automod.js')).clearChannelFeaturesCache)(name); } catch { /* the chat bot's own 60 s cache */ }
        logger.info(`${LOG} chat filters saved`, { channelRow: owned.id, rules: Object.keys(v.value).filter((k) => v.value[k] === true) });
        return res.json({ ok: true, automod: v.value, emoteFilter: emote, message: 'Saved. The chat bot uses it within a minute.' });
    }));

    router.post('/stream/bot/api/chat-filters/:channelId/try', needApi, tryLimiter, express.json({ limit: '4kb' }), route(async (req, res, { sb }) => {
        const owned = await ownChannel(sb, req, req.params.channelId);
        if (!owned) return notYours(res);
        const text = String(req.body?.text ?? '').slice(0, 500);
        const role = ROLES.includes(req.body?.role) ? req.body.role : 'viewer';
        const { features } = await featuresOf(owned.id);
        // Settings sent with the try (unsaved) win, so the page can show what a change would do.
        const am = req.body?.automod ? cleanAutomodSettings(req.body.automod, features.automod).value : filtersView(features).automod;
        const roles = { mod: role === 'mod', vip: role === 'vip', sub: role === 'sub' };
        if (!text.trim()) return res.json({ ok: true, result: 'empty', message: 'Type a message to try.' });
        if (isExempt(roles, am.exempt, 'twitch')) return res.json({ ok: true, result: 'exempt', message: 'Allowed: the filters skip this role.' });
        // Wave B add-ons: this channel's own clips pass; the emote count and /me are unknown for a typed message.
        const hit = evaluateMessage(text, am, { channel: String(owned.name || '').toLowerCase(), emotes: 0 });
        const p = hit ? decidePunishment({ rule: hit.rule, punish: am.punish, roles, exempt: am.exempt, platform: 'twitch', priorOffences: req.body?.repeat === true ? 1 : 0 }) : null;
        const extra = p?.action === 'timeout' ? ` The viewer is ${punishText(p)}.` : '';
        return res.json({ ok: true, result: hit ? 'removed' : 'allowed', rule: hit?.rule || null, punishment: p ? { action: p.action, seconds: p.seconds } : null,
            message: hit ? `Removed: ${hit.reason}.${extra}${am.warn !== false ? ' The bot says so in chat.' : ''}` : 'Allowed.' });
    }));

    // ── giveaways ──
    router.get('/stream/bot/api/giveaways', needApi, readLimiter, route(async (req, res, { sb }) => {
        const list = await giveawayChannels(sb, req);
        const want = list.find((c) => c.key === String(req.query.channel || '')) || list[0] || null;
        if (!want) return res.json({ ok: true, channels: [], channel: null, current: null, history: [] });
        const [current, history] = await Promise.all([G.current(want.id), G.history(want.id)]);
        const { features } = await featuresOf(want.id);
        const followGate = want.platform === 'kick' ? KICK_FOLLOWS : await grantFor({ store: sb.store, broadcasterId: want.channelId, scope: FOLLOW_SCOPE });
        return res.json({ ok: true, channels: list.map((c) => ({ channelId: c.key, name: c.name, platform: c.platform })), channel: want.key, platform: want.platform, current, history,
            prefix: '!', commandsOn: features.commands === true, followGate });
    }));

    router.post('/stream/bot/api/giveaways/:channelId/open', needApi, drawLimiter, express.json({ limit: '4kb' }), route(async (req, res, { sb }) => {
        const owned = await ownGiveawayChannel(sb, req);
        if (!owned) return notYourChannel(res);
        const v = cleanGiveaway(req.body || {});
        if (!v.ok) return res.status(400).json({ ok: false, error: 'invalid', errors: v.errors, message: v.errors[0] });
        if (v.value.rules.followersOnly) {
            // Refuse rather than let everyone in: without the scope no follow can be checked.
            const g = owned.platform === 'kick' ? KICK_FOLLOWS : await grantFor({ store: sb.store, broadcasterId: owned.channelId, scope: FOLLOW_SCOPE });
            if (!g.ok) return res.status(409).json({ ok: false, error: 'follow_check_unavailable', followGate: g, reconnectHref: g.reconnectHref, message: `Not opened: ${g.message}` });
        }
        const r = await G.open(owned.id, v.value, req.user.id);
        if (!r.ok) return res.status(409).json({ ok: false, error: r.error, message: 'A giveaway is already open on this channel. Close it first.' });
        logger.info(`${LOG} giveaway opened`, { channelRow: owned.id, id: r.id, rules: v.value.rules });
        const cur = await G.detail(owned.id, r.id);
        const how = v.value.rules.mode === 'chatters' ? `Open. Nobody needs to type anything: Draw picks from who chatted in the last ${v.value.rules.activeMinutes} minutes.`
            : v.value.rules.mode === 'number' ? `Open. The secret number is ${cur?.rules?.secret} (1 to ${v.value.rules.numberMax}); the first viewer to type it in chat wins. Only you see it here.`
                : `Open. Viewers type !${v.value.keyword} to enter (the chat bot picks it up within a few seconds).`;
        return res.json({ ok: true, id: r.id, current: cur, message: how });
    }));

    router.post('/stream/bot/api/giveaways/:channelId/:id/close', needApi, drawLimiter, route(async (req, res, { sb }) => {
        const owned = await ownGiveawayChannel(sb, req);
        if (!owned) return notYourChannel(res);
        const id = /^\d{1,10}$/.test(String(req.params.id)) ? Number(req.params.id) : null;
        const r = id ? await G.close(owned.id, id) : { ok: false };
        if (!r.ok) return res.status(404).json({ ok: false, error: 'not_open', message: 'That giveaway is not open.' });
        return res.json({ ok: true, current: await G.detail(owned.id, id), message: 'Entries are closed. Draw a winner when you are ready.' });
    }));

    router.post('/stream/bot/api/giveaways/:channelId/:id/draw', needApi, drawLimiter, express.json({ limit: '1kb' }), route(async (req, res, { sb, profile }) => {
        const owned = await ownGiveawayChannel(sb, req);
        if (!owned) return notYourChannel(res);
        const id = /^\d{1,10}$/.test(String(req.params.id)) ? Number(req.params.id) : null;
        const r = id ? await G.draw(owned.id, id) : { ok: false, error: 'not_found' };
        if (!r.ok) {
            const msg = { not_found: 'That giveaway does not exist.', no_entries: 'Nobody has entered yet.', everyone_won: 'Everyone who entered has already won.',
                nobody_active: 'Nobody who entered has chatted recently enough (the "only active viewers" rule).', nobody_chatting: 'Nobody eligible has chatted in the window yet.' }[r.error] || 'Could not draw.';
            return res.status(r.error === 'not_found' ? 404 : 409).json({ ok: false, error: r.error, message: msg });
        }
        let announced = null;
        if (req.body?.announce === true) {
            const g = await G.get(owned.id, id);
            try {
                const tools = createLiveTools({ store: sb.store, helix: sb.helix, kick: sb.kick, streamInfo: sb.streamInfo, sendChat: (m) => sb.io.sendChat(m) });
                await tools.say(profile, { platform: owned.platform, text: `@${r.winner.name} won the giveaway: ${g?.title || 'the prize'}. ${r.claimSeconds ? `Say something in chat within ${r.claimSeconds} seconds to claim it!` : 'Congratulations!'}` });
                announced = true;
            } catch (err) { announced = false; logger.warn(`${LOG} winner announcement failed`, { error: err?.message }); }
        }
        logger.info(`${LOG} giveaway drawn`, { channelRow: owned.id, id, entries: r.entries });
        return res.json({ ok: true, winner: r.winner, announced, current: await G.detail(owned.id, id),
            message: `Winner: ${r.winner.name}.${r.claimSeconds ? ` They have ${r.claimSeconds} seconds to say something in chat, or it is drawn again.` : ''}${r.skipped ? ` ${r.skipped} entrant(s) who had not chatted recently were skipped.` : ''}${announced === false ? (owned.platform === 'kick' ? ' It could not be posted in your Kick chat.' : ' It could not be posted in chat (Reconnect Twitch on Connections lets CertiFried send chat as you).') : ''}` });
    }));

    // ── stats ──
    router.get('/stream/bot/api/stats', needApi, readLimiter, route(async (req, res, { sb, profile }) => {
        const ostore = sb.overlays?.ostore;
        if (!ostore) return res.status(503).json({ ok: false, error: 'not_ready', message: 'Starts after the next CertiFried restart.' });
        const range = Object.prototype.hasOwnProperty.call(STATS_RANGES, req.query.range) ? String(req.query.range) : 'stream';
        let tz = String(req.query.tz || 'UTC').slice(0, 64);
        try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); } catch { tz = 'UTC'; }
        const t = now();
        let since;
        let live = false;
        let streamStart = null;
        if (range === 'stream') {
            streamStart = await ostore.lastStreamStart(profile.id);
            const [off] = await sb.store.listEvents(profile.id, { type: 'stream.offline', limit: 1, includeTest: false });
            live = !!streamStart && !(off && new Date(off.occurredAt) > streamStart);
            since = streamStart || new Date(t - 12 * 3600_000);
        } else since = new Date(t - STATS_RANGES[range] * 86_400_000);
        const [events, marks, earliest, channels] = await Promise.all([
            ostore.eventsSince(profile.id, since, SESSION_TYPES, 5000),
            ostore.eventsSince(profile.id, since, ['stream.online', 'stream.offline'], 500),
            ostore.earliestByPlatform ? ostore.earliestByPlatform(profile.id, [...SESSION_TYPES, 'stream.online', 'stream.offline']).catch(() => ({})) : {},
            sb.store.listChannels ? sb.store.listChannels(profile.id).catch(() => []) : [],
        ]);
        const alone = youtubeAmong(channels) === 'alone';
        const sum = summarise(events, { since, alone });
        const currency = (sum.tips[0] || sum.youtube?.tips[0])?.currency || '';
        res.json({
            ok: true, range, timeZone: tz, live, streamStart: streamStart ? streamStart.toISOString() : null, ...sum, truncated: events.length >= 5000,
            days: range === 'stream' ? [] : daily(events, { since, until: new Date(t), timeZone: tz, currency, alone }), dayCurrency: currency,
            streams: streamsFrom(marks, events, { now: t, alone }).slice(0, 30),
            countedSince: countedSince(since, channels, earliest),
        });
    }));

    // ── stream labels ──
    router.get('/stream/bot/api/labels', needApi, readLimiter, route(async (req, res, { sb, profile }) => {
        const ov = sb.overlays;
        if (!ov?.service?.labelsSnapshot) return res.status(503).json({ ok: false, error: 'not_ready', message: 'Starts after the next CertiFried restart.' });
        const all = await ov.ostore.list(profile.id);
        const status = ov.service.status(profile.id) || {};
        const labelOverlays = [];
        for (const o of all.filter((x) => x.type === 'labels')) {
            const key = await ov.ostore.keyOf(profile.id, o.id);
            labelOverlays.push({ id: o.id, name: o.name, items: o.config?.items || [], online: status[o.id]?.online || 0,
                url: key ? `${DASHBOARD_URL}/stream/bot/overlay/labels/${key}` : null });
        }
        const snap = await ov.service.labelsSnapshot(profile.id, all.find((x) => x.type === 'labels') || null);
        res.json({ ok: true, ...snap, overlays: labelOverlays, goals: all.filter((x) => x.type === 'goal').map((g) => ({ id: g.id, name: g.name })) });
    }));

    // ── tip links ──
    router.get('/stream/bot/api/tip-links', needApi, readLimiter, route(async (req, res, { profile }) => {
        const s = profile.settings?.tipLinks || {};
        res.json({ ok: true, links: Array.isArray(s.links) ? s.links : [], note: s.note || '', public: s.public === true,
            publicUrl: s.public === true && s.key ? `${DASHBOARD_URL}/stream/bot/tips/${s.key}` : null, chatLine: chatLine(s),
            services: Object.entries(TIP_SERVICES).map(([value, x]) => ({ value, label: x.label, example: x.example })), limits: TIP_LINK_LIMITS });
    }));

    router.put('/stream/bot/api/tip-links', needApi, saveLimiter, express.json({ limit: '16kb' }), route(async (req, res, { sb, profile }) => {
        const v = cleanTipLinks(req.body || {}, profile.settings?.tipLinks || {});
        if (!v.ok) return res.status(400).json({ ok: false, error: 'invalid', errors: v.errors, message: v.errors[0] });
        await sb.store.setSettingsKey(profile.id, 'tipLinks', v.value);
        return res.json({ ok: true, links: v.value.links, note: v.value.note, public: v.value.public,
            publicUrl: v.value.public && v.value.key ? `${DASHBOARD_URL}/stream/bot/tips/${v.value.key}` : null, chatLine: chatLine(v.value), message: 'Saved.' });
    }));

    // The public page: anyone with the address, only while the streamer has it switched on. Links only; no tracking.
    router.get('/stream/bot/tips/:key', pageLimiter, async (req, res) => {
        try {
            const sb = await getSb();
            const p = sb.store.getProfileByTipKey ? await sb.store.getProfileByTipKey(String(req.params.key)) : null;
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('X-Robots-Tag', 'noindex, nofollow');
            res.setHeader('Referrer-Policy', 'no-referrer');
            if (!p) return res.status(404).render('error-tailwind', { user: req.user || null, error: 'This tip page does not exist or is switched off.' });
            return res.render('studio-web-tip-page', { user: req.user || null, view: publicView(p.settings?.tipLinks, p.displayName) });
        } catch (err) {
            logger.error(`${LOG} tip page failed`, { error: err?.message });
            if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user || null, error: 'This page could not be loaded. Try again in a minute.' });
        }
        return undefined;
    });

    return router;
}

export default createStudioToolsRouter();
