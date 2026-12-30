/*
 * Studio Web Wave H (gap #23): automation packs. Export a set of automations, overlays, timers, chat commands and channel point
 * reward definitions as one signed file; import one with a preview first. The page (signed in; its script reads the API below)
 * and the API (runs in the bot process: cf-edge sends /stream/bot/api there).
 *
 *   GET    /studio/web/packs                    the page
 *   GET    /stream/bot/api/packs                what can be exported (ids and names) and the import preview waiting, if any
 *   POST   /stream/bot/api/packs/export         { name, description, automations[], overlays[], timers[], commands[], rewards[], password?,
 *                                               channelLock? } → the pack file (JSON download)
 *   POST   /stream/bot/api/packs/preview        the pack file as the raw body (application/octet-stream, 4 MB at most); a password in
 *                                               the X-Pack-Password header → the preview (conflicts, problems, signature check)
 *   DELETE /stream/bot/api/packs/preview        start over
 *   POST   /stream/bot/api/packs/apply          { choices: { '<kind>:<ref>': 'skip' | 'rename' | 'replace' }, discord? } → what was added
 *   GET    /stream/bot/api/packs/ready          our own ready-made sets with what is inside (views/partials/stream-ready-sets.ejs)
 *   POST   /stream/bot/api/packs/ready          { key, discord? } → adds one: what was added
 *   discord: { guildId, channelId } for steps that post in Discord; only a server the streamer manages and a channel CertiFried can post in
 *
 * Session on every API route (401 JSON without one); CSRF on writes through the site's middleware and /js/csrf.js. The profile is
 * always the signed-in user's own (never read from a request). Rate limits per user: reads 60 a minute, exports 10, previews 20,
 * imports 10. Literal paths only; no router.use. Everything a pack adds is switched off; rewards are only saved, never created on
 * Twitch or Kick from here. Tested in tests/wave-h-packs.test.js and tests/stream-bot-ready-sets.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { createPackService, CHOICES } from '../../core/stream-bot/packs/service.js';
import { createPackSources } from '../../core/stream-bot/packs/sources.js';
import { PACK_MAX_BYTES } from '../../core/stream-bot/packs/format.js';
import { postableGuilds, postableChannels } from '../services/stream-bot-view.js';

const LOG = '[StudioWebPacks]';
const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);

function needPage(req, res, next) {
    if (signedIn(req)) return next();
    return res.redirect('/auth/discord?returnTo=' + encodeURIComponent('/studio/web/packs'));
}
function needApi(req, res, next) {
    if (signedIn(req)) return next();
    return res.status(401).json({ ok: false, error: 'signed_out', message: 'You are signed out. Sign in again and retry.' });
}

/** A file name from the pack name: letters, numbers and dashes. */
export const packFileName = (name) => `${String(name || 'pack').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'pack'}.certifried-pack.json`;
const ids = (v) => (Array.isArray(v) ? v : []).map(String).filter((x) => /^[a-z0-9:_-]{1,80}$/i.test(x)).slice(0, 200);

/** The Discord channel in a request: null when none was sent, false when the streamer may not post there. */
const discordOf = (req) => {
    const guildId = String(req.body?.discord?.guildId || '');
    const channelId = String(req.body?.discord?.channelId || '');
    if (!guildId && !channelId) return null;
    return postableGuilds(req.user).some((g) => g.id === guildId) && postableChannels(guildId).some((c) => c.id === channelId) && { guildId, channelId };
};
const NOT_THERE = Object.freeze({ ok: false, error: 'discord', message: 'You do not manage that server, or CertiFried cannot post in that channel. Choose another one.' });

