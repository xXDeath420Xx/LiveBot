/*
 * Phone deck API (stream bot wave 4b; core/stream-bot/wave4b/decks.js), part of the wave 3 token API (W3.4,
 * dashboard/routes/stream-bot-hooks.js mounts it before /stream/bot/hook/:key). No session and no cookie: the deck key in the
 * X-Dock-Key header is the credential (the path is on server.js's CSRF ignore list as /stream/bot/hook/).
 *
 *   GET  /stream/bot/hook/api/deck/state   the deck as this key may see it: grid, its buttons, whether Studio is connected
 *   POST /stream/bot/hook/api/deck/press   { button } press one of this key's buttons (the server looks up what it does)
 *
 * A deck key ('sbp_…') opens one deck only, and a limited key only its own buttons; the OBS dock routes and the realtime channel
 * refuse it. Rate limits per key and IP: state 120 a minute, press 60 a minute. Responses carry no-store and noindex.
 * Tested in tests/stream-bot-wave4b.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { isDeckKey } from '../../core/stream-bot/wave4b/decks.js';
import { hashSecret } from '../../core/stream-bot/pairing.js';

const LOG = '[StreamBotDeck]';
const clientIp = (req) => req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip;
const keyOf = (req) => String(req.get('x-dock-key') || '');

export function createDeckApiRouter({ getSb = getStreamBot, limits = {} } = {}) {
    const router = express.Router();
    const L = { state: 120, press: 60, ...limits };
    const json = express.json({ limit: '1kb' });
    const limiter = (max) => rateLimit({
        windowMs: 60_000, max, standardHeaders: true, legacyHeaders: false,
        keyGenerator: (req) => `${clientIp(req)}|${isDeckKey(keyOf(req)) ? hashSecret(keyOf(req)).slice(0, 16) : '-'}`,
        message: { ok: false, error: 'rate_limited', message: 'Too many presses. Wait a minute.' },
    });
    const headers = (req, res, next) => { res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' }); next(); };
    async function resolve(req) {
        const sb = await getSb();
        const decks = sb.wave4?.wave4b?.decks;
        if (!decks || !isDeckKey(keyOf(req)) || !(await decks.dstore.available())) return null;
        const r = await decks.service.resolve(keyOf(req));
        if (r) sb.store.touchDevice(r.device.id, {}).catch(() => {});
        return r ? { ...r, svc: decks.service } : null;
    }
    const denied = (res) => res.status(401).json({ ok: false, error: 'deck_key', message: 'This deck key was revoked or replaced. Ask the streamer for a new link.' });

    router.get('/stream/bot/hook/api/deck/state', limiter(L.state), headers, async (req, res) => {
        try {
            const r = await resolve(req);
            if (!r) return denied(res);
            return res.json({ ok: true, ...r.svc.view(r) });
        } catch (err) {
            logger.error(`${LOG} state failed`, { error: err?.message });
            return res.status(500).json({ ok: false, error: 'server_error', message: 'Something went wrong. Try again.' });
        }
    });
    router.post('/stream/bot/hook/api/deck/press', limiter(L.press), headers, json, async (req, res) => {
        try {
            const r = await resolve(req);
            if (!r) return denied(res);
            const out = await r.svc.press(r, String(req.body?.button || '').slice(0, 20));
            return res.status(out.status || (out.ok ? 200 : 400)).json({ ok: !!out.ok, result: out.result || null, error: out.error || null, message: out.message || '' });
        } catch (err) {
            logger.error(`${LOG} press failed`, { error: err?.message });
            return res.status(500).json({ ok: false, error: 'server_error', message: 'Something went wrong. Try again.' });
        }
    });
    return router;
}

export default createDeckApiRouter();
