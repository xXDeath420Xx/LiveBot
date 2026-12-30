/**
 * For requests that change something: may this person configure the bot here, as Discord has it at this moment? The dashboard lets people in
 * by what Discord said when they signed in; somebody who lost Manage Server since then still has the page open. Owner, Administrator, Manage
 * Server or a bot-manager role (core/protection-exempt.js liveConfigAccess); the CertiFried team as everywhere on the dashboard.
 */
import { liveConfigAccess } from '../../core/protection-exempt.js';

export async function requireLiveAccess(req, res, next) {
    if (req.isSuperAdmin) return next();
    const access = await liveConfigAccess(req.guildObject, req.user.id).catch(() => null);
    if (access?.ok) return next();
    return res.status(403).json({ error: 'You need Manage Server, Administrator or a bot-manager role in this server.' });
}

export default requireLiveAccess;
