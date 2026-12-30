/*
 * Linked accounts (core/linked-accounts.js).
 *
 *   GET  /settings/accounts                    every account the signed-in person has linked, and how to link the others
 *   POST /api/me/accounts/unlink  { account }  for the accounts that had only a command to unlink them. Twitch and Buy Me a
 *                                              Coffee keep their own addresses, which the page calls (js/linked-accounts.js).
 *
 * Always the signed-in person's own accounts. Writes need the CSRF token (global middleware).
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../utils/logger.js';
import { linkedAccounts, unlinkAccount } from '../../core/linked-accounts.js';

export function createLinkedAccountsRouter({ list = linkedAccounts, unlink = unlinkAccount } = {}) {
    const router = express.Router();
    const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);
    const writeLimit = rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => `accounts:${req.user?.id || 'anon'}` });

    router.get('/settings/accounts', async (req, res) => {
        if (!signedIn(req)) return res.redirect(`/auth/discord?returnTo=${encodeURIComponent('/settings/accounts')}`);
        return res.set('Cache-Control', 'no-store').render('settings-accounts', { user: req.user, ...(await list(req.user.id)) });
    });

    router.post('/api/me/accounts/unlink', writeLimit, async (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (!signedIn(req)) return res.status(401).json({ ok: false, error: 'You are signed out. Sign in again and retry.' });
        try {
            if (!(await unlink(req.user.id, String(req.body?.account || '')))) return res.status(400).json({ ok: false, error: 'This account cannot be unlinked here.' });
            return res.json({ ok: true });
        } catch (err) {
            logger.error('[LinkedAccounts] unlink failed', { account: String(req.body?.account || '').slice(0, 20), error: err.message });
            return res.status(500).json({ ok: false, error: 'It could not be unlinked. Try again in a minute.' });
        }
    });
    return router;
}

export default createLinkedAccountsRouter();
