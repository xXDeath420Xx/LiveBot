/*
 * Studio Web Wave B (2026-11-23, wave-b-report.md): moderation depth. Pages (signed in; their scripts read the API below) and the
 * API (bot process: cf-edge sends /stream/bot/api there). Everything acts on the signed-in user's own stream bot profile only.
 *
 *   Pages
 *     GET /studio/web/moderation     Lockdown, Sweep, the AutoMod queue, unban requests, pings, shared-ban matches (live tools)
 *     GET /studio/web/mod-settings   lockdown triggers and actions, sweep defaults, AutoMod auto-deny, participation gate, trusted
 *                                    viewers, feature bans, mod pings, chat history switch, the shared ban list opt-in
 *     GET /studio/web/chat-history   search the chat history and the moderation log, jump to a moment, undo a sweep
 *     GET /studio/web/tester         type a message: which filter, gate, mod command, command, keyword and automation would answer
 *   API (session; 401 JSON without one; CSRF on writes through the site's middleware and /js/csrf.js)
 *     GET  /stream/bot/api/moderation                              settings, lockdown state, active sweeps, what the grant allows
 *     PUT  /stream/bot/api/moderation/settings                     the `moderation` settings (moderation/settings.js cleanModeration)
 *     POST /stream/bot/api/moderation/lockdown                     { on }
 *     POST /stream/bot/api/moderation/sweep/preview                { pattern, regex, lookbackSeconds }
 *     POST /stream/bot/api/moderation/sweep                        { pattern, regex, lookbackSeconds, action, seconds, keepSeconds, blockTerm, blockMinutes }
 *     POST /stream/bot/api/moderation/sweep/:id/undo
 *     GET  /stream/bot/api/moderation/automod                      held messages
 *     POST /stream/bot/api/moderation/automod/:messageId           { allow }
 *     GET  /stream/bot/api/moderation/unban-requests               ?status=pending|approved|denied
 *     POST /stream/bot/api/moderation/unban-requests/:id           { approve, text }
 *     POST /stream/bot/api/moderation/ping                         { text }  (from Studio Web: the streamer's own test, or a moderator using the owner's page)
 *     GET  /stream/bot/api/moderation/alerts                       ?since=  held count, new pings, lockdown on (the live page polls it)
 *     GET  /stream/bot/api/moderation/shared                       membership per platform, matches waiting, my entries, list size
 *     PUT  /stream/bot/api/moderation/shared/:platform             { share, apply, autoConsent }
 *     POST /stream/bot/api/moderation/shared/add                   { platform, login, reason }
 *     DELETE /stream/bot/api/moderation/shared/:platform/:userId   remove one of my entries
 *     POST /stream/bot/api/moderation/shared/matches/:id           { decision: ban | ignore }
 *     GET  /stream/bot/api/moderation/history                      ?q=&user=&platform=&from=&to=&before=  chat history search
 *     GET  /stream/bot/api/moderation/history/:id/around           the lines around one line
 *     DELETE /stream/bot/api/moderation/history                    clear the chat history now
 *     GET  /stream/bot/api/moderation/log                          ?kind=&before=  the moderation log
 *     POST /stream/bot/api/moderation/test                         { platform, text, role, accountDays, watchMinutes, user }
 * A missing Twitch scope is never silent: GET lists, per feature, what the grant allows (channel-grant.js grantFor, with
 * "Reconnect Twitch to enable …"), and an action that needs a missing scope answers 409 with the reason and the Connections link.
 * Nothing on these pages sends to chat except the lockdown notice the streamer switched on and a sweep's own actions.
 * Rate limits per user: reads 90 a minute, writes 30, sweeps 10. Literal paths before /:param; no router.use.
 * Tested in tests/wave-b-routes.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import realPool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { grantFor, RECONNECT_HREF } from '../../core/stream-bot/channel-grant.js';
import { TRUSTED_COMMANDS, FEATURES, LIMITS, CHAT_LOG_DAYS, cleanSweep } from '../../core/stream-bot/moderation/settings.js';
import { MOD_SCOPES, words as twitchWords } from '../../core/stream-bot/moderation/twitch-mod.js';
import { gateDecision, isTrusted, bannedFrom } from '../../core/stream-bot/moderation/viewer-rules.js';
import { parseModCommand, mayRun } from '../../core/stream-bot/moderation/commands.js';
import { evaluateMessage, isExempt } from '../../services/certifried-bot/kick-automod.js';
import { decidePunishment, punishText } from '../../services/certifried-bot/filter-punish.js';
import { matchResponder } from '../../services/certifried-bot/auto-responder.js';

const LOG = '[StudioWebModeration]';
const PAGES = Object.freeze({
    moderation: 'studio-web-moderation', 'mod-settings': 'studio-web-mod-settings', 'chat-history': 'studio-web-chat-history', tester: 'studio-web-tester',
});
const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);
const SHARED = Object.freeze(['twitch', 'kick']);
const ROLES = Object.freeze({ viewer: [], sub: ['subscriber'], vip: ['vip'], mod: ['moderator'], trusted: [] });

function needPage(req, res, next) {
    if (signedIn(req)) return next();
    const m = String(req.path || '').match(/^\/studio\/web\/([a-z-]+)$/);
    return res.redirect('/auth/discord?returnTo=' + encodeURIComponent(m && PAGES[m[1]] ? `/studio/web/${m[1]}` : '/studio/web'));
}
function needApi(req, res, next) {
    if (signedIn(req)) return next();
    return res.status(401).json({ ok: false, error: 'signed_out', message: 'You are signed out. Sign in again and retry.' });
}

/** The per-feature scope check the pages show. */
export const ABILITIES = Object.freeze({
    lockdownModes: MOD_SCOPES.chatSettings, shield: MOD_SCOPES.shield, automodLevel: MOD_SCOPES.automodSettings, automodQueue: MOD_SCOPES.automod,
    unbanRead: MOD_SCOPES.unbanRead, unbanManage: MOD_SCOPES.unbanManage, timeouts: MOD_SCOPES.ban, deletes: MOD_SCOPES.chat, blockedTerms: MOD_SCOPES.blockedTerms,
});

