/*
 * Stream bot dashboard (docs/superpowers/specs/2026-11-19-stream-bot-design.md §2.7): the /stream/bot pages
 * and the /stream/bot/api JSON API, for the signed-in CertiFried user only.
 *
 *   Pages   GET /stream/bot                     overview: channels, devices online, today, latest events, live feed
 *           GET /stream/bot/events              event log (text, type, platform, before-cursor paging)
 *           GET /stream/bot/automations         list with search, filters, on/off and last run (Test, Copy and Run now are in
 *                                               stream-bot-automation-tools.js)
 *           GET /stream/bot/automations/new     editor (new)
 *           GET /stream/bot/automations/:id     editor (existing)
 *           GET /stream/bot/runs                run history (status and automation filters)
 *           GET /stream/bot/runs/:id            one run: checks, steps, dispatches
 *           GET /stream/bot/connections         channels, Twitch grant, coverage, tip sources, heart rate (Pulsoid), settings
 *           POST / DELETE /stream/bot/api/heart/pulsoid   save or remove the optional Pulsoid token (Studio 0.2.14)
 *           GET /stream/bot/devices             paired devices, pairing code
 *           GET /stream/bot/sounds              the sound library CertiFried Studio syncs (Phase 2)
 *   API     /stream/bot/api/...                 see each route below; 401 JSON without a session
 *           POST /stream/bot/api/pair           the only session-less route (CSRF-exempt in server.js):
 *                                               10 tries a minute per IP, and no more than 60 failed tries a
 *                                               minute in total
 *           GET /stream/bot/api/device/sounds/:id  CertiFried Studio downloads a library sound with its device token
 *                                               (Authorization: Bearer sbd_...); no session, rate-limited per IP
 *
 * Every query goes through core/stream-bot/store.js with the profile id of the signed-in user; no profile id is
 * ever read from a request. Literal paths are registered before /:param paths (tests/stream-bot-pages.test.js).
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { EVENT_TYPES, PLATFORMS, TIP_SOURCES, eventType, isEventType, publicEvent, describeEvent } from '../../core/stream-bot/events.js';
import { CONDITION_TYPES, validateTrigger, validateConditions } from '../../core/stream-bot/conditions.js';
import { withOwnVoiceOption } from '../../core/voice-clone/policy.js';
import { ACTION_TYPES, LIMITS, actionType, validateActions, childLists } from '../../core/stream-bot/actions.js';
import { forEditor, fromEditor, notForEditor } from '../../core/stream-bot/activity/editor-view.js';
import { reapproveNeeded } from '../../core/stream-bot/scopes.js';
import { templateWarnings } from '../../core/stream-bot/render.js';
import { linkableChannels, connectionHealth } from '../../core/stream-bot/live.js';
import { readyList, readyFacts } from '../../core/stream-bot/ready.js';
import { startParts } from '../../core/stream-bot/start-parts.js';
import { ownChannelMenu } from '../../core/site-places.js';
import { youtubeAmong } from '../../core/stream-bot/youtube/policy.js';
import { unlinkChatChannel, forgetUnlinkedChatChannel } from '../../core/stream-bot/unlinked-chat-channels.js';
import { normaliseAllowList } from '../../core/stream-bot/webhook-out.js';
import { newPairingCode, newDeviceToken, hashSecret, tokenHint, normaliseCode, isTokenShape, CODE_TTL_MS } from '../../core/stream-bot/pairing.js';
import { SOUND_LIMITS } from '../../core/stream-bot/sounds.js';
import { closeDockStreams } from '../../core/stream-bot/dock.js';
import { teachFromDashboard, VoiceLearnError } from '../../core/stream-bot/voice-learn.js';
import { pageVoiceLog } from '../../core/stream-bot/voice-log-page.js';
import { alsoAnswers } from '../../core/stream-bot/chat-words.js';

/** Phase 2c: connected Studios refresh their automation list and voice phrases. */
const automationsChanged = (sb, profileId) => { try { sb.hub.notify(profileId, 'studio', { type: 'automations_changed' }); } catch { /* not attached */ } };
import fs from 'node:fs';
import crypto from 'node:crypto';
import {
    PLATFORM_LABEL, TIP_LABEL, managedGuilds, managesNow, postableGuilds, guildsById, postableChannels, eventView, catalog, guildIdsIn, automationSummary, runView, dispatchView, deviceView,
    tipSourceView, throneHookStatus, connectionNotice, scopeRows, studioView, soundView, youtubePanel,
} from '../services/stream-bot-view.js';
import { youtubeGate } from '../../core/stream-bot/youtube/gate.js';

/** "My own voice" in the Speak text step, only for a person whose own voice (core/voice-clone, invite-only) is active. */
async function withOwnVoice(cat, userId) {
    try {
        const vc = await (await import('../../core/voice-clone/index.js')).getVoiceClone();
        const on = vc ? await vc.synth.available(String(userId)) : false;
        return withOwnVoiceOption(cat, on);
    } catch { return cat; }
}

const router = express.Router();
const LOG = '[StreamBotUI]';
const DASHBOARD_URL = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');
export const WS_URL = (() => {
    try { return `wss://${new URL(DASHBOARD_URL).host}/stream/bot/ws`; } catch { return 'wss://certifriedmultitool.com/stream/bot/ws'; }
})();

const RUN_STATUSES = Object.freeze(['ok', 'partial', 'failed', 'skipped', 'running']);
const SNOWFLAKE = /^\d{17,20}$/;
const onlineOf = (sb, profileId) => ({ studio: sb.hub.hasDevice(profileId, 'studio'), overlay: sb.hub.hasDevice(profileId, 'overlay') });

// ── session gates ───────────────────────────────────────────────────────────────────────────

const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);

/** Pages: sign in with Discord, then come back here. */
function needPage(req, res, next) {
    if (signedIn(req)) return next();
    const back = /^\/stream\/bot(\/|$|\?)/.test(req.originalUrl || '') ? req.originalUrl.slice(0, 300) : '/stream/bot';
    return res.redirect('/auth/discord?returnTo=' + encodeURIComponent(back));
}

/** API: 401 JSON, no redirect. */
function needApi(req, res, next) {
    if (signedIn(req)) return next();
    return res.status(401).json({ ok: false, error: 'You are signed out. Sign in again and retry.' });
}

const pageRoute = (fn) => async (req, res) => {
    try {
        await fn(req, res);
    } catch (err) {
        logger.error(`${LOG} page failed`, { path: req.path, error: err?.message });
        if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user, error: 'The stream bot page could not be loaded. Try again in a minute.' });
    }
};
const apiRoute = (fn) => async (req, res) => {
    try {
        await fn(req, res);
    } catch (err) {
        logger.error(`${LOG} api failed`, { path: req.path, method: req.method, error: err?.message });
        if (!res.headersSent) res.status(500).json({ ok: false, error: 'Something went wrong. Try again.' });
    }
};

async function load(req) {
    const sb = await getStreamBot();
    const profile = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
    return { sb, profile };
}

/**
 * The servers a Discord step may post in: those the streamer manages. An editor's sign-in lists the editor's own servers, so an
 * editor gets the ones the streamer's automations post in already.
 */
export const serversFor = (req, automations) => (req.cfEditor ? guildsById(automations.flatMap((a) => [...guildIdsIn(a.actions)])) : postableGuilds(req.user));

const idOf = (v) => (/^\d{1,15}$/.test(String(v ?? '')) ? Number(v) : null);
const str = (v, max) => String(v ?? '').trim().slice(0, max);

// ── reads for the pages ─────────────────────────────────────────────────────────────────────

/** Linked channels with the newest live / offline event from the log (test events left out). */
export async function liveState(store, profileId, channels) {
    const [on, off] = await Promise.all([
        store.listEvents(profileId, { type: 'stream.online', limit: 50, includeTest: false }),
        store.listEvents(profileId, { type: 'stream.offline', limit: 50, includeTest: false }),
    ]);
    const latest = new Map();
    for (const e of [...on, ...off]) {
        const k = `${e.platform}:${e.channelId}`;
        const prev = latest.get(k);
        // Newest by time, then id: backfilled history (core/stream-bot/backfill.js) is older than its ids suggest.
        const t = new Date(e.occurredAt).getTime();
        const pt = prev ? new Date(prev.occurredAt).getTime() : null;
        if (!prev || t > pt || (t === pt && e.id > prev.id)) latest.set(k, e);
    }
    return channels.map((c) => {
        const e = latest.get(`${c.platform}:${c.platform_user_id}`);
        return { ...c, live: e ? e.type === 'stream.online' : null, liveSince: e ? new Date(e.occurredAt).toISOString() : null };
    });
}

