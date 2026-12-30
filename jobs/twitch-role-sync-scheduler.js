import cron from '../core/schedule.js';
import logger from '../utils/logger.js';
import pool from '../utils/db.js';
import encryption from '../utils/encryption.js';
import { getChannelVIPs, getChannelModerators, refreshBroadcasterToken } from '../utils/platforms/twitch.js';
import { dangerousIn } from '../core/anti-nuke-logic.js';
import { logFeatureEvent } from '../core/feature-log.js';
import { actorIn, refuseRole } from '../core/staff-rights.js';
import { twitchMemberLinks } from '../core/streamer-links.js';
import { GUESSES_END, forgetGuess, guessesEnded, syncsRoles } from '../core/twitch-role-sync.js';

let schedulerTask = null;
let defaultClient = null;

/** Server-log notice that the VIP/Mod role sync switched itself off because the Twitch login can't be used. */
function logSyncDisabled(config, why) {
    const guild = (global.botManager?.getClientForGuild?.(config.guild_id) || defaultClient)?.guilds?.cache?.get(config.guild_id);
    void logFeatureEvent(() => (guild), 'system.featureDisabled', () => ({
        title: '⛔ Feature Auto-Disabled',
        description: 'Twitch VIP/Mod role sync was turned off. Reconnect the broadcaster\'s Twitch account from the dashboard to turn it back on.',
        fields: [
            ['Feature', 'Twitch VIP/Mod role sync'],
            ['Why', why],
            ['Twitch channel', config.broadcaster_twitch_username],
        ],
    }));
}

export { syncsRoles };

/**
 * Save the role sync settings of a server. They never touch the connection: Twitch analytics, known-bot bans and
 * /stream go on with the roles switched off.
 */
export async function saveRoleSync(db, guildId, { vipRoleId, modRoleId, removeVipOnLeave, syncRoles }) {
    const save = (column) => db.execute(
        `UPDATE twitch_role_sync_config SET vip_role_id = ?, mod_role_id = ?, remove_vip_on_leave = ?, ${column} = ? WHERE guild_id = ?`,
        [vipRoleId || null, modRoleId || null, removeVipOnLeave ? 1 : 0, syncRoles ? 1 : 0, guildId]);
    try { await save('sync_roles'); } catch (e) {
        if (e?.code !== 'ER_BAD_FIELD_ERROR') throw e;
        await save('enabled');   // before migration 639 there is one switch for both
    }
}

/**
 * Why this person may not decide who gets the moderator and VIP roles of a server, or null.
 *
 * Saying which Discord member a Twitch account is, or connecting another Twitch channel, gives these roles to people this person names,
 * themselves included. The moderator role usually comes with staff permissions, so deciding that takes what giving it by hand takes
 * (core/staff-rights.js). For roles without staff permissions nobody is asked. `only`: 'mod' or 'vip', where it is about one of them.
 */
export async function refuseSyncedRoles(guild, userId, db = pool, { only = null } = {}) {
    const [[config]] = await db.execute('SELECT * FROM twitch_role_sync_config WHERE guild_id = ?', [guild.id]);
    const roles = [only !== 'vip' && config?.mod_role_id, only !== 'mod' && config?.vip_role_id].map((id) => guild.roles.cache.get(String(id || ''))).filter((role) => dangerousIn(role?.permissions?.bitfield).length);
    if (!roles.length) return null;
    const actor = await actorIn(guild, userId);
    if (actor?.free) return null;
    for (const role of roles) {
        const no = refuseRole(actor, role);
        if (no) return no;
    }
    return null;
}

/** Give nobody a synced role until somebody switches "Sync roles" on again. The connection stays. */
export async function pauseRoleSync(guildId, db = pool) {
    try { await db.execute('UPDATE twitch_role_sync_config SET sync_roles = 0 WHERE guild_id = ?', [guildId]); } catch (e) {
        if (e?.code !== 'ER_BAD_FIELD_ERROR') throw e;
        await db.execute('UPDATE twitch_role_sync_config SET mod_role_id = NULL, vip_role_id = NULL WHERE guild_id = ?', [guildId]);   // before migration 639 there is no switch of its own
    }
}

/**
 * Get a valid access token for a broadcaster, refreshing if expired.
 * Returns the decrypted access token or null if refresh fails.
 */
