/**
 * YouTube WebSub (PubSubHubbub) callback: GET = the hub verifying a subscription, POST = a new or edited video.
 * See core/feeds/youtube-websub.js. Mounted before the body parser (the signature covers the raw bytes) and
 * exempt from CSRF; Cloudflare's /webhooks/* allow rule already lets the hub through.
 *
 * The hub only needs a 2xx quickly. The POST is answered 204 at once (also for a bad signature, so the hub
 * does not retry it) and handled after.
 */
import express from 'express';
import logger from '../../../utils/logger.js';
import { getWebSub } from '../../../core/feeds/youtube-websub.js';

const router = express.Router();

router.get('/', async (req, res) => {
    const ws = getWebSub();
    if (!ws) return res.status(503).type('text').send('not ready');
    try {
        const { status, body } = await ws.verify(req.query || {});
        res.status(status).type('text').send(body);
    } catch (err) {
        logger.warn(`[YouTubeWebSub] verify failed: ${err.message}`);
        res.status(500).type('text').send('error');
    }
});

router.post('/', express.raw({ type: '*/*', limit: '512kb' }), (req, res) => {
    const ws = getWebSub();
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    const sig = req.get('X-Hub-Signature') || '';
    res.status(204).end();
    if (!ws) return;
    ws.notify(raw, sig)
        .then(r => { if (!r.ok) logger.warn(`[YouTubeWebSub] notification ignored: ${r.reason}`); })
        .catch(err => logger.error(`[YouTubeWebSub] notification failed: ${err.message}`));
});

export default router;