/** Run a slow read with a time limit; null on timeout or error. */
export async function within(ms, promise) {
    let t;
    try {
        return await Promise.race([promise, new Promise((r) => { t = setTimeout(() => r(null), ms); t.unref?.(); })]);
    } catch {
        return null;
    } finally {
        clearTimeout(t);
    }
}

function startOfTodayUtc() {
    const d = new Date();
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

// ── tip sources ─────────────────────────────────────────────────────────────────────────────

const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
// Wave 3 tip services: Tipeee API key and username, Patreon / Shopify webhook signing secrets.
const TIPEEE_KEY = /^[A-Za-z0-9_-]{16,200}$/;
const TIPEEE_USER = /^[A-Za-z0-9_.-]{2,60}$/;
const HOOK_SECRET = /^[A-Za-z0-9_+/=.-]{16,300}$/;
const SOCKET_TOKEN = /^[A-Za-z0-9._-]{20,2000}$/;

/** What the user can add as each tip source (servers with Ko-fi / Fourthwall, their Throne and BMC links). */
async function tipOptions(user) {
    const managed = managedGuilds(user);
    const ids = managed.map((g) => g.id);
    const name = new Map(managed.map((g) => [g.id, g.name]));
    const out = { kofi: [], fourthwall: [], throne: null, bmac: false };
    if (ids.length) {
        try {
            const [rows] = await pool.query('SELECT guild_id FROM kofi_config WHERE enabled = 1 AND guild_id IN (?)', [ids]);
            out.kofi = rows.map((r) => ({ id: String(r.guild_id), name: name.get(String(r.guild_id)) || String(r.guild_id) }));
        } catch { /* table missing */ }
        try {
            const [rows] = await pool.query('SELECT DISTINCT guild_id FROM fourthwall_connections WHERE guild_id IN (?)', [ids]);
            out.fourthwall = rows.map((r) => ({ id: String(r.guild_id), name: name.get(String(r.guild_id)) || String(r.guild_id) }));
        } catch { /* table missing */ }
    }
    try {
        const [rows] = await pool.query('SELECT throne_username FROM throne_user_links WHERE user_id = ?', [String(user.id)]);
        out.throne = rows[0]?.throne_username ? String(rows[0].throne_username).toLowerCase() : null;
    } catch { /* table missing */ }
    try {
        const [rows] = await pool.query('SELECT 1 AS ok FROM bmc_user_links WHERE user_id = ? LIMIT 1', [String(user.id)]);
        out.bmac = rows.length > 0;
    } catch { /* table missing */ }
    return out;
}

// ════════════════════════════════════════════════════════════════════════════════════════════
// Pages
// ════════════════════════════════════════════════════════════════════════════════════════════

router.get('/stream/bot', needPage, pageRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const { store } = sb;
    const [channels, events, counts, automations, grant] = await Promise.all([
        store.listChannels(profile.id), store.listEvents(profile.id, { limit: 20 }), store.eventCountsSince(profile.id, startOfTodayUtc()),
        store.listAutomations(profile.id), store.getTwitchGrant(profile.id),
    ]);
    const health = (await within(4000, connectionHealth(pool, store, profile))) || [];
    const okById = new Map(health.map((h) => [h.channel.id, h.ok]));
    const talkById = new Map(health.map((h) => [h.channel.id, h.kickBot?.canTalk]));
    const withLive = await liveState(store, profile.id, channels);
    // Nudge towards the Import page: a Twitch channel and no import yet. A database read only, no outside request.
    let showImportNudge = false;
    if (channels.some((c) => c.platform === 'twitch')) {
        // Loaded on demand: importing the import module at the top would register the overlay action types as a
        // side effect for everything that imports this router (tests/stream-bot-studio.test.js caught it).
        try {
            const { createImportStore } = await import('../../core/stream-bot/import/apply.js');
            showImportNudge = !(await createImportStore({ db: pool, prefix: store.prefix }).listImports(profile.id, 1)).length;
        } catch { showImportNudge = false; }
    }
    // "Ready to go live?" (core/stream-bot/ready.js). This page runs in the bot process, which knows which overlays are open.
    const overlays = await within(3000, (async () => {
        const open = sb.overlays.service.status(profile.id);
        return (await sb.overlays.ostore.list(profile.id)).map((o) => ({ online: open[o.id]?.online || 0, lastSeenAt: o.lastSeenAt }));
    })());
    const ready = readyList(await readyFacts({ db: pool, userId: req.user.id, overlays,
        channels: channels.map((c) => ({ platform: c.platform, platformUserId: c.platform_user_id, name: c.display_name || c.login, ok: okById.has(c.id) ? okById.get(c.id) : null, canTalk: talkById.get(c.id) })) }));
    res.render('stream-bot/overview', {
        showImportNudge, ready, parts: startParts(ownChannelMenu(res.locals)),
        user: req.user, active: 'overview', pageTitle: 'Overview', profile,
        channels: withLive.map((c) => ({ id: c.id, platform: c.platform, platformLabel: PLATFORM_LABEL[c.platform] || c.platform, login: c.login, displayName: c.display_name || c.login,
            live: c.live, liveSince: c.liveSince, ok: okById.has(c.id) ? okById.get(c.id) : null })),
        devicesOnline: sb.hub.connected(profile.id).map((d) => ({ ...d, connectedAt: d.connectedAt.toISOString() })),
        counts: counts.map((c) => ({ type: c.type, label: `${eventType(c.type)?.label || c.type}${Number(c.youtube) && youtubeAmong(channels) === 'beside' ? ', YouTube' : ''}`, n: Number(c.n), total: c.total == null ? null : Number(c.total) })),
        events: events.map(eventView),
        automationCount: automations.length, enabledCount: automations.filter((a) => a.enabled).length,
        grant: grant ? { login: grant.twitch_login, status: grant.status } : null,
    });
}));

router.get('/stream/bot/events', needPage, pageRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const filters = {
        q: str(req.query.q, 100),
        type: isEventType(String(req.query.type || '')) ? String(req.query.type) : '',
        platform: PLATFORMS.includes(String(req.query.platform || '')) ? String(req.query.platform) : '',
        before: idOf(req.query.before),
    };
    const PAGE = 50;
    const events = await sb.store.listEvents(profile.id, { ...filters, limit: PAGE });
    const qs = (extra) => {
        const p = new URLSearchParams();
        for (const k of ['q', 'type', 'platform']) if (filters[k]) p.set(k, filters[k]);
        for (const [k, v] of Object.entries(extra)) p.set(k, String(v));
        const s = p.toString();
        return `/stream/bot/events${s ? `?${s}` : ''}`;
    };
    res.render('stream-bot/events', {
        user: req.user, active: 'events', pageTitle: 'Events', profile,
        events: events.map(eventView), filters,
        types: EVENT_TYPES.map((t) => ({ type: t.type, label: t.label })),
        platforms: PLATFORMS.map((p) => ({ id: p, label: PLATFORM_LABEL[p] || p })),
        olderHref: events.length === PAGE ? qs({ before: events[events.length - 1].id }) : null,
        newestHref: filters.before ? qs({}) : null,
    });
}));

router.get('/stream/bot/automations', needPage, pageRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const list = await sb.store.listAutomations(profile.id);
    const online = onlineOf(sb, profile.id);
    res.render('stream-bot/automations', {
        user: req.user, active: 'automations', pageTitle: 'Automations', profile,
        automations: list.map((a) => automationSummary(a, online)), max: LIMITS.automations,
        hasVoice: list.some((a) => a.trigger_type === 'voice.phrase'),
    });
}));

/** An automation as this person may see it: an editor does not get the addresses that work like keys (editor-view.js). */
const shownTo = (req, automation) => (automation && req.cfEditor ? forEditor(automation) : automation);

