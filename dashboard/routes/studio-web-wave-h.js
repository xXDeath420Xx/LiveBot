/*
 * Studio Web Wave H (wave-h-report.md): your own chat commands with their options (#44, #45, #46), the activity log and editors
 * (#54), and giveaway prize keys with scheduled giveaways (#52). Pages are signed in unless noted; the API runs in the bot process.
 *
 *   Pages
 *     GET  /studio/web/editors                     the activity log, your editors (invite, areas, revoke), channels you edit
 *     GET  /studio/web/editors/accept/:code        accept an editor invite (signed in)
 *     GET  /prize/:token                           a giveaway winner's prize (public; the identity-only viewer sign-in)
 *     POST /prize/:token                           show the key, once, to the winning account
 *   API (session; 401 JSON without one; CSRF through the site's middleware)
 *     GET    /stream/bot/api/commands                                     channels, their own commands, built-in options, chat editing, variables
 *     POST   /stream/bot/api/commands/:channelRowId                       { name, response, cooldown, modOnly, broadcasterOnly, options }
 *     PUT    /stream/bot/api/commands/:channelRowId/chat-edit             { mode: off | mods | broadcaster }
 *     PUT    /stream/bot/api/commands/:channelRowId/builtin/:key          { options }   (#45 on a built-in command)
 *     PUT    /stream/bot/api/commands/:channelRowId/:name                 { response, cooldown, modOnly, broadcasterOnly, enabled, options }
 *     DELETE /stream/bot/api/commands/:channelRowId/:name
 *     GET    /stream/bot/api/activity                                     ?area=&kind=&before=   (owner only)
 *     GET    /stream/bot/api/editors                                      editors, open invites, Twitch editors (suggestions), channels you edit
 *     POST   /stream/bot/api/editors                                      { label, areas[], twitchLogin } → the invite link, shown once
 *     POST   /stream/bot/api/editors/work                                 { profileId | null }  work on a channel you edit, or stop
 *     POST   /stream/bot/api/editors/accept                               { code }
 *     PUT    /stream/bot/api/editors/:id                                  { areas[], label }
 *     POST   /stream/bot/api/editors/:id/revoke
 *     GET    /stream/bot/api/giveaway-prizes                              ?channel=<row id>  key lists (labels only), schedules
 *     POST   /stream/bot/api/giveaway-prizes/:channelRowId/keys           { pool, text }  one key per line ("label | key" or the key)
 *     DELETE /stream/bot/api/giveaway-prizes/:channelRowId/keys/:id       a key not given out yet
 *     POST   /stream/bot/api/giveaway-prizes/:channelRowId/give           { giveawayId, pool, announce }  the drawn winner's key link
 *     POST   /stream/bot/api/giveaway-prizes/:channelRowId/schedules      a scheduled giveaway; PUT|DELETE …/schedules/:id
 * A channel row in a URL must be one of the signed-in profile's (commandChannelsForProfile). No key is ever sent to the page, written
 * to a log or to the activity log. Rate limits per user: reads 60 a minute, saves 30; the prize page 20 a minute per address.
 * Literal paths before /:param; no router.use. Tested in tests/wave-h-routes.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import realPool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { reconnectPrompt } from '../../core/stream-bot/scope-plan.js';
import { commandChannelsForProfile, listCustomCommands, addCustomCommand, editCustomCommand, deleteCustomCommand, setBuiltinOptions, CHAT_EDIT_MODES } from '../../services/certifried-bot/command-edit.js';
import { parseOptions, REPLY_STYLES, WHEN, ON_EXPIRY, CROWD } from '../../services/certifried-bot/command-options.js';
import { VARS2 } from '../../services/certifried-bot/vars2.js';
import { templateVariables } from '../../services/certifried-bot/template-processor.js';
import { invalidateChannelCache } from '../../services/certifried-bot/command-registry.js';
import { createActivityLog, recordActivity, AREAS, ACTOR_KINDS, ACTOR_LABELS } from '../../core/stream-bot/activity/log.js';
import { createEditorStore, EDITOR_AREAS, AREA_KEYS, cleanAreas, areaOfPath, ownerOnly, INVITE_DAYS } from '../../core/stream-bot/activity/editors.js';
import { ownChannelMenu } from '../../core/site-places.js';
import { renewCsrfToken } from '../../utils/csrf-protection.js';
import { kickWaiting } from './studio-web-basics.js';
import { alsoAnswers } from '../../core/stream-bot/chat-words.js';
import { createPrizeStore, createScheduleStore, cleanSchedule, cleanPool, PRIZE_LIMITS, LINK_DAYS } from '../../services/certifried-bot/giveaway-prizes.js';
import { sessionAccounts } from './privacy-viewer.js';

const LOG = '[StudioWebWaveH]';
const DASHBOARD_URL = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');
const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);
const rowId = (v) => (/^\d{1,10}$/.test(String(v || '')) ? Number(v) : null);
const parse = (v) => { if (v == null) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v) || {}; } catch { return {}; } };

function needPage(req, res, next) {
    if (signedIn(req)) return next();
    return res.redirect('/auth/discord?returnTo=' + encodeURIComponent(String(req.originalUrl || '/studio/web/editors').slice(0, 200)));
}
function needApi(req, res, next) {
    if (signedIn(req)) return next();
    return res.status(401).json({ ok: false, error: 'signed_out', message: 'You are signed out. Sign in again and retry.' });
}

export function createWaveHRouter({ getSb = getStreamBot, db = realPool, encryption = null, limits = {}, now = () => Date.now() } = {}) {
    const router = express.Router();
    const lim = { read: 60, save: 30, prize: 20, ...limits };
    const userKey = (req) => `u:${String(req.cfEditor?.by?.id || req.user?.id || 'anon')}`;
    const limiter = (max, message, key = userKey) => rateLimit({ windowMs: 60_000, max, standardHeaders: true, legacyHeaders: false, keyGenerator: key, message: { ok: false, error: 'rate_limited', message } });
    const readLimiter = limiter(lim.read, 'Too many requests. Wait a minute.');
    const saveLimiter = limiter(lim.save, 'Too many changes. Wait a minute.');
    const prizeLimiter = rateLimit({ windowMs: 60_000, max: lim.prize, standardHeaders: true, legacyHeaders: false, message: 'Too many tries. Wait a minute.' });
    const form = express.urlencoded({ extended: false, limit: '2kb' });
    const activity = createActivityLog({ db, logger });
    const editors = createEditorStore({ db, now });
    let prizesP = null;
    const prizes = () => (prizesP ||= (async () => createPrizeStore({ db, encryption: encryption || (await import('../../utils/encryption.js')).default, now }))());
    const schedules = createScheduleStore({ db, now });

    const route = (fn) => async (req, res) => {
        try {
            const sb = await getSb();
            const profile = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
            await fn(req, res, { sb, profile });
        } catch (err) {
            logger.error(`${LOG} failed`, { path: req.route?.path, method: req.method, error: err?.message });
            if (!res.headersSent) res.status(500).json({ ok: false, error: 'server_error', message: 'Something went wrong. Try again.' });
        }
    };
    const bad = (res, message, status = 400) => res.status(status).json({ ok: false, error: 'invalid', message });
    const notYours = (res) => res.status(404).json({ ok: false, error: 'not_found', message: 'That channel is not one of yours.' });
    async function ownedRow(profile, id) {
        const want = rowId(id);
        if (!want) return null;
        return (await commandChannelsForProfile(db, profile.id)).find((c) => c.id === want) || null;
    }
    async function featuresOf(channelRowId) {
        const [[ch]] = await db.query('SELECT features_enabled FROM tokes_channels WHERE id = ?', [Number(channelRowId)]);
        return parse(ch?.features_enabled);
    }

    // ── pages ──
    router.get('/studio/web/editors', needPage, (req, res) => {
        const menu = ownChannelMenu(res.locals).flatMap((s) => s.pages);
        res.setHeader('Cache-Control', 'no-store');
        res.render('studio-web-editors', { user: req.user, inviteDays: INVITE_DAYS,
            areas: AREA_KEYS.map((k) => ({ key: k, label: EDITOR_AREAS[k].label, pages: menu.filter((p) => areaOfPath(p.href) === k).map((p) => p.label) })),
            kept: menu.filter((p) => !areaOfPath(p.href)).map((p) => p.label),
            logAreas: Object.entries(AREAS).map(([k, label]) => ({ key: k, label })), kinds: ACTOR_KINDS.map((k) => ({ key: k, label: ACTOR_LABELS[k] })) });
    });
    router.get('/studio/web/editors/accept/:code', needPage, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        let invite = null;
        try { invite = await editors.peek(req.params.code); } catch (err) { logger.warn(`${LOG} invite read failed`, { error: err?.message }); }
        res.render('studio-web-editor-accept', { user: req.user, code: invite ? String(req.params.code) : null, ownerName: invite?.ownerName || null,
            areas: invite ? invite.editor.areas.map((a) => EDITOR_AREAS[a].label) : [] });
    });

    // The prize page: no CertiFried account needed; the winner proves their Twitch or Kick account with the viewer sign-in.
    async function prizePage(req, res, extra = {}) {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Robots-Tag', 'noindex');
        const token = String(req.params.token || '');
        const p = await (await prizes()).peek(token).catch(() => null);
        const accounts = sessionAccounts(req.session, now());
        const mine = !!(p && accounts.some((a) => a.platform === p.winnerPlatform));
        res.render('prize-reveal', { user: req.user || null, token: p ? token : null, prize: p ? { label: p.label, status: p.status, expired: p.expired, winnerName: p.winnerName,
            platform: p.winnerPlatform, revealedAt: p.revealedAt } : null, signedInAs: accounts.map((a) => ({ platform: a.platform, name: a.name || a.login })), canTry: mine,
            signInHref: p ? `/privacy/viewer/${p.winnerPlatform}?return=${encodeURIComponent(`/prize/${token}`)}` : null, key: null, error: null, ...extra });
    }
    router.get('/prize/:token', prizeLimiter, async (req, res) => {
        try { await prizePage(req, res); } catch (err) {
            logger.warn(`${LOG} prize page failed`, { error: err?.message });
            if (!res.headersSent) res.status(500).send('Try again in a minute.');
        }
    });
    router.post('/prize/:token', prizeLimiter, form, async (req, res) => {
        try {
            const r = await (await prizes()).reveal(String(req.params.token || ''), sessionAccounts(req.session, now()));
            if (r.ok) {
                logger.info(`${LOG} prize shown`);   // no token, no key, no account
                return prizePage(req, res, { key: r.key, label: r.label });
            }
            const words = { not_winner: 'You are signed in, but not as the account that won. Sign in as the winning account.', already: 'This prize was already shown. CertiFried shows a key only once.',
                expired: 'This prize link has expired. Ask the streamer.', not_found: 'This prize link is not valid.' };
            return prizePage(req, res, { error: words[r.error] || words.not_found });
        } catch (err) {
            logger.warn(`${LOG} prize reveal failed`, { error: err?.message });
            if (!res.headersSent) res.status(500).send('Try again in a minute.');
        }
    });

    // ── commands (#44, #45, #46) ──
    router.get('/stream/bot/api/commands', needApi, readLimiter, route(async (req, res, { sb, profile }) => {
        const list = await commandChannelsForProfile(db, profile.id);
        const channels = [];
        for (const c of list) {
            const f = await featuresOf(c.id);
            const [builtins] = await db.query(`SELECT g.command_key, o.cmd_options FROM tokes_global_command_config g LEFT JOIN tokes_channel_commands o ON o.command_key = g.command_key AND o.channel_id = ?
                WHERE g.is_enabled = 1 AND g.command_key NOT IN ('cfx', 'cfxdaily', 'cfxmarket', 'cfxleaderboard', 'cfxsell') ORDER BY g.command_key`, [c.id]);
            channels.push({ id: c.id, platform: c.platform, channelId: c.channelId, name: c.name, commandsOn: f.commands === true, chatEdit: CHAT_EDIT_MODES.includes(f.chat_cmd_edit) ? f.chat_cmd_edit : 'off',
                commands: await listCustomCommands(db, c.id), builtins: builtins.map((b) => ({ key: b.command_key, options: parseOptions(b.cmd_options) })) });
        }
        return res.json({ ok: true, channels, kickWaiting: await kickWaiting(sb.store, profile.id, list), choices: { reply: REPLY_STYLES, when: WHEN, onExpiry: ON_EXPIRY, crowd: CROWD },
            variables: [...Object.entries(templateVariables).map(([k, d]) => ({ token: `{{${k}}}`, description: d })), ...VARS2.map(([k, d]) => ({ token: `{{${k}}}`, description: d, isNew: true }))] });
    }));
    /** What else answers a command's word in chat (core/stream-bot/chat-words.js). */
    const also = (sb, profile, c, name) => alsoAnswers({ db, store: sb.store, profile }, { command: { platform: c.platform, names: [String(name || '').replace(/^!/, '').trim()] } });
    router.post('/stream/bot/api/commands/:channelRowId', needApi, saveLimiter, express.json({ limit: '8kb' }), route(async (req, res, { sb, profile }) => {
        const c = await ownedRow(profile, req.params.channelRowId);
        if (!c) return notYours(res);
        const b = req.body || {};
        const r = await addCustomCommand(db, c.id, { name: b.name, response: b.response, cooldown: b.cooldown, modOnly: b.modOnly === true, broadcasterOnly: b.broadcasterOnly === true, options: b.options ?? undefined }, { profileId: profile.id });
        return r.ok ? res.json({ ok: true, id: r.id, commands: await listCustomCommands(db, c.id), also: await also(sb, profile, c, b.name) }) : bad(res, r.error);
    }));
    router.put('/stream/bot/api/commands/:channelRowId/chat-edit', needApi, saveLimiter, express.json({ limit: '1kb' }), route(async (req, res, { profile }) => {
        const c = await ownedRow(profile, req.params.channelRowId);
        if (!c) return notYours(res);
        const mode = String(req.body?.mode || '');
        if (!CHAT_EDIT_MODES.includes(mode)) return bad(res, 'Pick who may edit commands from chat: nobody, moderators, or only you.');
        const before = (await featuresOf(c.id)).chat_cmd_edit || 'off';
        await db.query(`UPDATE tokes_channels SET features_enabled = JSON_SET(COALESCE(features_enabled, '{}'), '$.chat_cmd_edit', ?) WHERE id = ?`, [mode, c.id]);
        invalidateChannelCache(c.id);
        await recordActivity({ profileId: profile.id, area: 'commands', action: 'set', target: `Chat editing on ${c.name}`, before: { mode: before }, after: { mode } });
        return res.json({ ok: true, mode });
    }));
    router.put('/stream/bot/api/commands/:channelRowId/builtin/:key', needApi, saveLimiter, express.json({ limit: '4kb' }), route(async (req, res, { profile }) => {
        const c = await ownedRow(profile, req.params.channelRowId);
        if (!c) return notYours(res);
        const r = await setBuiltinOptions(db, c.id, String(req.params.key), req.body?.options ?? null, { profileId: profile.id });
        return r.ok ? res.json({ ok: true }) : bad(res, r.error);
    }));
    router.put('/stream/bot/api/commands/:channelRowId/:name', needApi, saveLimiter, express.json({ limit: '8kb' }), route(async (req, res, { sb, profile }) => {
        const c = await ownedRow(profile, req.params.channelRowId);
        if (!c) return notYours(res);
        const b = req.body || {};
        const patch = {};
        for (const k of ['response', 'cooldown']) if (b[k] !== undefined) patch[k] = b[k];
        for (const k of ['modOnly', 'broadcasterOnly', 'enabled']) if (b[k] !== undefined) patch[k] = b[k] === true;
        if (b.options !== undefined) patch.options = b.options;
        const r = await editCustomCommand(db, c.id, String(req.params.name), patch, { profileId: profile.id });
        return r.ok ? res.json({ ok: true, command: r.command, also: b.enabled === false ? [] : await also(sb, profile, c, req.params.name) }) : bad(res, r.error);
    }));
    router.delete('/stream/bot/api/commands/:channelRowId/:name', needApi, saveLimiter, route(async (req, res, { profile }) => {
        const c = await ownedRow(profile, req.params.channelRowId);
        if (!c) return notYours(res);
        const r = await deleteCustomCommand(db, c.id, String(req.params.name), { profileId: profile.id });
        return r.ok ? res.json({ ok: true }) : bad(res, r.error, 404);
    }));

    // ── activity log and editors (#54) ──
    router.get('/stream/bot/api/activity', needApi, ownerOnly, readLimiter, route(async (req, res, { profile }) => {
        if (!(await activity.available())) return res.json({ ok: true, entries: [], notReady: true });
        const entries = await activity.list(profile.id, { area: req.query.area || null, kind: req.query.kind || null, beforeId: req.query.before || null, limit: 50 });
        return res.json({ ok: true, entries, more: entries.length === 50 });
    }));
    router.get('/stream/bot/api/editors', needApi, ownerOnly, readLimiter, route(async (req, res, { sb, profile }) => {
        if (!(await editors.available())) return res.json({ ok: true, notReady: true, editors: [], editing: [], twitch: null });
        let twitch = null;
        try {
            const { data } = await sb.helix.call(profile.id, 'GET', '/channels/editors', { query: (me) => ({ broadcaster_id: me.userId }), need: ['channel:read:editors'] });
            twitch = { ok: true, list: (data?.data || []).map((e) => ({ name: e.user_name, since: e.created_at })) };
        } catch (err) {
            if (err?.code === 'missing_scope') twitch = { ok: false, message: reconnectPrompt('twitch', 'suggestions from your Twitch editors', 'channel:read:editors', []) || 'Reconnect Twitch to see your Twitch editors.', href: '/auth/twitch/streambot' };
            else if (err?.code === 'no_grant') twitch = { ok: false, message: 'Connect Twitch for the stream bot to see your Twitch editors here.', href: '/stream/bot/connections' };
            else twitch = { ok: false, message: 'Twitch did not list your editors just now.' };
        }
        const working = req.session?.cfEditFor?.profileId || null;
        return res.json({ ok: true, editors: await editors.list(profile.id), editing: (await editors.editableBy(req.user.id)).map((e) => ({ ...e, areas: e.areas.map((a) => EDITOR_AREAS[a].label), active: working === e.profileId })), twitch });
    }));
    router.post('/stream/bot/api/editors/work', needApi, ownerOnly, saveLimiter, express.json({ limit: '1kb' }), route(async (req, res) => {
        const want = req.body?.profileId == null ? null : rowId(req.body.profileId);
        // Pages that are open now show the channel they were opened for: after the switch they can no longer save.
        if (!want) { if (req.session) { delete req.session.cfEditFor; renewCsrfToken(req, res); } return res.json({ ok: true, working: null, message: 'You are back on your own channel.' }); }
        const g = await editors.grantFor(want, req.user.id);
        if (!g) return res.status(403).json({ ok: false, error: 'not_editor', message: 'You are not an editor of that channel.' });
        req.session.cfEditFor = { profileId: want };
        renewCsrfToken(req, res);
        return res.json({ ok: true, working: want, message: `You are now working on ${g.ownerName}'s channel: ${g.areas.map((a) => EDITOR_AREAS[a].label).join(', ')}.` });
    }));
    router.post('/stream/bot/api/editors/accept', needApi, ownerOnly, saveLimiter, express.json({ limit: '1kb' }), route(async (req, res) => {
        const r = await editors.accept(String(req.body?.code || ''), { userId: req.user.id, userName: req.user.global_name || req.user.username || null });
        if (!r.ok) return bad(res, r.error, 409);
        await recordActivity({ profileId: r.editor.profileId, area: 'editors', action: 'accept', target: req.user.global_name || req.user.username || 'An editor', after: { areas: r.editor.areas } });
        return res.json({ ok: true, message: `You can now edit ${r.ownerName}'s channel. Pick it under "Channels you edit".` });
    }));
    router.post('/stream/bot/api/editors', needApi, ownerOnly, saveLimiter, express.json({ limit: '2kb' }), route(async (req, res, { profile }) => {
        const r = await editors.invite(profile.id, { label: req.body?.label, areas: req.body?.areas, twitchLogin: req.body?.twitchLogin, createdBy: req.user.username || null });
        if (!r.ok) return bad(res, r.error);
        await recordActivity({ profileId: profile.id, area: 'editors', action: 'invite', target: r.editor.label || 'Editor invite', after: { areas: r.editor.areas } });
        return res.json({ ok: true, link: `${DASHBOARD_URL}/studio/web/editors/accept/${r.code}`, editors: await editors.list(profile.id),
            message: `Send this link to the editor. It works once, for ${INVITE_DAYS} days, and is not shown again.` });
    }));
    router.put('/stream/bot/api/editors/:id', needApi, ownerOnly, saveLimiter, express.json({ limit: '2kb' }), route(async (req, res, { profile }) => {
        const id = rowId(req.params.id);
        const r = id ? await editors.update(profile.id, id, { areas: req.body?.areas, label: req.body?.label }) : { ok: false, error: 'Not found.' };
        if (!r.ok) return bad(res, r.error);
        await recordActivity({ profileId: profile.id, area: 'editors', action: 'edit', target: r.before.label || r.before.userName || 'Editor', before: { areas: r.before.areas }, after: { areas: r.after.areas } });
        return res.json({ ok: true, editors: await editors.list(profile.id) });
    }));
    router.post('/stream/bot/api/editors/:id/revoke', needApi, ownerOnly, saveLimiter, route(async (req, res, { profile }) => {
        const id = rowId(req.params.id);
        const r = id ? await editors.revoke(profile.id, id) : { ok: false, error: 'Not found.' };
        if (!r.ok) return bad(res, r.error, 404);
        await recordActivity({ profileId: profile.id, area: 'editors', action: 'revoke', target: r.editor.label || r.editor.userName || 'Editor', before: { areas: r.editor.areas } });
        return res.json({ ok: true, editors: await editors.list(profile.id) });
    }));

    // ── giveaway prize keys and schedules (#52) ──
    router.get('/stream/bot/api/giveaway-prizes', needApi, readLimiter, route(async (req, res, { profile }) => {
        const list = await commandChannelsForProfile(db, profile.id);
        const want = list.find((c) => c.id === rowId(req.query.channel)) || list[0] || null;
        if (!want) return res.json({ ok: true, channels: [], channel: null });
        const p = await prizes();
        let keys = { pools: [], keys: [] }; let sched = []; let ready = true;
        try { keys = await p.list(want.id); sched = await schedules.list(want.id); } catch (err) { if (err?.code === 'ER_NO_SUCH_TABLE') ready = false; else throw err; }
        const [recent] = await db.query("SELECT id, title, status, winner_username FROM tokes_giveaways WHERE channel_id = ? AND status = 'drawn' ORDER BY id DESC LIMIT 10", [want.id]);
        return res.json({ ok: true, notReady: !ready, channels: list.map((c) => ({ id: c.id, platform: c.platform, name: c.name })), channel: want.id, ...keys, schedules: sched,
            drawn: recent.map((g) => ({ id: g.id, title: g.title, winner: g.winner_username })), limits: PRIZE_LIMITS, linkDays: LINK_DAYS });
    }));
    router.post('/stream/bot/api/giveaway-prizes/:channelRowId/keys', needApi, saveLimiter, express.json({ limit: '128kb' }), route(async (req, res, { profile }) => {
        const c = await ownedRow(profile, req.params.channelRowId);
        if (!c) return notYours(res);
        const r = await (await prizes()).addKeys(c.id, req.body?.pool, String(req.body?.text || ''));
        if (!r.ok) return bad(res, r.error);
        await recordActivity({ profileId: profile.id, area: 'giveaways', action: 'add', target: `Prize keys (${r.pool})`, after: { added: r.added } });
        return res.json({ ok: true, added: r.added, message: `${r.added} key${r.added === 1 ? '' : 's'} added to "${r.pool}". They are stored encrypted and never shown here again.` });
    }));
    router.delete('/stream/bot/api/giveaway-prizes/:channelRowId/keys/:id', needApi, saveLimiter, route(async (req, res, { profile }) => {
        const c = await ownedRow(profile, req.params.channelRowId);
        if (!c) return notYours(res);
        const r = await (await prizes()).remove(c.id, rowId(req.params.id));
        if (!r.ok) return bad(res, 'Only a key that has not been given out can be removed.', 409);
        await recordActivity({ profileId: profile.id, area: 'giveaways', action: 'delete', target: 'A prize key' });
        return res.json({ ok: true });
    }));
    router.post('/stream/bot/api/giveaway-prizes/:channelRowId/give', needApi, saveLimiter, express.json({ limit: '1kb' }), route(async (req, res, { sb, profile }) => {
        const c = await ownedRow(profile, req.params.channelRowId);
        if (!c) return notYours(res);
        const gid = rowId(req.body?.giveawayId);
        const pool = cleanPool(req.body?.pool);
        if (!gid || !pool) return bad(res, 'Pick the giveaway and the key list.');
        const [[g]] = await db.query("SELECT id, title FROM tokes_giveaways WHERE id = ? AND channel_id = ? AND status = 'drawn'", [gid, c.id]);
        if (!g) return bad(res, 'That giveaway has no winner yet.', 404);
        const [[w]] = await db.query("SELECT platform_user_id, username FROM tokes_giveaway_entries WHERE giveaway_id = ? AND won_at IS NOT NULL AND (claim_status IS NULL OR claim_status <> 'forfeit') ORDER BY won_at DESC LIMIT 1", [gid]);
        if (!w) return bad(res, 'That giveaway has no winner yet.', 404);
        const p = await prizes();
        const [[dup]] = await db.query("SELECT id FROM tokes_giveaway_prize_keys WHERE giveaway_id = ? AND winner_user_id = ? AND status IN ('assigned', 'revealed')", [gid, String(w.platform_user_id)]);
        if (dup) return bad(res, `${w.username} already has a prize key for this giveaway.`, 409);
        const a = await p.assign(c.id, pool, { giveawayId: gid, platform: c.platform, userId: w.platform_user_id, name: w.username });
        if (!a.ok) return bad(res, a.error === 'no_keys' ? `The "${pool}" list has no keys left.` : 'The winner could not be given a key.', 409);
        const link = `${DASHBOARD_URL}/prize/${a.token}`;
        let announced = null;
        if (req.body?.announce === true) {
            const ch = (await sb.store.listChannels(profile.id)).find((x) => x.platform === c.platform && String(x.platform_user_id) === String(c.channelId));
            const r = ch ? await sb.io.sendChat({ profileId: profile.id, platform: c.platform, channelId: c.channelId, login: ch.login,
                text: `@${w.username} your prize for ${g.title}: open ${link} signed in as this ${c.platform === 'kick' ? 'Kick' : 'Twitch'} account. It shows once, only to you.` }).catch(() => null) : null;
            announced = !!(r && r.ok !== false);
        }
        await recordActivity({ profileId: profile.id, area: 'giveaways', action: 'give', target: `${g.title}: a prize key to ${w.username}` });
        return res.json({ ok: true, link, announced, message: announced === false ? 'The key is set aside, but the link could not be posted in chat. Send the winner the link yourself.' : `The prize is set aside for ${w.username}. The link works for ${LINK_DAYS} days, only for them.` });
    }));
    async function saveSchedule(req, res, { profile }, id) {
        const c = await ownedRow(profile, req.params.channelRowId);
        if (!c) return notYours(res);
        const v = cleanSchedule(req.body || {});
        if (!v.ok) return bad(res, v.errors[0]);
        const before = id ? await schedules.get(c.id, id) : null;
        if (id && !before) return bad(res, 'That schedule is not there any more.', 404);
        const r = await schedules.save(c.id, id, v.value);
        if (!r.ok) return bad(res, r.error || 'Could not save.');
        await recordActivity({ profileId: profile.id, area: 'giveaways', action: id ? 'edit' : 'add', target: `Scheduled giveaway: ${v.value.title}`,
            before: before ? { everyHours: before.everyHours, openMinutes: before.openMinutes, enabled: before.enabled, pool: before.pool } : undefined,
            after: { everyHours: v.value.everyHours, openMinutes: v.value.openMinutes, enabled: v.value.enabled, pool: v.value.pool } });
        return res.json({ ok: true, id: r.id, schedules: await schedules.list(c.id) });
    }
    router.post('/stream/bot/api/giveaway-prizes/:channelRowId/schedules', needApi, saveLimiter, express.json({ limit: '4kb' }), route((req, res, ctx) => saveSchedule(req, res, ctx, null)));
    router.put('/stream/bot/api/giveaway-prizes/:channelRowId/schedules/:id', needApi, saveLimiter, express.json({ limit: '4kb' }), route((req, res, ctx) => saveSchedule(req, res, ctx, rowId(req.params.id))));
    router.delete('/stream/bot/api/giveaway-prizes/:channelRowId/schedules/:id', needApi, saveLimiter, route(async (req, res, { profile }) => {
        const c = await ownedRow(profile, req.params.channelRowId);
        if (!c) return notYours(res);
        const r = await schedules.remove(c.id, rowId(req.params.id));
        if (!r.ok) return bad(res, 'That schedule is not there any more.', 404);
        await recordActivity({ profileId: profile.id, area: 'giveaways', action: 'delete', target: 'A scheduled giveaway' });
        return res.json({ ok: true, schedules: await schedules.list(c.id) });
    }));

    return router;
}

export default createWaveHRouter();