async function getValidToken(config) {
    let accessToken;
    try {
        accessToken = encryption.decrypt(JSON.parse(config.broadcaster_token));
    } catch {
        logger.error(`[TwitchRoleSync] Failed to decrypt token for guild ${config.guild_id}`);
        return null;
    }

    // Check if expired
    if (config.token_expires_at && new Date(config.token_expires_at) <= new Date()) {
        if (!config.broadcaster_refresh_token) {
            logger.error(`[TwitchRoleSync] Token expired and no refresh token for guild ${config.guild_id}`);
            await pool.execute('UPDATE twitch_role_sync_config SET enabled = 0 WHERE guild_id = ?', [config.guild_id]);
            logSyncDisabled(config, 'The Twitch login expired and could not be renewed');
            return null;
        }

        try {
            const refreshToken = encryption.decrypt(JSON.parse(config.broadcaster_refresh_token));
            const newTokens = await refreshBroadcasterToken(refreshToken);

            // Re-encrypt and save
            const encryptedToken = JSON.stringify(encryption.encrypt(newTokens.access_token));
            const encryptedRefresh = newTokens.refresh_token
                ? JSON.stringify(encryption.encrypt(newTokens.refresh_token))
                : config.broadcaster_refresh_token;
            const expiresAt = new Date(Date.now() + newTokens.expires_in * 1000)
                .toISOString().slice(0, 19).replace('T', ' ');

            await pool.execute(`
                UPDATE twitch_role_sync_config SET
                    broadcaster_token = ?, broadcaster_refresh_token = ?, token_expires_at = ?
                WHERE guild_id = ?
            `, [encryptedToken, encryptedRefresh, expiresAt, config.guild_id]);

            accessToken = newTokens.access_token;
            logger.info(`[TwitchRoleSync] Refreshed token for ${config.broadcaster_twitch_username} (guild ${config.guild_id})`);
        } catch (err) {
            logger.error(`[TwitchRoleSync] Token refresh failed for guild ${config.guild_id}:`, { error: err.message });
            // Only Twitch's own "no" ends the connection. A timeout or an error on their side is over at the next run.
            if (![400, 401, 403].includes(Number(err.response?.status))) return null;
            await pool.execute('UPDATE twitch_role_sync_config SET enabled = 0 WHERE guild_id = ?', [config.guild_id]);
            logSyncDisabled(config, 'Twitch refused to renew the login (it may have been revoked)');
            return null;
        }
    }

    return accessToken;
}

/**
 * What to do about one role of one member.
 *   onTwitch     the linked Twitch account is a moderator (or VIP) of the channel now
 *   trusted      the member signed in to that account, or this server's staff said it is theirs (core/streamer-links.js).
 *                On anything less, a guess from the name above all, a role is never given: it could go to a stranger.
 *   wasOnTwitch  it was one at the last sync, for the same account: a role that rests on a guess is taken back only when Twitch
 *                took it, so nobody loses a role that staff gave them by hand
 * @returns {'add'|'remove'|null}
 */
export function roleChange({ onTwitch, hasRole, trusted, wasOnTwitch }) {
    if (onTwitch) return !hasRole && trusted ? 'add' : null;
    return hasRole && (trusted || wasOnTwitch) ? 'remove' : null;
}

/**
 * Sync VIP/Mod roles for a single guild.
 */