async function renderEditor(req, res, saved) {
    const automation = shownTo(req, saved);
    const { sb, profile } = await load(req);
    const list = await sb.store.listAutomations(profile.id);
    const channels = await sb.store.listChannels(profile.id);
    const guilds = serversFor(req, list);
    const allowed = new Set(guilds.map((g) => g.id));
    const guildChannels = {};
    for (const gid of guildIdsIn(automation?.actions)) if (allowed.has(gid)) guildChannels[gid] = postableChannels(gid);
    res.render('stream-bot/automation-edit', {
        user: req.user, active: 'automations', pageTitle: automation ? automation.name : 'New automation', profile, automation,
        editorData: {
            automation: automation ? { id: automation.id, name: automation.name, enabled: automation.enabled, trigger_type: automation.trigger_type,
                trigger_config: automation.trigger_config || {}, conditions: automation.conditions || [], actions: automation.actions || [] } : null,
            catalog: await withOwnVoice(catalog(onlineOf(sb, profile.id)), req.user.id),
            automations: list.map((a) => ({ id: a.id, name: a.name })),
            guilds: guilds.map(({ id, name }) => ({ id, name })), guildChannels,
            linkedPlatforms: [...new Set(channels.map((c) => c.platform))],
            atLimit: !automation && list.length >= LIMITS.automations, max: LIMITS.automations, hookHidden: !!req.cfEditor,
            studio: await studioSuggestions(sb, profile),
        },
    });
}

/** What the editor offers in the OBS and sound fields: the newest state a Studio reported (live first, else saved). */
async function studioSuggestions(sb, profile) {
    const live = sb.hub.connected(profile.id).find((d) => d.kind === 'studio' && d.state);
    const saved = profile.settings?.studio || null;
    const state = live?.state || saved || null;
    let library = [];
    try { library = (await sb.sounds.list(profile.id)).map((x) => x.name); } catch { /* no library yet */ }
    return {
        online: sb.hub.hasDevice(profile.id, 'studio'),
        reportedAt: live ? new Date().toISOString() : (saved?.reportedAt || null),
        obs: state?.obs || null,
        sounds: [...new Set([...library, ...(state?.sounds || [])])].slice(0, 500),
    };
}

router.get('/stream/bot/automations/new', needPage, pageRoute(async (req, res) => renderEditor(req, res, null)));

router.get('/stream/bot/automations/:id', needPage, pageRoute(async (req, res) => {
    const id = idOf(req.params.id);
    const { sb, profile } = await load(req);
    const a = id ? await sb.store.getAutomation(profile.id, id) : null;
    if (!a) return res.status(404).render('error-tailwind', { user: req.user, error: 'That automation does not exist. It may have been deleted.' });
    return renderEditor(req, res, a);
}));

router.get('/stream/bot/runs', needPage, pageRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const filters = {
        status: RUN_STATUSES.includes(String(req.query.status || '')) ? String(req.query.status) : '',
        automation: idOf(req.query.automation),
        before: idOf(req.query.before),
    };
    const PAGE = 50;
    const [runs, automations] = await Promise.all([
        sb.store.listRuns(profile.id, { automationId: filters.automation, status: filters.status, before: filters.before, limit: PAGE }),
        sb.store.listAutomations(profile.id),
    ]);
    const qs = (extra) => {
        const p = new URLSearchParams();
        if (filters.status) p.set('status', filters.status);
        if (filters.automation) p.set('automation', String(filters.automation));
        for (const [k, v] of Object.entries(extra)) p.set(k, String(v));
        const s = p.toString();
        return `/stream/bot/runs${s ? `?${s}` : ''}`;
    };
    res.render('stream-bot/runs', {
        user: req.user, active: 'runs', pageTitle: 'Run history', profile,
        runs: runs.map(runView), filters, statuses: RUN_STATUSES,
        automations: automations.map((a) => ({ id: a.id, name: a.name })),
        olderHref: runs.length === PAGE ? qs({ before: runs[runs.length - 1].id }) : null,
        newestHref: filters.before ? qs({}) : null,
    });
}));

router.get('/stream/bot/runs/:id', needPage, pageRoute(async (req, res) => {
    const id = idOf(req.params.id);
    const { sb, profile } = await load(req);
    const run = id ? await sb.store.getRun(profile.id, id) : null;
    if (!run) return res.status(404).render('error-tailwind', { user: req.user, error: 'That run does not exist. Runs are kept for 30 days.' });
    const [dispatches, automation] = await Promise.all([
        sb.store.dispatchesForRun(profile.id, run.id),
        run.automationId ? sb.store.getAutomation(profile.id, run.automationId) : null,
    ]);
    res.render('stream-bot/run', {
        user: req.user, active: 'runs', pageTitle: `Run ${run.id}`, profile,
        run: runView(run), dispatches: dispatches.map(dispatchView), automationExists: !!automation,
        stepLabels: Object.fromEntries(ACTION_TYPES.map((a) => [a.type, a.label]).concat([['random', 'Pick one at random']])),
        conditionLabels: Object.fromEntries(CONDITION_TYPES.map((c) => [c.type, c.label])),
    });
}));

async function refreshThroneSources(store, sources) {
    for (const t of sources) {
        if (t.source !== 'throne' || String(t.ref).includes('/') || !['new', 'setup', 'listening'].includes(t.status)) continue;   // with an address of its own there is nothing to look up
        try {
            const next = await throneHookStatus(pool, t.ref);
            if (next.status !== t.status || (next.error || null) !== (t.last_error || null)) {
                await store.setTipSourceStatus(t.id, next.status, next.error);
                t.status = next.status;
                t.last_error = next.error;
            }
        } catch { /* table missing or DB hiccup: leave it as it was */ }
    }
    return sources;
}

router.get('/stream/bot/connections', needPage, pageRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const { store } = sb;
    const [linkable, grant, tipSources, options, health] = await Promise.all([
        linkableChannels(pool, req.user.id, profile.id, store), store.getTwitchGrant(profile.id),
        store.listTipSources(profile.id).then((list) => refreshThroneSources(store, list)),
        tipOptions(req.user), within(8000, connectionHealth(pool, store, profile)),
    ]);
    const linked = await store.listChannels(profile.id);
    const linkedKeys = new Set(linked.map((c) => `${c.platform}:${c.platform_user_id}`));
    const healthById = new Map((health || []).map((h) => [h.channel.id, h]));
    const guildNames = new Map(managedGuilds(req.user).map((g) => [g.id, g.name]));
    res.render('stream-bot/connections', {
        user: req.user, active: 'connections', pageTitle: 'Connections', profile,
        notice: connectionNotice(req.query),
        channels: linked.map((c) => {
            const h = healthById.get(c.id) || null;
            return {
                id: c.id, platform: c.platform, platformLabel: PLATFORM_LABEL[c.platform] || c.platform, login: c.login, displayName: c.display_name || c.login,
                channelId: c.platform_user_id, verifiedVia: c.verified_via, linkedAt: c.linked_at ? new Date(c.linked_at).toISOString() : null,
                health: h ? {
                    ok: h.ok, grants: h.grants || null, eventsub: h.eventsub ? { total: h.eventsub.total, enabled: h.eventsub.enabled, failing: h.eventsub.failing } : null,
                    coverage: h.coverage || null, webhook: h.webhook ? { known: h.webhook.known, chat: h.webhook.chat, missing: h.webhook.missing, error: h.webhook.error ? 'Kick did not answer' : null } : null,
                    lastChatAt: h.lastChatAt ? new Date(h.lastChatAt).toISOString() : null, kickBot: h.kickBot ?? null, youtube: h.youtube ?? null,
                } : null,
            };
        }),
        linkable: linkable.filter((c) => !linkedKeys.has(`${c.platform}:${c.id}`)).map((c) => ({ platform: c.platform, platformLabel: PLATFORM_LABEL[c.platform] || c.platform, id: c.id, login: c.login, label: c.label })),
        grant: grant ? { login: grant.twitch_login, status: grant.status, grantedAt: grant.granted_at ? new Date(grant.granted_at).toISOString() : null, scopes: grant.scopes } : null,
        scopes: scopeRows(),
        // Scopes added after this grant was made (stream actions): what re-approving turns on.
        reapprove: grant && grant.status === 'active' ? reapproveNeeded(grant.scopes) : [],
        tipSources: tipSources.map((s) => tipSourceView(s, guildNames)),
        tipOptions: options,
        // Heart rate (Studio 0.2.14): the Pulsoid fallback's state (never the token) and where the readings come from now.
        heart: { pulsoid: await store.heartPulsoidView(profile.id).catch(() => ({ configured: false })), source: sb.heart?.service.currentSource(profile.id) || null },
        bluesky: await sb.bluesky?.view(profile.id).catch(() => null) || null,   // null: not loaded on this server
        botSettings: { storeChat: profile.storeChat, webhookAllowHosts: profile.webhookAllowHosts || [] },
        // YouTube Live (H-741): off and why, or live state and quota; canLink false while Google reviews the app (youtube/gate.js)
        youtube: youtubePanel(sb.youtube, profile.id, { canLink: await youtubeGate().then((g) => g.allows(req.user.id)).catch(() => false) }),
    });
}));

