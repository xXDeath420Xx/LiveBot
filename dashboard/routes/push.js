/*
 * Installable app and Web Push (core/web-push, migration 485).
 *
 *   GET    /settings/notifications          per-user notification settings, this device's switch, the device list, install
 *   GET    /api/push/config                 { enabled, publicKey }
 *   POST   /api/push/subscribe              { subscription: { endpoint, keys: { p256dh, auth } }, label?, renew? }
 *   POST   /api/push/unsubscribe            { endpoint }
 *   GET    /api/push/devices                [{ id, label, kind, createdAt, lastSuccessAt }]   (no endpoints, no keys)
 *   DELETE /api/push/devices/:id
 *   GET    /api/push/prefs · POST /api/push/prefs { categories: { key: bool }, guilds: { id: { mod_alerts, go_live } } }
 *   POST   /api/push/test                   a test notification to this person's devices
 *
 * Signed in only. Writes need the CSRF token (global middleware). Server switches can only be turned on for servers the
 * person manages on the dashboard (Manage Server in their Discord login); each push re-checks with Discord when sent.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import { PermissionsBitField } from 'discord.js';
import logger from '../../utils/logger.js';
import { getPush } from '../../core/web-push/index.js';
import { CATEGORIES } from '../../core/web-push/service.js';

const router = express.Router();
const LOG = '[PushRoutes]';
const json = express.json({ limit: '8kb' });
const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);
const testLimit = rateLimit({ windowMs: 10 * 60_000, limit: 5, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => `pushtest:${req.user?.id || 'anon'}` });
const writeLimit = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => `push:${req.user?.id || 'anon'}` });
const isOwner = (id) => !!(process.env.BOT_OWNER_ID && String(id) === String(process.env.BOT_OWNER_ID));

function needPage(req, res, next) {
    if (signedIn(req)) return next();
    return res.redirect('/auth/discord?returnTo=' + encodeURIComponent('/settings/notifications'));
}
function needApi(req, res, next) {
    if (signedIn(req)) return next();
    return res.status(401).json({ ok: false, error: 'You are signed out. Sign in again and retry.' });
}

/** Servers this person manages (Manage Server in the login's guild list) that a CertiFried bot is in. */
export function manageableGuilds(user, hasBot = (id) => !!globalThis.botManager?.getClientForGuild?.(id)?.guilds?.cache?.get(id)) {
    const out = [];
    for (const g of user?.guilds || []) {
        let ok = false;
        try { ok = g.owner === true || new PermissionsBitField(BigInt(g.permissions || 0)).has(PermissionsBitField.Flags.ManageGuild); } catch { ok = false; }
        if (ok && hasBot(g.id)) out.push({ id: String(g.id), name: String(g.name || g.id).slice(0, 100) });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
}

const api = (fn) => async (req, res) => {
    try {
        const push = getPush();
        if (!(await push.available())) return res.status(503).json({ ok: false, error: 'Notifications start after the next CertiFried update.' });
        const out = await fn(push, req, res);
        if (!res.headersSent) res.set('Cache-Control', 'no-store').json({ ok: true, ...(out || {}) });
    } catch (err) {
        if (err?.status && err.status < 500) return res.status(err.status).json({ ok: false, error: err.message });
        logger.error(`${LOG} api failed`, { path: req.path, error: err?.message });
        if (!res.headersSent) res.status(500).json({ ok: false, error: 'Something went wrong. Try again.' });
    }
};

router.get('/settings/notifications', needPage, async (req, res) => {
    try {
        const push = getPush();
        const ready = await push.available();
        const prefs = ready ? await push.prefs(req.user.id) : null;
        res.set('Cache-Control', 'no-store').render('settings-notifications', {
            user: req.user, ready, enabled: push.enabled, publicKey: push.publicKey, prefs,
            categories: CATEGORIES.filter((c) => !c.ownerOnly || isOwner(req.user.id)), guilds: manageableGuilds(req.user),
            devices: ready ? await push.devices(req.user.id) : [],
        });
    } catch (err) {
        logger.error(`${LOG} page failed`, { error: err?.message });
        res.status(500).render('error-tailwind', { user: req.user, error: 'The Notifications page could not be loaded. Try again in a minute.' });
    }
});

router.get('/api/push/config', needApi, (req, res) => {
    const push = getPush();
    res.set('Cache-Control', 'no-store').json({ ok: true, enabled: push.enabled, publicKey: push.publicKey });
});
router.post('/api/push/subscribe', needApi, writeLimit, json, api(async (push, req) => {
    if (!push.enabled) throw Object.assign(new Error('Notifications are not set up on this server yet.'), { status: 503 });
    return push.subscribe(req.user.id, req.body?.subscription, { label: req.body?.label || null, userAgent: req.get('user-agent') || '' });
}));
router.post('/api/push/unsubscribe', needApi, writeLimit, json, api(async (push, req) => push.unsubscribe(req.user.id, req.body?.endpoint)));
router.get('/api/push/devices', needApi, api(async (push, req) => ({ devices: await push.devices(req.user.id) })));
router.delete('/api/push/devices/:id', needApi, writeLimit, api(async (push, req) => {
    if (!/^\d{1,15}$/.test(req.params.id)) throw Object.assign(new Error('Unknown device.'), { status: 404 });
    return push.removeDevice(req.user.id, Number(req.params.id));
}));
router.get('/api/push/prefs', needApi, api(async (push, req) => ({ prefs: await push.prefs(req.user.id) })));
router.post('/api/push/prefs', needApi, writeLimit, json, api(async (push, req) => ({
    prefs: await push.savePrefs(req.user.id, req.body || {}, { manageableGuildIds: manageableGuilds(req.user).map((g) => g.id) }),
})));
router.post('/api/push/test', needApi, testLimit, api(async (push, req) => {
    const r = await push.notifyUser(req.user.id, 'test', { title: 'CertiFried', body: 'Test notification: this device is set up.', url: '/settings/notifications', tag: `test-${Date.now()}` });
    if (!r.sent) throw Object.assign(new Error(r.skipped === 'rate' ? 'Too many notifications this hour.' : 'No device took the test. Turn notifications on for this device first.'), { status: 400 });
    return { sent: r.sent };
}));

export default router;
