/*
 * Studio Web wave A (2026-11-23, wave-a-report.md): commands, timers and channel basics. Pages (signed in, data read by their
 * scripts from the API below), the public channel page, and the API (runs in the bot process: cf-edge sends /stream/bot/api there).
 *
 *   Pages
 *     GET /studio/web/commands     the ready-made commands per channel (on/off, rename, aliases, reply, cooldown, mods only), the
 *                                  public channel page switch, your own bot account, and the auto shoutout list
 *     GET /studio/web/channel      stream tags, the stream schedule editor, automatic ads, first-wave VIPs, social posts in chat
 *     GET /studio/web/timers       leads to the Timers page (/stream/bot/timers), where the timer groups are
 *     GET /stream/bot/page/:key    the public channel page: no sign-in, read-only, only while switched on (views/stream-bot-public-page.ejs)
 *   API (session; 401 JSON without one; CSRF on writes through the site's middleware and /js/csrf.js)
 *     GET  /stream/bot/api/basics/commands                              channels (Twitch + Kick with a channel bot row) and their defaults
 *     PUT  /stream/bot/api/basics/commands/:platform/:channelId         { on, sign, cooldownChannel, cooldownViewer, welcome, games }: the
 *                                                                       channel's own chat command settings; only what is sent changes
 *     PUT  /stream/bot/api/basics/commands/:platform/:channelId/:key    { enabled, name, aliases, response, cooldown, modOnly, broadcasterOnly, options }
 *                                                                       a built-in command that is not ready-made: only { enabled, aliases, cooldown, modOnly, broadcasterOnly }
 *     …/stream/bot/api/basics/commands/:platform/:channelId/{responders,phrase-lists}   keyword replies (dashboard/routes/channel-bot-commands.js)
 *     POST /stream/bot/api/basics/commands/:platform/:channelId/starter switch the ready-made set (and chat commands) on
 *     GET  /stream/bot/api/basics/reward-commands/:platform/:channelId  reward commands (Twitch): the switch and each reward's command
 *                                                                       (refreshes the reward list from Twitch, at most once a minute)
 *     PUT  /stream/bot/api/basics/reward-commands/:platform/:channelId  { on }   (features_enabled.reward_commands)
 *     PUT  /stream/bot/api/basics/reward-commands/:platform/:channelId/:rewardId  { enabled, name }
 *     PUT  /stream/bot/api/basics/public-page                           { public, about, showSchedule, showTips, showPoints, hidden, newKey }
 *     GET|PUT /stream/bot/api/basics/shoutouts                          the auto shoutout list
 *     GET  /stream/bot/api/basics/bots                                  your own bot accounts (no tokens) and the sign-in links
 *     POST /stream/bot/api/basics/bots/kick/self                        { channelId }: reply as the streamer on Kick, with the channel's own sign-in
 *     POST /stream/bot/api/basics/bots/:platform/unlink
 *     GET|PUT /stream/bot/api/basics/ads                                automatic ads + what the grant allows + the last decision
 *     GET|PUT /stream/bot/api/basics/first-wave                         first-wave VIPs
 *     GET|PUT /stream/bot/api/basics/social                             new posts in chat
 *     GET  /stream/bot/api/basics/channel                               tags and the schedule (Twitch), with what the grant allows
 *     PUT  /stream/bot/api/basics/tags                                  { tags }
 *     POST /stream/bot/api/basics/schedule                              { startTime, timezone, durationMin, recurring, title, categoryId }
 *     PATCH /stream/bot/api/basics/schedule/:id                         the same fields, or { canceled }
 *     DELETE /stream/bot/api/basics/schedule/:id
 *     PUT  /stream/bot/api/basics/schedule-break                        { on, start, end, timezone }  a schedule break (vacation)
 *     GET  /stream/bot/api/basics/timers                                your stream bot timers and timer groups
 *     POST /stream/bot/api/basics/timer-groups, PUT|DELETE /stream/bot/api/basics/timer-groups/:id
 *   Sign-in for your own bot account (the existing callbacks, multiplexed by a session flag; no new redirect URL):
 *     GET  /auth/twitch/streambot/bot   (dashboard/routes/auth-twitch-streambot.js)   GET /auth/kick/streambot/bot (here)
 *
 * A missing Twitch scope never fails silently: every read says per feature whether the grant allows it (channel-grant.js
 * grantFor), the pages show the reason and the Connections page link, and a save that needs a scope the grant lacks is refused
 * with that reason (409). No profile id is read from a request; a channel in a URL must be one linked to the signed-in user's
 * profile with a channel bot row. Rate limits per user: reads 60 a minute, saves 30. Literal paths before /:param; no router.use.
 * Tested in tests/wave-a-routes.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import crypto from 'node:crypto';
import realPool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { invalidateChannelCache } from '../../services/certifried-bot/command-registry.js';
import { saveBuiltin } from '../../services/certifried-bot/command-edit.js';
import { limitsOf } from '../../services/certifried-bot/command-state.js';
import { cleanOptions, parseOptions, optionsText } from '../../services/certifried-bot/command-options.js';
import { validateCommandResponse, validateCooldown, validateAliases, validateCommandName } from '../../utils/input-validation.js';
import { DEFAULT_COMMANDS, TWITCH_ONLY_DEFAULTS, defaultByKey, REPLY_VARS } from '../../core/stream-bot/channel-basics/defaults.js';
import { cleanPublicPage, cleanChatSettings, cleanAutoAds, cleanAutoShoutouts, cleanFirstWave, cleanSocialChat, AD_LENGTHS, SOCIAL_KINDS } from '../../core/stream-bot/channel-basics/settings.js';
import { profileByPageKey, commandList, buildPublicView } from '../../core/stream-bot/channel-basics/public-page.js';
import { createChannelTools, cleanTags, SCOPE } from '../../core/stream-bot/channel-basics/channel-tools.js';
import { AD_SCOPES } from '../../core/stream-bot/channel-basics/auto-ads.js';
import { createTimerGroupStore, cleanGroup, GROUP_LIMITS } from '../../core/stream-bot/channel-basics/timer-groups.js';
import { createTimerStore, timerView, timerProblem, TIMER_WHERE } from '../../core/stream-bot/timers.js';
import { KICK_BOT_SCOPES, getBotAccounts } from '../../core/stream-bot/channel-basics/bot-accounts.js';
import { kickBotProblem } from '../../core/stream-bot/kick-scopes.js';
import { grantFor, RECONNECT_HREF } from '../../core/stream-bot/channel-grant.js';
import { rewardCommandsFor, rewardSettings, cleanRewardSettings, refreshRewards, NAME_RE } from '../../core/stream-bot/channel-basics/reward-commands.js';
import { twitchChannelBots } from './stream-bot-channel.js';
import { mountResponderRoutes, builtinColumns, BUILTIN_COMMANDS_SQL } from './channel-bot-commands.js';
import { builtinList } from '../../services/certifried-bot/command-state.js';
import { SMOKE_GAMES, isGameOn } from '../../services/certifried-bot/game-switches.js';
import { ownerOnly } from '../../core/stream-bot/activity/editors.js';
import { recordActivity } from '../../core/stream-bot/activity/log.js';
import { alsoAnswers } from '../../core/stream-bot/chat-words.js';
import { streamerCard } from '../services/discord-card.js';

const LOG = '[StudioWebBasics]';
const DASHBOARD_URL = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');
const PAGES = Object.freeze(['commands', 'channel']);
const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);
const parse = (v) => { if (v == null) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v) || {}; } catch { return {}; } };

function needPage(req, res, next) {
    if (signedIn(req)) return next();
    const m = String(req.path || '').match(/^\/studio\/web\/([a-z]+)$/);
    return res.redirect('/auth/discord?returnTo=' + encodeURIComponent(m && PAGES.includes(m[1]) ? `/studio/web/${m[1]}` : '/studio/web'));
}
function needApi(req, res, next) {
    if (signedIn(req)) return next();
    return res.status(401).json({ ok: false, error: 'signed_out', message: 'You are signed out. Sign in again and retry.' });
}

/** The user's Twitch and Kick channels that the channel bot serves: [{ platform, channelId, id (tokes row), name }]. */
export async function channelBots({ store, db, ownerId }) {
    const tw = (await twitchChannelBots({ store, db, ownerId })).map((c) => ({ platform: 'twitch', ...c }));
    const profile = await store.getProfileByOwner(ownerId);
    const out = [...tw];
    if (profile) {
        for (const c of (await store.listChannels(profile.id)).filter((x) => x.platform === 'kick')) {
            const [[row]] = await db.execute("SELECT id, channel_id, channel_name FROM tokes_channels WHERE platform = 'kick' AND channel_id = ?", [String(c.platform_user_id)]);
            if (row) out.push({ platform: 'kick', id: Number(row.id), channelId: String(row.channel_id), name: row.channel_name || c.login || c.display_name });
        }
    }
    return out;
}

