/**
 * Streaming API
 * Handles streamer notifications configuration
 */

import express from 'express';
import pool from '../../../../utils/db.js';
import logger from '../../../../utils/logger.js';
import socketService from '../../../services/SocketService.js';
import * as kickApi from '../../../../utils/platforms/kick.js';
import { getTwitchUser } from '../../../../utils/platforms/twitch-api.js';
import { getStreamEndDefaults } from '../../../../core/stream-end-defaults.js';
import { linkedUserSql, linkInServer } from '../../../../core/streamer-links.js';
import { pausedPlatformText } from '../../../../core/paused-platforms.js';
import { ON_LIST_SQL, removeSubscription, restartSubscriptions } from '../../../../core/streamer-departure.js';
import { PermissionFlagsBits } from 'discord.js';
import { validateAnnounceTemplate } from '../../../../utils/announce-template.js';
import { refuseNewRewards } from '../../../../core/reward-roles.js';
import { requestAnnounceNow } from '../../../../core/feeds/announce-now.js';
import { refuseGiven } from '../../../services/given-roles.js';

const router = express.Router({ mergeParams: true });

/**
 * GET /api/guilds/:guildId/streaming/config
 * Get streaming configuration
 */
router.get('/config', async (req, res) => {
    try {
        const { guildId } = req.params;

        const [config] = await pool.execute(
            'SELECT * FROM guilds WHERE guild_id = ?',
            [guildId]
        );

        res.json({
            success: true,
            config: {
                announcement_channel_id: config[0]?.announcement_channel_id || null,
                live_role_id: config[0]?.live_role_id || null,
                stream_ignored_roles: config[0]?.stream_ignored_roles ? JSON.parse(config[0].stream_ignored_roles) : []
            }
        });
    } catch (error) {
        logger.error('[API Streaming Config GET] Error:', error);
        res.status(500).json({ error: 'Failed to fetch streaming config' });
    }
});

/**
 * PUT /api/guilds/:guildId/streaming/config
 * Update streaming configuration
 */
router.put('/config', async (req, res) => {
    try {
        const { guildId } = req.params;
        const { announcement_channel_id, live_role_id, stream_ignored_roles, cross_pollinate_enabled } = req.body;
        const no = await refuseGiven(req, 'server live roles', { live: live_role_id || null });
        if (no) return res.status(400).json({ error: no });
        const ignoredRolesJson = stream_ignored_roles
            ? JSON.stringify(Array.isArray(stream_ignored_roles) ? stream_ignored_roles : [stream_ignored_roles])
            : null;

        // Cross-pollination (migration 557) changes only when the body names it.
        const [prevConfig] = await pool.execute(
            'SELECT cross_pollinate_enabled FROM guilds WHERE guild_id = ?',
            [guildId]
        );
        const wasCrossPollinating = Number(prevConfig[0]?.cross_pollinate_enabled) === 1;
        const crossPollinateSent = cross_pollinate_enabled !== undefined;
        const crossPollinateTurnedOn = crossPollinateSent && cross_pollinate_enabled === true && !wasCrossPollinating;

        await pool.execute(`
            INSERT INTO guilds (guild_id, announcement_channel_id, live_role_id, stream_ignored_roles)
            VALUES (?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
                announcement_channel_id = VALUES(announcement_channel_id),
                live_role_id = VALUES(live_role_id),
                stream_ignored_roles = VALUES(stream_ignored_roles)
        `, [guildId, announcement_channel_id || null, live_role_id || null, ignoredRolesJson]);

        if (crossPollinateSent) {
            await pool.execute('UPDATE guilds SET cross_pollinate_enabled = ? WHERE guild_id = ?', [cross_pollinate_enabled === true ? 1 : 0, guildId]);
        }

        // Cross-pollination only when the switch is turned on, never because a channel was set.
        if (crossPollinateTurnedOn && announcement_channel_id) {
            import('../../../../utils/streamer-cross-pollinate.js').then(({ crossPollinateGuild }) => {
                crossPollinateGuild(guildId, announcement_channel_id).catch(err => {
                    logger.error('[CrossPollinate:Guild] Background error:', { error: err.message, guildId, category: 'streams' });
                });
            }).catch(() => {});
        }

        socketService.configSaved(guildId, 'streaming', req.body);

        res.json({ success: true, message: 'Streaming config updated' });
    } catch (error) {
        logger.error('[API Streaming Config PUT] Error:', error);
        res.status(500).json({ error: 'Failed to update streaming config' });
    }
});

