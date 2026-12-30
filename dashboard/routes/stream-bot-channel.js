/*
 * The stream bot's own Twitch commands page moved to Studio Web > Commands (SBOT-37), which has all of it for Twitch and Kick: built-in
 * commands, games, your own commands (imported ones included) and keyword replies. Its addresses lead there:
 *
 *   GET  /stream/bot/commands                → /studio/web/commands#swo
 *   GET  /stream/bot/commands/:channelId     → the same page, opened on that Twitch channel
 *
 * twitchChannelBots: the user's Twitch channels that CertiFried's chat bot serves. The channel must be linked to the user's stream bot
 * profile (linked only from an OAuth sign-in, core/stream-bot/live.js) and have a channel bot row (tokes_channels, platform twitch).
 */
import express from 'express';

const router = express.Router();

/** Studio Web > Commands at your own commands, opened on one channel ({ platform, channelId }) when given. */
export function ownCommandsHref({ platform = 'twitch', channelId = '' } = {}) {
    const id = /^\d{1,20}$/.test(String(channelId)) ? String(channelId) : '';
    return `/studio/web/commands${id ? `?channel=${platform === 'kick' ? 'kick' : 'twitch'}:${id}` : ''}#swo`;
}

/** The user's linked Twitch channels that have a channel bot row: [{ id (tokes row), channelId, name }]. */
export async function twitchChannelBots({ store, db, ownerId }) {
    const profile = await store.getProfileByOwner(ownerId);
    if (!profile) return [];
    const linked = (await store.listChannels(profile.id)).filter((c) => c.platform === 'twitch');
    const out = [];
    for (const c of linked) {
        const [[row]] = await db.execute("SELECT id, channel_id, channel_name FROM tokes_channels WHERE platform = 'twitch' AND channel_id = ?", [String(c.platform_user_id)]);
        if (row) out.push({ id: Number(row.id), channelId: String(row.channel_id), name: row.channel_name || c.login || c.display_name });
    }
    return out;
}

router.get('/stream/bot/commands', (req, res) => res.redirect(ownCommandsHref()));
router.get('/stream/bot/commands/:channelId', (req, res) => res.redirect(ownCommandsHref({ channelId: req.params.channelId })));

export default router;
