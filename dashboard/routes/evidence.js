/*
 * Evidence pictures of the shared ban list (events/globalBanReportWatcher.js saves them in core/ban-evidence.js EVIDENCE_DIR). They come
 * from moderators' private channels, and were open to anybody who had the address. Only somebody signed in who runs a server
 * one of our bots is in may open them; the Global ban and owner pages, the only places that link to them, are for the same people.
 */
import path from 'node:path';
import express from 'express';
import { isSuperAdmin } from '../../utils/constants.js';

const MANAGES = 0x28n;   // Administrator | Manage Server

export function runsAServer(user, botManager = global.botManager) {
    if (!user?.id) return false;
    if (isSuperAdmin(user.id)) return true;
    const ours = (id) => [...(botManager?.allClientValues?.() ?? botManager?.clients?.values?.() ?? [])].some((c) => c.guilds?.cache?.has(id));
    return (user.guilds || []).some((g) => { try { return (g.owner || (BigInt(g.permissions || 0) & MANAGES) !== 0n) && ours(g.id); } catch { return false; } });
}

export function evidencePictures(dir, { allowed = runsAServer } = {}) {
    const router = express.Router();
    router.use((req, res, next) => {
        res.set({ 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex' });
        if (allowed(req.user)) return next();
        return res.status(req.user ? 403 : 401).type('text/plain').send(req.user ? 'Only people who run a server with CertiFried can open this picture.' : 'Sign in on the dashboard to open this picture.');
    });
    router.use(express.static(path.resolve(dir), { index: false, cacheControl: false }));
    router.use((_req, res) => res.status(404).type('text/plain').send('This picture is gone.'));
    return router;
}

export default { evidencePictures, runsAServer };