router.get('/stream/bot/devices', needPage, pageRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const devices = await sb.store.listDevices(profile.id);
    const connected = sb.hub.connected(profile.id, { includeStandby: true });   // Studio Web on standby shows as online, marked
    const onlineIds = new Set(connected.map((d) => d.deviceId));
    const live = new Map(connected.map((d) => [d.deviceId, d]));
    // Phase 5: Lights, Audio (Voicemeeter) and Stream Deck sections (core/stream-bot/devices; API in stream-bot-devices.js).
    const hardware = sb.devices ? await sb.devices.service.pageData(profile.id).catch((err) => { logger.warn(`${LOG} hardware data failed`, { error: err?.message }); return null; }) : null;
    res.render('stream-bot/devices', {
        user: req.user, active: 'devices', pageTitle: 'Devices', profile,
        devices: devices.map((d) => ({ ...deviceView(d, onlineIds), studio: studioView(live.get(d.id)) })), hardware,
    });
}));

router.get('/stream/bot/sounds', needPage, pageRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const sounds = await sb.sounds.list(profile.id);
    res.render('stream-bot/sounds', {
        user: req.user, active: 'sounds', pageTitle: 'Sounds', profile,
        sounds: sounds.map(soundView), limits: { fileMb: SOUND_LIMITS.fileBytes / 1048576, count: SOUND_LIMITS.count, totalMb: SOUND_LIMITS.totalBytes / 1048576 },
        usedBytes: sounds.reduce((n, x) => n + (Number(x.size) || 0), 0),
    });
}));

// ════════════════════════════════════════════════════════════════════════════════════════════
// API (signed in; owner-scoped)
// ════════════════════════════════════════════════════════════════════════════════════════════

// ── live feed (Server-Sent Events) ──
router.get('/stream/bot/api/feed', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    res.status(200).set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders?.();
    res.write('retry: 5000\n\n');
    let closed = false;
    const write = (s) => { if (!closed) { try { res.write(s); } catch { /* socket gone */ } } };
    const off = sb.feed.subscribe(profile.id, (ev) => {
        if (ev?.type === '_closed') { write('event: closed\ndata: {}\n\n'); cleanup(); try { res.end(); } catch { /* gone */ } return; }
        write(`data: ${JSON.stringify({ ...ev, text: describeEvent(ev), typeLabel: eventType(ev.type)?.label || ev.type, platformLabel: PLATFORM_LABEL[ev.platform] || ev.platform })}\n\n`);
    });
    const beat = setInterval(() => write(': ping\n\n'), 25_000);
    function cleanup() {
        if (closed) return;
        closed = true;
        clearInterval(beat);
        try { off(); } catch { /* already gone */ }
    }
    req.on('close', cleanup);
    res.on('close', cleanup);
}));

// ── events ──
router.get('/stream/bot/api/events', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const events = await sb.store.listEvents(profile.id, {
        q: str(req.query.q, 100),
        type: isEventType(String(req.query.type || '')) ? String(req.query.type) : '',
        platform: PLATFORMS.includes(String(req.query.platform || '')) ? String(req.query.platform) : '',
        before: idOf(req.query.before),
        limit: Math.min(200, Math.max(1, Number(req.query.limit) || 50)),
    });
    res.json({ ok: true, events: events.map((e) => ({ ...publicEvent(e, e.id), text: describeEvent(e) })) });
}));

router.get('/stream/bot/api/catalog', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    res.json({ ok: true, ...(await withOwnVoice(catalog(onlineOf(sb, profile.id)), req.user.id)) });
}));

// ── automations ──

/** Validate a dashboard save. Returns { errors[], warnings[], value }. */
async function checkAutomation(req, sb, profile, body, selfId = null, existing = null) {
    const errors = [];
    const b = req.cfEditor ? fromEditor(body, existing) : body && typeof body === 'object' ? body : {};
    const name = str(b.name, 200);
    if (!name || name.length > 100) errors.push('Give the automation a name of 1 to 100 characters.');
    const triggerType = typeof b.trigger_type === 'string' ? b.trigger_type : '';
    const trigger = validateTrigger(triggerType, b.trigger_config && typeof b.trigger_config === 'object' ? b.trigger_config : {});
    errors.push(...trigger.errors);
    const conditions = validateConditions(Array.isArray(b.conditions) ? b.conditions : []);
    errors.push(...conditions.errors);
    const list = await sb.store.listAutomations(profile.id);
    const actions = validateActions(b.actions, {
        automationIds: new Set(list.map((a) => a.id)), selfId,
        guildIds: new Set((req.cfEditor ? serversFor(req, list) : managedGuilds(req.user)).map((g) => g.id)), allowHosts: profile.webhookAllowHosts || [],
    });
    errors.push(...actions.errors, ...(req.cfEditor ? notForEditor(actions.value, list) : []));
    const warnings = [];
    (function walk(steps) {
        for (const s of steps || []) {
            const def = actionType(s.type);
            for (const field of def?.templates || []) {
                for (const w of templateWarnings(s[field] || '')) warnings.push(`${def.label}: ${w}`);
            }
            for (const inner of childLists(s)) walk(inner);
        }
    })(actions.value);
    return {
        errors: [...new Set(errors)], warnings: [...new Set(warnings)], count: list.length,
        value: { name, enabled: b.enabled !== false, trigger_type: triggerType, trigger_config: trigger.value || {}, conditions: conditions.value, actions: actions.value },
    };
}

/** What else answers this automation's word in chat, once it is on (core/stream-bot/chat-words.js). */
const sameWord = (sb, profile, a) => (a?.enabled ? alsoAnswers({ db: pool, store: sb.store, profile }, { automation: a }) : []);

router.get('/stream/bot/api/automations', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    res.json({ ok: true, automations: (await sb.store.listAutomations(profile.id)).map((a) => shownTo(req, a)) });
}));

router.post('/stream/bot/api/automations', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const r = await checkAutomation(req, sb, profile, req.body);
    if (r.count >= LIMITS.automations) r.errors.push(`You have ${LIMITS.automations} automations, the most a profile can have. Delete one first.`);
    if (r.errors.length) return res.status(400).json({ ok: false, errors: r.errors, warnings: r.warnings });
    const id = await sb.store.createAutomation(profile.id, r.value);
    automationsChanged(sb, profile.id);
    logger.info(`${LOG} automation created`, { profileId: profile.id, id, trigger: r.value.trigger_type });
    res.json({ ok: true, id, warnings: [...r.warnings, ...(await sameWord(sb, profile, { ...r.value, id }))] });
}));

// The rewards on the linked channels, for the channel points triggers. `problem`: why a platform's could not be read.
router.get('/stream/bot/api/automations/rewards', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const lists = Object.entries((await sb.effects?.rewards.list(profile)) || {}).filter(([, l]) => l);
    res.json({ ok: true, rewards: lists.flatMap(([platform, l]) => (l.rewards || []).map((r) => ({ platform, id: String(r.id), title: r.title }))), problem: lists.map(([, l]) => l.message).find(Boolean) || null });
}));

router.get('/stream/bot/api/automations/:id', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const a = idOf(req.params.id) ? await sb.store.getAutomation(profile.id, idOf(req.params.id)) : null;
    if (!a) return res.status(404).json({ ok: false, error: 'That automation does not exist.' });
    res.json({ ok: true, automation: shownTo(req, a) });
}));