export function createPacksRouter({ getSb = getStreamBot, makeService = null, limits = {}, discordTarget = discordOf } = {}) {
    const router = express.Router();
    const lim = { read: 60, export: 10, preview: 20, apply: 10, ...limits };
    const userKey = (req) => `u:${String(req.user?.id || 'anon')}`;
    const limiter = (max, message) => rateLimit({ windowMs: 60_000, max, standardHeaders: true, legacyHeaders: false, keyGenerator: userKey, message: { ok: false, error: 'rate_limited', message } });
    const readLimiter = limiter(lim.read, 'Too many requests. Wait a minute.');
    const exportLimiter = limiter(lim.export, 'Too many exports. Wait a minute.');
    const previewLimiter = limiter(lim.preview, 'Too many uploads. Wait a minute.');
    const applyLimiter = limiter(lim.apply, 'Too many imports. Wait a minute.');
    const raw = express.raw({ type: () => true, limit: PACK_MAX_BYTES + 1024 });
    let svc = null;

    const route = (fn) => async (req, res) => {
        try {
            const sb = await getSb();
            if (!svc) {
                const { default: pool } = makeService ? { default: null } : await import('../../utils/db.js');
                svc = makeService ? makeService(sb) : createPackService({ sources: createPackSources({ sb, db: pool, prefix: sb.store.prefix || 'stream_bot_' }), render: sb.render });
            }
            const profile = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
            await fn(req, res, { sb, svc, profile });
        } catch (err) {
            logger.error(`${LOG} failed`, { path: req.path, method: req.method, error: err?.message });
            if (!res.headersSent) res.status(500).json({ ok: false, error: 'server_error', message: 'Something went wrong. Try again.' });
        }
        return undefined;
    };

    router.get('/studio/web/packs', needPage, (req, res) => {
        try {
            res.setHeader('Cache-Control', 'no-store');
            res.render('studio-web-packs', { user: req.user });
        } catch (err) {
            logger.error(`${LOG} page failed`, { error: err?.message });
            if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user, error: 'This Studio Web page could not be loaded. Try again in a minute.' });
        }
    });

    router.get('/stream/bot/api/packs', needApi, readLimiter, route(async (req, res, { svc: s, profile }) => {
        res.json({ ok: true, catalog: await s.catalog(profile), preview: s.getPreview(profile) });
    }));

    router.post('/stream/bot/api/packs/export', needApi, exportLimiter, express.json({ limit: '64kb' }), route(async (req, res, { svc: s, profile }) => {
        const b = req.body || {};
        const r = await s.exportPack(profile, { automations: ids(b.automations), overlays: ids(b.overlays), timers: ids(b.timers), commands: ids(b.commands), rewards: ids(b.rewards) },
            { name: b.name, description: b.description, password: typeof b.password === 'string' ? b.password.slice(0, 200) : null, channelLock: b.channelLock === true });
        if (!r.ok) return res.status(400).json(r);
        logger.info(`${LOG} exported`, { profileId: profile.id, counts: r.pack.counts, locks: r.pack.locks });
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${packFileName(r.pack.name)}"`);
        return res.send(JSON.stringify(r.pack, null, 1));
    }));

    router.post('/stream/bot/api/packs/preview', needApi, previewLimiter, (req, res, next) => raw(req, res, (err) => {
        if (err?.type === 'entity.too.large' || err?.status === 413) return res.status(413).json({ ok: false, error: 'too_big', message: 'That pack is larger than 4 MB.' });
        if (err) return res.status(400).json({ ok: false, error: 'bad_upload', message: 'The upload could not be read. Try again.' });
        return next();
    }), route(async (req, res, { svc: s, profile }) => {
        const buf = Buffer.isBuffer(req.body) ? req.body : null;
        if (!buf?.length) return res.status(400).json({ ok: false, error: 'empty', message: 'Choose a pack file.' });
        const pw = req.get('x-pack-password');
        const r = await s.preview(profile, buf, { password: pw ? String(pw).slice(0, 200) : null });
        if (!r.ok) return res.status(400).json({ ok: false, error: r.code, message: r.message });
        logger.info(`${LOG} preview`, { profileId: profile.id, items: r.counts.total, conflicts: r.counts.conflicts, signature: r.signature });
        return res.json(r);
    }));

    router.delete('/stream/bot/api/packs/preview', needApi, readLimiter, route(async (req, res, { svc: s, profile }) => {
        s.clear(profile);
        res.json({ ok: true });
    }));

    router.post('/stream/bot/api/packs/apply', needApi, applyLimiter, express.json({ limit: '64kb' }), route(async (req, res, { sb, svc: s, profile }) => {
        const choices = {};
        for (const [k, v] of Object.entries(req.body?.choices || {}).slice(0, 500)) if (/^[a-z]+:[A-Za-z0-9_-]{1,40}$/.test(k) && CHOICES.includes(v)) choices[k] = v;
        const discord = discordTarget(req);
        if (discord === false) return res.status(403).json(NOT_THERE);
        const r = await s.apply(profile, choices, { discord });
        if (!r.ok) return res.status(409).json({ ok: false, error: r.code, message: r.message });
        sb.ingest?.invalidate?.(profile.id);
        logger.info(`${LOG} imported`, { profileId: profile.id, counts: r.counts });
        return res.json(r);
    }));

    router.get('/stream/bot/api/packs/ready', needApi, readLimiter, route(async (req, res, { svc: s }) => {
        res.json({ ok: true, sets: await s.readySets() });
    }));

    router.post('/stream/bot/api/packs/ready', needApi, applyLimiter, express.json({ limit: '8kb' }), route(async (req, res, { sb, svc: s, profile }) => {
        const discord = discordTarget(req);
        if (discord === false) return res.status(403).json(NOT_THERE);
        const r = await s.addReady(profile, String(req.body?.key || ''), { discord });
        if (!r.ok) return res.status(400).json({ ok: false, error: r.code, message: r.message });
        sb.ingest?.invalidate?.(profile.id);
        logger.info(`${LOG} ready-made set added`, { profileId: profile.id, set: req.body.key, counts: r.counts });
        return res.json(r);
    }));

    return router;
}

export default createPacksRouter();