/**
 * GET /api/guilds/:guildId/streaming/subscriptions
 * Get all streamer subscriptions
 */
router.get('/subscriptions', async (req, res) => {
    try {
        const { guildId } = req.params;

        const [subscriptions] = await pool.execute(`
            SELECT s.*, st.platform, st.username, st.platform_user_id, ${await linkedUserSql('s', 'st')} AS discord_user_id,
                   (SELECT COUNT(*) FROM live_announcements WHERE streamer_id = s.streamer_id AND guild_id = ?) as is_live
            FROM subscriptions s
            JOIN streamers st ON s.streamer_id = st.streamer_id
            WHERE s.guild_id = ? AND ${ON_LIST_SQL.replaceAll('sub.', 's.')}
            ORDER BY st.username
        `, [guildId, guildId]);

        res.json({ success: true, subscriptions });
    } catch (error) {
        logger.error('[API Streaming Subscriptions GET] Error:', error);
        res.status(500).json({ error: 'Failed to fetch subscriptions' });
    }
});

/**
 * POST /api/guilds/:guildId/streaming/subscriptions/:subscriptionId/username   { username }
 * The streamer changed their name on the platform (the edit dialog's "Change" by the account name). Renamed in place
 * only when the new name is the same platform account (same user id); see renameSubscriptionAccount.
 */
router.post('/subscriptions/:subscriptionId/username', async (req, res) => {
    try {
        const { guildId, subscriptionId } = req.params;
        if (!/^\d{1,15}$/.test(String(subscriptionId))) return res.status(400).json({ success: false, error: 'Unknown announcement.' });
        const { renameSubscriptionAccount } = await import('../../../../utils/platforms/resolve-identity.js');
        const r = await renameSubscriptionAccount(pool, { guildId, subscriptionId: Number(subscriptionId), username: req.body?.username });
        if (!r.ok) return res.status(r.status).json({ success: false, code: r.code, error: r.error });
        res.json({ success: true, unchanged: !!r.unchanged, platform: r.platform, from: r.from, username: r.to });
    } catch (error) {
        logger.error('[API Streaming rename] Error:', { error: error.message });
        res.status(500).json({ success: false, error: 'Could not change the username. Try again.' });
    }
});

/**
 * POST /api/guilds/:guildId/streaming/subscriptions
 * Add a streamer subscription
 */