router.put('/stream/bot/api/automations/:id', needApi, apiRoute(async (req, res) => {
    const id = idOf(req.params.id);
    const { sb, profile } = await load(req);
    const existing = id ? await sb.store.getAutomation(profile.id, id) : null;
    if (!existing) return res.status(404).json({ ok: false, error: 'That automation does not exist.' });
    const r = await checkAutomation(req, sb, profile, req.body, id, existing);
    if (r.errors.length) return res.status(400).json({ ok: false, errors: r.errors, warnings: r.warnings });
    // Studio 0.2.13: what Studio learned (aliases, "not a command" examples, when it was taught) is changed through
    // /stream/bot/api/voice/learn and /unlearn, so an editor save that does not send them keeps them.
    if (r.value.trigger_type === 'voice.phrase' && existing.trigger_type === 'voice.phrase') {
        const sent = req.body?.trigger_config || {};
        for (const k of ['aliases', 'negatives', 'trained']) if (!(k in sent) && existing.trigger_config?.[k] != null) r.value.trigger_config[k] = existing.trigger_config[k];
    }
    await sb.store.updateAutomation(profile.id, id, r.value);
    automationsChanged(sb, profile.id);
    res.json({ ok: true, id, warnings: [...r.warnings, ...(await sameWord(sb, profile, { ...r.value, id }))] });
}));

router.delete('/stream/bot/api/automations/:id', needApi, apiRoute(async (req, res) => {
    const id = idOf(req.params.id);
    const { sb, profile } = await load(req);
    const ok = id ? await sb.store.deleteAutomation(profile.id, id) : false;
    if (!ok) return res.status(404).json({ ok: false, error: 'That automation does not exist.' });
    automationsChanged(sb, profile.id);
    res.json({ ok: true });
}));

// ── voice log (Studio 0.2.10): what Studio heard, kept in memory by core/stream-bot/studio.js ──
// 2026-11-22: one page at a time (limit/offset/outcome/q/until, core/stream-bot/voice-log-page.js), not all 200.
router.get('/stream/bot/api/voice/log', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const { entries, ...page } = pageVoiceLog(sb.studio?.voiceLog ? sb.studio.voiceLog(profile.id) : [], req.query);
    const list = await sb.store.listAutomations(profile.id);
    const names = Object.fromEntries(list.filter((a) => a.trigger_type === 'voice.phrase').map((a) => [a.id, a.name]));
    const st = sb.hub.connected(profile.id).filter((c) => c.kind === 'studio').sort((a, b) => b.connectedAt - a.connectedAt)[0];
    const v = st?.state?.voice || null;
    res.json({ ok: true, entries, names, page,
        studio: { connected: !!st, version: st?.client?.version ? String(st.client.version).slice(0, 20) : null, voiceLog: !!v?.voiceLog, threshold: v?.threshold ?? null, enabled: v ? !!v.enabled : null, state: v?.state || null } });
}));

router.delete('/stream/bot/api/voice/log', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    sb.studio?.clearVoiceLog?.(profile.id);
    res.json({ ok: true });
}));

// ── Studio 0.2.13: teaching voice commands from the voice log and the automation page (core/stream-bot/voice-learn.js) ──
//   POST /stream/bot/api/voice/learn    { automationId, kind: 'alias' | 'negative', text, entryId?, undo?: { kind, text } }
//                                       adds the words as "heard as" or "not a command"; `undo` takes one back at the same time
//                                       ("Wrong, undo learning": forget the alias that matched, remember the words as not it)
//   POST /stream/bot/api/voice/unlearn  { automationId, kind, text, entryId? }  removes one (the Remove buttons, Undo)
// The log line (entryId) remembers what was learned from it, so the voice log can offer Undo.
async function voiceTeach(req, res, adding) {
    const { sb, profile } = await load(req);
    try {
        const { result, entryId, learned } = await teachFromDashboard(sb.store, profile.id, req.body, adding);
        if (entryId) sb.studio?.markVoiceLog?.(profile.id, entryId, learned);
        automationsChanged(sb, profile.id);
        logger.info(`${LOG} voice command taught`, { profileId: profile.id, automationId: result.automationId, kind: req.body?.kind, adding });
        res.json({ ok: true, ...result });
    } catch (e) {
        if (e instanceof VoiceLearnError) return res.status(e.code === 'not_found' ? 404 : 400).json({ ok: false, error: e.message, code: e.code });
        throw e;
    }
}
router.post('/stream/bot/api/voice/learn', needApi, apiRoute((req, res) => voiceTeach(req, res, true)));
router.post('/stream/bot/api/voice/unlearn', needApi, apiRoute((req, res) => voiceTeach(req, res, false)));

router.post('/stream/bot/api/automations/:id/toggle', needApi, apiRoute(async (req, res) => {
    const id = idOf(req.params.id);
    const { sb, profile } = await load(req);
    const ok = id ? await sb.store.setAutomationEnabled(profile.id, id, !!req.body?.enabled) : false;
    if (!ok) return res.status(404).json({ ok: false, error: 'That automation does not exist.' });
    automationsChanged(sb, profile.id);
    res.json({ ok: true, enabled: !!req.body?.enabled, warnings: req.body?.enabled ? await sameWord(sb, profile, await sb.store.getAutomation(profile.id, id)) : [] });
}));

// ── runs ──
router.get('/stream/bot/api/runs', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const runs = await sb.store.listRuns(profile.id, {
        automationId: idOf(req.query.automation),
        status: RUN_STATUSES.includes(String(req.query.status || '')) ? String(req.query.status) : '',
        before: idOf(req.query.before), limit: 50,
    });
    res.json({ ok: true, runs: runs.map(runView) });
}));

router.get('/stream/bot/api/runs/:id', needApi, apiRoute(async (req, res) => {
    const id = idOf(req.params.id);
    const { sb, profile } = await load(req);
    const run = id ? await sb.store.getRun(profile.id, id) : null;
    if (!run) return res.status(404).json({ ok: false, error: 'That run does not exist.' });
    const dispatches = await sb.store.dispatchesForRun(profile.id, run.id);
    res.json({ ok: true, run: runView(run), dispatches: dispatches.map(dispatchView) });
}));

// ── channels ──
/** A Kick channel that was unlinked is linked again: its chat bot row comes back on, commands as they were. */
async function resumeKick(channelId) {
    try { await (await import('../../services/certifried-bot/chat-channels.js')).resumeChatChannel(pool, { platform: 'kick', channelId }); } catch (err) { logger.warn(`${LOG} Kick chat bot not switched back on`, { error: err?.message }); }
}
router.post('/stream/bot/api/channels/link', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const platform = String(req.body?.platform || '');
    const id = String(req.body?.id || '');
    const idOk = platform === 'youtube' ? /^UC[A-Za-z0-9_-]{22}$/.test(id) : /^\d{1,20}$/.test(id);
    if (!['twitch', 'kick', 'youtube'].includes(platform) || !idOk) return res.status(400).json({ ok: false, error: 'Pick a channel to link.' });
    const list = await linkableChannels(pool, req.user.id, profile.id, sb.store);
    const c = list.find((x) => x.platform === platform && x.id === id);
    if (!c) return res.status(400).json({ ok: false, error: 'You can only link a channel you signed in with. Connect it first.' });
    const r = await sb.store.linkChannel(profile.id, { platform, platformUserId: c.id, login: c.login, displayName: c.displayName, verifiedVia: c.via });
    if (!r.ok) return res.status(409).json({ ok: false, error: 'That channel is linked to another CertiFried account.' });
    // Linked again: off the profile's list of unlinked channels; a row that unlink switched off comes back on (reEnable).
    const wasUnlinked = platform === 'twitch' || platform === 'kick' ? await forgetUnlinkedChatChannel(sb.store, profile.id, { platform, channelId: c.id }, { log: logger }) : false;
    let kick = null;
    if (platform === 'youtube') {
        sb.youtube?.service?.checkNow(profile.id).catch((err) => logger.warn(`${LOG} YouTube check after link failed`, { error: err?.message }));
    } else if (platform === 'twitch') {
        import('../../core/twitch-eventsub-manager.js').then((m) => m.subscribeBroadcaster(c.id, c.login))
            .catch((err) => logger.warn(`${LOG} EventSub subscribe after link failed`, { error: err?.message }));
        // Task 6b (owner: everyone who connects Twitch): the channel gets the chat bot, commands off. Never throws.
        const { ensureTwitchChatChannel } = await import('../../services/certifried-bot/chat-channels.js');
        await ensureTwitchChatChannel({ twitchUserId: c.id, login: c.login, displayName: c.displayName }, { reEnable: wasUnlinked });
    } else {
        if (wasUnlinked) await resumeKick(c.id);
        try {
            const m = await import('../../services/certifried-bot/kick-event-subscriptions.js');
            const k = await m.ensureSubscribed(c.id);
            kick = { ok: !!k?.ok, already: !!k?.already, error: k?.ok ? null : (k?.error || 'Kick did not accept the subscription.') };
        } catch (err) {
            kick = { ok: false, already: false, error: 'Could not reach Kick to subscribe.' };
            logger.warn(`${LOG} Kick subscribe after link failed`, { error: err?.message });
        }
    }
    sb.ingest.invalidate(profile.id);
    sb.io.invalidate(profile.id);
    logger.info(`${LOG} channel linked`, { profileId: profile.id, platform, via: c.via });
    res.json({ ok: true, platform, kick });
}));

