/*
 * CSP violation reports (2026-11-21). The dashboard's Content-Security-Policy (helmet, dashboard/server.js) is enforced,
 * so a violation is a blocked resource the visitor never sees. Browsers now send them here (report-uri /csp-report) and
 * each distinct violation is logged once per hour as "[CSP] violation" with the directive, the blocked origin and the
 * page path without its ids and keys (an overlay's address is its key; page-error.js cleanPath): no query strings, no IPs,
 * no cookies. Mounted before the session, CSRF check and body parsers.
 *
 * Read them with:  grep '\[CSP\] violation' logs/*.log   (or the dashboard's own log viewer).
 * Tested in tests/csp-report.test.js.
 */
import express from 'express';
import logger from '../../utils/logger.js';
import { cleanPath, cleanFile } from './page-error.js';

const router = express.Router();
const parse = express.json({ type: ['application/csp-report', 'application/reports+json', 'application/json'], limit: '16kb' });

const seen = new Map();          // key -> last logged (ms)
const WINDOW_MS = 60 * 60 * 1000;
const MAX_KEYS = 500;

/** Only the origin of a URL (or a CSP keyword like inline/eval/data), never its path or query. */
export function originOnly(u) {
    if (typeof u !== 'string' || !u) return '';
    if (/^(inline|eval|data|blob|self|wasm-eval|trusted-types-sink)$/i.test(u)) return u.toLowerCase();
    try { const x = new URL(u); return x.protocol.startsWith('http') ? x.origin : `${x.protocol}`; } catch { return u.slice(0, 40); }
}
const pathOnly = (u, clean) => { try { return clean(new URL(u).pathname); } catch { return ''; } };

/** One report (report-uri or Reporting API shape) to { directive, blocked, page, source } or null. */
export function normalise(raw) {
    const r = raw && (raw['csp-report'] || (raw.type === 'csp-violation' ? raw.body : null) || raw.body || raw);
    if (!r || typeof r !== 'object') return null;
    const directive = String(r['effective-directive'] || r.effectiveDirective || r['violated-directive'] || r.violatedDirective || '').split(' ')[0].slice(0, 40);
    if (!directive) return null;
    const blocked = originOnly(r['blocked-uri'] || r.blockedURL || r.blockedUrl || '');
    const page = pathOnly(r['document-uri'] || r.documentURL || r.documentUrl || '', cleanPath);
    const file = r['source-file'] || r.sourceFile || '';
    return { directive, blocked, page, source: file ? `${originOnly(file)}${pathOnly(file, cleanFile)}` : '' };
}

export function record(v, now = Date.now()) {
    const key = `${v.directive}|${v.blocked}|${v.page}`;
    const last = seen.get(key);
    if (last && now - last < WINDOW_MS) return false;
    if (seen.size >= MAX_KEYS) seen.delete(seen.keys().next().value);
    seen.set(key, now);
    logger.warn('[CSP] violation', v);
    return true;
}

router.post('/csp-report', parse, (req, res) => {
    const list = Array.isArray(req.body) ? req.body.slice(0, 20) : [req.body];
    for (const item of list) { const v = normalise(item); if (v) record(v); }
    res.status(204).end();
});
// A body the parser refused (too big, wrong JSON) is still answered quietly.
router.use('/csp-report', (err, req, res, next) => { if (err) return res.status(204).end(); return next(); });

export default router;