async function syncGuild(config, { guessesEnd = GUESSES_END } = {}) {
    const { guild_id, broadcaster_twitch_id, broadcaster_twitch_username, vip_role_id, mod_role_id } = config;

    if (!vip_role_id && !mod_role_id) return; // Nothing to sync

    const accessToken = await getValidToken(config);
    if (!accessToken) return;

    // Get bot client for this guild
    const botClient = global.botManager?.getClientForGuild(guild_id) || defaultClient;
    const guild = botClient?.guilds?.cache?.get(guild_id);
    if (!guild) {
        logger.warn(`[TwitchRoleSync] Guild ${guild_id} not found in any bot cache`);
        return;
    }

    // Fetch VIP and mod lists from Twitch
    let vipList = [];
    let modList = [];

    try {
        if (vip_role_id) vipList = await getChannelVIPs(broadcaster_twitch_id, accessToken);
        if (mod_role_id) modList = await getChannelModerators(broadcaster_twitch_id, accessToken);
    } catch (err) {
        logger.error(`[TwitchRoleSync] API error for ${broadcaster_twitch_username}:`, { error: err.message });
        return;
    }

    const vipTwitchIds = new Set(vipList.map(v => v.user_id));
    const modTwitchIds = new Set(modList.map(m => m.user_id));

    logger.info(`[TwitchRoleSync] ${broadcaster_twitch_username}: ${vipList.length} VIPs, ${modList.length} mods on Twitch`);

    // Which Twitch account each member is, the surest link first
    const linkMap = new Map(); // discord_user_id → link
    for (const l of await twitchMemberLinks(guild_id)) if (!linkMap.has(l.discord_user_id)) linkMap.set(l.discord_user_id, l);
    const links = Array.from(linkMap.values());

    if (links.length === 0) {
        logger.info(`[TwitchRoleSync] No Discord↔Twitch linked members found for guild ${guild_id}`);
        await pool.execute('UPDATE twitch_role_sync_config SET last_synced = NOW() WHERE guild_id = ?', [guild_id]);
        return;
    }

    logger.info(`[TwitchRoleSync] Found ${links.length} linked members to check`);

    let added = 0, removed = 0, waiting = 0;

    const [last] = await pool.execute('SELECT discord_user_id, twitch_user_id, is_vip, is_mod FROM twitch_role_sync_members WHERE guild_id = ?', [guild_id]);
    const lastSync = new Map(last.map(r => [r.discord_user_id, r]));

    const letGo = guessesEnded(guessesEnd);

    for (const link of links) {
        const member = guild.members.cache.get(link.discord_user_id);
        if (!member) continue; // Not in server
        const dropped = letGo && link.kind === 'guess';   // nobody confirmed it in time (core/twitch-role-sync.js)

        const isVipOnTwitch = vipTwitchIds.has(link.twitch_user_id);
        const isModOnTwitch = modTwitchIds.has(link.twitch_user_id);
        const before = lastSync.get(link.discord_user_id);
        const same = !!before && String(before.twitch_user_id) === link.twitch_user_id;

        try {
            for (const [roleId, onTwitch, was, name] of [[vip_role_id, isVipOnTwitch, before?.is_vip, 'VIP'], [mod_role_id, isModOnTwitch, before?.is_mod, 'Mod']]) {
                if (!roleId) continue;
                const hasRole = member.roles.cache.has(roleId);
                const change = roleChange({ onTwitch: onTwitch && !dropped, hasRole, trusted: link.trusted, wasOnTwitch: same && !!was });
                if (change === 'add') {
                    await member.roles.add(roleId, `Twitch ${name} sync — ${broadcaster_twitch_username}`);
                    added++;
                } else if (change === 'remove') {
                    await member.roles.remove(roleId, dropped ? `Nobody confirmed that they are ${link.twitch_username} on Twitch` : `Lost Twitch ${name} — ${broadcaster_twitch_username}`);
                    removed++;
                } else if (onTwitch && !hasRole) waiting++;   // staff can confirm the link on the Role sync page
            }

            // Update sync cache
            if (dropped) await forgetGuess(guild_id, link.discord_user_id);
            else await pool.execute(`
                INSERT INTO twitch_role_sync_members (guild_id, discord_user_id, twitch_user_id, twitch_username, is_vip, is_mod, last_synced)
                VALUES (?, ?, ?, ?, ?, ?, NOW())
                ON DUPLICATE KEY UPDATE twitch_user_id = VALUES(twitch_user_id), twitch_username = VALUES(twitch_username),
                    is_vip = VALUES(is_vip), is_mod = VALUES(is_mod), last_synced = NOW()
            `, [guild_id, link.discord_user_id, link.twitch_user_id, link.twitch_username, isVipOnTwitch ? 1 : 0, isModOnTwitch ? 1 : 0]);

        } catch (err) {
            // Role hierarchy or permission issue — skip silently
        }

        // Small delay to avoid Discord rate limits
        if (added + removed > 0) await new Promise(r => setTimeout(r, 200));
    }

    // Update last synced
    await pool.execute('UPDATE twitch_role_sync_config SET last_synced = NOW() WHERE guild_id = ?', [guild_id]);

    if (added > 0 || removed > 0) {
        logger.info(`[TwitchRoleSync] Synced ${broadcaster_twitch_username} for ${guild.name}: +${added} -${removed} role changes`);
    }
    if (waiting) logger.debug(`[TwitchRoleSync] ${waiting} role(s) in ${guild_id} wait until the link is confirmed`);
}

/**
 * Run sync for all enabled guilds.
 */
async function runSync() {
    try {
        const [rows] = await pool.execute('SELECT * FROM twitch_role_sync_config WHERE enabled = 1');
        const configs = rows.filter(syncsRoles);
        if (configs.length === 0) return;

        logger.info(`[TwitchRoleSync] Syncing ${configs.length} guild(s)`);

        for (const config of configs) {
            try {
                await syncGuild(config);
            } catch (err) {
                logger.error(`[TwitchRoleSync] Error syncing guild ${config.guild_id}:`, { error: err.message });
            }
            // Delay between guilds
            await new Promise(r => setTimeout(r, 2000));
        }
    } catch (err) {
        logger.error('[TwitchRoleSync] Scheduler error:', { error: err.message });
    }
}

/**
 * Start the Twitch role sync scheduler.
 */
export function startTwitchRoleSyncScheduler(client) {
    defaultClient = client;

    if (schedulerTask) return;

    schedulerTask = cron.schedule('*/15 * * * *', runSync, { name: 'twitch-role-sync' });
    schedulerTask.start();
    logger.info('[TwitchRoleSyncScheduler] Started (every 15 minutes)');

    // Initial sync after 45 seconds (give bots time to load)
    setTimeout(runSync, 45000);
}

export function stopTwitchRoleSyncScheduler() {
    if (schedulerTask) {
        schedulerTask.stop();
        schedulerTask = null;
    }
}

// Export syncGuild for manual "Sync Now" from dashboard
export { syncGuild, runSync, getValidToken };
