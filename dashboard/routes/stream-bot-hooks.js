/*
 * Stream bot inbound webhooks and the token API (wave 3, W3.4 and W3.7; core/stream-bot/extras). Mounted in server.js
 * BEFORE the global body parsers, because signatures are checked over the raw body. No session: the key in the path, or the
 * dock key header, is the credential, so nothing here needs CSRF (the paths are also on the CSRF ignore list).
 *
 *   POST /stream/bot/hook/:key                 "Webhook received" trigger of the automation with that address. JSON, form or
 *                                              text body (16 kB). With a signing secret: X-CertiFried-Signature: sha256=<hex>.
 *                                              202 { ok, ran } · 401 bad signature · 404 unknown or turned-off address
 *   POST /stream/bot/tips/patreon/:key         Patreon webhooks (members:pledge:create); X-Patreon-Signature = HMAC-MD5 hex
 *   POST /stream/bot/tips/shopify/:key         Shopify webhooks (orders/create); X-Shopify-Hmac-Sha256 = HMAC-SHA256 base64
 *   POST /stream/bot/tips/throne/:key          Throne gifts (core/throne-signature.js), only those for the Throne name the address is for
 *   POST /stream/bot/hook/api/run              { automationId, args: { name: value } } run an automation by id, with its
 *                                              {args.*} set (X-Dock-Key: a CertiFried Studio dock key, as for the OBS docks)
 *   GET  /stream/bot/hook/api/values           the channel's stored values ({sdb:…}) (X-Dock-Key)
 *   GET  /stream/bot/hook/api/deck/state       wave 4b phone decks, with a deck key in X-Dock-Key (dashboard/routes/stream-bot-deck-api.js)
 *   POST /stream/bot/hook/api/deck/press
 *
 * The API is what CertiFried Studio's local bridge (desktop/studio, the Studio side) forwards for local tools such as a
 * Stream Deck plugin; the dock key never leaves the streamer's PC that way. Rate limits per IP and key: hooks 60 a minute,
 * tips 120, API 60. Responses carry no-store. The edge keeps these addresses in the bot process, where the overlays and Studio are
 * connected (services/edge/edge.js BOT_ONLY). Tested in tests/stream-bot-wave3.test.js and tests/throne-own-address.test.js.
 */
import express from 'express';
import crypto from 'node:crypto';
import rateLimit from 'express-rate-limit';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { parseBody, hookEvent, verifySignature, HOOK_KEY } from '../../core/stream-bot/extras/hooks.js';
import { createDockKeys, isDockKey } from '../../core/stream-bot/dock.js';
import { hashSecret } from '../../core/stream-bot/pairing.js';
import { throneProblem } from '../../core/throne-signature.js';
import { createDeckApiRouter } from './stream-bot-deck-api.js';

const LOG = '[StreamBotHooks]';
const TIP_KEY = /^[a-f0-9]{32}$/;
const ARG = /^[a-z0-9_]{1,32}$/;
const clientIp = (req) => req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip;

/** Patreon: HMAC-MD5 of the raw body with the webhook secret, hex. Shopify: HMAC-SHA256, base64. Constant-time. */
export function patreonSignatureOk(secret, raw, header) {
    const given = String(header || '').trim().toLowerCase();
    if (!secret || !/^[0-9a-f]{32}$/.test(given)) return false;
    const want = crypto.createHmac('md5', String(secret)).update(raw).digest('hex');
    return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(given));
}
export function shopifySignatureOk(secret, raw, header) {
    const given = Buffer.from(String(header || '').trim(), 'base64');
    if (!secret || given.length !== 32) return false;
    const want = crypto.createHmac('sha256', String(secret)).update(raw).digest();
    return crypto.timingSafeEqual(want, given);
}