router.delete('/stream/bot/api/channels/:id', needApi, apiRoute(async (req, res) => {
    const id = idOf(req.params.id);
    const { sb, profile } = await load(req);
    const before = id ? await sb.store.getChannel(profile.id, id).catch(() => null) : null;
    const ok = id ? await sb.store.unlinkChannel(profile.id, id) : false;
    if (!ok) return res.status(404).json({ ok: false, error: 'That channel is not linked.' });
    let warning = null;
    sb.ingest.invalidate(profile.id);
    sb.io.invalidate(profile.id);
    if (before && (before.platform === 'twitch' || before.platform === 'kick')) {
        // Task 6b: the chat bot row made when the channel was connected is switched off and the bot leaves; its commands, switches
        // and stats are kept, and linking the channel again switches it back on. A sign-in with a token is not touched.
        // The kept row is remembered on the profile so /privacy still reaches it (core/stream-bot/unlinked-chat-channels.js).
        // Remembered when a row was kept or the switch-off failed (unlinkChatChannel); never throws.
        const { pauseProvisionedChatChannel } = await import('../../services/certifried-bot/chat-channels.js');
        await unlinkChatChannel({ store: sb.store, profileId: profile.id, platform: before.platform, channelId: before.platform_user_id, log: logger,
            pause: () => pauseProvisionedChatChannel(pool, { platform: before.platform, channelId: before.platform_user_id }) });
        // Reply as the streamer: a self link (this channel's own account as the "own bot") goes with the channel. Kept, it would count
        // as a separate bot account and the loop guard would ignore the streamer's own chat (bot-accounts.js unlinkSelf). Tried twice;
        // if it still fails the page says so (warn=own_account_kept) and points to Studio Web > Commands.
        const { getBotAccounts } = await import('../../core/stream-bot/channel-basics/bot-accounts.js');
        for (let attempt = 1; attempt <= 2; attempt++) {
            try { await (await getBotAccounts()).unlinkSelf(profile.id, before.platform, before.platform_user_id); warning = null; break; } catch (err) {
                warning = 'own_account_kept';
                logger.warn(`${LOG} own account link not removed with the channel`, { attempt, error: err?.message });
            }
        }
    }
    if (before?.platform === 'youtube') {
        // YouTube Live (H-741): stop reading it now, and drop the sign-in (revoked at Google) unless multicast still uses it.
        sb.youtube?.service?.reload().catch(() => {});
        await sb.youtube?.forget?.(req.user.id).catch((err) => logger.warn(`${LOG} YouTube sign-in removal failed`, { error: err?.message }));
    }
    res.json({ ok: true, ...(warning ? { warning } : {}) });
}));

// ── Kick: ask Kick again for the events a linked channel does not send yet ──
router.post('/stream/bot/api/kick/subscribe', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const mine = (await sb.store.listChannels(profile.id)).filter((c) => c.platform === 'kick');
    const { ensureSubscribed } = await import('../../services/certifried-bot/kick-event-subscriptions.js');
    const failed = (await Promise.all(mine.map((c) => ensureSubscribed(c.platform_user_id)))).find((r) => !r.ok);
    if (!mine.length || failed) return res.status(409).json({ ok: false, error: failed?.error || 'No Kick channel is linked.' });
    res.json({ ok: true });
}));

// ── YouTube Live (H-741): look for a live broadcast now (1 quota unit; once a minute per profile) ──
const youtubeChecks = new Map();
router.post('/stream/bot/api/youtube/check', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const svc = sb.youtube?.service;
    if (!svc) return res.status(409).json({ ok: false, error: 'YouTube is not set up on this server yet.' });
    const last = youtubeChecks.get(profile.id) || 0;
    if (Date.now() - last < 60_000) return res.status(429).json({ ok: false, error: 'Checked less than a minute ago. Try again shortly.' });
    if (youtubeChecks.size > 5000) youtubeChecks.clear();
    youtubeChecks.set(profile.id, Date.now());
    const status = await svc.checkNow(profile.id);
    res.json({ ok: true, channels: status.channels, quota: status.quota });
}));

// ── tip sources ──
/**
 * How a streamer's Throne gifts get here: { ref, status } to store, { had: id } when that name is already there, or { error }.
 * Usually an address of their own (ref '<key>/<Throne name>'), which they give to Throne. Throne speaks of "a subscriber URL", so
 * one account may have room for one address only: when a server this person manages already gets these gifts ("Instant gift alerts",
 * viaServer), they are taken from there (ref '<Throne name>') and nothing has to change on Throne.
 * lookUp answers whether throne.com knows the name; Throne not answering is no reason to refuse.
 */
export async function throneAddress(store, profileId, typed, { lookUp = throneKnows, viaServer = async () => false } = {}) {
    const { normalizeThroneUsername } = await import('../../utils/scrapers/throne-scraper.js');
    const name = normalizeThroneUsername(typed);
    if (!name || name.length > 60) return { error: 'Enter your Throne name: what follows throne.com/ in the address of your wishlist.' };
    const mine = (await store.listTipSources(profileId)).filter((s) => s.source === 'throne');
    const own = mine.find((s) => String(s.ref).endsWith(`/${name}`));
    if (own) return { had: own.id };
    const old = mine.find((s) => s.ref === name);   // over a server
    if (old && ['listening', 'ok'].includes(old.status)) return { had: old.id };
    if (await viaServer(name)) return { ref: name, status: 'listening' };
    if (await lookUp(name) === false) return { error: `There is no throne.com/${name}. Check the name.` };
    if (old) await store.deleteTipSource(profileId, old.id);   // it never got a gift: the new one takes its place
    return { ref: `${crypto.randomBytes(16).toString('hex')}/${name}` };
}
/** true, false (no such name) or null: Throne did not say within six seconds. */
async function throneKnows(name) {
    const { fetchThroneProfile, ThroneUserNotFoundError } = await import('../../utils/scrapers/throne-scraper.js');
    return within(6000, fetchThroneProfile(name).then(() => true, (err) => (err instanceof ThroneUserNotFoundError ? false : null)));
}
router.post('/stream/bot/api/tip-sources', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const source = String(req.body?.source || '');
    if (!TIP_SOURCES.includes(source)) return res.status(400).json({ ok: false, error: 'Pick a tip service.' });
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    const wantRef = String(req.body?.ref ?? '').trim();
    let ref = '';
    let secret = null;
    let status = null;   // null: 'new', waiting for the first event
    if (source === 'streamelements') {
        if (!JWT.test(token) || token.length > 2000) return res.status(400).json({ ok: false, error: 'Paste your StreamElements JWT token (three parts separated by dots).' });
        secret = token;
    } else if (source === 'streamlabs') {
        if (!SOCKET_TOKEN.test(token)) return res.status(400).json({ ok: false, error: 'Paste your Streamlabs Socket API token.' });
        secret = token;
    } else if (source === 'kofi' || source === 'fourthwall') {
        const options = await tipOptions(req.user);
        if (!options[source].some((g) => g.id === wantRef) || !await managesNow(req.user, wantRef)) {
            return res.status(400).json({ ok: false, error: `Pick a server you manage that has ${TIP_LABEL[source]} set up.` });
        }
        ref = wantRef;
    } else if (source === 'throne') {
        const servers = managedGuilds(req.user).map((g) => g.id);
        const t = await throneAddress(sb.store, profile.id, wantRef,
            { viaServer: async (name) => servers.length > 0 && (await throneHookStatus(pool, name, servers)).status === 'listening' });
        if (t.error) return res.status(400).json({ ok: false, error: t.error });
        if (t.had) { await sb.store.setTipSourceEnabled(profile.id, t.had, true); return res.json({ ok: true, id: t.had }); }
        ref = t.ref;
        status = t.status;
    } else if (source === 'bmac') {
        const options = await tipOptions(req.user);
        if (!options.bmac) return res.status(400).json({ ok: false, error: 'Link your Buy Me a Coffee account first on the Buy Me a Coffee page or with /creator buymeacoffee link.' });
        ref = String(req.user.id);
    } else if (source === 'tipeee') {
        // Wave 3: Tipeee's socket needs the API key and the username it belongs to.
        if (!TIPEEE_KEY.test(token)) return res.status(400).json({ ok: false, error: 'Paste your Tipeee API key (in Tipeee, Settings, API).' });
        if (!TIPEEE_USER.test(wantRef)) return res.status(400).json({ ok: false, error: 'Enter your Tipeee username.' });
        secret = token;
        ref = wantRef;
    } else if (source === 'donordrive') {
        const { parseDonorDriveRef } = await import('../../core/stream-bot/extras/tips.js');
        const p = parseDonorDriveRef(wantRef);
        if (!p) return res.status(400).json({ ok: false, error: 'Paste the link of your Extra Life (or other DonorDrive) participant or team page.' });
        ref = p.ref;
    } else if (source === 'patreon' || source === 'shopify') {
        // Wave 3: a webhook address of its own (a random key as the ref) and the signing secret the service shows.
        if (!HOOK_SECRET.test(token)) return res.status(400).json({ ok: false, error: source === 'patreon' ? 'Paste the secret Patreon shows for the webhook (Patreon, Developer portal, My Webhooks).' : 'Paste the webhook signing secret from Shopify (Settings, Notifications, Webhooks).' });
        secret = token;
        ref = crypto.randomBytes(16).toString('hex');
    }
    const id = await sb.store.addTipSource(profile.id, { source, ref: ref.toLowerCase(), secret });
    if (status) await sb.store.setTipSourceStatus(id, status);
    if (source === 'streamelements' || source === 'streamlabs' || source === 'tipeee') sb.tipFeeds?.refresh?.()?.catch?.(() => {});
    logger.info(`${LOG} tip source added`, { profileId: profile.id, source });
    res.json({ ok: true, id, ...(source === 'patreon' || source === 'shopify' ? { hookUrl: `${(process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '')}/stream/bot/tips/${source}/${ref}` } : {}) });
}));

