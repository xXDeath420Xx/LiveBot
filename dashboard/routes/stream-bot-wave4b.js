/*
 * Stream bot wave 4b dashboard (core/stream-bot/wave4b). Mounted from dashboard/routes/stream-bot-extras.js (so server.js does
 * not change); the deck key API lives with the W3.4 token API (dashboard/routes/stream-bot-deck-api.js).
 *
 *   Custom widget frames (no session: the frame token is the credential; core/stream-bot/wave4b/widgets.js has the threat model)
 *     GET  /stream/bot/widget-frame/:overlayId/:token                  the sandboxed document (Sec-Fetch-Dest: iframe only)
 *     GET  /stream/bot/widget-media/:overlayId/:token/media/:fileId    the streamer's uploaded image or video, for the frame
 *     GET  /stream/bot/widget-media/:overlayId/:token/img/:kind/:a/:b? chat emotes for the frame (overlays/images.js)
 *   Viewer groups (session; CSRF on writes)
 *     GET  /stream/bot/groups                    groups, members (?group=&q=), add by name, remove, rename, empty, CSV
 *     GET  /stream/bot/groups/export.csv         ?group= one group, or every group
 *     POST /stream/bot/api/groups/add            { group, name, platform? }
 *     POST /stream/bot/api/groups/remove         { group, viewerId }
 *     POST /stream/bot/api/groups/rename         { from, to }
 *     POST /stream/bot/api/groups/clear          { group }
 *     POST /stream/bot/api/groups/import         CSV text body (512 kB), ?group= for a one-column list
 *   Phone decks (session; CSRF on writes)
 *     GET  /stream/bot/decks                     your decks, add one
 *     GET  /stream/bot/decks/:id                 the grid editor, the deck's keys
 *     POST /stream/bot/api/decks                 { name }
 *     PUT  /stream/bot/api/decks/:id             { name, layout: { cols, rows, buttons[] } }
 *     DELETE /stream/bot/api/decks/:id           the deck and its keys (revoked)
 *     POST /stream/bot/api/decks/:id/keys        { label, allowed: [buttonId] | null } → { key, url } shown once
 *     PUT  /stream/bot/api/decks/:id/keys/:deviceId          { allowed }
 *     POST /stream/bot/api/decks/:id/keys/:deviceId/revoke
 *   The phone (no session)
 *     GET  /stream/bot/deck/app                  the installable deck page; the key arrives in the address's #fragment
 *                                                (never sent to the server or logged) and is kept on the phone
 *     GET  /stream/bot/deck/manifest.webmanifest its own web app manifest (scope /stream/bot/deck/)
 *   Owner console (super admins)
 *     GET  /super-admin/widgets                  every custom widget: who, size, saved, the code (read only), switched off?
 *     POST /super-admin/widgets/all              { off: 'on' | '' , reason }  every custom widget off, or back on
 *     POST /super-admin/widgets/:id/off          { reason }
 *     POST /super-admin/widgets/:id/on
 * Literal paths before /:param paths. Tested in tests/stream-bot-wave4b.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { checkAuth, checkSuperAdmin } from '../middleware/auth.js';
import { withDefaults } from '../../core/stream-bot/overlays/config.js';
import { WIDGET_CODE_LIMITS, widgetBytes } from '../../core/stream-bot/overlays/types-wave4b.js';
import {
    FRAME_TOKEN, FRAME_HEADERS, BLANK_FRAME, frameCsp, frameDocument, frameOrigin, mediaPath, isFrameRequest, tokenMatches, widgetRow, listWidgets, alertCodeOf,
} from '../../core/stream-bot/wave4b/widgets.js';
import { DECK_LIMITS, DECK_KINDS, DECK_KIND_LABEL, DECK_COLORS, validateDeck, isDeckKey } from '../../core/stream-bot/wave4b/decks.js';
import { GROUP_LIMITS, cleanGroup, GROUP_NAME } from '../../core/stream-bot/wave4/groups.js';

const router = express.Router();
const LOG = '[StreamBotWave4b]';
const DASHBOARD_URL = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');
const json = express.json({ limit: '64kb' });
const csvBody = express.text({ type: () => true, limit: '512kb' });
const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);
const idOf = (v) => (/^\d{1,15}$/.test(String(v ?? '')) ? Number(v) : null);
const clientIp = (req) => req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip;
const limiter = (max) => rateLimit({ windowMs: 60_000, max, standardHeaders: true, legacyHeaders: false, keyGenerator: clientIp, message: { ok: false, error: 'Too many requests.' } });

const needPage = (back) => (req, res, next) => (signedIn(req) ? next() : res.redirect('/auth/discord?returnTo=' + encodeURIComponent(back(req))));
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
const pageRoute = (what) => (fn) => async (req, res) => {
    try { await fn(req, res); } catch (err) {
        logger.error(`${LOG} page failed`, { path: req.path, error: err?.message });
        if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user, error: `The ${what} page could not be loaded. Try again in a minute.` });
    }
};
async function load(req) {
    const sb = await getStreamBot();
    const profile = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
    return { sb, profile, w: sb.wave4?.wave4b || null };
}
const notReady = (res, what) => res.status(503).json({ ok: false, error: `${what} start after the next CertiFried update.` });
const dataJson = (o) => JSON.stringify(o).replace(/</g, '\\u003c');

// ── custom widget frames ──────────────────────────────────────────────────────────────────

/** The origin a frame is served from and the origins allowed to frame it (the overlay pages). */
function frameOrigins(req) {
    const self = `${req.protocol}://${req.get('host')}`;
    const own = frameOrigin();
    if (own) return { origin: own, hosts: [...new Set([DASHBOARD_URL, own === self ? null : self].filter(Boolean))] };
    return { origin: self, hosts: [self] };
}
function wrongHost(req) {
    const own = frameOrigin();
    if (!own) return false;
    try { return new URL(own).host !== req.get('host'); } catch { return true; }
}
async function frameHit(req) {
    const id = idOf(req.params.overlayId);
    const token = String(req.params.token || '');
    if (!id || !FRAME_TOKEN.test(token) || wrongHost(req)) return null;
    const row = await widgetRow(pool, id).catch(() => null);
    return row && tokenMatches(row.token, token) ? row : null;
}
const frameLimiter = limiter(60);
const mediaLimiter = limiter(900);

