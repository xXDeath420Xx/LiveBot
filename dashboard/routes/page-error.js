/*
 * Script errors in visitors' browsers (29 December 2026). A page whose script fails looks fine from here: every request was
 * answered. public/js/errors.js sends what failed and where, and each distinct error is logged once an hour as "[PageError]",
 * where the new-error alert picks it up. No content: numbers, quoted text and addresses are taken out of the message, and
 * ids and keys out of the page's path. Mounted before the session, the CSRF check and the body parsers, like /csp-report.
 */
import express from 'express';
import logger from '../../utils/logger.js';
import { browserName } from '../../core/browser-name.js';

const router = express.Router();
const seen = new Map();          // key -> last logged (ms)
const WINDOW_MS = 60 * 60 * 1000;
const MAX_KEYS = 300;
const MAX_PER_WINDOW = 60;       // one broken page must not fill the log
let windowStart = 0;
let logged = 0;

// Extensions, a cross-origin script the browser says nothing about, and a harmless layout notice.
const NOISE = /^Script error\.?$|ResizeObserver loop|extension:\/\//i;

export const cleanMessage = (m) => String(m ?? '').replace(/https?:\/\/\S+/g, '(address)').replace(/(["'`])(?:(?!\1).){25,}\1/g, '(text)').replace(/\S+@\S+/g, '(text)').replace(/\d{5,}/g, '#').replace(/\s+/g, ' ').trim().slice(0, 200);

/** /manage/123456789012345678/tickets -> /manage/:x/tickets. Only plain lower-case words stay: ids, keys and invitation codes are nobody's business. */
export const cleanPath = (p) => String(p ?? '').split(/[?#]/)[0].split('/').map((s) => (s === '' || /^[a-z][a-z._-]{0,40}$/.test(s) ? s : ':x')).join('/').slice(0, 120);
/** A script of ours keeps its name; an error in a page's own script carries the page's address, cleaned like one. */
export const cleanFile = (p) => (/^\/(js|css|vendor|sw\.js|greenhouse\/assets)\b/.test(p) ? p.slice(0, 120) : cleanPath(p));

/** What the page sent, or null when it is noise. `file` is kept only for a script of this site. */
export function normalise(b) {
    if (!b || typeof b !== 'object') return null;
    const message = cleanMessage(b.message);
    if (!message || NOISE.test(String(b.message)) || NOISE.test(String(b.file ?? ''))) return null;
    let file = '';
    try { const u = new URL(String(b.file ?? ''), 'https://certifriedmultitool.com'); file = /^https?:$/.test(u.protocol) ? cleanFile(u.pathname) : ''; } catch { /* no usable file */ }
    const n = (x) => (Number.isInteger(x) && x > 0 && x < 1e6 ? x : 0);
    return { message, page: cleanPath(b.page), file, line: n(b.line), column: n(b.column) };
}

export function record(e, browser = '', now = Date.now()) {
    if (now - windowStart > WINDOW_MS) { windowStart = now; logged = 0; }
    const key = `${e.message}|${e.file}|${e.line}|${e.page}`;
    if (now - (seen.get(key) ?? -Infinity) < WINDOW_MS || logged >= MAX_PER_WINDOW) return false;
    if (seen.size >= MAX_KEYS) seen.delete(seen.keys().next().value);
    seen.set(key, now); logged++;
    logger.warn(`[PageError] ${e.message}`, { page: e.page, file: e.file, line: e.line, column: e.column, browser });
    return true;
}

router.post('/page-error', express.json({ type: () => true, limit: '4kb' }), (req, res) => {
    const e = normalise(req.body);
    if (e) record(e, browserName(req.headers['user-agent']));
    res.status(204).end();
});
// A body the parser refused (too big, not JSON) is still answered quietly.
router.use('/page-error', (err, _req, res, next) => { if (err) return res.status(204).end(); return next(); });

export default router;
