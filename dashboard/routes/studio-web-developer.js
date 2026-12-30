/*
 * Studio Web Wave H (gap #26): the developer event API and its page. core/stream-bot/devapi holds the keys and the event hub.
 *
 * Signed in (session; 401 JSON without one; CSRF on writes through the site's middleware and /js/csrf.js):
 *   GET  /studio/web/developer                      the page: make a key, the keys, revoke, how to use it
 *   GET  /studio/web/developer/docs                 the API reference (no data on it; open to anyone)
 *   GET  /stream/bot/api/developer                  { keys, scopes, readOnly, tablesReady }
 *   POST /stream/bot/api/developer/keys             { name, scopes[] } → { key } shown once
 *   POST /stream/bot/api/developer/keys/:id/revoke
 *
 * Key API (Authorization: Bearer cfk_…; no cookie, no session, so these paths are CSRF-exempt; CORS is not offered):
 *   GET  /stream/bot/api/dev/v1/me                       the key's name and scopes
 *   GET  /stream/bot/api/dev/v1/events                   events:read   Server-Sent Events, one `data:` JSON line per event
 *   GET  /stream/bot/api/dev/v1/events/recent?limit=     events:read   the latest events this server has seen (memory, at most 50)
 *   GET  /stream/bot/api/dev/v1/commands                 commands:read your Twitch / Kick channel commands
 *   GET  /stream/bot/api/dev/v1/variables                variables:read
 *   GET  /stream/bot/api/dev/v1/variables/:name          variables:read
 *   PUT  /stream/bot/api/dev/v1/variables/:name          variables:write { value }
 *   GET  /stream/bot/api/dev/v1/automations              automations:run { automations: [{ id, name, enabled }] }: the numbers to run
 *   POST /stream/bot/api/dev/v1/automations/:id/run      automations:run { args: { name: value } }
 *   POST /stream/bot/api/dev/v1/chat                     chat:send { platform: 'twitch' | 'kick', text }  (YouTube is refused:
 *                                                        every YouTube chat line costs the streamer's API quota)
 * 401 missing, malformed, unknown or revoked key · 403 { error: 'missing_scope', scope } · 429 over the limit.
 * Limits per key (or per address for a bad key): reads 120 a minute, writes 30, stream connections 2 per key and 6 per channel.
 * A key is never written to a log: errors log the key id only. Each write lands in the activity log as "Developer key <name>".
 * Literal paths before /:param; no router.use. Tested in tests/wave-h-devapi.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../utils/logger.js';
import realPool from '../../utils/db.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { SCOPES, SCOPE_KEYS, READ_ONLY, looksLikeKey, hashKey, createKeyStore, createEventHub, MAX_KEYS } from '../../core/stream-bot/devapi/index.js';
import { recordActivity, actorFromRequest } from '../../core/stream-bot/activity/log.js';

const LOG = '[StudioWebDeveloper]';
const DASHBOARD_URL = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');
const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);
const clientIp = (req) => req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip;
const VAR_NAME = /^[a-z0-9_]{1,40}$/;
const ARG = /^[a-z0-9_]{1,32}$/;
export const DEV_BASE = '/stream/bot/api/dev/v1';

export function bearerOf(req) {
    const h = String(req.headers?.authorization || '');
    const m = h.match(/^Bearer\s+(\S+)$/i);
    return m ? m[1] : '';
}

export function createDeveloperRouter({ getSb = getStreamBot, db = realPool, limits = {}, keepAliveMs = 25_000 } = {}) {
    const router = express.Router();
    const lim = { read: 60, save: 20, apiRead: 120, apiWrite: 30, ...limits };
    const userKey = (req) => `u:${String(req.user?.id || 'anon')}`;
    const apiKeyOf = (req) => { const b = bearerOf(req); return looksLikeKey(b) ? `k:${hashKey(b).slice(0, 16)}` : `ip:${clientIp(req)}`; };
    const limiter = (max, keyGenerator, message) => rateLimit({ windowMs: 60_000, max, standardHeaders: true, legacyHeaders: false, keyGenerator, message: { ok: false, error: 'rate_limited', message } });
    const readLimiter = limiter(lim.read, userKey, 'Too many requests. Wait a minute.');
    const saveLimiter = limiter(lim.save, userKey, 'Too many changes. Wait a minute.');
    const apiRead = limiter(lim.apiRead, apiKeyOf, 'Too many requests for this key. Wait a minute.');
    const apiWrite = limiter(lim.apiWrite, apiKeyOf, 'Too many changes for this key. Wait a minute.');
    const json = express.json({ limit: '8kb' });
    const noStore = (req, res, next) => { res.set('Cache-Control', 'no-store'); res.set('X-Robots-Tag', 'noindex'); next(); };

    async function parts() {
        const sb = await getSb();
        if (!sb.devapi) sb.devapi = { keys: createKeyStore({ db: sb.pool || db, prefix: sb.store?.prefix || 'stream_bot_' }), hub: createEventHub() };
        return { sb, keys: sb.devapi.keys, hub: sb.devapi.hub };
    }

    function needPage(req, res, next) {
        if (signedIn(req)) return next();
        return res.redirect('/auth/discord?returnTo=' + encodeURIComponent('/studio/web/developer'));
    }
    function needApi(req, res, next) {
        if (signedIn(req)) return next();
        return res.status(401).json({ ok: false, error: 'signed_out', message: 'You are signed out. Sign in again and retry.' });
    }
    const route = (fn) => async (req, res) => {
        try {
            const { sb, keys } = await parts();
            const profile = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
            await fn(req, res, { sb, keys, profile });
        } catch (err) {
            logger.error(`${LOG} failed`, { path: req.path, method: req.method, error: err?.message });
            if (!res.headersSent) res.status(500).json({ ok: false, error: 'server_error', message: 'Something went wrong. Try again.' });
        }
    };

    // ── the page and the docs ──
    router.get('/studio/web/developer/docs', (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.render('studio-web-developer-docs', { user: req.user || null, site: DASHBOARD_URL, base: DEV_BASE, scopes: SCOPES });
    });
    router.get('/studio/web/developer', needPage, (req, res) => {
        try {
            res.setHeader('Cache-Control', 'no-store');
            res.render('studio-web-developer', { user: req.user, site: DASHBOARD_URL, base: DEV_BASE, scopes: SCOPES, maxKeys: MAX_KEYS });
        } catch (err) {
            logger.error(`${LOG} page failed`, { error: err?.message });
            if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user, error: 'This Studio Web page could not be loaded. Try again in a minute.' });
        }
    });

    // ── the streamer's keys (session) ──
    router.get('/stream/bot/api/developer', needApi, readLimiter, noStore, route(async (req, res, { keys, profile }) => {
        const ready = await keys.available();
        return res.json({ ok: true, tablesReady: ready, keys: ready ? await keys.list(profile.id) : [], scopes: SCOPE_KEYS.map((k) => ({ key: k, label: SCOPES[k] })),
            readOnly: READ_ONLY, base: `${DASHBOARD_URL}${DEV_BASE}`, maxKeys: MAX_KEYS });
    }));
    router.post('/stream/bot/api/developer/keys', needApi, saveLimiter, noStore, json, route(async (req, res, { keys, profile }) => {
        if (!(await keys.available())) return res.status(409).json({ ok: false, error: 'not_migrated', message: 'Developer keys start after the next CertiFried update.' });
        const actor = actorFromRequest(req);
        const r = await keys.create(profile.id, { name: req.body?.name, scopes: req.body?.scopes, createdBy: actor?.name || null });
        if (!r.ok) return res.status(400).json({ ok: false, error: 'invalid', message: r.error });
        await recordActivity({ profileId: profile.id, actor, area: 'api', action: 'add', target: r.name, after: { scopes: r.scopes, prefix: r.prefix } });
        return res.json({ ok: true, key: r.key, id: r.id, prefix: r.prefix, name: r.name, scopes: r.scopes });
    }));
    router.post('/stream/bot/api/developer/keys/:id/revoke', needApi, saveLimiter, noStore, route(async (req, res, { keys, profile }) => {
        const id = /^\d{1,12}$/.test(String(req.params.id)) ? Number(req.params.id) : null;
        if (!id || !(await keys.revoke(profile.id, id))) return res.status(404).json({ ok: false, error: 'not_found', message: 'That key is not yours or is already revoked.' });
        (await parts()).hub.close(profile.id, id);
        await recordActivity({ profileId: profile.id, actor: actorFromRequest(req), area: 'api', action: 'revoke', target: `key ${id}` });
        return res.json({ ok: true });
    }));

    // ── the key API ──
    const keyApi = (scope, fn) => async (req, res) => {
        res.set('Cache-Control', 'no-store');
        res.set('X-Robots-Tag', 'noindex');
        try {
            const { sb, keys, hub } = await parts();
            const presented = bearerOf(req);
            const k = presented ? await keys.resolve(presented).catch(() => null) : null;
            if (!k) return res.status(401).json({ ok: false, error: 'bad_key', message: 'Send a valid key: Authorization: Bearer cfk_… (made on Studio Web, Developer API).' });
            if (scope && !k.scopes.includes(scope)) return res.status(403).json({ ok: false, error: 'missing_scope', scope, message: `This key may not do that. Make a key with "${scope}".` });
            const profile = await sb.store.getProfile(k.profileId);
            if (!profile?.enabled) return res.status(403).json({ ok: false, error: 'profile_off', message: 'The stream bot is switched off for this channel.' });
            const actor = { kind: 'api', id: `key:${k.id}`, name: `Developer key ${k.name}` };
            return await fn(req, res, { sb, hub, key: k, profile, actor });
        } catch (err) {
            logger.error(`${LOG} key api failed`, { path: req.path, method: req.method, error: err?.message });
            if (!res.headersSent) return res.status(500).json({ ok: false, error: 'server_error' });
            return undefined;
        }
    };

    router.get(`${DEV_BASE}/me`, apiRead, keyApi(null, async (req, res, { key }) => res.json({ ok: true, name: key.name, scopes: key.scopes })));

    router.get(`${DEV_BASE}/events/recent`, apiRead, keyApi('events:read', async (req, res, { hub, profile }) => {
        const n = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
        return res.json({ ok: true, events: hub.recent(profile.id, n) });
    }));

    router.get(`${DEV_BASE}/events`, apiRead, keyApi('events:read', async (req, res, { sb, hub, profile, key }) => {
        let off = null, ka = null;
        const send = (ev) => { try { res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`); } catch { /* closed */ } };
        const end = () => { clearInterval(ka); off?.(); res.end(); };
        off = hub.subscribe(profile.id, key.id, send, end);
        if (!off) return res.status(429).json({ ok: false, error: 'too_many_streams', message: 'This key (or channel) already has the most open event streams. Close one first.' });
        res.status(200);
        res.set({ 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.flushHeaders?.();
        res.write('retry: 5000\n: connected\n\n');
        // The key may be revoked in another process, and the bot switched off for the channel. A database that does not answer ends nothing.
        const stillAllowed = async () => Boolean(await sb.devapi.keys.resolve(bearerOf(req)) && (await sb.store.getProfile(profile.id))?.enabled);
        ka = setInterval(async () => {
            if (!await stillAllowed().catch(() => true)) return end();
            try { res.write(': keep-alive\n\n'); } catch { /* closed */ }
            return undefined;
        }, keepAliveMs);
        ka.unref?.();
        req.on('close', () => { clearInterval(ka); off?.(); });
        return undefined;
    }));

    router.get(`${DEV_BASE}/commands`, apiRead, keyApi('commands:read', async (req, res, { sb, profile }) => {
        const out = [];
        for (const c of (await sb.store.listChannels(profile.id).catch(() => [])).filter((x) => x.platform === 'twitch' || x.platform === 'kick')) {
            const [rows] = await (sb.pool || db).query(`SELECT cc.command_name, cc.response, cc.cooldown, cc.mod_only, cc.broadcaster_only, cc.is_enabled FROM tokes_custom_commands cc
                JOIN tokes_channels ch ON ch.id = cc.channel_id WHERE ch.platform = ? AND ch.channel_id = ? ORDER BY cc.command_name LIMIT 500`, [c.platform, String(c.platform_user_id)]).catch(() => [[]]);
            for (const r of rows) out.push({ platform: c.platform, name: r.command_name, response: r.response, cooldown: Number(r.cooldown) || 0, modOnly: !!r.mod_only, broadcasterOnly: !!r.broadcaster_only, enabled: !!r.is_enabled });
        }
        return res.json({ ok: true, commands: out });
    }));

    router.get(`${DEV_BASE}/variables`, apiRead, keyApi('variables:read', async (req, res, { sb, profile }) => {
        const rows = await sb.store.listVariables(profile.id, { owner: 'server', limit: 500 });
        return res.json({ ok: true, values: rows.map((v) => ({ name: v.key_name ?? v.key ?? v.name, value: v.value_text ?? v.value ?? '' })) });
    }));
    router.get(`${DEV_BASE}/variables/:name`, apiRead, keyApi('variables:read', async (req, res, { sb, profile }) => {
        const name = String(req.params.name || '').toLowerCase();
        if (!VAR_NAME.test(name)) return res.status(400).json({ ok: false, error: 'bad_name', message: 'Names use 1 to 40 letters, numbers or _.' });
        const value = await sb.store.variableStore.get(profile.id, 'server', name);
        return value == null ? res.status(404).json({ ok: false, error: 'not_found' }) : res.json({ ok: true, name, value });
    }));
    router.put(`${DEV_BASE}/variables/:name`, apiWrite, json, keyApi('variables:write', async (req, res, { sb, profile, actor }) => {
        const name = String(req.params.name || '').toLowerCase();
        if (!VAR_NAME.test(name)) return res.status(400).json({ ok: false, error: 'bad_name', message: 'Names use 1 to 40 letters, numbers or _.' });
        const v = req.body?.value;
        if (v == null || typeof v === 'object') return res.status(400).json({ ok: false, error: 'bad_value', message: 'Send { "value": "…" } (text or a number).' });
        const value = String(v).slice(0, 500);
        const before = await sb.store.variableStore.get(profile.id, 'server', name);
        const r = await sb.store.variableStore.set(profile.id, 'server', name, value);
        if (r?.full) return res.status(409).json({ ok: false, error: 'full', message: 'Your channel has the most values it can keep. Remove some first.' });
        await recordActivity({ profileId: profile.id, actor, area: 'counters', action: 'set', target: name, before: { value: before }, after: { value } });
        return res.json({ ok: true, name, value });
    }));

    router.get(`${DEV_BASE}/automations`, apiRead, keyApi('automations:run', async (req, res, { sb, profile }) => res.json({
        ok: true, automations: (await sb.store.listAutomations(profile.id)).map((a) => ({ id: a.id, name: a.name, enabled: !!a.enabled })),
    })));
    router.post(`${DEV_BASE}/automations/:id/run`, apiWrite, json, keyApi('automations:run', async (req, res, { sb, profile, actor }) => {
        const id = /^\d{1,12}$/.test(String(req.params.id)) ? Number(req.params.id) : null;
        const a = id ? await sb.store.getAutomation(profile.id, id) : null;
        if (!a) return res.status(404).json({ ok: false, error: 'not_found' });
        if (!a.enabled) return res.status(409).json({ ok: false, error: 'disabled', message: 'That automation is switched off.' });
        const vars = {};
        const args = req.body?.args && typeof req.body.args === 'object' ? req.body.args : {};
        for (const [k, v] of Object.entries(args).slice(0, 20)) { const n = String(k).toLowerCase(); if (ARG.test(n)) vars[`args.${n}`] = String(v ?? '').slice(0, 500); }
        const ev = { platform: 'studio', type: a.trigger_type, channelId: null, user: null, amount: null, currency: null, message: null,
            metadata: { via: 'developer_api' }, raw: null, occurredAt: new Date(), dedupeKey: null };
        const out = await sb.engine.runAutomation(profile, a, ev, { source: 'api', manual: true, vars });
        await recordActivity({ profileId: profile.id, actor, area: 'automations', action: 'run', target: a.name });
        return res.json({ ok: true, runId: out?.runId ?? null, status: out?.status || 'running' });
    }));

    router.post(`${DEV_BASE}/chat`, apiWrite, json, keyApi('chat:send', async (req, res, { sb, profile, actor }) => {
        const platform = String(req.body?.platform || '').toLowerCase();
        if (platform === 'youtube') return res.status(400).json({ ok: false, error: 'youtube_refused', message: 'The API does not send to YouTube chat: every line there costs your YouTube API quota.' });
        if (!['twitch', 'kick'].includes(platform)) return res.status(400).json({ ok: false, error: 'bad_platform', message: 'platform is twitch or kick.' });
        const text = String(req.body?.text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 450);
        if (!text) return res.status(400).json({ ok: false, error: 'bad_text', message: 'Send { "text": "…" } (1 to 450 characters).' });
        const ch = (await sb.store.listChannels(profile.id).catch(() => [])).find((c) => c.platform === platform);
        if (!ch) return res.status(404).json({ ok: false, error: 'no_channel', message: `No ${platform} channel is linked to the stream bot.` });
        const r = await sb.io.sendChat({ profileId: profile.id, platform, channelId: ch.platform_user_id, login: ch.login, text });
        if (!r?.ok) return res.status(502).json({ ok: false, error: 'not_sent', message: String(r?.error || 'The chat did not accept the message.').slice(0, 200) });
        await recordActivity({ profileId: profile.id, actor, area: 'api', action: 'send', target: `${platform} chat`, after: { text: text.slice(0, 120) } });
        return res.json({ ok: true });
    }));

    return router;
}

export default createDeveloperRouter();