router.post('/subscriptions', async (req, res) => {
    try {
        const { guildId } = req.params;
        const {
            platform,
            username,
            announcement_channel_id,
            live_role_id,
            custom_message,
            delete_on_end,
            seen_user_id
        } = req.body;

        if (!platform || !username) {
            return res.status(400).json({ error: 'Platform and username are required' });
        }
        const msgCheck = validateAnnounceTemplate(custom_message, { tiktok: platform === 'tiktok' });
        if (!msgCheck.ok) return res.status(400).json({ error: msgCheck.error });

        const pausedText = pausedPlatformText(platform);
        if (pausedText) return res.status(400).json({ error: pausedText });
        const no = await refuseNewRewards(req.guildObject, req.user.id, { live: live_role_id });   // the bot gives it: core/reward-roles.js
        if (no) return res.status(400).json({ error: no });

        // Twitch and Kick rows are keyed by the platform's numeric id (a rename keeps working, and
        // Twitch EventSub can only subscribe an id), so resolve it here and reject unknown names.
        // This insert used to omit platform_user_id entirely, which strict mode refuses.
        let storedName = username.toLowerCase();
        let platformUserId = storedName;
        if (platform === 'twitch') {
            const user = await getTwitchUser(username);
            if (!user) return res.status(400).json({ error: `Twitch user "${username}" not found` });
            storedName = user.login;
            platformUserId = String(user.id);
        } else if (platform === 'kick') {
            // getKickUser wraps the channel: { user: { id, username }, livestream, _raw }
            const kick = await kickApi.getKickUser(username);
            if (!kick?.user?.id) return res.status(400).json({ error: `Kick channel "${username}" not found` });
            storedName = kick.user.username || storedName;
            platformUserId = String(kick.user.id);
        }

        // Find or create streamer: by id first, so a renamed account keeps its row
        let [streamer] = await pool.execute(
            `SELECT streamer_id FROM streamers WHERE platform = ? AND (platform_user_id = ? OR username = ?)
             ORDER BY platform_user_id = ? DESC LIMIT 1`,
            [platform, platformUserId, storedName, platformUserId]
        );

        let streamerId;
        if (streamer.length === 0) {
            const [result] = await pool.execute(
                'INSERT INTO streamers (platform, platform_user_id, username) VALUES (?, ?, ?)',
                [platform, platformUserId, storedName]
            );
            streamerId = result.insertId;
        } else {
            streamerId = streamer[0].streamer_id;
        }

        const [existing] = await pool.execute(
            'SELECT subscription_id FROM subscriptions WHERE guild_id = ? AND streamer_id = ? LIMIT 1', [guildId, streamerId]);
        if (existing.length) {
            // Paused or removed here: adding them starts them again with the settings they had.
            if (await restartSubscriptions(guildId, { streamerId })) return res.json({ success: true, restarted: true, message: 'They were paused here and are announced again.' });
            return res.status(409).json({ error: `${storedName} is already followed in this server.` });
        }

        // Create subscription. With no explicit stream-end choice in the request,
        // inherit the guild default rather than silently forcing keep-on-end.
        const streamEnd = await getStreamEndDefaults(guildId);
        const deleteOnEnd = delete_on_end === undefined ? streamEnd.delete_on_end : (delete_on_end ? 1 : 0);
        const editOnEnd = delete_on_end === undefined ? streamEnd.edit_on_end : 0;

        await pool.execute(`
            INSERT INTO subscriptions
                (guild_id, streamer_id, announcement_channel_id, live_role_id, custom_message, delete_on_end, edit_on_end)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `, [
            guildId,
            streamerId,
            announcement_channel_id || null,
            live_role_id || null,
            custom_message || null,
            deleteOnEnd,
            editOnEnd
        ]);

        // Added from "Rescan live": whose stream it is, when Discord showed that here, and the post goes out now instead of with the next round.
        if (seen_user_id && platform === 'twitch') {
            const [[seen]] = await pool.execute(
                "SELECT discord_user_id FROM community_twitch_links WHERE guild_id = ? AND discord_user_id = ? AND twitch_user_id = ? AND link_source <> 'guess'",
                [guildId, String(seen_user_id), platformUserId]);
            if (seen) await linkInServer({ guildId, streamerId, userId: seen.discord_user_id, source: 'seen' });
        }
        requestAnnounceNow(streamerId, [guildId]);

        res.json({ success: true, message: 'Subscription added' });
    } catch (error) {
        logger.error('[API Streaming Subscriptions POST] Error:', error);
        res.status(500).json({ error: 'Failed to add subscription' });
    }
});

/**
 * DELETE /api/guilds/:guildId/streaming/subscriptions/:subscriptionId
 * Remove a subscription
 */
router.delete('/subscriptions/:subscriptionId', async (req, res) => {
    try {
        const { guildId, subscriptionId } = req.params;

        await removeSubscription(guildId, subscriptionId);

        res.json({ success: true, message: 'Subscription removed' });
    } catch (error) {
        logger.error('[API Streaming Subscriptions DELETE] Error:', error);
        res.status(500).json({ error: 'Failed to remove subscription' });
    }
});

// ---------------------------------------------------------------------------------------------
// Live role check (Streamers page)
// ---------------------------------------------------------------------------------------------

const PLATFORM_NAMES = { twitch: 'Twitch', youtube: 'YouTube', kick: 'Kick', tiktok: 'TikTok', rumble: 'Rumble', trovo: 'Trovo' };
const isSnowflake = (v) => /^\d{17,20}$/.test(String(v || ''));

function guildFor(req) {
    const { guildId } = req.params;
    const client = global.botManager?.getClientForGuild?.(guildId) || req.botClient || req.app.locals.client;
    return client?.guilds?.cache?.get(guildId) || null;
}

/**
 * GET /api/guilds/:guildId/streaming/live-role-check
 * Checks every live role this server uses: does it still exist, can the bot give it (Manage Roles,
 * role below the bot's highest role, not managed by an integration), and who still holds a live role
 * the bot gave although they are not live right now.
 */