// ── heart rate: the optional Pulsoid token (Studio 0.2.14) ──
const PULSOID_TOKEN = /^[A-Za-z0-9-]{20,200}$/;
router.post('/stream/bot/api/heart/pulsoid', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    if (!PULSOID_TOKEN.test(token)) return res.status(400).json({ ok: false, error: 'Paste your Pulsoid token. It looks like 8c4da3ce-7ed7-4a19-a1f1-058498661e45.' });
    await sb.store.setHeartPulsoid(profile.id, token);
    sb.heart?.pulsoid.refresh().catch(() => {});
    logger.info(`${LOG} Pulsoid token saved`, { profileId: profile.id });
    res.json({ ok: true });
}));
router.delete('/stream/bot/api/heart/pulsoid', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    await sb.store.clearHeartPulsoid(profile.id);
    sb.heart?.pulsoid.refresh().catch(() => {});
    logger.info(`${LOG} Pulsoid token removed`, { profileId: profile.id });
    res.json({ ok: true });
}));

// ── Bluesky: the streamer's own account, for the live badge and posts (core/stream-bot/bluesky) ──
const blueskyLimiter = rateLimit({ windowMs: 5 * 60_000, max: 10, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => `sb-bsky:${req.user?.id || 'anon'}`,
    message: { ok: false, error: 'Too many tries. Wait five minutes.' } });
router.post('/stream/bot/api/bluesky', needApi, blueskyLimiter, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    if (!sb.bluesky) return res.status(503).json({ ok: false, error: 'Bluesky is not loaded on this server right now.' });
    const r = await sb.bluesky.connect(profile.id, { name: req.body?.name, password: req.body?.password });
    if (r.ok) logger.info(`${LOG} Bluesky connected`, { profileId: profile.id });
    res.status(r.ok ? 200 : 400).json(r);
}));
router.delete('/stream/bot/api/bluesky', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    await sb.bluesky?.disconnect(profile.id);
    logger.info(`${LOG} Bluesky disconnected`, { profileId: profile.id });
    res.json({ ok: true });
}));

async function tipSourceRow(store, profileId, id) {
    return (await store.listTipSources(profileId)).find((s) => s.id === id) || null;
}

router.post('/stream/bot/api/tip-sources/:id/toggle', needApi, apiRoute(async (req, res) => {
    const id = idOf(req.params.id);
    const { sb, profile } = await load(req);
    const row = id ? await tipSourceRow(sb.store, profile.id, id) : null;
    if (!row) return res.status(404).json({ ok: false, error: 'That tip source does not exist.' });
    await sb.store.setTipSourceEnabled(profile.id, id, !!req.body?.enabled);
    if (['streamelements', 'streamlabs', 'tipeee'].includes(row.source)) sb.tipFeeds?.refresh?.()?.catch?.(() => {});
    res.json({ ok: true, enabled: !!req.body?.enabled });
}));

router.delete('/stream/bot/api/tip-sources/:id', needApi, apiRoute(async (req, res) => {
    const id = idOf(req.params.id);
    const { sb, profile } = await load(req);
    const row = id ? await tipSourceRow(sb.store, profile.id, id) : null;
    if (!row) return res.status(404).json({ ok: false, error: 'That tip source does not exist.' });
    await sb.store.deleteTipSource(profile.id, id);
    if (['streamelements', 'streamlabs', 'tipeee'].includes(row.source)) sb.tipFeeds?.refresh?.()?.catch?.(() => {});
    res.json({ ok: true });
}));

// ── settings ──
router.post('/stream/bot/api/settings', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const patch = {};
    if (req.body?.storeChat !== undefined) patch.storeChat = !!req.body.storeChat;
    if (req.body?.webhookAllowHosts !== undefined) {
        const { hosts, errors } = normaliseAllowList(req.body.webhookAllowHosts);
        if (errors.length) return res.status(400).json({ ok: false, errors });
        patch.webhookAllowHosts = hosts;
    }
    await sb.store.updateSettings(profile.id, patch);
    sb.ingest.invalidate(profile.id);
    const fresh = await sb.store.getProfile(profile.id);
    res.json({ ok: true, settings: { storeChat: fresh.storeChat, webhookAllowHosts: fresh.webhookAllowHosts } });
}));

// ── sound library (Phase 2) ──
router.get('/stream/bot/api/sounds', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    res.json({ ok: true, sounds: (await sb.sounds.list(profile.id)).map(soundView) });
}));

const soundBody = express.raw({ type: () => true, limit: SOUND_LIMITS.fileBytes + 1024 });
router.post('/stream/bot/api/sounds', needApi, (req, res, next) => soundBody(req, res, (err) => {
    if (err?.type === 'entity.too.large' || err?.status === 413) return res.status(413).json({ ok: false, error: `A sound can be at most ${SOUND_LIMITS.fileBytes / 1048576} MB.` });
    if (err) return res.status(400).json({ ok: false, error: 'The upload could not be read. Try again.' });
    return next();
}), apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const r = await sb.sounds.add(profile.id, { name: str(req.query.name, 200), buffer: Buffer.isBuffer(req.body) ? req.body : null });
    if (!r.ok) return res.status(400).json({ ok: false, error: r.error });
    logger.info(`${LOG} sound added`, { profileId: profile.id, size: r.sound.size });
    sb.hub.notify(profile.id, 'studio', { type: 'sounds_changed' });
    res.json({ ok: true, sound: soundView(r.sound) });
}));

router.get('/stream/bot/api/sounds/:id/file', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const sound = await sb.sounds.get(profile.id, String(req.params.id || ''));
    if (!sound) return res.status(404).json({ ok: false, error: 'That sound does not exist.' });
    sendSound(res, sb.sounds.filePath(profile.id, sound), sound);
}));