router.get('/stream/bot/widget-frame/:overlayId/:token', frameLimiter, async (req, res) => {
    try {
        for (const [k, v] of Object.entries(FRAME_HEADERS)) res.setHeader(k, v);
        res.removeHeader('X-Frame-Options');
        // Only as a frame: a link opened directly, an image tag or a script fetch get nothing (no page on our domain to send people to).
        if (!isFrameRequest(req.headers)) { res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'"); return res.status(404).type('text/plain').send('Not available'); }
        const row = await frameHit(req);
        const { origin, hosts } = frameOrigins(req);
        const mediaBase = row ? `${origin}${mediaPath(row.id, row.token)}` : '';
        res.setHeader('Content-Security-Policy', frameCsp({ mediaBase, ancestors: hosts }));
        if (!row) return res.status(404).send(BLANK_FRAME);
        const sb = await getStreamBot();
        const moderation = sb.wave4?.wave4b?.moderation;
        if (!moderation || await moderation.blocked(row.id)) return res.status(200).send(BLANK_FRAME);
        // An alert box's own code (Studio Web hub, general.code) runs in the same kind of frame; it is fed alerts, not events.
        const cfg = row.type === 'alerts' ? alertCodeOf(withDefaults('alerts', row.config)) : withDefaults('widget', row.config);
        if (!cfg || widgetBytes(cfg) > WIDGET_CODE_LIMITS.totalBytes) return res.status(200).send(BLANK_FRAME);
        return res.status(200).send(frameDocument(cfg, { mediaBase, hostOrigins: hosts }));
    } catch (err) {
        logger.warn(`${LOG} widget frame failed`, { error: err?.message });
        if (!res.headersSent) res.status(500).send(BLANK_FRAME);
    }
});

function mediaHeaders(res, mime) {
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');   // the frame's origin is opaque, so every load is cross-origin
}
router.get('/stream/bot/widget-media/:overlayId/:token/media/:fileId', mediaLimiter, async (req, res) => {
    try {
        const row = await frameHit(req);
        if (!row) return res.status(404).end();
        const sb = await getStreamBot();
        const m = sb.overlays ? await sb.overlays.media.get(row.profileId, String(req.params.fileId || '')) : null;
        const p = m ? sb.overlays.media.filePath(row.profileId, m) : null;
        if (!p) return res.status(404).end();
        mediaHeaders(res, m.mime);
        res.sendFile(p, { dotfiles: 'deny', headers: { 'Content-Type': m.mime } }, (err) => { if (err && !res.headersSent) res.status(404).end(); });
    } catch (err) {
        logger.debug?.(`${LOG} widget media failed`, { error: err?.message });
        if (!res.headersSent) res.status(500).end();
    }
});
router.get('/stream/bot/widget-media/:overlayId/:token/img/:kind/:a/:b?', mediaLimiter, async (req, res) => {
    try {
        const row = await frameHit(req);
        if (!row) return res.status(404).end();
        const sb = await getStreamBot();
        if (!sb.overlays?.images) return res.status(404).end();
        let channelId = null;
        if (req.params.kind === 'tw-badge') channelId = (await sb.store.listChannels(row.profileId)).find((c) => c.platform === 'twitch')?.platform_user_id ?? null;
        const img = await sb.overlays.images.get(String(req.params.kind), [req.params.a, req.params.b].filter((x) => x != null).map(String), { twitchChannelId: channelId == null ? null : String(channelId) });
        if (!img) return res.status(404).end();
        mediaHeaders(res, img.type);
        res.setHeader('Cache-Control', 'private, max-age=86400');
        res.end(img.body);
    } catch (err) {
        logger.debug?.(`${LOG} widget image failed`, { error: err?.message });
        if (!res.headersSent) res.status(502).end();
    }
});

// ── viewer groups ────────────────────────────────────────────────────────────────────────

const groupsPage = needPage((req) => (req.originalUrl.startsWith('/stream/bot/groups') ? req.originalUrl : '/stream/bot/groups'));
router.get('/stream/bot/groups', groupsPage, pageRoute('Viewer groups')(async (req, res) => {
    const { profile, w } = await load(req);
    const ga = w?.groupsAdmin || null;
    const ready = !!ga && await ga.available();
    const list = ready ? await ga.overview(profile.id) : [];
    const want = cleanGroup(req.query.group);
    const current = list.find((g) => g.name === want)?.name || (want && GROUP_NAME.test(want) ? want : list[0]?.name || '');
    const q = String(req.query.q || '').trim().slice(0, 100);
    const members = ready && current ? await ga.members(profile.id, current, { q, limit: 500 }) : [];
    res.set('Cache-Control', 'no-store').render('stream-bot/groups', {
        user: req.user, active: 'viewers', pageTitle: 'Viewer groups', sbPage: 'groups', ready, groups: list, current, q, members,
        limits: GROUP_LIMITS, data: dataJson({ group: current }),
    });
}));
router.get('/stream/bot/groups/export.csv', groupsPage, async (req, res) => {
    try {
        const { profile, w } = await load(req);
        if (!w?.groupsAdmin || !(await w.groupsAdmin.available())) return res.status(503).type('text/plain').send('Groups are not switched on yet.');
        const g = req.query.group ? cleanGroup(req.query.group) : null;
        const csv = await w.groupsAdmin.exportCsv(profile.id, g && GROUP_NAME.test(g) ? g : null);
        res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="certifried-groups${g ? `-${g.replace(/[^a-z0-9_-]/g, '-')}` : ''}-${new Date().toISOString().slice(0, 10)}.csv"`, 'Cache-Control': 'no-store' });
        res.send(csv);
    } catch (err) {
        logger.error(`${LOG} groups export failed`, { error: err?.message });
        if (!res.headersSent) res.status(500).type('text/plain').send('The export failed. Try again.');
    }
});
async function groupsApi(req, res) {
    const { profile, w } = await load(req);
    const ga = w?.groupsAdmin;
    if (!ga || !(await ga.available())) { notReady(res, 'Groups'); return null; }
    return { profile, ga, by: `dashboard: ${String(req.user.global_name || req.user.username || 'you').slice(0, 60)}` };
}
router.post('/stream/bot/api/groups/add', needApi, json, apiRoute(async (req, res) => {
    const c = await groupsApi(req, res); if (!c) return;
    const r = await c.ga.addByName(c.profile.id, req.body?.group, String(req.body?.name || ''), { platform: String(req.body?.platform || ''), by: c.by });
    res.status(r.ok ? 200 : 400).json(r.ok ? { ok: true, added: r.added, viewer: r.viewer } : { ok: false, error: r.error });
}));
router.post('/stream/bot/api/groups/remove', needApi, json, apiRoute(async (req, res) => {
    const c = await groupsApi(req, res); if (!c) return;
    const vid = idOf(req.body?.viewerId);
    if (!vid) return res.status(400).json({ ok: false, error: 'Pick a member.' });
    const r = await c.ga.remove(c.profile.id, req.body?.group, vid);
    res.json({ ok: true, removed: r.removed });
}));
router.post('/stream/bot/api/groups/rename', needApi, json, apiRoute(async (req, res) => {
    const c = await groupsApi(req, res); if (!c) return;
    const r = await c.ga.rename(c.profile.id, req.body?.from, req.body?.to);
    res.status(r.ok ? 200 : 400).json(r.ok ? { ok: true, moved: r.moved, group: cleanGroup(req.body?.to) } : { ok: false, error: r.error });
}));
router.post('/stream/bot/api/groups/clear', needApi, json, apiRoute(async (req, res) => {
    const c = await groupsApi(req, res); if (!c) return;
    res.json({ ok: true, removed: await c.ga.clear(c.profile.id, req.body?.group) });
}));
router.post('/stream/bot/api/groups/import', needApi, csvBody, apiRoute(async (req, res) => {
    const c = await groupsApi(req, res); if (!c) return;
    const text = typeof req.body === 'string' ? req.body : '';
    if (!text.trim()) return res.status(400).json({ ok: false, error: 'Choose a CSV file first.' });
    const r = await c.ga.import(c.profile.id, text, { group: String(req.query.group || ''), by: 'CSV import' });
    logger.info(`${LOG} groups import`, { profileId: c.profile.id, read: r.read, added: r.added, notFound: r.notFound.length });
    res.json({ ok: true, ...r });
}));

// ── phone decks (dashboard) ──────────────────────────────────────────────────────────────

const decksPage = needPage((req) => (/^\/stream\/bot\/decks(\/\d{1,15})?$/.test(req.path) ? req.path : '/stream/bot/decks'));
const deckUrl = (key) => `${DASHBOARD_URL}/stream/bot/deck/app#k=${encodeURIComponent(key)}`;
async function deckChoices(sb, profile) {
    const [automations, overlays] = await Promise.all([sb.store.listAutomations(profile.id).catch(() => []), sb.overlays ? sb.overlays.ostore.list(profile.id).catch(() => []) : []]);
    const studio = sb.hub.connected(profile.id).find((d) => d.kind === 'studio');
    return {
        automations: automations.map((a) => ({ id: a.id, name: a.name, enabled: !!a.enabled })),
        overlays: overlays.map((o) => ({ id: o.id, name: o.name, type: o.type })),
        scenes: (studio?.state?.obs?.scenes || []).slice(0, 200), sounds: (studio?.state?.sounds || []).slice(0, 300), inputs: (studio?.state?.obs?.inputs || []).slice(0, 200),
        studio: !!studio,
    };
}
const deckView = (d, keys = []) => ({ id: d.id, name: d.name, layout: d.layout, updatedAt: d.updatedAt ? new Date(d.updatedAt).toISOString() : null, keys: keys.map((k) => ({ ...k, createdAt: k.createdAt ? new Date(k.createdAt).toISOString() : null, lastUsedAt: k.lastUsedAt ? new Date(k.lastUsedAt).toISOString() : null })) });

router.get('/stream/bot/decks', decksPage, pageRoute('Decks')(async (req, res) => {
    const { profile, w } = await load(req);
    const ds = w?.decks?.dstore;
    const ready = !!ds && await ds.available();
    const decks = ready ? await ds.list(profile.id) : [];
    const keys = ready ? await Promise.all(decks.map((d) => ds.keys(profile.id, d.id))) : [];
    res.set('Cache-Control', 'no-store').render('stream-bot/decks', { user: req.user, active: 'devices', pageTitle: 'Phone decks', sbPage: 'decks', ready, decks: decks.map((d, i) => deckView(d, keys[i])), limits: DECK_LIMITS, deck: null });
}));
router.get('/stream/bot/decks/:id', decksPage, pageRoute('Deck')(async (req, res) => {
    const { sb, profile, w } = await load(req);
    const ds = w?.decks?.dstore;
    if (!ds || !(await ds.available())) return res.redirect('/stream/bot/decks');
    const d = idOf(req.params.id) ? await ds.get(profile.id, idOf(req.params.id)) : null;
    if (!d) return res.status(404).render('error-tailwind', { user: req.user, error: 'That deck does not exist. It may have been deleted.' });
    const keys = await ds.keys(profile.id, d.id);
    const choices = await deckChoices(sb, profile);
    res.set('Cache-Control', 'no-store').render('stream-bot/decks', {
        user: req.user, active: 'devices', pageTitle: d.name, sbPage: 'deck-edit', ready: true, decks: [], limits: DECK_LIMITS, deck: deckView(d, keys),
        choices, kinds: DECK_KINDS.map((k) => ({ value: k, label: DECK_KIND_LABEL[k] })), colors: DECK_COLORS,
        data: dataJson({ deck: deckView(d, keys), choices, kinds: DECK_KINDS.map((k) => ({ value: k, label: DECK_KIND_LABEL[k] })), colors: DECK_COLORS, limits: DECK_LIMITS }),
    });
}));
async function decksApi(req, res) {
    const { sb, profile, w } = await load(req);
    const decks = w?.decks;
    if (!decks || !(await decks.dstore.available())) { notReady(res, 'Decks'); return null; }
    return { sb, profile, ds: decks.dstore, svc: decks.service };
}
router.post('/stream/bot/api/decks', needApi, json, apiRoute(async (req, res) => {
    const c = await decksApi(req, res); if (!c) return;
    if ((await c.ds.count(c.profile.id)) >= DECK_LIMITS.decks) return res.status(400).json({ ok: false, error: `You have ${DECK_LIMITS.decks} decks, the most a profile can have.` });
    const name = String(req.body?.name || '').trim().slice(0, DECK_LIMITS.name) || 'Deck';
    const id = await c.ds.create(c.profile.id, { name, layout: { cols: 4, rows: 3, buttons: [] } });
    logger.info(`${LOG} deck added`, { profileId: c.profile.id, deckId: id });
    res.json({ ok: true, id });
}));
router.put('/stream/bot/api/decks/:id', needApi, json, apiRoute(async (req, res) => {
    const c = await decksApi(req, res); if (!c) return;
    const d = await c.ds.get(c.profile.id, idOf(req.params.id) || 0);
    if (!d) return res.status(404).json({ ok: false, error: 'That deck does not exist.' });
    let layout;
    if (req.body?.layout !== undefined) {
        const [automations, overlays] = await Promise.all([c.sb.store.listAutomations(c.profile.id), c.sb.overlays ? c.sb.overlays.ostore.list(c.profile.id) : []]);
        const v = validateDeck(req.body.layout, { automationIds: new Set(automations.map((a) => a.id)), overlays: new Map(overlays.map((o) => [o.id, o.type])) });
        if (!v.ok) return res.status(400).json({ ok: false, error: v.errors.join(' ') });
        layout = v.value;
    }
    const name = req.body?.name === undefined ? undefined : String(req.body.name || '').trim().slice(0, DECK_LIMITS.name);
    if (name !== undefined && !name) return res.status(400).json({ ok: false, error: 'Give the deck a name.' });
    await c.ds.update(c.profile.id, d.id, { name, layout });
    res.json({ ok: true, layout: layout || d.layout });
}));
router.delete('/stream/bot/api/decks/:id', needApi, apiRoute(async (req, res) => {
    const c = await decksApi(req, res); if (!c) return;
    const id = idOf(req.params.id) || 0;
    const keys = await c.ds.keys(c.profile.id, id).catch(() => []);
    for (const k of keys) if (!k.revoked) await c.sb.store.revokeDevice(c.profile.id, k.deviceId).catch(() => {});
    const ok = await c.ds.remove(c.profile.id, id);
    res.status(ok ? 200 : 404).json(ok ? { ok: true } : { ok: false, error: 'That deck does not exist.' });
}));
router.post('/stream/bot/api/decks/:id/keys', needApi, json, apiRoute(async (req, res) => {
    const c = await decksApi(req, res); if (!c) return;
    const allowed = Array.isArray(req.body?.allowed) ? req.body.allowed.map(String).slice(0, DECK_LIMITS.buttons) : null;
    const r = await c.svc.issueKey(c.profile.id, idOf(req.params.id) || 0, { label: String(req.body?.label || 'Phone').slice(0, 60), allowed });
    if (!r.ok) return res.status(400).json(r);
    logger.info(`${LOG} deck key made`, { profileId: c.profile.id, deckId: idOf(req.params.id), deviceId: r.deviceId, limited: !!allowed });
    res.json({ ok: true, deviceId: r.deviceId, url: deckUrl(r.key) });
}));
router.put('/stream/bot/api/decks/:id/keys/:deviceId', needApi, json, apiRoute(async (req, res) => {
    const c = await decksApi(req, res); if (!c) return;
    const d = await c.ds.get(c.profile.id, idOf(req.params.id) || 0);
    const k = d ? (await c.ds.keys(c.profile.id, d.id)).find((x) => x.deviceId === idOf(req.params.deviceId)) : null;
    if (!k) return res.status(404).json({ ok: false, error: 'That key does not exist.' });
    const ids = new Set((d.layout.buttons || []).map((b) => b.id));
    const allowed = Array.isArray(req.body?.allowed) ? [...new Set(req.body.allowed.map(String))].filter((x) => ids.has(x)) : null;
    await c.ds.setAllowed(c.profile.id, k.deviceId, allowed);
    res.json({ ok: true, allowed });
}));
router.post('/stream/bot/api/decks/:id/keys/:deviceId/revoke', needApi, apiRoute(async (req, res) => {
    const c = await decksApi(req, res); if (!c) return;
    const k = (await c.ds.keys(c.profile.id, idOf(req.params.id) || 0)).find((x) => x.deviceId === idOf(req.params.deviceId));
    if (!k) return res.status(404).json({ ok: false, error: 'That key does not exist.' });
    await c.sb.store.revokeDevice(c.profile.id, k.deviceId);
    logger.info(`${LOG} deck key revoked`, { profileId: c.profile.id, deviceId: k.deviceId });
    res.json({ ok: true });
}));

// ── the phone ────────────────────────────────────────────────────────────────────────────

const appLimiter = limiter(60);
router.get('/stream/bot/deck/app', appLimiter, (req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' });
    res.render('stream-bot/deck-app', { theme: ['light', 'sand'].includes(String(req.query.theme)) ? String(req.query.theme) : 'dark' });
});
export const DECK_MANIFEST = Object.freeze({
    id: '/stream/bot/deck/app', name: 'CertiFried Deck', short_name: 'Deck', description: 'Your CertiFried stream deck: buttons for automations, scenes, sounds and overlays.',
    start_url: '/stream/bot/deck/app?source=pwa', scope: '/stream/bot/deck/', display: 'standalone', orientation: 'any', background_color: '#0e0f11', theme_color: '#0e0f11',
    icons: [
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
});
router.get('/stream/bot/deck/manifest.webmanifest', appLimiter, (req, res) => {
    res.set({ 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
    res.send(JSON.stringify(DECK_MANIFEST));
});

// ── owner console: custom widgets ───────────────────────────────────────────────────────

const SA_PAGE = '/super-admin/widgets';
const saBack = (res, q) => res.redirect(303, `${SA_PAGE}?${new URLSearchParams(q)}`);
export const WIDGET_MESSAGES = Object.freeze({
    ok: { off: 'That widget is switched off. Open copies went blank.', on: 'That widget is switched back on.', alloff: 'Every custom widget is switched off.', allon: 'Custom widgets are switched back on.' },
    error: { failed: 'That did not save. Try again in a minute.', not_found: 'That widget no longer exists.' },
});
function saNotice(q = {}) {
    const has = (o, k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k);
    if (typeof q.error === 'string') return { tone: 'error', text: has(WIDGET_MESSAGES.error, q.error) ? WIDGET_MESSAGES.error[q.error] : WIDGET_MESSAGES.error.failed };
    if (has(WIDGET_MESSAGES.ok, q.ok)) return { tone: 'ok', text: WIDGET_MESSAGES.ok[q.ok] };
    return null;
}
/** Open widget pages reload at once, so a switched-off widget goes blank on stream. */
async function reloadWidgets(sb, overlayId = null) {
    const svc = sb.overlays?.service;
    if (!svc) return 0;
    const ids = overlayId ? [overlayId] : [...(svc._state?.entries?.values() || [])].filter((e) => e.overlay.type === 'widget' || e.overlay.type === 'alerts').map((e) => e.overlay.id);
    for (const id of ids) await svc.invalidate(id).catch(() => {});
    return ids.length;
}
router.get(SA_PAGE, checkAuth, checkSuperAdmin, pageRoute('Custom widgets')(async (req, res) => {
    const sb = await getStreamBot();
    const moderation = sb.wave4?.wave4b?.moderation || null;
    const [widgets, blocks] = await Promise.all([listWidgets(pool).catch(() => []), moderation ? moderation.list() : []]);
    const byId = new Map(blocks.map((b) => [b.overlayId, b]));
    res.set('Cache-Control', 'no-store').render('super-admin-widgets', {
        user: req.user, notice: saNotice(req.query), ready: !!moderation, allOff: byId.get(0) || null, limits: WIDGET_CODE_LIMITS,
        widgets: widgets.map((x) => ({ ...x, blocked: byId.get(x.id) || null, updatedAt: x.updatedAt ? new Date(x.updatedAt).toISOString() : null, lastSeenAt: x.lastSeenAt ? new Date(x.lastSeenAt).toISOString() : null })),
    });
}));
router.post(`${SA_PAGE}/all`, checkAuth, checkSuperAdmin, async (req, res) => {
    try {
        const sb = await getStreamBot();
        const m = sb.wave4?.wave4b?.moderation;
        if (!m) return saBack(res, { error: 'failed' });
        const off = req.body?.off === 'on' || req.body?.off === '1';
        if (off) await m.block(0, req.user.id, req.body?.reason || 'Switched off by the owner'); else await m.unblock(0);
        await m.refresh();
        const n = await reloadWidgets(sb);
        logger.warn(`${LOG} every custom widget ${off ? 'switched off' : 'switched back on'}`, { by: req.user.id, openPages: n });
        saBack(res, { ok: off ? 'alloff' : 'allon' });
    } catch (err) {
        logger.warn(`${LOG} widget switch failed`, { error: err?.message });
        saBack(res, { error: 'failed' });
    }
});
router.post(`${SA_PAGE}/:id/:act(off|on)`, checkAuth, checkSuperAdmin, async (req, res) => {
    try {
        const id = idOf(req.params.id);
        const sb = await getStreamBot();
        const m = sb.wave4?.wave4b?.moderation;
        if (!m || !id) return saBack(res, { error: 'failed' });
        if (!(await widgetRow(pool, id).catch(() => null)) && req.params.act === 'off') return saBack(res, { error: 'not_found' });
        if (req.params.act === 'off') await m.block(id, req.user.id, req.body?.reason || ''); else await m.unblock(id);
        await m.refresh();
        await reloadWidgets(sb, id);
        logger.warn(`${LOG} custom widget ${req.params.act === 'off' ? 'switched off' : 'switched on'}`, { overlayId: id, by: req.user.id });
        saBack(res, { ok: req.params.act });
    } catch (err) {
        logger.warn(`${LOG} widget switch failed`, { error: err?.message });
        saBack(res, { error: 'failed' });
    }
});

export { isDeckKey };
export default router;