router.get('/live-role-check', async (req, res) => {
    try {
        const { guildId } = req.params;
        const guild = guildFor(req);
        if (!guild) return res.status(404).json({ error: 'The bot is not in this server.' });
        const me = guild.members.me;
        const canManage = !!me?.permissions.has(PermissionFlagsBits.ManageRoles);
        const top = me?.roles.highest || null;

        const uses = new Map();   // roleId -> [where it is used]
        const add = (id, where) => { if (!isSnowflake(id)) return; if (!uses.has(id)) uses.set(id, []); uses.get(id).push(where); };
        const [g] = await pool.execute('SELECT live_role_id FROM guilds WHERE guild_id = ?', [guildId]);
        add(g[0]?.live_role_id, 'Server default');
        const [subs] = await pool.execute(
            `SELECT sub.live_role_id, s.username, s.platform, ${await linkedUserSql()} AS discord_user_id
               FROM subscriptions sub JOIN streamers s ON s.streamer_id = sub.streamer_id
              WHERE sub.guild_id = ? AND sub.live_role_id IS NOT NULL AND sub.live_role_id <> '' AND sub.departed_at IS NULL`,
            [guildId]);
        subs.forEach((s) => add(s.live_role_id, `${s.username} (${PLATFORM_NAMES[s.platform] || s.platform})`));
        const [teams] = await pool.execute(
            "SELECT team_name, live_role_id FROM twitch_teams WHERE guild_id = ? AND live_role_id IS NOT NULL AND live_role_id <> ''", [guildId]);
        teams.forEach((t) => add(t.live_role_id, `Team ${t.team_name}`));

        const roles = [...uses.entries()].map(([id, where]) => {
            const role = guild.roles.cache.get(id);
            let status = 'ok', problem = null;
            if (!role) { status = 'bad'; problem = 'This role was deleted. Choose another one.'; }
            else if (role.managed) { status = 'bad'; problem = 'This role belongs to an integration and cannot be given by bots.'; }
            else if (!canManage) { status = 'bad'; problem = 'The bot does not have the Manage Roles permission.'; }
            else if (top && role.position >= top.position) { status = 'bad'; problem = `This role is above the bot's highest role (${top.name}). Move the bot's role above it in Server Settings, Roles.`; }
            return {
                id, name: role?.name || null, color: role?.hexColor || null, status, problem,
                usedBy: where.slice(0, 6), usedByCount: where.length,
            };
        });

        // Live roles the bot handed out (live_role_grants) to members who are not live right now. The
        // stream check takes these back on its next pass; one that stays here is stuck.
        const [grants] = await pool.execute('SELECT user_id, role_id, granted_at FROM live_role_grants WHERE guild_id = ?', [guildId]);
        const [live] = await pool.execute(
            'SELECT DISTINCT discord_user_id FROM live_announcements WHERE guild_id = ? AND discord_user_id IS NOT NULL', [guildId]);
        const liveSet = new Set(live.map((r) => String(r.discord_user_id)));
        const notLive = grants.filter((r) => !liveSet.has(String(r.user_id))).slice(0, 25).map((r) => ({
            userId: String(r.user_id),
            user: guild.members.cache.get(String(r.user_id))?.user.username || null,
            role: guild.roles.cache.get(String(r.role_id))?.name || null,
            grantedAt: r.granted_at,
        }));
        const unlinked = subs.filter((s) => !s.discord_user_id).length;

        res.json({
            success: true,
            bot: { canManageRoles: canManage, topRole: top?.name || null },
            roles,
            grants: { total: grants.length, live: grants.length - grants.filter((r) => !liveSet.has(String(r.user_id))).length, notLive },
            unlinked,
        });
    } catch (error) {
        logger.error('[API Streaming live-role-check] Error:', error);
        res.status(500).json({ error: 'Could not run the check.' });
    }
});

/**
 * GET /api/guilds/:guildId/streaming/teams
 * Get team subscriptions
 */
router.get('/teams', async (req, res) => {
    try {
        const { guildId } = req.params;

        const [teams] = await pool.execute(
            'SELECT * FROM twitch_teams WHERE guild_id = ? ORDER BY team_name',
            [guildId]
        );

        res.json({ success: true, teams });
    } catch (error) {
        logger.error('[API Streaming Teams GET] Error:', error);
        res.status(500).json({ error: 'Failed to fetch teams' });
    }
});

/**
 * The shoutout list (core/shoutout-list.js), as /alerts shoutout list, add and clear.
 *   GET /shoutouts    POST /shoutouts { usernames, message }    DELETE /shoutouts/:subscriptionId
 */
