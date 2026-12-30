/**
 * Role sync page, "Who are they on Twitch?" (core/twitch-role-sync.js). Mounted at /api/guilds/:guildId/role-guesses.
 *
 *   GET  /          { waiting: [{ userId, twitchId, login, kind, roles, taken, has: [...] | null }], end: 'YYYY-MM-DD' | null }
 *                   roles: what the account is on Twitch; has: which of the synced roles the member has here, null when Discord did not answer
 *   POST /not-same  { userId, twitchId }   { success, stillHas: [...] }
 *
 * Confirm is the address every link made by staff uses: POST /manage/:guildId/twitch-role-sync/link. Both answers take what giving these
 * roles by hand takes, when one of them has staff permissions (refuseSyncedRoles).
 */
import express from 'express';
import logger from '../../../../utils/logger.js';
import { GUESSES_END, notTheSame, roleSyncConfig, syncedRolesOf, waitingGuesses } from '../../../../core/twitch-role-sync.js';
import { refuseSyncedRoles } from '../../../../jobs/twitch-role-sync-scheduler.js';

const router = express.Router({ mergeParams: true });
const guildOf = (id) => global.botManager?.getClientForGuild?.(id)?.guilds?.cache?.get(id) || null;

/** The members with these ids who are in the server now, or null when Discord did not answer. */
async function membersOf(guild, ids) {
    const found = new Map();
    try {
        for (let i = 0; i < ids.length; i += 100) {
            for (const [id, m] of await guild.members.fetch({ user: ids.slice(i, i + 100), time: 10_000 })) found.set(id, m);
        }
        return found;
    } catch {
        return null;
    }
}

router.get('/', async (req, res) => {
    const { guildId } = req.params;
    try {
        const waiting = await waitingGuesses(guildId);
        if (!waiting.length) return res.json({ waiting: [], end: GUESSES_END });
        const [config, members] = await Promise.all([roleSyncConfig(guildId), membersOf(guildOf(guildId), waiting.map((w) => w.userId))]);
        res.json({
            waiting: waiting.filter((w) => !members || members.has(w.userId)).map((w) => ({ ...w, has: members ? syncedRolesOf(config, members.get(w.userId)) : null })),
            end: GUESSES_END,
        });
    } catch (err) {
        logger.error(`[API role-guesses] load failed: ${err.message}`);
        res.status(500).json({ error: 'The list could not be loaded. Try again in a minute.' });
    }
});

router.post('/not-same', async (req, res) => {
    const { guildId } = req.params, userId = String(req.body?.userId || ''), twitchId = String(req.body?.twitchId || '');
    if (!/^\d{15,21}$/.test(userId) || !/^\d{1,20}$/.test(twitchId)) return res.status(400).json({ error: 'That is not a member and a Twitch account.' });
    const guild = guildOf(guildId);
    if (!guild) return res.status(503).json({ error: 'The bot for this server is not connected right now. Try again in a minute.' });
    try {
        const no = await refuseSyncedRoles(guild, req.user?.id);
        if (no) return res.status(403).json({ error: no });
        await notTheSame(guildId, { userId, twitchId });
        logger.info(`[API role-guesses] ${req.user?.id} said in ${guildId} that ${userId} is not Twitch account ${twitchId}`);
        const member = await guild.members.fetch(userId).catch(() => null);
        res.json({ success: true, stillHas: syncedRolesOf(await roleSyncConfig(guildId), member) });
    } catch (err) {
        if (err.code === 'ER_NO_SUCH_TABLE') return res.status(503).json({ error: 'That is not available yet. Try again after the next update.' });
        logger.error(`[API role-guesses] not-same failed: ${err.message}`);
        res.status(500).json({ error: 'That did not work. Try again in a minute.' });
    }
});

export default router;