export function createModerationRouter({ getSb = getStreamBot, db = realPool, limits = {}, grant = grantFor } = {}) {
    const router = express.Router();
    const lim = { read: 90, save: 30, sweep: 10, ...limits };
    const userKey = (req) => `u:${String(req.user?.id || 'anon')}`;
    const limiter = (max, message) => rateLimit({ windowMs: 60_000, max, standardHeaders: true, legacyHeaders: false, keyGenerator: userKey, message: { ok: false, error: 'rate_limited', message } });
    const readLimiter = limiter(lim.read, 'Too many requests. Wait a minute.');
    const saveLimiter = limiter(lim.save, 'Too many changes. Wait a minute.');
    const sweepLimiter = limiter(lim.sweep, 'Too many sweeps. Wait a minute.');

    const route = (fn) => async (req, res) => {
        try {
            const sb = await getSb();
            const profile = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
            if (!sb.moderation) return res.status(503).json({ ok: false, error: 'not_ready', message: 'Moderation starts after the next CertiFried update.' });
            await fn(req, res, { sb, profile, mod: sb.moderation });
        } catch (err) {
            logger.error(`${LOG} failed`, { path: req.path, method: req.method, error: err?.message });
            if (!res.headersSent) res.status(500).json({ ok: false, error: 'server_error', message: 'Something went wrong. Try again.' });
        }
        return undefined;
    };
    const channelsOf = (sb, profile) => sb.store.listChannels(profile.id);
    const twitchOf = async (sb, profile) => (await channelsOf(sb, profile)).find((c) => c.platform === 'twitch') || null;
    async function abilities(sb, profile) {
        const tw = await twitchOf(sb, profile);
        const out = {};
        for (const [k, scope] of Object.entries(ABILITIES)) {
            const g = tw ? await grant({ store: sb.store, broadcasterId: tw.platform_user_id, scope }) : { ok: false, state: 'no_profile', message: 'No Twitch channel is linked. Link one on Connections.', reconnectHref: RECONNECT_HREF };
            out[k] = { ok: !!g.ok, message: g.ok ? null : g.message, href: g.reconnectHref || RECONNECT_HREF, scope };
        }
        return out;
    }
    const refuse = (res, a) => res.status(409).json({ ok: false, error: 'missing_scope', message: a.message, reconnectHref: a.href });
    async function need(sb, profile, key) {
        const tw = await twitchOf(sb, profile);
        if (!tw) return { ok: false, message: 'No Twitch channel is linked. Link one on Connections.', href: RECONNECT_HREF };
        const g = await grant({ store: sb.store, broadcasterId: tw.platform_user_id, scope: ABILITIES[key] });
        return { ok: !!g.ok, message: g.message, href: g.reconnectHref || RECONNECT_HREF };
    }
    const actor = (req) => `${req.user.global_name || req.user.username || 'You'} (Studio Web)`;
    const id = (v) => (/^\d{1,18}$/.test(String(v || '')) ? Number(v) : null);

    // ── pages ──
    for (const [path, view] of Object.entries(PAGES)) {
        router.get(`/studio/web/${path}`, needPage, (req, res) => {
            try {
                res.setHeader('Cache-Control', 'no-store');
                res.render(view, { user: req.user });
            } catch (err) {
                logger.error(`${LOG} page failed`, { path: req.path, error: err?.message });
                if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user, error: 'This Studio Web page could not be loaded. Try again in a minute.' });
            }
        });
    }

    // ── overview and settings ──
    router.get('/stream/bot/api/moderation', needApi, readLimiter, route(async (req, res, { sb, profile, mod }) => {
        const chans = await channelsOf(sb, profile);
        res.json({
            ok: true, settings: mod.settings(profile), lockdown: mod.lockdown.state(profile.id), sweeps: mod.sweeperFor(profile).active(profile.id),
            abilities: await abilities(sb, profile), channels: chans.map((c) => ({ platform: c.platform, login: c.login || c.display_name })),
            heldCount: mod.automod.count(profile.id), pings: mod.pings(profile.id).slice(0, 10), tablesReady: mod.tablesReady,
            catalogue: { trustedCommands: TRUSTED_COMMANDS, features: Object.fromEntries(Object.entries(FEATURES).map(([k, f]) => [k, f.label])), limits: LIMITS, historyDays: CHAT_LOG_DAYS },
        });
    }));

    router.put('/stream/bot/api/moderation/settings', needApi, saveLimiter, express.json({ limit: '64kb' }), route(async (req, res, { sb, profile, mod }) => {
        const v = await mod.saveSettings(profile, req.body || {});
        if (!v.ok) return res.status(400).json({ ok: false, error: 'invalid', errors: v.errors, message: v.errors[0] });
        const warnings = [];
        const l = v.value.lockdown;
        const ab = await abilities(sb, profile);
        // The wave set always counts; the offline set only once "lock when the stream ends" is on.
        const sets = l.offline.lockOnEnd ? [l.do, l.offline.do] : [l.do];
        const usesModes = (d) => d.followers || d.slow || d.emoteOnly || d.subOnly || d.uniqueChat || d.chatDelay;
        if (sets.some(usesModes) && !ab.lockdownModes.ok) warnings.push(ab.lockdownModes.message);
        if (sets.some((d) => d.shield) && !ab.shield.ok) warnings.push(ab.shield.message);
        if (sets.some((d) => d.automodLevel > 0) && !ab.automodLevel.ok) warnings.push(ab.automodLevel.message);
        if (v.value.automod.autoDeny && !ab.automodQueue.ok) warnings.push(ab.automodQueue.message);
        logger.info(`${LOG} settings saved`, { profileId: profile.id, lockdownAuto: l.auto, liftOnLive: l.offline.liftOnLive, lockOnEnd: l.offline.lockOnEnd, gate: v.value.gate.on, trusted: v.value.trusted.length, bans: v.value.bans.length, history: v.value.history.on });
        return res.json({ ok: true, settings: v.value, warnings: [...new Set(warnings.filter(Boolean))],
            message: warnings.length ? 'Saved. Some parts need Twitch permissions first (see below).' : 'Saved. It applies within a few seconds.' });
    }));

    // ── lockdown ──
    router.post('/stream/bot/api/moderation/lockdown', needApi, saveLimiter, express.json({ limit: '1kb' }), route(async (req, res, { profile, mod }) => {
        const on = req.body?.on === true;
        const r = on ? await mod.lockdown.start(profile, { reason: 'manual', by: actor(req) }) : await mod.lockdown.end(profile, { reason: 'manual', by: actor(req) });
        const failed = (r.failed || []).map((f) => `${f.what}: ${f.error}`);
        return res.json({ ok: true, state: mod.lockdown.state(profile.id), applied: r.applied || [], restored: r.restored || [], failed,
            message: on ? (r.already ? 'A lockdown is already on.' : `Lockdown on${r.applied?.length ? `: ${r.applied.join(', ')}` : ''}.${failed.length ? ` Not done: ${failed.join('; ')}` : ''}`)
                : (r.already ? 'No lockdown is on.' : `Lockdown over.${failed.length ? ` Not restored: ${failed.join('; ')}` : ''}`) });
    }));

    // ── sweep ──
    const sweepBody = (b, saved) => {
        const s = cleanSweep({ ...saved, ...(b || {}) });
        return { pattern: String(b?.pattern ?? '').slice(0, 200), regex: b?.regex === true, lookbackSeconds: s.lookbackSeconds, action: s.action, seconds: s.seconds,
            keepSeconds: s.keepSeconds, blockTerm: s.blockTerm, blockMinutes: s.blockMinutes, exclude: s.exclude };
    };
    router.post('/stream/bot/api/moderation/sweep/preview', needApi, readLimiter, express.json({ limit: '2kb' }), route(async (req, res, { profile, mod }) => {
        const o = sweepBody(req.body, mod.settings(profile).sweep);
        const r = await mod.sweeperFor(profile).preview(profile, o);
        if (!r.ok) return res.status(400).json({ ok: false, error: 'invalid', message: r.error });
        return res.json({ ok: true, ...r, message: r.lines ? `${r.lines} line${r.lines === 1 ? '' : 's'} from ${r.viewers} viewer${r.viewers === 1 ? '' : 's'} match.` : `Nothing in the last ${o.lookbackSeconds} seconds matches.` });
    }));

    router.post('/stream/bot/api/moderation/sweep', needApi, sweepLimiter, express.json({ limit: '2kb' }), route(async (req, res, { sb, profile, mod }) => {
        const o = sweepBody(req.body, mod.settings(profile).sweep);
        const tw = await twitchOf(sb, profile);
        if (tw) {
            const a = await need(sb, profile, o.action === 'timeout' ? 'timeouts' : 'deletes');
            if (!a.ok) return refuse(res, a);
            if (o.blockTerm) { const b = await need(sb, profile, 'blockedTerms'); if (!b.ok) return refuse(res, b); }
        }
        const r = await mod.sweeperFor(profile).run(profile, { ...o, actor: actor(req) });
        if (!r.ok) return res.status(400).json({ ok: false, error: 'invalid', message: r.error });
        try { sb.ingest.internal(profile.id, { platform: 'bot', type: 'mod.sweep', channelId: null, user: null, amount: r.matched, currency: null, message: r.pattern,
            metadata: { action: r.action, matched: r.matched, deleted: r.deleted, timedOut: r.timedOut }, raw: null, occurredAt: new Date(), dedupeKey: null, internal: true }); } catch { /* best effort */ }
        const parts = [`${r.matched} matched`];
        if (r.deleted) parts.push(`${r.deleted} removed`);
        if (r.timedOut) parts.push(`${r.timedOut} timed out`);
        if (r.failed) parts.push(`${r.failed} failed${r.errors?.length ? ` (${r.errors[0]})` : ''}`);
        if (r.capped) parts.push('stopped at the limit');
        if (r.term?.error) parts.push(`blocked term not added: ${r.term.error}`);
        return res.json({ ok: true, sweep: r, message: `Swept: ${parts.join(', ')}.${r.keepSeconds ? ` Keeps sweeping for ${r.keepSeconds} seconds.` : ''}` });
    }));

    router.post('/stream/bot/api/moderation/sweep/:id/undo', needApi, saveLimiter, route(async (req, res, { profile, mod }) => {
        const sid = id(req.params.id);
        if (!sid) return res.status(404).json({ ok: false, error: 'not_found', message: 'That sweep is not in your log.' });
        const r = await mod.sweeperFor(profile).undo(profile, sid, { actor: actor(req) });
        if (!r.ok) return res.status(409).json({ ok: false, error: 'not_undone', message: r.error });
        return res.json({ ok: true, ...r, message: `Undone: ${r.lifted} timeout${r.lifted === 1 ? '' : 's'} lifted${r.failed ? `, ${r.failed} could not be lifted` : ''}${r.termRemoved ? ', the blocked term removed' : ''}.${r.note ? ` ${r.note}` : ''}` });
    }));

    // ── AutoMod queue ──
    router.get('/stream/bot/api/moderation/automod', needApi, readLimiter, route(async (req, res, { sb, profile, mod }) => {
        const a = await need(sb, profile, 'automodQueue');
        res.json({ ok: true, held: mod.automod.list(profile.id), ability: a, autoDeny: mod.settings(profile).automod.autoDeny });
    }));
    router.post('/stream/bot/api/moderation/automod/:messageId', needApi, saveLimiter, express.json({ limit: '1kb' }), route(async (req, res, { sb, profile, mod }) => {
        const a = await need(sb, profile, 'automodQueue');
        if (!a.ok) return refuse(res, a);
        const allow = req.body?.allow === true;
        const r = await mod.automod.resolve(profile, String(req.params.messageId).slice(0, 64), allow, { actor: actor(req) });
        if (!r.ok) return res.status(409).json({ ok: false, error: 'not_resolved', message: r.err ? twitchWords(r.err) : r.error });
        return res.json({ ok: true, held: mod.automod.list(profile.id), message: allow ? 'Allowed: the message is in chat now.' : 'Denied: the message stays hidden.' });
    }));

    // ── unban requests ──
    router.get('/stream/bot/api/moderation/unban-requests', needApi, readLimiter, route(async (req, res, { sb, profile, mod }) => {
        const a = await need(sb, profile, 'unbanRead');
        const m = await need(sb, profile, 'unbanManage');
        if (!a.ok) return res.json({ ok: true, requests: [], ability: a, canResolve: m });
        const status = ['pending', 'approved', 'denied'].includes(req.query.status) ? req.query.status : 'pending';
        try {
            return res.json({ ok: true, requests: await mod.twitchMod.unbanRequests(profile.id, { status }), ability: a, canResolve: m, status });
        } catch (err) {
            return res.status(409).json({ ok: false, error: 'twitch', message: twitchWords(err), reconnectHref: RECONNECT_HREF });
        }
    }));
    router.post('/stream/bot/api/moderation/unban-requests/:id', needApi, saveLimiter, express.json({ limit: '2kb' }), route(async (req, res, { sb, profile, mod }) => {
        const m = await need(sb, profile, 'unbanManage');
        if (!m.ok) return refuse(res, m);
        const approve = req.body?.approve === true;
        try {
            await mod.twitchMod.resolveUnbanRequest(profile.id, String(req.params.id).slice(0, 64), approve, String(req.body?.text || '').slice(0, 500));
        } catch (err) {
            return res.status(409).json({ ok: false, error: 'twitch', message: twitchWords(err) });
        }
        await mod.store.addLog(profile.id, { kind: 'unban_request', action: approve ? 'approve' : 'deny', platform: 'twitch', actor: actor(req), detail: { requestId: String(req.params.id).slice(0, 64) } }).catch(() => null);
        return res.json({ ok: true, message: approve ? 'Approved: the viewer is unbanned.' : 'Denied.' });
    }));

    // ── pings and the live page's alerts ──
    router.post('/stream/bot/api/moderation/ping', needApi, saveLimiter, express.json({ limit: '2kb' }), route(async (req, res, { profile, mod }) => {
        const text = String(req.body?.text || '').trim().slice(0, 300);
        if (!text) return res.status(400).json({ ok: false, error: 'empty', message: 'Type what the streamer should know.' });
        const r = await mod.ping(profile, { from: { id: null, login: null, name: req.user.global_name || req.user.username || 'Studio Web', roles: [] }, platform: 'bot', text });
        if (!r.ok) return res.status(429).json({ ok: false, error: 'cooldown', message: r.error });
        return res.json({ ok: true, ping: r.ping, message: 'Sent to Studio and your devices.' });
    }));
    router.get('/stream/bot/api/moderation/alerts', needApi, readLimiter, route(async (req, res, { profile, mod }) => {
        const since = Date.parse(String(req.query.since || '')) || 0;
        res.json({ ok: true, heldCount: mod.automod.count(profile.id), lockdown: mod.lockdown.state(profile.id).on, pings: mod.pings(profile.id).filter((p) => Date.parse(p.at) > since).slice(0, 5), now: new Date().toISOString() });
    }));

    // ── shared ban list ──
    router.get('/stream/bot/api/moderation/shared', needApi, readLimiter, route(async (req, res, { sb, profile, mod }) => {
        if (!mod.tablesReady) return res.json({ ok: true, ready: false, members: [], matches: [], mine: [], listed: 0 });
        const chans = (await channelsOf(sb, profile)).filter((c) => SHARED.includes(c.platform));
        const members = await mod.members(profile.id);
        res.json({
            ok: true, ready: true,
            platforms: chans.map((c) => ({ platform: c.platform, login: c.login, member: members.find((m) => m.platform === c.platform) || { share: false, apply: 'off', autoConsentAt: null } })),
            matches: await mod.store.listMatches(profile.id), mine: await mod.store.listShared({ mineOf: profile.id, limit: 200 }),
            listed: (await mod.store.listShared({ limit: 500 })).length,
        });
    }));
    router.put('/stream/bot/api/moderation/shared/:platform', needApi, saveLimiter, express.json({ limit: '1kb' }), route(async (req, res, { sb, profile, mod }) => {
        const platform = SHARED.includes(req.params.platform) ? req.params.platform : null;
        if (!platform) return res.status(404).json({ ok: false, error: 'not_found', message: 'The shared ban list covers Twitch and Kick.' });
        if (!mod.tablesReady) return res.status(503).json({ ok: false, error: 'not_ready', message: 'The shared ban list starts after the next CertiFried update.' });
        const v = await mod.setMembership(profile, platform, req.body || {});
        if (!v.ok) return res.status(400).json({ ok: false, error: 'invalid', errors: v.errors, message: v.errors[0] });
        if (platform === 'twitch' && v.value.apply === 'auto') {
            const a = await need(sb, profile, 'timeouts');
            if (!a.ok) return res.json({ ok: true, member: v.value, warning: a.message, message: `Saved, but CertiFried cannot ban on Twitch yet: ${a.message}` });
        }
        logger.info(`${LOG} shared ban list membership`, { profileId: profile.id, platform, share: v.value.share, apply: v.value.apply });
        return res.json({ ok: true, member: v.value, message: v.value.share || v.value.apply !== 'off' ? 'Saved.' : 'Saved. This channel is out of the shared ban list.' });
    }));
    router.post('/stream/bot/api/moderation/shared/add', needApi, saveLimiter, express.json({ limit: '2kb' }), route(async (req, res, { sb, profile, mod }) => {
        const platform = SHARED.includes(req.body?.platform) ? req.body.platform : null;
        const login = String(req.body?.login || '').replace(/^@/, '').trim().toLowerCase();
        if (!platform || !/^[a-z0-9_-]{2,40}$/.test(login)) return res.status(400).json({ ok: false, error: 'invalid', message: 'Choose Twitch or Kick and type a user name.' });
        const m = (await mod.members(profile.id)).find((x) => x.platform === platform);
        if (!m?.share) return res.status(409).json({ ok: false, error: 'not_sharing', message: 'Switch on "Share my bans" for this platform first.' });
        let user = null;
        try {
            if (platform === 'twitch') user = await sb.helix.userByLogin(profile.id, login);
            else { const k = (await channelsOf(sb, profile)).find((c) => c.platform === 'kick'); user = k ? await sb.control?.kick?.userIdBySlug(k.platform_user_id, login) : null; }
        } catch (err) { return res.status(404).json({ ok: false, error: 'no_user', message: String(err?.message || 'That user was not found.').slice(0, 200) }); }
        if (!user?.id) return res.status(404).json({ ok: false, error: 'no_user', message: 'That user was not found.' });
        await mod.store.addShared(profile.id, { platform, userId: user.id, login, reason: String(req.body?.reason || '').slice(0, 300) || null });
        return res.json({ ok: true, message: `${login} is on the shared list.`, mine: await mod.store.listShared({ mineOf: profile.id, limit: 200 }) });
    }));
    router.delete('/stream/bot/api/moderation/shared/:platform/:userId', needApi, saveLimiter, route(async (req, res, { profile, mod }) => {
        if (!SHARED.includes(req.params.platform) || !/^\d{1,20}$/.test(String(req.params.userId))) return res.status(404).json({ ok: false, error: 'not_found', message: 'Not on your list.' });
        const n = await mod.store.removeShared(profile.id, req.params.platform, req.params.userId);
        return res.json({ ok: true, removed: n, message: n ? 'Removed from the shared list.' : 'Not on your list.' });
    }));
    router.post('/stream/bot/api/moderation/shared/matches/:id', needApi, saveLimiter, express.json({ limit: '1kb' }), route(async (req, res, { sb, profile, mod }) => {
        const mid = id(req.params.id);
        const decision = req.body?.decision === 'ban' ? 'ban' : 'ignore';
        if (!mid) return res.status(404).json({ ok: false, error: 'not_found', message: 'That match is not waiting.' });
        const r = await mod.sharedFor(profile).resolveMatch(profile, mid, decision, { actor: actor(req), channelIdOf: async (platform) => (await channelsOf(sb, profile)).find((c) => c.platform === platform)?.platform_user_id || null });
        if (!r.ok) return res.status(409).json({ ok: false, error: 'not_resolved', message: r.error });
        return res.json({ ok: true, status: r.status, matches: await mod.store.listMatches(profile.id), message: r.status === 'banned' ? 'Banned.' : 'Ignored. They will not be shown again for this entry.' });
    }));

    // ── chat history and the moderation log ──
    router.get('/stream/bot/api/moderation/history', needApi, readLimiter, route(async (req, res, { profile, mod }) => {
        const s = mod.settings(profile);
        if (!mod.tablesReady) return res.json({ ok: true, on: s.history.on, lines: [], ready: false });
        const q = req.query || {};
        const lines = await mod.store.searchChat(profile.id, {
            text: String(q.q || '').slice(0, 100), user: String(q.user || '').slice(0, 64), platform: ['twitch', 'kick', 'youtube'].includes(q.platform) ? q.platform : '',
            from: Date.parse(q.from) ? new Date(q.from) : null, to: Date.parse(q.to) ? new Date(q.to) : null, before: id(q.before), limit: 100,
        });
        res.json({ ok: true, on: s.history.on, days: CHAT_LOG_DAYS, lines, more: lines.length === 100 });
    }));
    router.get('/stream/bot/api/moderation/history/:id/around', needApi, readLimiter, route(async (req, res, { profile, mod }) => {
        const lid = id(req.params.id);
        if (!lid || !mod.tablesReady) return res.status(404).json({ ok: false, error: 'not_found', message: 'That line is not in your history.' });
        res.json({ ok: true, lines: await mod.store.chatAround(profile.id, lid, 25), focus: lid });
    }));
    router.delete('/stream/bot/api/moderation/history', needApi, saveLimiter, route(async (req, res, { profile, mod }) => {
        const n = mod.tablesReady ? await mod.store.clearChat(profile.id) : 0;
        logger.info(`${LOG} chat history cleared`, { profileId: profile.id, rows: n });
        return res.json({ ok: true, removed: n, message: `Cleared ${n} line${n === 1 ? '' : 's'}.` });
    }));
    router.get('/stream/bot/api/moderation/log', needApi, readLimiter, route(async (req, res, { profile, mod }) => {
        const kinds = ['twitch', 'sweep', 'lockdown', 'automod', 'shared_ban', 'unban_request', 'trusted', 'ping', 'ai_guard'];
        const kind = kinds.includes(req.query.kind) ? req.query.kind : '';
        res.json({ ok: true, rows: mod.tablesReady ? await mod.store.listLog(profile.id, { kind, before: id(req.query.before), limit: 50 }) : [], kinds });
    }));

    // ── the unified tester ──
    router.post('/stream/bot/api/moderation/test', needApi, readLimiter, express.json({ limit: '4kb' }), route(async (req, res, { sb, profile, mod }) => {
        const b = req.body || {};
        const text = String(b.text ?? '').slice(0, 500);
        if (!text.trim()) return res.json({ ok: true, steps: [], message: 'Type a message to test.' });
        const platform = ['twitch', 'kick', 'youtube'].includes(b.platform) ? b.platform : 'twitch';
        const roleKey = Object.hasOwn(ROLES, b.role) ? b.role : 'viewer';
        const login = String(b.user || '').replace(/^@/, '').trim().toLowerCase().slice(0, 40) || 'test_viewer';
        const settings = mod.settings(profile);
        const user = { id: null, login, name: login, roles: ROLES[roleKey] };
        const trusted = roleKey === 'trusted' || isTrusted(settings, platform, user);
        const steps = [];
        const add = (area, outcome, detail) => steps.push({ area, outcome, detail });
        const chans = await channelsOf(sb, profile);
        const chan = chans.find((c) => c.platform === platform);
        let row = null;
        if (chan && platform !== 'youtube') {
            const [[r]] = await db.execute('SELECT id, channel_name, features_enabled, command_prefix FROM tokes_channels WHERE platform = ? AND channel_id = ? LIMIT 1', [platform, String(chan.platform_user_id)]);
            row = r || null;
        }
        let feats = {};
        try { feats = row?.features_enabled ? (typeof row.features_enabled === 'string' ? JSON.parse(row.features_enabled) : row.features_enabled) : {}; } catch { feats = {}; }

        // 1. The shared ban list is per viewer id; the tester has no id, so it only says whether the channel uses it.
        // 2. Chat filters (the channel bot).
        const am = feats.automod && typeof feats.automod === 'object' ? feats.automod : null;
        const roleFlags = { mod: roleKey === 'mod', vip: roleKey === 'vip', sub: roleKey === 'sub' };
        let removed = false;
        if (!row) add('Chat filters', 'skipped', platform === 'youtube' ? 'The chat filters run on Twitch and Kick.' : `CertiFried's chat bot is not in your ${platform === 'kick' ? 'Kick' : 'Twitch'} channel.`);
        else if (!am) add('Chat filters', 'allowed', 'No filters are switched on.');
        else if (isExempt(roleFlags, am.exempt, platform)) add('Chat filters', 'allowed', 'The filters skip this role.');
        else {
            const hit = evaluateMessage(text, am, { channel: String(row.channel_name || '').toLowerCase(), emotes: Number(b.emotes) || 0, action: b.me === true });
            if (hit) {
                removed = true;
                const p = decidePunishment({ rule: hit.rule, punish: am.punish, roles: roleFlags, exempt: am.exempt, platform, priorOffences: 0 });
                add('Chat filters', 'removed', `Removed: ${hit.reason}.${p.action === 'timeout' ? ` The viewer is ${punishText(p)}.` : ''}${am.double_purge ? ' A second removal follows.' : ''}`);
            } else add('Chat filters', 'allowed', 'No filter catches it.');
        }
        // 3. Wave B moderation commands.
        const cmd = parseModCommand(text);
        if (cmd) {
            const can = mayRun(settings, platform, { ...user, roles: user.roles }, cmd.permission, { live: true }) || (roleKey === 'trusted' && settings.trusted.some((t) => t.commands.includes(cmd.permission)));
            add('Moderation command', can ? 'runs' : 'ignored', can ? `!${cmd.cmd.replace('_', ' ')} would run.` : `Only moderators${settings.trusted.length ? ' and trusted viewers allowed to' : ''} may use it.`);
        }
        // 4. The participation gate (account age and watch time as typed).
        const isCommand = text.trim().startsWith(row?.command_prefix || '!');
        if (settings.gate.on && isCommand) {
            const g = gateDecision({ gate: settings.gate, platform, roles: user.roles, trusted,
                accountDays: b.accountDays === '' || b.accountDays == null ? null : Number(b.accountDays), watchMinutes: b.watchMinutes === '' || b.watchMinutes == null ? null : Number(b.watchMinutes) });
            add('Participation gate', g.blocked ? 'held back' : 'passes', g.blocked ? g.reason : 'The gate lets this viewer use commands.');
        } else if (settings.gate.on) add('Participation gate', 'passes', 'The gate only holds back commands.');
        // 5. Commands of the channel bot.
        if (isCommand && row && !removed) {
            const name = text.trim().slice((row.command_prefix || '!').length).split(/\s+/)[0].toLowerCase();
            let found = null;
            if (feats.commands === true) { try { found = await (await import('../../services/certifried-bot/command-registry.js')).getCommand(row.id, name); } catch { found = null; } }
            if (feats.commands !== true) add('Commands', 'off', 'Chat commands are switched off for this channel (Commands page).');
            else if (found) add('Commands', 'answers', `!${name} is ${found.isCustom ? 'one of your commands' : 'a ready-made command'}${found.broadcasterOnly ? ' that only you can use' : found.modOnly ? ' for moderators' : ''}.`);
            else add('Commands', 'no match', `No command is called !${name}.`);
        }
        // 6. Keyword auto-responders (phrase groups included).
        if (row && !isCommand && !removed) {
            const [rs] = await db.execute('SELECT id, trigger_text, match_type, response, cooldown, rule_json FROM tokes_auto_responders WHERE channel_id = ? AND is_enabled = 1', [row.id]);
            const hit = matchResponder(rs, text, new Map(), Date.now(), { lists: feats.phrase_lists || {} });
            add('Keywords', hit ? 'answers' : 'no match', hit ? `"${hit.trigger_text}" answers (${hit.matched}).` : 'No keyword responder matches.');
        }
        // 7. Automations with a chat trigger; feature bans.
        if (!removed) {
            try {
                const [{ triggerMatches }, autos] = await Promise.all([import('../../core/stream-bot/conditions.js'), sb.store.enabledAutomationsFor(profile.id, 'chat')]);
                const ev = { platform, type: 'chat', channelId: chan?.platform_user_id || null, user, message: text, metadata: {}, occurredAt: new Date() };
                const hits = autos.filter((a) => { try { return triggerMatches(a, ev); } catch { return false; } });
                if (!hits.length) add('Automations', 'no match', 'No automation starts on this message.');
                for (const a of hits.slice(0, 10)) {
                    const banned = (a.actions || []).map((s) => s?.type).filter(Boolean).find((t) => Object.keys(FEATURES).some((f) => FEATURES[f].steps.includes(t) && bannedFrom(settings, platform, user, f)));
                    add('Automations', banned ? 'held back' : 'starts', banned ? `"${a.name}" would start, but ${login} is banned from that feature.` : `"${a.name}" starts (its conditions are checked when it runs).`);
                }
            } catch (err) { add('Automations', 'unknown', 'The automations could not be checked just now.'); logger.debug(`${LOG} tester automations: ${err?.message}`); }
        }
        if (mod.lockdown.state(profile.id).on) add('Lockdown', 'on', 'A lockdown is on: Twitch chat modes apply, and on Kick and YouTube first-time chatters\' lines are removed.');
        return res.json({ ok: true, steps, message: 'Nothing was sent or changed.' });
    }));

    return router;
}

export default createModerationRouter();