router.get('/shoutouts', async (req, res) => {
    try {
        const { listShoutouts, shoutoutChannel } = await import('../../../../core/shoutout-list.js');
        const channelId = await shoutoutChannel(req.params.guildId);
        const list = channelId ? await listShoutouts(req.params.guildId, channelId) : [];
        res.json({ success: true, channel_id: channelId, list: list.map((s) => ({ id: s.subscription_id, username: s.username, until: s.shoutout_until || null, permanent: !!Number(s.permanent) })) });
    } catch (error) {
        logger.error('[API Streaming shoutouts GET] Error:', { error: error.message });
        res.status(500).json({ error: 'The list could not be loaded.' });
    }
});

router.post('/shoutouts', async (req, res) => {
    try {
        const { addShoutouts, shoutoutChannel } = await import('../../../../core/shoutout-list.js');
        const channelId = await shoutoutChannel(req.params.guildId);
        if (!channelId) return res.status(400).json({ error: 'Choose a shoutout channel on the Community support page first.' });
        const result = await addShoutouts(req.params.guildId, channelId, req.body?.usernames, String(req.body?.message || '').trim() || null);
        if (result.error) return res.status(400).json({ error: result.error });
        res.json({ success: true, ...result });
    } catch (error) {
        logger.error('[API Streaming shoutouts POST] Error:', { error: error.message });
        res.status(500).json({ error: 'That could not be saved. Try again in a minute.' });
    }
});

router.delete('/shoutouts/:id', async (req, res) => {
    try {
        const { listShoutouts, shoutoutChannel } = await import('../../../../core/shoutout-list.js');
        const channelId = await shoutoutChannel(req.params.guildId);
        const row = channelId && (await listShoutouts(req.params.guildId, channelId)).find((s) => String(s.subscription_id) === req.params.id);
        if (!row) return res.status(404).json({ error: 'That streamer is not on the list any more. Reload the page.' });
        await removeSubscription(req.params.guildId, row.subscription_id);
        res.json({ success: true });
    } catch (error) {
        logger.error('[API Streaming shoutouts DELETE] Error:', { error: error.message });
        res.status(500).json({ error: 'That could not be saved. Try again in a minute.' });
    }
});

/**
 * Streamers every team sync leaves out here, as /admin teamsync exclude, include and excluded.
 *   GET /teams/excluded    POST /teams/excluded { streamer, reason }    DELETE /teams/excluded/:login
 */
router.get('/teams/excluded', async (req, res) => {
    try {
        const { listTeamExclusions } = await import('../../../../core/team-sync.js');
        const rows = await listTeamExclusions(req.params.guildId);
        res.json({ success: true, excluded: rows.map((r) => ({ login: r.username, reason: r.reason || null, since: r.blacklisted_at || null, everywhere: !r.guild_id })) });
    } catch (error) {
        logger.error('[API Streaming teams excluded GET] Error:', { error: error.message });
        res.status(500).json({ error: 'The list could not be loaded.' });
    }
});

router.post('/teams/excluded', async (req, res) => {
    try {
        const { excludeStreamer } = await import('../../../../core/team-sync.js');
        const result = await excludeStreamer({
            guildId: req.params.guildId, streamer: req.body?.streamer, addedBy: req.user?.id || null,
            reason: String(req.body?.reason || '').trim() || null,
        });
        if (!result.ok) return res.status(400).json({ error: result.error });
        const kept = result.detached ? ' They stay on the Streamers list, where they were before.' : '';
        const unsure = result.confirmed ? '' : ' Twitch did not confirm this account, so the name must be exact.';
        res.json({ success: true, message: `No team brings ${result.login} here any more.${kept}${unsure}` });
    } catch (error) {
        logger.error('[API Streaming teams excluded POST] Error:', { error: error.message });
        res.status(500).json({ error: 'That could not be saved. Try again in a minute.' });
    }
});

router.delete('/teams/excluded/:login', async (req, res) => {
    try {
        const { removeTeamExclusion } = await import('../../../../core/team-sync.js');
        const result = await removeTeamExclusion(req.params.guildId, req.params.login, req.user?.id || null);
        if (!result.removed) return res.status(404).json({ error: result.globalOnly ? 'The bot owner left this streamer out in every server.' : 'That streamer is not on the list any more.' });
        res.json({ success: true });
    } catch (error) {
        logger.error('[API Streaming teams excluded DELETE] Error:', { error: error.message });
        res.status(500).json({ error: 'That could not be saved. Try again in a minute.' });
    }
});

export default router;
