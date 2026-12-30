/**
 * The calendar of a server's events, for calendar apps:  GET /calendar/<secret>.ics
 *
 * The secret in the address is all there is to it (core/event-calendar.js), so a wrong one, an old one and one that never was get the same
 * bare 404. Nothing in between keeps a copy, so an address that was switched off stops at once; the app itself may keep its own for 15
 * minutes, and gets a 304 when nothing changed.
 */
import { createHash } from 'node:crypto';
import express from 'express';
import rateLimit from 'express-rate-limit';   // the dashboard has 7.x, without ipKeyGenerator
import logger from '../../../utils/logger.js';
import { calendarFor } from '../../../core/event-calendar.js';

const router = express.Router();
const limiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => (req.headers['cf-connecting-ip'] || req.ip || 'unknown').toString(),
    message: 'rate_limited',
});

const nameOf = (guildId) => global.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId)?.name ?? null;

// Mounted at '/', so the limiter is on this address only.
router.get('/calendar/:file', limiter, async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' });
    try {
        const text = await calendarFor(/^(\w+)\.ics$/.exec(req.params.file)?.[1] ?? '', { nameOf });
        if (!text) return res.status(404).type('text/plain').send('Not found');
        // The dashboard makes no ETags of its own (server.js). send() answers 304 when the app has this one.
        res.set({ ETag: `"${createHash('sha256').update(text).digest('base64url').slice(0, 27)}"`, 'Cache-Control': 'private, max-age=900', 'Content-Type': 'text/calendar; charset=utf-8', 'Content-Disposition': 'inline; filename="events.ics"' });
        return res.send(text);
    } catch (error) {
        logger.error('[EventCalendar] not served', { error: error.message });   // without the address: it is a secret
        return res.status(503).set('Retry-After', '300').type('text/plain').send('Try again later');
    }
});

export default router;
