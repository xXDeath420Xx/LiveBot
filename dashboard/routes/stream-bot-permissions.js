/*
 * "CertiFried needs updated permissions for new features" (2026-11-23 scope plan, core/stream-bot/scope-plan.js).
 *
 *   GET /stream/bot/api/permissions   signed in: { ok, banner: { show, title, text, items[{ platform, label, href, enables[], more }] } }
 *
 * /js/scope-banner.js reads it on every Stream bot and Studio Web page and shows the banner with one-click Reconnect links (the
 * existing sign-ins: /auth/twitch/streambot and the Kick channel bot sign-in). It names what reconnecting turns on, never a token.
 * Nothing is sent to Discord or Twitch chat: the banner is the only notice. Features that need a missing scope keep saying so on
 * their own (channel-grant.js grantFor, kick-scopes.js kickBotProblem) and do not run until the user reconnects.
 * Tested in tests/scope-plan.test.js (bannerFor with a fake store and db).
 */
import express from 'express';
import logger from '../../utils/logger.js';
import { STREAM_BOT_SCOPES, reapproveNeeded } from '../../core/stream-bot/scopes.js';
import { KICK_CHANNEL_BOT_SCOPES, KICK_SCOPE_LABELS } from '../../core/stream-bot/kick-scopes.js';
import { permissionsBanner } from '../../core/stream-bot/scope-plan.js';

const LOG = '[StreamBotPermissions]';

/** The banner for one profile. Never throws: a part it cannot check is left out. */
export async function bannerFor({ store, db, profileId, twitchWanted = STREAM_BOT_SCOPES, kickWanted = KICK_CHANNEL_BOT_SCOPES }) {
    let twitch = null;
    let kick = null;
    try {
        const g = await store.getTwitchGrant(profileId);
        // Only an active grant: a dead one already shows "Reconnect" on Connections; none means the user never connected.
        if (g && g.status === 'active' && g.scopes?.length) {
            // Labels from REAPPROVE cover scopes added before 2026-11-23 too (one list of what reconnecting adds).
            twitch = { scopes: g.scopes, wanted: twitchWanted, extraLabels: reapproveNeeded(g.scopes) };
        }
    } catch { /* table missing or DB down: leave Twitch out */ }
    try {
        const kickChannels = (await store.listChannels(profileId)).filter((c) => c.platform === 'kick');
        const scopes = new Set();
        for (const c of kickChannels.slice(0, 5)) {
            const [rows] = await db.query(`SELECT pc.scopes FROM tokes_channels c JOIN tokes_platform_connections pc ON pc.id = c.connection_id
                WHERE c.platform = 'kick' AND c.channel_id = ? AND pc.access_token IS NOT NULL AND pc.access_token <> '' ORDER BY pc.id DESC LIMIT 1`, [String(c.platform_user_id)]);
            for (const s of String(rows?.[0]?.scopes || '').split(/[\s,]+/).filter(Boolean)) scopes.add(s);
        }
        if (scopes.size) kick = { scopes: [...scopes], wanted: kickWanted, labels: KICK_SCOPE_LABELS };
    } catch { /* tables missing: leave Kick out */ }
    return permissionsBanner({ twitch, kick });
}

const router = express.Router();
const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);

router.get('/stream/bot/api/permissions', async (req, res) => {
    if (!signedIn(req)) return res.status(401).json({ ok: false, error: 'You are signed out.' });
    try {
        const [{ getStreamBot }, { default: pool }] = await Promise.all([import('../../core/stream-bot/index.js'), import('../../utils/db.js')]);
        const sb = await getStreamBot();
        const profile = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
        const banner = await bannerFor({ store: sb.store, db: pool, profileId: profile.id });
        res.set('Cache-Control', 'private, no-store');
        res.json({ ok: true, banner });
    } catch (err) {
        logger.warn(`${LOG} could not build the banner`, { error: err?.message });
        res.json({ ok: true, banner: { show: false, title: '', text: '', items: [] } });
    }
});

export default router;