export function createHooksRouter({ getSb = getStreamBot, limits = {} } = {}) {
    const router = express.Router();
    const L = { hook: 60, tips: 120, api: 60, ...limits };
    const raw = express.raw({ type: () => true, limit: '16kb' });
    const tipRaw = express.raw({ type: () => true, limit: '256kb' });
    const json = express.json({ limit: '8kb' });
    const limiter = (max, keyOf) => rateLimit({ windowMs: 60_000, max, standardHeaders: true, legacyHeaders: false,
        keyGenerator: (req) => `${clientIp(req)}|${keyOf(req)}`, message: { ok: false, error: 'rate_limited' } });
    const noStore = (req, res, next) => { res.set('Cache-Control', 'no-store'); res.set('X-Robots-Tag', 'noindex'); next(); };
    const dockKey = (req) => String(req.get('x-dock-key') || '');
    let keys = null;
    async function resolveDock(req) {
        const sb = await getSb();
        keys ||= createDockKeys({ store: sb.store });
        const key = dockKey(req);
        return isDockKey(key) ? { sb, r: await keys.resolve(key) } : { sb, r: null };
    }

    // ── the token API (before /hook/:key so "api" is never read as a key) ──
    const apiLimiter = limiter(L.api, (req) => (isDockKey(dockKey(req)) ? hashSecret(dockKey(req)).slice(0, 16) : '-'));
    router.post('/stream/bot/hook/api/run', apiLimiter, noStore, json, async (req, res) => {
        try {
            const { sb, r } = await resolveDock(req);
            if (!r) return res.status(401).json({ ok: false, error: 'bad_key', message: 'That key is not valid. Ask CertiFried Studio for a new one.' });
            const id = Number(req.body?.automationId);
            if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ ok: false, error: 'bad_params', message: 'Give automationId.' });
            const a = await sb.store.getAutomation(r.profile.id, id);
            if (!a) return res.status(404).json({ ok: false, error: 'not_found' });
            if (!a.enabled) return res.status(409).json({ ok: false, error: 'disabled' });
            const vars = {};
            const args = req.body?.args && typeof req.body.args === 'object' ? req.body.args : {};
            for (const [k, v] of Object.entries(args).slice(0, 20)) {
                const n = String(k).toLowerCase();
                if (ARG.test(n)) vars[`args.${n}`] = String(v ?? '').slice(0, 500);
            }
            const ev = { platform: 'studio', type: a.trigger_type, channelId: null, user: null, amount: null, currency: null, message: null,
                metadata: { via: 'api' }, raw: null, occurredAt: new Date(), dedupeKey: null };
            const out = await sb.engine.runAutomation(r.profile, a, ev, { source: 'api', manual: true, vars });
            return res.json({ ok: true, runId: out?.runId ?? null, status: out?.status || 'running' });
        } catch (err) {
            logger.error(`${LOG} api run failed`, { error: err?.message });
            return res.status(500).json({ ok: false, error: 'server_error' });
        }
    });
    router.get('/stream/bot/hook/api/values', apiLimiter, noStore, async (req, res) => {
        try {
            const { sb, r } = await resolveDock(req);
            if (!r) return res.status(401).json({ ok: false, error: 'bad_key' });
            const rows = await sb.store.listVariables(r.profile.id, { owner: 'server', limit: 500 });
            return res.json({ ok: true, values: rows.map((v) => ({ name: v.key_name ?? v.key ?? v.name, value: v.value_text ?? v.value ?? '' })) });
        } catch (err) {
            logger.error(`${LOG} api values failed`, { error: err?.message });
            return res.status(500).json({ ok: false, error: 'server_error' });
        }
    });

    // ── phone decks (wave 4b; a deck key, never a dock key) ──
    router.use(createDeckApiRouter({ getSb }));

    // ── Webhook received ──
    router.post('/stream/bot/hook/:key', limiter(L.hook, (req) => String(req.params.key).slice(0, 16)), noStore, raw, async (req, res) => {
        const key = String(req.params.key || '');
        if (!HOOK_KEY.test(key)) return res.status(404).json({ ok: false, error: 'not_found' });
        try {
            const sb = await getSb();
            const found = await sb.extras?.hooks?.find(key);
            if (!found?.length) return res.status(404).json({ ok: false, error: 'not_found' });
            const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : '');
            const sig = req.get('x-certifried-signature') || req.get('x-hub-signature-256') || '';
            const parsed = parseBody(body, req.get('content-type') || '');
            let ran = 0;
            const profiles = new Set();
            for (const f of found) {
                if (f.secret && !verifySignature(f.secret, body, sig)) continue;
                if (profiles.has(f.profileId)) continue;   // one event per profile; the trigger's own match picks the automation
                profiles.add(f.profileId);
                ran += await sb.ingest.internal(f.profileId, hookEvent(key, parsed));
            }
            if (!profiles.size) return res.status(401).json({ ok: false, error: 'bad_signature' });
            return res.status(202).json({ ok: true, ran });
        } catch (err) {
            logger.error(`${LOG} hook failed`, { error: err?.message });
            return res.status(500).json({ ok: false, error: 'server_error' });
        }
    });

    // ── tip service webhooks ──
    /** forWhom(parsed, row): a reason why an event with a good signature is not for this address, or null. It is shown on Connections. */
    async function tipHook(req, res, source, check, payloadOf, forWhom = () => null) {
        const key = String(req.params.key || '');
        if (!TIP_KEY.test(key)) return res.status(404).end();
        try {
            const sb = await getSb();
            const row = await sb.store.tipSourceByHook(source, key);
            if (!row) return res.status(404).end();
            const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
            if (!check(row.secret, body, req)) { logger.warn(`${LOG} ${source} signature mismatch`, { sourceId: row.id }); return res.status(401).end(); }
            let parsed;
            try { parsed = JSON.parse(body.toString('utf8')); } catch { return res.status(400).end(); }
            res.status(200).json({ ok: true });
            const other = forWhom(parsed, row);
            if (other) { await sb.store.setTipSourceStatus(row.id, 'setup', other); return; }
            await sb.ingest.tipForSource({ id: row.id, profileId: row.profileId, source }, payloadOf(parsed, req));
        } catch (err) {
            logger.error(`${LOG} ${source} hook failed`, { error: err?.message });
            if (!res.headersSent) res.status(500).end();
        }
    }
    const tipLimiter = limiter(L.tips, (req) => String(req.params.key).slice(0, 12));
    router.post('/stream/bot/tips/patreon/:key', tipLimiter, noStore, tipRaw, (req, res) => tipHook(req, res, 'patreon',
        (secret, body, r) => patreonSignatureOk(secret, body, r.get('x-patreon-signature')),
        (parsed, r) => ({ trigger: String(r.get('x-patreon-event') || ''), body: parsed })));
    router.post('/stream/bot/tips/shopify/:key', tipLimiter, noStore, tipRaw, (req, res) => tipHook(req, res, 'shopify',
        (secret, body, r) => shopifySignatureOk(secret, body, r.get('x-shopify-hmac-sha256')),
        (parsed, r) => ({ topic: String(r.get('x-shopify-topic') || ''), order: parsed })));
    router.post('/stream/bot/tips/throne/:key', tipLimiter, noStore, tipRaw, (req, res) => tipHook(req, res, 'throne',
        (secret, body, r) => !throneProblem(body, r.headers), (parsed) => parsed,
        // Throne's signature is the same for every account. Without this, whoever once saw the address (on stream, for example) could send
        // their own gifts and messages to it.
        (parsed, row) => {
            const mine = row.ref.split('/')[1] || '';
            const theirs = String(parsed?.data?.creator_username || '').toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 60);
            return theirs === mine ? null : `A gift for throne.com/${theirs || '?'} arrived here and was left out: this address is for throne.com/${mine}. Is that name wrong? Then remove Throne and add it again.`;
        }));

    return router;
}

export default createHooksRouter();
