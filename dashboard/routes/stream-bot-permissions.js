/*
 * "CertiFried needs updated permissions for new features" (2026-11-23 scope plan, core/stream-bot/scope-plan.js).
 *
 *   GET /stream/bot/api/permissions[?guild=<id>]   signed in: { ok, banner: { show, title, text, items[{ platform, label, href, enables[], more }] } }
 *       guild (the main dashboard's manage page): also that server's Twitch analytics and write grants, only when the user
 *       manages that server (Manage Server or owner, from the session's guild list)
 *
 * /js/scope-banner.js reads it on every Stream bot and Studio Web page and shows the banner with one-click Reconnect links (the
 * existing sign-ins: /auth/twitch/streambot and the Kick channel bot sign-in). It names what reconnecting turns on, never a token.
 * Nothing is sent to Discord or Twitch chat: the banner is the only notice. Features that need a missing scope keep saying so on
 * their own (channel-grant.js grantFor, kick-scopes.js kickBotProblem) and do not run until the user reconnects.
 * The server pages read it too, so a stream bot profile is only looked up here, never made (SBOT-16: opening the server list gave 36
 * people one they never used). It is made when somebody opens a stream bot page.
 * Tested in tests/scope-plan.test.js (bannerFor with a fake store and db) and tests/stream-bot-start-page.test.js.
 */
import express from 'express';
import logger from '../../utils/logger.js';
import { STREAM_BOT_SCOPES, reapproveNeeded } from '../../core/stream-bot/scopes.js';
import { KICK_CHANNEL_BOT_SCOPES, KICK_SCOPE_LABELS } from '../../core/stream-bot/kick-scopes.js';
import { permissionsBanner, serverItems } from '../../core/stream-bot/scope-plan.js';
import { managedGuilds } from '../services/stream-bot-view.js';

const LOG = '[StreamBotPermissions]';

/** The banner for one profile (null: this person has none, so only the server is checked). Never throws: a part it cannot check is left out. */
export async function bannerFor({ store, db, profileId, guildId = null, twitchWanted = STREAM_BOT_SCOPES, kickWanted = KICK_CHANNEL_BOT_SCOPES }) {
    let twitch = null;
    let kick = null;
    let server = [];
    if (profileId) try {
        const g = await store.getTwitchGrant(profileId);
        // Only an active grant: a dead one already shows "Reconnect" on Connections; none means the user never connected.
        if (g && g.status === 'active' && g.scopes?.length) {
            // Labels from REAPPROVE cover scopes added before 2026-11-23 too (one list of what reconnecting adds).
            twitch = { scopes: g.scopes, wanted: twitchWanted, extraLabels: reapproveNeeded(g.scopes) };
        }
    } catch { /* table missing or DB down: leave Twitch out */ }
    if (profileId) try {
        const kickChannels = (await store.listChannels(profileId)).filter((c) => c.platform === 'kick');
        const scopes = new Set();
        for (const c of kickChannels.slice(0, 5)) {
            const [rows] = await db.query(`SELECT pc.scopes FROM tokes_channels c JOIN tokes_platform_connections pc ON pc.id = c.connection_id
                WHERE c.platform = 'kick' AND c.channel_id = ? AND pc.access_token IS NOT NULL AND pc.access_token <> '' ORDER BY pc.id DESC LIMIT 1`, [String(c.platform_user_id)]);
            for (const s of String(rows?.[0]?.scopes || '').split(/[\s,]+/).filter(Boolean)) scopes.add(s);
        }
        if (scopes.size) kick = { scopes: [...scopes], wanted: kickWanted, labels: KICK_SCOPE_LABELS };
    } catch { /* tables missing: leave Kick out */ }
    if (guildId) {
        try {
            const [rows] = await db.query(`SELECT broadcaster_twitch_username, token_scopes, tier_b_scopes, tier_b_token IS NOT NULL AS has_tier_b,
                    broadcaster_token_status, tier_b_token_status
                FROM twitch_role_sync_config WHERE guild_id = ? AND enabled = 1 AND broadcaster_twitch_id IS NOT NULL LIMIT 5`, [String(guildId)]);
            server = serverItems(rows, guildId);
        } catch { /* table missing: leave the server grants out */ }
    }
    return permissionsBanner({ twitch, kick, server });
}

const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);

/** The stream bot's store and the database, loaded with the first request. */
async function real() {
    const [{ getStreamBot }, { default: db }] = await Promise.all([import('../../core/stream-bot/index.js'), import('../../utils/db.js')]);
    return { store: (await getStreamBot()).store, db };
}

export function createPermissionsRouter({ deps = real } = {}) {
    const router = express.Router();
    router.get('/stream/bot/api/permissions', async (req, res) => {
        if (!signedIn(req)) return res.status(401).json({ ok: false, error: 'You are signed out.' });
        try {
            const { store, db } = await deps();
            const profile = await store.getProfileByOwner(req.user.id);
            // Only a server the user manages (the same check as the Discord post picker); anything else is ignored, not an error.
            const g = String(req.query.guild || '');
            const guildId = /^\d{17,20}$/.test(g) && managedGuilds(req.user).some((m) => m.id === g) ? g : null;
            const banner = await bannerFor({ store, db, profileId: profile?.id ?? null, guildId });
            res.set('Cache-Control', 'private, no-store');
            return res.json({ ok: true, banner });
        } catch (err) {
            logger.warn(`${LOG} could not build the banner`, { error: err?.message });
            return res.json({ ok: true, banner: { show: false, title: '', text: '', items: [] } });
        }
    });
    return router;
}

export default createPermissionsRouter();
