import express from 'express';
import BuyMeACoffeeManager from '../../../../core/buymeacoffee-manager.js';
import { getConfig, isEnabledValue } from '../../../../core/feature-config.js';
import logger from '../../../../utils/logger.js';
import { botGuild, liveMember, postableChannels, sharedServers } from '../../../services/member-channels.js';

/**
 * User-scoped Buy Me a Coffee API.
 *
 * Every endpoint operates ONLY on req.user.id (the logged-in Discord user),
 * so a user can never touch another user's row. Gated by the global
 * `apiCheckAuth` (login required) applied in routes/api/index.js — NO
 * guild-admin gating, because this is a per-USER resource, not per-guild.
 *
 * Scope: link, unlink, and where the caller's own supporters are announced, with the rule of
 * /creator buymeacoffee announce: only a channel the caller can write in themselves.
 *
 * The manager methods used here only need DB + an HTTP fetch (no Discord client),
 * so `new BuyMeACoffeeManager(null)` is safe.
 */
const router = express.Router();

// Manager with no Discord client — these methods never dereference this.client.
const bmc = new BuyMeACoffeeManager(null);

/** Channels of a server the caller can write in, or { status, error } when they may not choose one there. */
async function channelsFor(guildId, userId) {
    const guild = /^\d{15,25}$/.test(guildId) ? botGuild(guildId) : null;
    if (!guild) return { status: 404, error: 'The bot is not in that server.' };
    const member = await liveMember(guild, userId);
    if (!member) return { status: 403, error: 'You are not in that server.' };
    return {
        channels: [...postableChannels(guild, member).values()].filter((c) => c.type === 0 || c.type === 5)
            .sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0)).map((c) => ({ id: String(c.id), name: String(c.name) })),
    };
}

/** One of the caller's servers as the page shows it: names, not ids. */
function targetView(t, user) {
    const guild = botGuild(String(t.guild_id));
    return {
        guild_id: String(t.guild_id),
        guild_name: guild?.name || user.guilds?.find((g) => String(g.id) === String(t.guild_id))?.name || null,
        channel_id: String(t.channel_id),
        channel_name: guild?.channels?.cache?.get(String(t.channel_id))?.name || null,
        enabled: Number(t.enabled) !== 0,
        show_names: Number(t.show_names) !== 0,
        show_amounts: Number(t.show_amounts) !== 0,
    };
}

// GET / → link status, where the caller's supporters are announced, and the servers they can choose from.
router.get('/', async (req, res) => {
    try {
        const status = await bmc.getUserStatus(req.user.id);
        res.json({
            linked: status.linked,
            accountId: status.accountId,
            keyRejectedAt: status.keyRejectedAt || null,
            targets: (status.targets || []).map((t) => targetView(t, req.user)),
            servers: sharedServers(req.user),
        });
    } catch (error) {
        logger.error('[API /me/buymeacoffee GET] Error', { userId: req.user.id, error: error.message });
        res.status(500).json({ error: 'Failed to load Buy Me a Coffee status.' });
    }
});

// POST /link { apiKey } → validate + store (encrypted) the caller's read-only key.
router.post('/link', async (req, res) => {
    const apiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
    if (!apiKey) {
        return res.status(400).json({ error: 'Provide your Buy Me a Coffee read-only API key.' });
    }
    try {
        const { accountId } = await bmc.linkUser(req.user.id, apiKey);
        res.json({ ok: true, accountId });
    } catch (error) {
        // linkUser throws a clear, user-facing Error on an invalid/unreachable key.
        res.status(400).json({ error: error.message || 'Could not link that API key.' });
    }
});

// DELETE /link → remove the caller's link AND all of their announce targets.
router.delete('/link', async (req, res) => {
    try {
        await bmc.unlinkUser(req.user.id);
        res.json({ ok: true });
    } catch (error) {
        logger.error('[API /me/buymeacoffee DELETE] Error', { userId: req.user.id, error: error.message });
        res.status(500).json({ error: 'Failed to unlink Buy Me a Coffee.' });
    }
});

// GET /servers/:guildId/channels → where the caller can announce in that server.
router.get('/servers/:guildId/channels', async (req, res) => {
    try {
        const found = await channelsFor(req.params.guildId, req.user.id);
        if (found.error) return res.status(found.status).json({ error: found.error });
        res.json({ channels: found.channels });
    } catch (error) {
        logger.error('[API /me/buymeacoffee channels] Error', { userId: req.user.id, error: error.message });
        res.status(500).json({ error: 'The channels could not be loaded.' });
    }
});

// PUT /servers/:guildId { channel_id, show_names, show_amounts } → announce there; { enabled: false } → stop.
router.put('/servers/:guildId', async (req, res) => {
    const { guildId } = req.params;
    const body = req.body || {};
    try {
        if (body.enabled === false) {
            await bmc.stopAnnounce(req.user.id, guildId);
            return res.json({ ok: true });
        }
        const found = await channelsFor(guildId, req.user.id);
        if (found.error) return res.status(found.status).json({ error: found.error });
        const channelId = String(body.channel_id || '');
        if (!found.channels.some((c) => c.id === channelId)) return res.status(400).json({ error: 'Choose a channel you can write in yourself.' });
        const server = await getConfig('buymeacoffee', guildId);
        if ('enabled' in server && !isEnabledValue(server.enabled)) return res.status(403).json({ error: 'This server has Buy Me a Coffee switched off.' });
        if (!(await bmc.getLink(req.user.id))) return res.status(400).json({ error: 'Link your account first.' });

        await bmc.setAnnounce(req.user.id, guildId, channelId, req.user.id);
        await bmc.changeAnnounce(req.user.id, guildId, { show_names: body.show_names === false ? 0 : 1, show_amounts: body.show_amounts === false ? 0 : 1 });
        res.json({ ok: true });
    } catch (error) {
        logger.error('[API /me/buymeacoffee announce] Error', { userId: req.user.id, error: error.message });
        res.status(500).json({ error: 'That could not be saved. Try again in a minute.' });
    }
});

export default router;