router.delete('/stream/bot/api/sounds/:id', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const ok = await sb.sounds.remove(profile.id, String(req.params.id || ''));
    if (!ok) return res.status(404).json({ ok: false, error: 'That sound does not exist.' });
    sb.hub.notify(profile.id, 'studio', { type: 'sounds_changed' });
    res.json({ ok: true });
}));

/** Stream one stored sound file (404 JSON when the file went missing). */
function sendSound(res, file, sound) {
    fs.stat(file || '', (err, st) => {
        if (err || !st.isFile()) { if (!res.headersSent) res.status(404).json({ ok: false, error: 'That sound file is missing. Upload it again.' }); return; }
        res.status(200).set({
            'Content-Type': sound.mime || 'application/octet-stream', 'Content-Length': String(st.size), 'Cache-Control': 'private, max-age=0',
            'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline',
        });
        const stream = fs.createReadStream(file);
        stream.on('error', () => { try { res.destroy(); } catch { /* gone */ } });
        stream.pipe(res);
    });
}

// ── devices ──
router.get('/stream/bot/api/devices', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const onlineIds = new Set(sb.hub.connected(profile.id, { includeStandby: true }).map((d) => d.deviceId));
    res.json({ ok: true, devices: (await sb.store.listDevices(profile.id)).map((d) => deviceView(d, onlineIds)) });
}));

router.post('/stream/bot/api/devices/pairing-code', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const name = str(req.body?.name, 100) || null;
    const code = newPairingCode();
    const expiresAt = new Date(Date.now() + CODE_TTL_MS);
    await sb.store.createPairingCode(profile.id, { codeHash: hashSecret(code), kind: 'studio', name, expiresAt });
    res.json({ ok: true, code, expiresAt: expiresAt.toISOString() });
}));

// Studio Web's own device token (public/js/studio-web/app.js). Overlays need none: their address is their key.
router.post('/stream/bot/api/devices/token', needApi, apiRoute(async (req, res) => {
    const { sb, profile } = await load(req);
    const kind = 'studio';
    if (req.body?.kind !== kind) return res.status(400).json({ ok: false, error: 'Only CertiFried Studio uses a token.' });
    const name = str(req.body?.name, 100) || 'CertiFried Studio';
    const token = newDeviceToken();
    const deviceId = await sb.store.createDevice(profile.id, { kind, name, tokenHash: hashSecret(token), tokenHint: tokenHint(token), capabilities: [] });
    logger.info(`${LOG} device token made`, { profileId: profile.id, deviceId, kind });
    res.json({ ok: true, token, deviceId, wsUrl: WS_URL });
}));

router.post('/stream/bot/api/devices/:id/revoke', needApi, apiRoute(async (req, res) => {
    const id = idOf(req.params.id);
    const { sb, profile } = await load(req);
    const device = id ? await sb.store.getDevice(profile.id, id) : null;
    if (!device) return res.status(404).json({ ok: false, error: 'That device does not exist.' });
    await sb.store.revokeDevice(profile.id, id);
    sb.hub.disconnectDevice(id);
    closeDockStreams(id);
    res.json({ ok: true });
}));

router.delete('/stream/bot/api/devices/:id', needApi, apiRoute(async (req, res) => {
    const id = idOf(req.params.id);
    const { sb, profile } = await load(req);
    const device = id ? await sb.store.getDevice(profile.id, id) : null;
    if (!device) return res.status(404).json({ ok: false, error: 'That device does not exist.' });
    // Remove (H-765): revoke first, so the token is dead even if the delete fails, then delete the row.
    await sb.store.revokeDevice(profile.id, id);
    await sb.store.deleteDevice(profile.id, id);
    sb.hub.disconnectDevice(id);
    closeDockStreams(id);
    res.json({ ok: true });
}));

// ── Discord post picker ──
async function serversOf(req) {
    if (!req.cfEditor) return serversFor(req, []);
    const { sb, profile } = await load(req);
    return serversFor(req, await sb.store.listAutomations(profile.id));
}
router.get('/stream/bot/api/guilds', needApi, apiRoute(async (req, res) => {
    res.json({ ok: true, guilds: (await serversOf(req)).map(({ id, name }) => ({ id, name })) });
}));

router.get('/stream/bot/api/guilds/:guildId/channels', needApi, apiRoute(async (req, res) => {
    const gid = String(req.params.guildId || '');
    const allowed = SNOWFLAKE.test(gid) && (req.cfEditor ? (await serversOf(req)).some((g) => g.id === gid) : await managesNow(req.user, gid));
    if (!allowed) {
        return res.status(404).json({ ok: false, error: 'You do not manage that server, or CertiFried is not in it.' });
    }
    res.json({ ok: true, channels: postableChannels(gid) });
}));

// ── CertiFried Studio downloads a library sound (device token; no session) ──
const deviceLimiter = rateLimit({
    windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false,
    keyGenerator: (req) => req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip,
    message: { error: 'rate_limited', message: 'Too many downloads. Wait a minute.' },
});
const BEARER = /^Bearer\s+(\S+)$/;
/** The device download handler; `getSb` resolves to { store, sounds } (tests pass throwaway ones). */
export function deviceSoundHandler(getSb = getStreamBot) {
    return async (req, res) => {
        try {
            const m = String(req.headers.authorization || '').match(BEARER);
            if (!m || !isTokenShape(m[1])) return res.status(401).json({ error: 'auth_failed' });
            const sb = await getSb();
            const device = await sb.store.deviceByTokenHash(hashSecret(m[1]));
            if (!device) return res.status(401).json({ error: 'auth_failed' });
            const sound = await sb.sounds.get(device.profileId, String(req.params.id || ''));
            if (!sound) return res.status(404).json({ error: 'not_found' });
            return sendSound(res, sb.sounds.filePath(device.profileId, sound), sound);
        } catch (err) {
            logger.error(`${LOG} device sound download failed`, { error: err?.message });
            if (!res.headersSent) return res.status(500).json({ error: 'server_error' });
            return undefined;
        }
    };
}
router.get('/stream/bot/api/device/sounds/:id', deviceLimiter, deviceSoundHandler());

// ── pairing (CertiFried Studio; no session) ──

const clientIp = (req) => req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip;
const pairLimiter = rateLimit({
    windowMs: 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false, keyGenerator: clientIp,
    message: { error: 'rate_limited', message: 'Too many tries. Wait a minute.' },
});
const PAIR_FAIL_WINDOW_MS = 60 * 1000;
const PAIR_FAIL_MAX = 60;
const pairFailures = [];
function pairBusy(now = Date.now()) {
    while (pairFailures.length && now - pairFailures[0] > PAIR_FAIL_WINDOW_MS) pairFailures.shift();
    return pairFailures.length >= PAIR_FAIL_MAX;
}
const CAPABILITY = /^[a-z0-9_.-]{1,20}$/;

router.post('/stream/bot/api/pair', pairLimiter, async (req, res) => {
    try {
        if (pairBusy()) return res.status(429).json({ error: 'busy', message: 'Pairing is paused for a minute. Try again shortly.' });
        const code = normaliseCode(req.body?.code);
        const sb = await getStreamBot();
        const row = code ? await sb.store.consumePairingCode(hashSecret(code)) : null;
        if (!row) {
            pairFailures.push(Date.now());
            return res.status(400).json({ error: 'invalid_code' });
        }
        const caps = [...new Set((Array.isArray(req.body?.capabilities) ? req.body.capabilities : []).map((c) => String(c).toLowerCase()).filter((c) => CAPABILITY.test(c)))].slice(0, 48);   // core/stream-bot/realtime.js MAX_CAPABILITIES
        const kind = row.kind === 'overlay' ? 'overlay' : 'studio';
        const name = str(req.body?.name, 100) || row.name || (kind === 'overlay' ? 'Overlay' : 'CertiFried Studio');
        const token = newDeviceToken();
        const deviceId = await sb.store.createDevice(row.profileId, { kind, name, tokenHash: hashSecret(token), tokenHint: tokenHint(token), capabilities: caps });
        logger.info(`${LOG} device paired`, { profileId: row.profileId, deviceId, kind });
        return res.json({ token, deviceId, kind, wsUrl: WS_URL, proto: 1 });
    } catch (err) {
        logger.error(`${LOG} pairing failed`, { error: err?.message });
        if (!res.headersSent) return res.status(500).json({ error: 'server_error' });
        return undefined;
    }
});

export default router;