/** A linked Kick channel the bot cannot talk on yet: its owner has not signed in for the chat bot (Connections, "Link only"). */
export const kickWaiting = async (store, profileId, list) => (await store.listChannels(profileId)).some((c) => c.platform === 'kick' && !list.some((x) => x.platform === 'kick' && x.channelId === String(c.platform_user_id)));

export function createBasicsRouter({ getSb = getStreamBot, db = realPool, bots = null, limits = {}, fetchImpl = null, kickSignIn = channelKickSignIn } = {}) {
    const router = express.Router();
    const lim = { read: 60, save: 30, page: 60, ...limits };
    const userKey = (req) => `u:${String(req.user?.id || 'anon')}`;
    const limiter = (max, message) => rateLimit({ windowMs: 60_000, max, standardHeaders: true, legacyHeaders: false, keyGenerator: userKey, message: { ok: false, error: 'rate_limited', message } });
    const readLimiter = limiter(lim.read, 'Too many requests. Wait a minute.');
    const saveLimiter = limiter(lim.save, 'Too many changes. Wait a minute.');
    const pageLimiter = rateLimit({ windowMs: 60_000, max: lim.page, standardHeaders: true, legacyHeaders: false });
    const botsOf = async () => bots || getBotAccounts();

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
    const twitchOf = async (sb, profile) => (await sb.store.listChannels(profile.id)).find((c) => c.platform === 'twitch') || null;
    /** What the profile's Twitch grant allows for each scope: { scope: grantFor result } (no Twitch channel: every one says so). */
    async function grants(sb, profile, scopes) {
        const tw = await twitchOf(sb, profile);
        const out = {};
        for (const s of scopes) {
            out[s] = tw ? await grantFor({ store: sb.store, broadcasterId: tw.platform_user_id, scope: s })
                : { ok: false, state: 'no_profile', scope: s, reconnectHref: RECONNECT_HREF, message: 'Link a Twitch channel on Connections first.' };
        }
        return out;
    }
    const refuse = (res, g) => res.status(409).json({ ok: false, error: 'scope_missing', scope: g.scope, state: g.state, reconnectHref: g.reconnectHref, message: `Not saved: ${g.message}` });
    const helixFail = (res, err, fallback) => {
        if (err?.code === 'missing_scope' || err?.code === 'no_grant' || err?.code === 'needs_reauth') {
            return res.status(409).json({ ok: false, error: err.code, reconnectHref: RECONNECT_HREF, message: err.message });
        }
        if (err?.status === 400) return res.status(400).json({ ok: false, error: err.code || 'invalid', errors: err.errors || [err.message], message: err.message });
        return res.status(502).json({ ok: false, error: 'twitch', message: `${fallback} Twitch said: ${String(err?.message || 'no answer').slice(0, 200)}` });
    };
    const pageUrl = (pp) => (pp?.public === true && pp.key ? `${DASHBOARD_URL}/stream/bot/page/${pp.key}` : null);

    // ── pages ──
    for (const p of PAGES) {
        router.get(`/studio/web/${p}`, needPage, (req, res) => {
            try {
                res.setHeader('Cache-Control', 'no-store');
                res.render(`studio-web-${p}`, { user: req.user, site: DASHBOARD_URL });
            } catch (err) {
                logger.error(`${LOG} page failed`, { page: p, error: err?.message });
                if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user, error: 'This Studio Web page could not be loaded. Try again in a minute.' });
            }
        });
    }

    router.get('/studio/web/timers', (req, res) => res.redirect('/stream/bot/timers#groups'));

    // ── the public channel page ──
    router.get('/stream/bot/page/:key', pageLimiter, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
        res.setHeader('Referrer-Policy', 'no-referrer');
        try {
            const sb = await getSb();
            const profile = await profileByPageKey(db, String(req.params.key), sb.store.prefix || 'stream_bot_');
            if (!profile) return res.status(404).render('error-tailwind', { user: req.user || null, error: 'This page does not exist or is switched off.' });
            const pp = profile.settings.publicPage || {};
            const channels = await sb.store.listChannels(profile.id);
            const commandSets = [];
            for (const c of channels.filter((x) => x.platform === 'twitch' || x.platform === 'kick')) {
                const [[row]] = await db.execute('SELECT id, channel_name FROM tokes_channels WHERE platform = ? AND channel_id = ?', [c.platform, String(c.platform_user_id)]);
                if (!row) continue;
                const list = await commandList(db, row.id, { hidden: pp.hidden, showModOnly: pp.showModOnly === true });
                commandSets.push({ platform: c.platform, channel: row.channel_name || c.login, ...list });
            }
            let schedule = null;
            const tw = channels.find((c) => c.platform === 'twitch');
            if (tw && pp.showSchedule !== false) schedule = await publicSchedule(tw.platform_user_id).catch(() => null);
            let points = null;
            const v = profile.settings.viewers;
            if (v && v.tracking !== false) {
                const { withDefaults } = await import('../../core/stream-bot/viewers/settings.js');
                const w = withDefaults(v);
                points = { currency: w.currency, every: w.earn.minutes, per: w.earn.points, follow: w.earn.follow, sub: w.earn.sub, raid: w.earn.raid };
            }
            const view = buildPublicView({ profile, channels, commandSets, schedule, points, base: DASHBOARD_URL });
            // Wave C: a link to the public Effect board when the streamer lists it there (dashboard/routes/studio-web-effects.js).
            const fx = profile.settings.effects?.board;
            const effectsUrl = fx?.on && fx.publicBoard !== false ? `${DASHBOARD_URL}/stream/bot/page/${encodeURIComponent(String(req.params.key))}/effects` : null;
            // Wave F: a link to the text to speech guide while TTS is on (dashboard/routes/studio-web-tts.js).
            const ttsUrl = profile.settings.ttsPlus?.enabled === true ? `${DASHBOARD_URL}/stream/bot/page/${encodeURIComponent(String(req.params.key))}/tts` : null;
            return res.render('stream-bot-public-page', { user: req.user || null, view, effectsUrl, ttsUrl, discordCard: streamerCard({ view }) });
        } catch (err) {
            logger.error(`${LOG} public page failed`, { error: err?.message });
            if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user || null, error: 'This page could not be loaded. Try again in a minute.' });
        }
        return undefined;
    });

    /** The next streams on a Twitch schedule, read with the app token (no scope; public on Twitch too). */
    async function publicSchedule(broadcasterId) {
        const { getAccessToken } = await import('../../utils/platforms/twitch.js');
        const token = await getAccessToken();
        if (!token) return null;
        const f = fetchImpl || ((...a) => fetch(...a));
        const r = await f(`https://api.twitch.tv/helix/schedule?broadcaster_id=${encodeURIComponent(String(broadcasterId))}&first=10`, { headers: { 'Client-Id': process.env.TWITCH_CLIENT_ID || '', Authorization: `Bearer ${token}` } });
        if (!r.ok) return null;
        const d = (await r.json())?.data || {};
        return (d.segments || []).filter((s) => !s.canceled_until).map((s) => ({ start: s.start_time, end: s.end_time, title: String(s.title || '').slice(0, 140), category: s.category?.name || '' }));
    }

    // ── commands ──
    const channelsOf = (sb, req) => channelBots({ store: sb.store, db, ownerId: req.user.id });
    async function ownChannel(sb, req) {
        const platform = req.params.platform === 'kick' ? 'kick' : req.params.platform === 'twitch' ? 'twitch' : null;
        if (!platform || !/^\d{1,20}$/.test(String(req.params.channelId || ''))) return null;
        return (await channelsOf(sb, req)).find((c) => c.platform === platform && c.channelId === String(req.params.channelId)) || null;
    }
    const notYours = (res) => res.status(404).json({ ok: false, error: 'not_found', message: 'That channel is not linked to your stream bot, or CertiFried\'s chat bot does not serve it.' });

    async function defaultsFor(rowId) {
        const [[ch]] = await db.execute('SELECT features_enabled, command_prefix, cooldown_global, cooldown_user FROM tokes_channels WHERE id = ?', [rowId]);
        const [over] = await db.execute('SELECT * FROM tokes_channel_commands WHERE channel_id = ?', [rowId]);
        const by = new Map(over.map((o) => [o.command_key, o]));
        const [globals] = await db.execute(BUILTIN_COMMANDS_SQL);
        return {
            // The built-in commands that are not ready-made ones (a game's only while it is on), and the games' switches.
            others: builtinList(globals, over, ch?.features_enabled).filter((c) => !defaultByKey(c.key)).map((c) => ({ key: c.key, name: c.name, description: c.description, enabled: c.on,
                aliases: c.aliasBox, cooldown: c.cooldown, modOnly: c.modOnly, broadcasterOnly: c.broadcasterOnly, platforms: ['twitch', 'kick'] })),
            games: Object.fromEntries(SMOKE_GAMES.map((g) => [g, isGameOn(parse(ch?.features_enabled), g)])),
            commandsOn: parse(ch?.features_enabled).commands === true, prefix: ch?.command_prefix || '!',
            cooldownChannel: Number(ch?.cooldown_global) || 0, cooldownViewer: Number(ch?.cooldown_user) || 0, welcome: String(parse(ch?.features_enabled).welcome_message || ''),
            defaults: DEFAULT_COMMANDS.map((d) => {
                const o = by.get(d.key);
                const aliases = o?.custom_aliases != null ? parse(o.custom_aliases) : d.aliases;
                return { key: d.key, name: o?.custom_name || d.key, enabled: Number(o?.is_enabled) === 1, aliases: Array.isArray(aliases) ? aliases : [],
                    response: o?.custom_response || '', defaultReply: d.reply, cooldown: Number(o?.cooldown_override ?? d.cooldown), ...limitsOf(o, { mod_only: d.modOnly }),
                    options: parseOptions(o?.cmd_options),
                    description: d.description, platforms: TWITCH_ONLY_DEFAULTS.has(d.key) ? ['twitch'] : ['twitch', 'kick'] };
            }),
        };
    }

    router.get('/stream/bot/api/basics/commands', needApi, readLimiter, route(async (req, res, { sb, profile }) => {
        const list = await channelsOf(sb, req);
        const channels = [];
        for (const c of list) channels.push({ platform: c.platform, channelId: c.channelId, name: c.name, ...(await defaultsFor(c.id)) });
        const pp = profile.settings?.publicPage || {};
        const follow = await grants(sb, profile, ['moderator:read:followers', 'channel:manage:broadcast']);
        res.json({ ok: true, channels, kickWaiting: await kickWaiting(sb.store, profile.id, list), vars: REPLY_VARS, followGrant: follow['moderator:read:followers'], titleGrant: follow['channel:manage:broadcast'],
            publicPage: { ...cleanPublicPage(pp, pp).value, key: undefined, url: pageUrl(pp) } });
    }));

    const CHAT_COLUMN = { sign: 'command_prefix', cooldownChannel: 'cooldown_global', cooldownViewer: 'cooldown_user' };
    const CHAT_FEATURE = { on: 'commands', welcome: 'welcome_message' };
    router.put('/stream/bot/api/basics/commands/:platform/:channelId', needApi, saveLimiter, express.json({ limit: '4kb' }), route(async (req, res, { sb, profile }) => {
        const owned = await ownChannel(sb, req);
        if (!owned) return notYours(res);
        const v = cleanChatSettings(req.body);
        if (!v.ok) return res.status(400).json({ ok: false, error: 'invalid', errors: v.errors, message: v.errors[0] });
        const view = (d) => ({ on: d.commandsOn, sign: d.prefix, cooldownChannel: d.cooldownChannel, cooldownViewer: d.cooldownViewer, welcome: d.welcome || null, ...(v.value.games ? { games: d.games } : {}) });
        const before = view(await defaultsFor(owned.id));
        const columns = Object.keys(CHAT_COLUMN).filter((k) => v.value[k] !== undefined);
        if (columns.length) await db.execute(`UPDATE tokes_channels SET ${columns.map((k) => `${CHAT_COLUMN[k]} = ?`).join(', ')} WHERE id = ?`, [...columns.map((k) => v.value[k]), owned.id]);
        for (const k of Object.keys(CHAT_FEATURE)) {
            if (v.value[k] !== undefined) await db.execute(`UPDATE tokes_channels SET features_enabled = JSON_SET(COALESCE(features_enabled, '{}'), '$.${CHAT_FEATURE[k]}', JSON_EXTRACT(?, '$')) WHERE id = ?`, [JSON.stringify(v.value[k]), owned.id]);
        }
        for (const [game, on] of Object.entries(v.value.games || {})) {   // the names come from SMOKE_GAMES
            await db.execute(`UPDATE tokes_channels SET features_enabled = JSON_SET(COALESCE(features_enabled, '{}'), '$.${game}', JSON_EXTRACT(?, '$')) WHERE id = ?`, [JSON.stringify(on), owned.id]);
        }
        invalidateChannelCache(owned.id);
        const now = await defaultsFor(owned.id);
        await recordActivity({ profileId: profile.id, area: 'commands', action: 'set', target: `Chat commands on ${owned.name}`, before, after: view(now) });
        return res.json({ ok: true, ...now, message: 'Saved.' });
    }));

    // Before /:key below: "phrase-lists" is not a command.
    const repliesLimiter = (req, res, next) => (req.method === 'GET' ? readLimiter : saveLimiter)(req, res, next);
    mountResponderRoutes(router, { base: '/stream/bot/api/basics/commands/:platform', guard: [needApi, repliesLimiter, express.json({ limit: '64kb' })], label: LOG, db,
        resolve: async (req) => ownChannel(await getSb(), req), createdBy: (req) => String(req.user?.global_name || req.user?.username || 'owner').slice(0, 100),
        changed: async (req, owned, c) => {
            const profile = await (await getSb()).store.getProfileByOwner(req.user.id);
            if (profile) await recordActivity({ ...c, profileId: profile.id, area: 'commands', target: `${c.target} on ${owned.name}` });
        } });

    /** A built-in command in the activity log: switched, or changed; nothing when a save changed nothing. */
    async function logCommand(profile, owned, was, is) {
        const seen = ({ name, enabled, aliases, cooldown, modOnly, broadcasterOnly, response = '', options = null }) => ({ name, enabled, aliases, cooldown, modOnly, broadcasterOnly, response, options });
        const before = seen(was), after = seen(is);
        const onlySwitch = JSON.stringify({ ...before, enabled: null }) === JSON.stringify({ ...after, enabled: null });
        if (onlySwitch && before.enabled === after.enabled) return;
        await recordActivity({ profileId: profile.id, area: 'commands', action: onlySwitch ? (after.enabled ? 'on' : 'off') : 'edit', target: `!${after.name} on ${owned.name}`, before, after });
    }

    /** A built-in command that is not ready-made has no name, reply or options of the channel's own: only on or off, other names, how often and who. */
    async function saveOther(req, res, { sb, profile, owned }) {
        const key = String(req.params.key);
        const was = (await defaultsFor(owned.id)).others.find((c) => c.key === key);
        if (!was) return res.status(404).json({ ok: false, error: 'not_found', message: 'That is not a command of this channel, or its game is off.' });
        const b = req.body || {};
        const { columns, error } = builtinColumns(key, { custom_aliases: b.aliases, cooldown_override: b.cooldown, mod_only: b.modOnly, broadcaster_only: b.broadcasterOnly });
        if (error) return res.status(400).json({ ok: false, error: 'invalid', errors: [error], message: error });
        await saveBuiltin(db, owned.id, key, { ...columns, ...(b.enabled === undefined ? {} : { is_enabled: b.enabled === true ? 1 : 0 }) });
        const now = await defaultsFor(owned.id);
        const c = now.others.find((x) => x.key === key);
        await logCommand(profile, owned, was, c);
        const also = c.enabled && now.commandsOn ? await alsoAnswers({ db, store: sb.store, profile }, { command: { platform: owned.platform, names: [c.name, ...c.aliases] } }) : [];
        return res.json({ ok: true, ...now, message: ['Saved. The chat bot uses it within two minutes.', ...also].join(' ') });
    }

    router.put('/stream/bot/api/basics/commands/:platform/:channelId/:key', needApi, saveLimiter, express.json({ limit: '8kb' }), route(async (req, res, { sb, profile }) => {
        const owned = await ownChannel(sb, req);
        if (!owned) return notYours(res);
        const d = defaultByKey(String(req.params.key));
        if (!d) return saveOther(req, res, { sb, profile, owned });
        const b = req.body || {};
        const errors = [];
        let name = null;
        if (b.name !== undefined && String(b.name).trim() && String(b.name).trim().toLowerCase().replace(/^!/, '') !== d.key) {
            const v = validateCommandName(String(b.name).trim().replace(/^!/, ''));
            if (!v.valid) errors.push(v.error); else name = String(v.value).toLowerCase();
        }
        const al = validateAliases(Array.isArray(b.aliases) ? b.aliases.map((a) => String(a).replace(/^!/, '')) : b.aliases);
        if (!al.valid) errors.push(al.error);
        let response = null;
        if (b.response && String(b.response).trim()) { const v = validateCommandResponse(String(b.response)); if (!v.valid) errors.push(v.error); else response = v.value; }
        // Left empty: the command's own cooldown. Not sent: who may use it, and its options, stay as they are.
        const cd = b.cooldown === undefined || b.cooldown === null || b.cooldown === '' ? { valid: true, value: null } : validateCooldown(b.cooldown);
        if (!cd.valid) errors.push(cd.error);
        const limits = b.modOnly === undefined && b.broadcasterOnly === undefined ? {} : { mod_only: b.modOnly === true ? 1 : 0, broadcaster_only: b.broadcasterOnly === true ? 1 : 0 };
        const opts = b.options === undefined ? null : cleanOptions(b.options || {});
        if (opts && !opts.ok) errors.push(...opts.errors);
        if (errors.length) return res.status(400).json({ ok: false, error: 'invalid', errors, message: errors[0] });
        if (name) {
            // A new name may not be another command's name in this channel.
            const [[clashB]] = await db.execute('SELECT command_key FROM tokes_global_command_config WHERE command_key = ? AND command_key <> ?', [name, d.key]);
            const [[clashC]] = await db.execute('SELECT id FROM tokes_custom_commands WHERE channel_id = ? AND command_name = ?', [owned.id, name]);
            const [[clashR]] = await db.execute('SELECT command_key FROM tokes_channel_commands WHERE channel_id = ? AND custom_name = ? AND command_key <> ?', [owned.id, name, d.key]);
            if (clashB || clashC || clashR) return res.status(409).json({ ok: false, error: 'name_taken', message: `!${name} is already another command in this channel.` });
        }
        const enabled = b.enabled === true || b.enabled === 'true';
        const was = (await defaultsFor(owned.id)).defaults.find((x) => x.key === d.key);
        await saveBuiltin(db, owned.id, d.key, { custom_name: name, is_enabled: enabled ? 1 : 0, custom_aliases: JSON.stringify(al.value.map((a) => String(a).toLowerCase())),
            custom_response: response, cooldown_override: cd.value, ...limits, ...(opts ? { cmd_options: optionsText(opts.value) } : {}) });
        logger.info(`${LOG} ready-made command saved`, { channelRow: owned.id, key: d.key, enabled, renamed: !!name });
        const [[ch]] = await db.execute('SELECT features_enabled FROM tokes_channels WHERE id = ?', [owned.id]);
        const on = parse(ch?.features_enabled).commands === true;
        const now = await defaultsFor(owned.id);
        const c = now.defaults.find((x) => x.key === d.key);
        await logCommand(profile, owned, was, c);
        const also = enabled && on ? await alsoAnswers({ db, store: sb.store, profile }, { command: { platform: owned.platform, names: [c.name, ...c.aliases] } }) : [];
        return res.json({ ok: true, ...now,
            message: enabled && !on ? 'Saved. Chat commands are switched off for this channel, so it stays quiet until you switch them on (Add the starter set does both).' : ['Saved. The chat bot uses it within two minutes.', ...also].join(' ') });
    }));

    router.post('/stream/bot/api/basics/commands/:platform/:channelId/starter', needApi, saveLimiter, route(async (req, res, { sb, profile }) => {
        const owned = await ownChannel(sb, req);
        if (!owned) return notYours(res);
        for (const d of DEFAULT_COMMANDS) {
            if (owned.platform === 'kick' && TWITCH_ONLY_DEFAULTS.has(d.key)) continue;   // Kick shares neither date and has no channel points for bots
            await saveBuiltin(db, owned.id, d.key, { is_enabled: 1 });
        }
        await db.execute("UPDATE tokes_channels SET features_enabled = JSON_SET(COALESCE(features_enabled, '{}'), '$.commands', JSON_EXTRACT('true', '$')) WHERE id = ?", [owned.id]);
        invalidateChannelCache(owned.id);
        logger.info(`${LOG} starter set added`, { channelRow: owned.id, platform: owned.platform });
        await recordActivity({ profileId: profile.id, area: 'commands', action: 'on', target: `The starter set on ${owned.name}` });
        const now = await defaultsFor(owned.id);
        const also = await alsoAnswers({ db, store: sb.store, profile }, { command: { platform: owned.platform, names: now.defaults.filter((c) => c.enabled).flatMap((c) => [c.name, ...c.aliases]) } });
        return res.json({ ok: true, ...now, message: ['The starter set is on, and so are chat commands for this channel.', ...also].join(' ') });
    }));

    // ── reward commands (core/stream-bot/channel-basics/reward-commands.js): Twitch channels only ──
    async function rewardView(sb, owned, { refresh = true, profileId = null } = {}) {
        const [[ch]] = await db.execute('SELECT features_enabled, command_prefix FROM tokes_channels WHERE id = ?', [owned.id]);
        const feats = parse(ch?.features_enabled);
        let notice = null, rewards = null;
        if (refresh) {
            const r = await refreshRewards({ store: sb.store, twitch: sb.control?.twitch, profileId, broadcasterId: owned.channelId });
            if (r.ok) rewards = r.rewards; else notice = r.message;
        }
        const built = await rewardCommandsFor({ db, channel: { id: owned.id, platform: 'twitch', channel_id: owned.channelId }, feats, rewards, force: true });
        return { built, feats, view: { on: built.settings.on, commandsOn: feats.commands === true, prefix: ch?.command_prefix || '!', source: built.source, notice,
            rewards: built.list.map((e) => ({ id: e.id, title: e.title, name: e.name, derived: e.derived, custom: e.custom, enabled: e.enabled, status: e.status, takenBy: e.takenBy })) } };
    }
    async function saveRewardSettings(rowId, settings) {
        await db.execute("UPDATE tokes_channels SET features_enabled = JSON_SET(COALESCE(features_enabled, '{}'), '$.reward_commands', JSON_EXTRACT(?, '$')) WHERE id = ?",
            [JSON.stringify(cleanRewardSettings(settings)), rowId]);
        invalidateChannelCache(rowId);
    }
    const twitchOnly = (res) => res.status(400).json({ ok: false, error: 'twitch_only', message: 'Channel points are a Twitch feature, so reward commands are only for Twitch channels.' });

    router.get('/stream/bot/api/basics/reward-commands/:platform/:channelId', needApi, readLimiter, route(async (req, res, { sb, profile }) => {
        const owned = await ownChannel(sb, req);
        if (!owned) return notYours(res);
        if (owned.platform !== 'twitch') return twitchOnly(res);
        return res.json({ ok: true, ...(await rewardView(sb, owned, { profileId: profile.id })).view });
    }));

    router.put('/stream/bot/api/basics/reward-commands/:platform/:channelId', needApi, saveLimiter, express.json({ limit: '4kb' }), route(async (req, res, { sb }) => {
        const owned = await ownChannel(sb, req);
        if (!owned) return notYours(res);
        if (owned.platform !== 'twitch') return twitchOnly(res);
        const on = req.body?.on === true || req.body?.on === 'true';
        const [[ch]] = await db.execute('SELECT features_enabled FROM tokes_channels WHERE id = ?', [owned.id]);
        await saveRewardSettings(owned.id, { ...rewardSettings(parse(ch?.features_enabled)), on });
        logger.info(`${LOG} reward commands switched`, { channelRow: owned.id, on });
        const { view } = await rewardView(sb, owned, { refresh: false });
        return res.json({ ok: true, ...view, message: on && !view.commandsOn
            ? 'Saved. Chat commands are switched off for this channel, so the reward commands stay quiet until you switch them on (Add the starter set does it).'
            : on ? 'Saved. The chat bot answers them within two minutes.' : 'Saved. The reward commands are off.' });
    }));

    router.put('/stream/bot/api/basics/reward-commands/:platform/:channelId/:rewardId', needApi, saveLimiter, express.json({ limit: '4kb' }), route(async (req, res, { sb }) => {
        const owned = await ownChannel(sb, req);
        if (!owned) return notYours(res);
        if (owned.platform !== 'twitch') return twitchOnly(res);
        const rewardId = String(req.params.rewardId || '');
        const { built, feats } = await rewardView(sb, owned, { refresh: false });
        const entry = built.list.find((e) => e.id === rewardId);
        if (!entry) return res.status(404).json({ ok: false, error: 'not_found', message: 'That reward is not on your channel any more. Reload the page.' });
        const b = req.body || {};
        const typed = String(b.name ?? '').trim().replace(/^!/, '').toLowerCase();
        if (typed && !NAME_RE.test(typed)) return res.status(400).json({ ok: false, error: 'invalid', message: 'A command name is 1 to 25 letters a to z, digits or _.' });
        const settings = rewardSettings(feats);
        const name = typed && typed !== entry.derived ? typed : null;
        if (name) {
            // Not a name another command uses: a regular command, or another reward's working command.
            const other = built.byName.get(name);
            const regular = built.taken.get(name) || null;
            if (regular || (other && other.id !== entry.id)) {
                return res.status(409).json({ ok: false, error: 'name_taken', message: `!${name} is taken by ${regular || `the reward "${other.title}"`}.` });
            }
            settings.names[entry.id] = name;
        } else delete settings.names[entry.id];
        const enabled = b.enabled === undefined ? entry.enabled : (b.enabled === true || b.enabled === 'true');
        settings.off = settings.off.filter((id) => id !== entry.id);
        if (!enabled) settings.off.push(entry.id);
        await saveRewardSettings(owned.id, settings);
        logger.info(`${LOG} reward command saved`, { channelRow: owned.id, rewardId: entry.id, enabled, renamed: !!name });
        const { view } = await rewardView(sb, owned, { refresh: false });
        const now = view.rewards.find((e) => e.id === entry.id);
        return res.json({ ok: true, ...view, message: now?.status === 'ok' ? `Saved. !${now.name} answers within two minutes.` : 'Saved.' });
    }));

    router.put('/stream/bot/api/basics/public-page', needApi, saveLimiter, express.json({ limit: '8kb' }), route(async (req, res, { sb, profile }) => {
        const prev = profile.settings?.publicPage || {};
        const v = cleanPublicPage(req.body || {}, prev).value;
        await sb.store.setSettingsKey(profile.id, 'publicPage', v);
        return res.json({ ok: true, publicPage: { ...v, key: undefined, url: pageUrl(v) },
            message: v.public ? (req.body?.newKey ? 'Saved with a new address. The old one no longer works.' : 'Saved. The page is public.') : 'Saved. The page is off.' });
    }));

    // ── auto shoutouts ──
    router.get('/stream/bot/api/basics/shoutouts', needApi, readLimiter, route(async (req, res, { sb, profile }) => {
        const g = await grants(sb, profile, ['moderator:manage:shoutouts']);
        res.json({ ok: true, ...cleanAutoShoutouts(profile.settings?.autoShoutouts || {}).value, nativeGrant: g['moderator:manage:shoutouts'] });
    }));
    router.put('/stream/bot/api/basics/shoutouts', needApi, saveLimiter, express.json({ limit: '32kb' }), route(async (req, res, { sb, profile }) => {
        const v = cleanAutoShoutouts(req.body || {});
        if (!v.ok) return res.status(400).json({ ok: false, error: 'invalid', errors: v.errors, message: v.errors[0] });
        if (v.value.enabled && v.value.native && v.value.list.some((x) => x.platform === 'twitch')) {
            const g = (await grants(sb, profile, ['moderator:manage:shoutouts']))['moderator:manage:shoutouts'];
            if (!g.ok) return refuse(res, { ...g, message: `${g.message} Or switch off "Also send the Twitch shoutout".` });
        }
        await sb.store.setSettingsKey(profile.id, 'autoShoutouts', v.value);
        sb.basics?.shoutouts?.forget(profile.id);
        return res.json({ ok: true, ...v.value, message: 'Saved.' });
    }));

    // ── own bot accounts ──
    router.get('/stream/bot/api/basics/bots', needApi, readLimiter, route(async (req, res, { sb, profile }) => {
        const b = await botsOf();
        const view = await b.view(profile.id);
        const g = await grants(sb, profile, ['channel:bot']);
        const kickReady = !!(process.env.KICK_BOT_CLIENT_ID || process.env.KICK_CLIENT_ID);
        const mine = (await sb.store.listChannels(profile.id)).filter((c) => c.platform === 'kick').map((c) => ({ id: String(c.platform_user_id), name: c.display_name || c.login || String(c.platform_user_id) }));
        // An editor sees which account posts; connecting one is the streamer's (it would sign the editor's own account in).
        res.json({ ok: true, ...view, channelBotGrant: g['channel:bot'], locked: !!req.cfEditor, kickChannels: mine, signIn: { twitch: '/auth/twitch/streambot/bot', kick: kickReady ? '/auth/kick/streambot/bot' : null } });
    }));
    router.post('/stream/bot/api/basics/bots/kick/self', needApi, ownerOnly, saveLimiter, express.json({ limit: '1kb' }), route(async (req, res, { sb, profile }) => {
        const b = await botsOf();
        const r = await linkKickSelf({ sb, profile, bots: b, channelId: req.body?.channelId, kickSignIn });
        if (r.error) return res.status(409).json({ ok: false, error: 'not_ready', message: r.error });
        return res.json({ ok: true, ...(await b.view(profile.id)), message: 'Replies in your Kick chat now come from you.' });
    }));
    router.post('/stream/bot/api/basics/bots/:platform/unlink', needApi, ownerOnly, saveLimiter, route(async (req, res, { profile }) => {
        const platform = req.params.platform === 'kick' ? 'kick' : req.params.platform === 'twitch' ? 'twitch' : null;
        if (!platform) return res.status(404).json({ ok: false, error: 'not_found', message: 'Twitch or Kick only.' });
        const b = await botsOf();
        // The channel's own account (reply as the streamer) is the same Twitch app and user as the Stream bot grant: its row is
        // deleted, but nothing is revoked at Twitch.
        const before = (await b.view(profile.id).catch(() => null))?.[platform] || null;
        const ownAccount = !!(before && (before.self || before.shared));
        const token = ownAccount ? null : await b.tokenFor(profile.id, platform).catch(() => null);
        if (token && platform === 'twitch') {
            const f = fetchImpl || ((...a) => fetch(...a));
            await f(`https://id.twitch.tv/oauth2/revoke?${new URLSearchParams({ client_id: process.env.TWITCH_CLIENT_ID || '', token })}`, { method: 'POST' }).catch(() => {});
        }
        const removed = await b.unlink(profile.id, platform);
        logger.info(`${LOG} own bot unlinked`, { profileId: profile.id, platform, removed });
        return res.json({ ok: true, removed, ...(await b.view(profile.id)), message: 'Removed. CertiFried\'s own bot posts in your chat again.' });
    }));

    // ── automatic ads ──
    const adGrantList = [AD_SCOPES.read, AD_SCOPES.run, AD_SCOPES.snooze];
    router.get('/stream/bot/api/basics/ads', needApi, readLimiter, route(async (req, res, { sb, profile }) => {
        const s = profile.settings?.autoAds;
        res.json({ ok: true, ...(s ? cleanAutoAds(s).value : cleanAutoAds({ everyMin: 60, length: 90 }).value), lengths: AD_LENGTHS,
            grants: await grants(sb, profile, adGrantList), status: sb.basics?.autoAds?.status(profile.id) || null });
    }));
    router.put('/stream/bot/api/basics/ads', needApi, saveLimiter, express.json({ limit: '4kb' }), route(async (req, res, { sb, profile }) => {
        const v = cleanAutoAds(req.body || {});
        if (!v.ok) return res.status(400).json({ ok: false, error: 'invalid', errors: v.errors, message: v.errors[0] });
        if (v.value.enabled) {
            const g = await grants(sb, profile, adGrantList);
            for (const s of [AD_SCOPES.read, AD_SCOPES.run]) if (!g[s].ok) return refuse(res, g[s]);
            if (v.value.snoozeForHype && !g[AD_SCOPES.snooze].ok) return refuse(res, { ...g[AD_SCOPES.snooze], message: `${g[AD_SCOPES.snooze].message} Or switch off "Snooze Twitch's break during a hype train or raid".` });
        }
        await sb.store.setSettingsKey(profile.id, 'autoAds', v.value);
        return res.json({ ok: true, ...v.value, message: v.value.enabled ? 'Saved. Ads run on this plan the next time you are live.' : 'Saved. Automatic ads are off.' });
    }));

    // ── first-wave VIPs ──
    router.get('/stream/bot/api/basics/first-wave', needApi, readLimiter, route(async (req, res, { sb, profile }) => {
        const s = profile.settings?.firstWaveVip || {};
        res.json({ ok: true, ...cleanFirstWave(s).value, added: Array.isArray(s.added) ? s.added.map((a) => ({ name: a.name, at: a.at })) : [],
            vipGrant: (await grants(sb, profile, ['channel:manage:vips']))['channel:manage:vips'] });
    }));
    router.put('/stream/bot/api/basics/first-wave', needApi, saveLimiter, express.json({ limit: '4kb' }), route(async (req, res, { sb, profile }) => {
        const v = cleanFirstWave(req.body || {}).value;
        if (v.enabled) { const g = (await grants(sb, profile, ['channel:manage:vips']))['channel:manage:vips']; if (!g.ok) return refuse(res, g); }
        const prev = profile.settings?.firstWaveVip || {};
        await sb.store.setSettingsKey(profile.id, 'firstWaveVip', { ...v, added: Array.isArray(prev.added) ? prev.added : [] });   // keep who to remove at offline
        sb.basics?.firstWave?.forget(profile.id);
        return res.json({ ok: true, ...v, message: 'Saved.' });
    }));

    // ── social posts in chat ──
    router.get('/stream/bot/api/basics/social', needApi, readLimiter, route(async (req, res, { profile }) => {
        res.json({ ok: true, ...cleanSocialChat(profile.settings?.socialChat || {}).value, kinds: SOCIAL_KINDS });
    }));
    router.put('/stream/bot/api/basics/social', needApi, saveLimiter, express.json({ limit: '8kb' }), route(async (req, res, { sb, profile }) => {
        const v = cleanSocialChat(req.body || {});
        if (!v.ok) return res.status(400).json({ ok: false, error: 'invalid', errors: v.errors, message: v.errors[0] });
        await sb.store.setSettingsKey(profile.id, 'socialChat', v.value);
        sb.basics?.social?.forget();
        return res.json({ ok: true, ...v.value, message: 'Saved.' });
    }));

    // ── tags and schedule ──
    const toolsOf = (sb) => createChannelTools({ helix: sb.helix });
    router.get('/stream/bot/api/basics/channel', needApi, readLimiter, route(async (req, res, { sb, profile }) => {
        const tw = await twitchOf(sb, profile);
        if (!tw) return res.json({ ok: true, twitch: null, message: 'Link a Twitch channel on Connections to edit tags and the schedule.' });
        const g = await grants(sb, profile, [SCOPE.broadcast, SCOPE.schedule, SCOPE.whispers]);
        const tools = toolsOf(sb);
        let tags = null; let schedule = null; let tagsError = null; let scheduleError = null;
        if (g[SCOPE.broadcast].state !== 'no_grant' && g[SCOPE.broadcast].state !== 'other_account') {
            try { tags = (await tools.getTags(profile.id)).tags; } catch (err) { tagsError = String(err?.message || '').slice(0, 200); }
            try { schedule = await tools.schedule(profile.id); } catch (err) { scheduleError = String(err?.message || '').slice(0, 200); }
        }
        res.json({ ok: true, twitch: { login: tw.login, channelId: String(tw.platform_user_id) }, tags, tagsError, schedule, scheduleError, grants: g });
    }));
    router.put('/stream/bot/api/basics/tags', needApi, saveLimiter, express.json({ limit: '4kb' }), route(async (req, res, { sb, profile }) => {
        const v = cleanTags(req.body?.tags);
        if (!v.ok) return res.status(400).json({ ok: false, error: 'invalid', errors: v.errors, message: v.errors[0] });
        const g = (await grants(sb, profile, [SCOPE.broadcast]))[SCOPE.broadcast];
        if (!g.ok) return refuse(res, g);
        try { return res.json({ ok: true, ...(await toolsOf(sb).setTags(profile.id, v.value)), message: 'Tags saved on Twitch.' }); }
        catch (err) { return helixFail(res, err, 'The tags were not saved.'); }
    }));
    const scheduleGate = async (sb, profile, res) => { const g = (await grants(sb, profile, [SCOPE.schedule]))[SCOPE.schedule]; if (!g.ok) { refuse(res, g); return false; } return true; };
    router.post('/stream/bot/api/basics/schedule', needApi, saveLimiter, express.json({ limit: '4kb' }), route(async (req, res, { sb, profile }) => {
        if (!(await scheduleGate(sb, profile, res))) return undefined;
        try { return res.json({ ok: true, segment: await toolsOf(sb).addSegment(profile.id, req.body || {}), message: 'Added to your Twitch schedule.' }); }
        catch (err) { return helixFail(res, err, 'Not added.'); }
    }));
    router.put('/stream/bot/api/basics/schedule-break', needApi, saveLimiter, express.json({ limit: '2kb' }), route(async (req, res, { sb, profile }) => {
        if (!(await scheduleGate(sb, profile, res))) return undefined;
        try { await toolsOf(sb).vacation(profile.id, req.body || {}); return res.json({ ok: true, message: req.body?.on ? 'Break saved: the schedule shows you are away.' : 'Break removed.' }); }
        catch (err) { return helixFail(res, err, 'Not saved.'); }
    }));
    router.patch('/stream/bot/api/basics/schedule/:id', needApi, saveLimiter, express.json({ limit: '4kb' }), route(async (req, res, { sb, profile }) => {
        if (!(await scheduleGate(sb, profile, res))) return undefined;
        try { return res.json({ ok: true, segment: await toolsOf(sb).editSegment(profile.id, req.params.id, req.body || {}), message: req.body?.canceled === true ? 'Cancelled on your Twitch schedule.' : 'Saved on your Twitch schedule.' }); }
        catch (err) { return helixFail(res, err, 'Not saved.'); }
    }));
    router.delete('/stream/bot/api/basics/schedule/:id', needApi, saveLimiter, route(async (req, res, { sb, profile }) => {
        if (!(await scheduleGate(sb, profile, res))) return undefined;
        try { await toolsOf(sb).deleteSegment(profile.id, req.params.id); return res.json({ ok: true, message: 'Removed from your Twitch schedule.' }); }
        catch (err) { return helixFail(res, err, 'Not removed.'); }
    }));

    // ── timer groups ──
    const groupStore = (sb) => createTimerGroupStore({ db, prefix: sb.store.prefix || 'stream_bot_' });
    async function timersOf(sb, profile) {
        const ts = createTimerStore({ db });
        const { own } = await ts.listForProfile(profile.id, []);
        const groupOf = new Map();
        try {
            const [rows] = await db.execute('SELECT id, group_id FROM tokes_timers WHERE profile_id = ? AND group_id IS NOT NULL', [profile.id]);
            for (const r of rows) groupOf.set(Number(r.id), Number(r.group_id));
        } catch { /* before migration 503: no groups */ }
        const automations = own.some((r) => r.automation_id != null) ? await sb.store.listAutomations(profile.id) : [];
        return own.map(timerView).map((t) => ({ ...t, groupId: groupOf.get(t.id) ?? null, problem: timerProblem(t, automations) }));
    }
    router.get('/stream/bot/api/basics/timers', needApi, readLimiter, route(async (req, res, { sb, profile }) => {
        let groups = []; let ready = true;
        try { groups = await groupStore(sb).list(profile.id); } catch (err) { if (err?.code === 'ER_NO_SUCH_TABLE') ready = false; else throw err; }
        res.json({ ok: true, ready, timers: await timersOf(sb, profile), groups, where: TIMER_WHERE, limits: GROUP_LIMITS });
    }));
    async function groupBody(sb, profile, req) {
        const own = new Set((await timersOf(sb, profile)).map((t) => t.id));
        return cleanGroup(req.body || {}, { ownTimerIds: own, youtube: !!sb.youtube?.service });
    }
    router.post('/stream/bot/api/basics/timer-groups', needApi, saveLimiter, express.json({ limit: '8kb' }), route(async (req, res, { sb, profile }) => {
        const v = await groupBody(sb, profile, req);
        if (!v.ok) return res.status(400).json({ ok: false, error: 'invalid', errors: v.errors, message: v.errors[0] });
        const gs = groupStore(sb);
        if (await gs.count(profile.id) >= GROUP_LIMITS.perProfile) return res.status(409).json({ ok: false, error: 'full', message: `At most ${GROUP_LIMITS.perProfile} groups.` });
        const id = await gs.create(profile.id, v.value);
        return res.json({ ok: true, id, groups: await gs.list(profile.id), timers: await timersOf(sb, profile), message: 'Group added. Its timers now take turns.' });
    }));
    router.put('/stream/bot/api/basics/timer-groups/:id', needApi, saveLimiter, express.json({ limit: '8kb' }), route(async (req, res, { sb, profile }) => {
        const id = /^\d{1,15}$/.test(String(req.params.id)) ? Number(req.params.id) : null;
        const gs = groupStore(sb);
        if (!id || !(await gs.get(profile.id, id))) return res.status(404).json({ ok: false, error: 'not_found', message: 'That group is gone.' });
        const v = await groupBody(sb, profile, req);
        if (!v.ok) return res.status(400).json({ ok: false, error: 'invalid', errors: v.errors, message: v.errors[0] });
        await gs.update(profile.id, id, v.value);
        return res.json({ ok: true, groups: await gs.list(profile.id), timers: await timersOf(sb, profile), message: 'Saved.' });
    }));
    router.delete('/stream/bot/api/basics/timer-groups/:id', needApi, saveLimiter, route(async (req, res, { sb, profile }) => {
        const id = /^\d{1,15}$/.test(String(req.params.id)) ? Number(req.params.id) : null;
        const gs = groupStore(sb);
        const removed = id ? await gs.remove(profile.id, id) : false;
        if (!removed) return res.status(404).json({ ok: false, error: 'not_found', message: 'That group is gone.' });
        return res.json({ ok: true, groups: await gs.list(profile.id), timers: await timersOf(sb, profile), message: 'Group removed. Its timers run on their own again.' });
    }));

    // ── Kick own bot sign-in (the Kick channel bot's registered callback, multiplexed by kickOwnBotState) ──
    router.get('/auth/kick/streambot/bot', (req, res) => {
        if (!signedIn(req)) return res.redirect('/auth/discord?returnTo=' + encodeURIComponent('/studio/web/commands'));
        const clientId = process.env.KICK_BOT_CLIENT_ID || process.env.KICK_CLIENT_ID;
        if (!clientId) return res.redirect('/studio/web/commands?error=kick_not_configured');
        const verifier = crypto.randomBytes(32).toString('base64url');
        const state = crypto.randomBytes(16).toString('hex');
        req.session.kickOwnBotState = state;
        req.session.kickOwnBotPKCE = verifier;
        const params = new URLSearchParams({ client_id: clientId, redirect_uri: `${DASHBOARD_URL}/tokes-bot/auth/kick/callback`, response_type: 'code',
            scope: KICK_BOT_SCOPES.join(' '), state, code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
        return res.redirect(`https://id.kick.com/oauth/authorize?${params}`);
    });

    return router;
}

const channelKickSignIn = async (id) => (await import('../../services/certifried-bot/defender/channel-tokens.js')).resolveChannel(id);
/**
 * Reply as the streamer on Kick: the channel's own account becomes the "own bot account", with no sign-in and no token of its own
 * (core/stream-bot/channel-basics/bot-accounts.js). Only for a Kick channel of this profile, and only when its sign-in may post.
 */
async function linkKickSelf({ sb, profile, bots, channelId, kickSignIn = channelKickSignIn }) {
    const ch = (await sb.store.listChannels(profile.id)).find((c) => c.platform === 'kick' && String(c.platform_user_id) === String(channelId));
    if (!ch) return { error: 'Link that Kick channel on Connections first.' };
    const problem = kickBotProblem(await kickSignIn(String(ch.platform_user_id)).catch(() => null), 'chat:write');
    if (problem) return { error: problem.message };
    await bots.link(profile.id, 'kick', { userId: String(ch.platform_user_id), login: ch.login || ch.display_name || '', self: true });
    logger.info(`${LOG} replies on Kick as the streamer`, { profileId: profile.id });
    return { ok: true };
}

/**
 * The Kick callback for an own bot account (called from dashboard/routes/auth-tokes-bot.js when req.session.kickOwnBotState
 * matches). Exchanges the code, reads the Kick user, stores it encrypted; never logs a token.
 */
export async function handleKickOwnBotCallback(req, res, { getSb = getStreamBot, fetchImpl = (...a) => fetch(...a), bots = null, kickSignIn = channelKickSignIn } = {}) {
    const back = '/studio/web/commands';
    const verifier = req.session.kickOwnBotPKCE;
    delete req.session.kickOwnBotState; delete req.session.kickOwnBotPKCE;
    if (!signedIn(req)) return res.redirect(`${back}?error=signed_out`);
    if (req.query.error || !req.query.code || !verifier) return res.redirect(`${back}?error=kick_bot_declined`);
    try {
        const clientId = process.env.KICK_BOT_CLIENT_ID || process.env.KICK_CLIENT_ID;
        const clientSecret = process.env.KICK_BOT_CLIENT_SECRET || process.env.KICK_CLIENT_SECRET;
        const tr = await fetchImpl('https://id.kick.com/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ client_id: clientId || '', client_secret: clientSecret || '', code: String(req.query.code), grant_type: 'authorization_code',
                redirect_uri: `${DASHBOARD_URL}/tokes-bot/auth/kick/callback`, code_verifier: verifier }) });
        const tok = await tr.json().catch(() => ({}));
        if (!tok?.access_token) { logger.warn(`${LOG} Kick own bot token exchange failed`, { status: tr.status }); return res.redirect(`${back}?error=kick_bot_failed`); }
        const ur = await fetchImpl('https://api.kick.com/public/v1/users', { headers: { Authorization: `Bearer ${tok.access_token}`, Accept: 'application/json' } });
        const ud = await ur.json().catch(() => ({}));
        const u = Array.isArray(ud?.data) ? ud.data[0] : ud?.data;
        if (!u?.user_id) return res.redirect(`${back}?error=kick_bot_failed`);
        const sb = await getSb();
        const profile = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
        // The channel's own account: it already has a sign-in with this same Kick app (/tokes-bot/auth/kick, renewed only in the bot
        // process), and that one posts. A second one, renewed on its own, could end it, so these tokens are neither kept nor revoked.
        const own = (await sb.store.listChannels(profile.id)).some((c) => c.platform === 'kick' && String(c.platform_user_id) === String(u.user_id));
        const b = bots || await getBotAccounts();
        if (own) return res.redirect((await linkKickSelf({ sb, profile, bots: b, channelId: u.user_id, kickSignIn })).ok ? `${back}?ok=kick_self` : `${back}?error=kick_self_sign_in`);
        await b.link(profile.id, 'kick', { userId: String(u.user_id), login: String(u.name || '').slice(0, 64), accessToken: tok.access_token, refreshToken: tok.refresh_token || null,
            expiresAt: tok.expires_in ? new Date(Date.now() + Number(tok.expires_in) * 1000) : null, scopes: String(tok.scope || KICK_BOT_SCOPES.join(' ')) });
        logger.info(`${LOG} Kick own bot linked`, { profileId: profile.id });
        return res.redirect(`${back}?ok=kick_bot`);
    } catch (err) {
        logger.error(`${LOG} Kick own bot callback failed`, { error: err?.message });
        return res.redirect(`${back}?error=kick_bot_failed`);
    }
}

export default createBasicsRouter();
