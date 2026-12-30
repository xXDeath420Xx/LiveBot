/*
 * Game watcher: the pictures it learned each moment from, for the overlay's page (views/stream-bot/overlay-edit.ejs, type watch).
 *
 *   GET    /stream/bot/api/watch/examples                 { moments: [{ label, name, count }], needs }
 *   GET    /stream/bot/api/watch/examples/:label          { files }   newest first
 *   GET    /stream/bot/api/watch/examples/:label/:file    one picture (JPEG)
 *   DELETE /stream/bot/api/watch/examples/:label/:file    take one out: the detector drops it within seconds (watch/detector.js)
 *   DELETE /stream/bot/api/watch/examples/:label          start this moment again
 *
 * The signed-in user's own pictures only; core/stream-bot/watch/frames.js checks every name. There is no router.use.
 * Tested in tests/stream-bot-watch-examples.test.js.
 */
import express from 'express';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { createWatchStore, momentName } from '../../core/stream-bot/watch/frames.js';
import { DETECT } from '../../core/stream-bot/watch/detector.js';

const API = '/stream/bot/api/watch/examples';
const GONE = { ok: false, error: 'That picture is not there any more.' };

export function createWatchExamplesRouter({ getSb = getStreamBot, store = createWatchStore() } = {}) {
    const router = express.Router();
    const route = (fn) => async (req, res) => {
        if (!(req.isAuthenticated?.() && req.user?.id)) return res.status(401).json({ ok: false, error: 'You are signed out. Sign in again and retry.' });
        try {
            const profile = await (await getSb()).store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
            return await fn(req, res, profile.id);
        } catch (err) {
            logger.error('[StreamBotWatch] api failed', { method: req.method, error: err?.message });
            return res.headersSent ? undefined : res.status(500).json({ ok: false, error: 'Something went wrong. Try again.' });
        }
    };
    router.get(API, route(async (req, res, pid) => {
        const { labels } = await store.summary(pid);
        const moments = Object.entries(labels).filter(([, count]) => count).map(([label, count]) => ({ label, name: momentName(label), count })).sort((a, b) => a.name.localeCompare(b.name));
        res.json({ ok: true, moments, needs: { moment: DETECT.minPositives, normal: DETECT.minNormals } });
    }));
    router.get(`${API}/:label`, route(async (req, res, pid) => { res.json({ ok: true, files: await store.examples(pid, req.params.label) }); }));
    router.get(`${API}/:label/:file`, route(async (req, res, pid) => {
        const file = store.exampleFile(pid, req.params.label, req.params.file);
        if (!file) return res.status(404).json(GONE);
        res.setHeader('Cache-Control', 'private, max-age=86400');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.type('image/jpeg').sendFile(file, (err) => { if (err && !res.headersSent) res.status(404).json(GONE); });
    }));
    router.delete(`${API}/:label/:file`, route(async (req, res, pid) => (await store.removeExample(pid, req.params.label, req.params.file) ? res.json({ ok: true }) : res.status(404).json(GONE))));
    router.delete(`${API}/:label`, route(async (req, res, pid) => (await store.removeLabel(pid, req.params.label) ? res.json({ ok: true }) : res.status(404).json(GONE))));
    return router;
}

export default createWatchExamplesRouter();
