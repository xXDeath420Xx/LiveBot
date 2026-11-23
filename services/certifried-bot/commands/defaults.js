/**
 * Wave A ready-made commands (!uptime !game !title !followage !accountage !lurk !commands) for the channel bot. The logic and the
 * default reply texts are in core/stream-bot/channel-basics/defaults.js; this file wires them to the running stream bot:
 *   stream info   the stream bot's 60 s cache (Twitch with the app token, Kick with the app token)
 *   title / game  the streamer's own Stream bot grant (Twitch, channel:manage:broadcast) or the Kick channel bot sign-in
 *   follow age    GET /helix/channels/followers?broadcaster_id&user_id on the streamer's grant (moderator:read:followers)
 *   account age   GET /helix/users (app token)
 * Rows: migrations/503_wave_a_channel_basics.js. They start off in every channel (command-registry.js DEFAULT_KEYS).
 */
import { makeDefaultHandlers } from '../../../core/stream-bot/channel-basics/defaults.js';
import { pageUrlFor } from '../../../core/stream-bot/channel-basics/public-page.js';

const BASE = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');
const sbOf = async () => (await import('../../../core/stream-bot/index.js')).getStreamBot();

/** The grant must be the channel's own account, or a title change would land on another channel. */
async function ownGrant(sb, profileId, channelId) {
    const g = await sb.store.getTwitchGrant(profileId);
    if (!g) throw Object.assign(new Error('no grant'), { code: 'no_grant' });
    if (g.status !== 'active') throw Object.assign(new Error('needs reauth'), { code: 'needs_reauth' });
    if (String(g.twitch_user_id) !== String(channelId)) throw Object.assign(new Error('The stream bot\'s Twitch grant is for another account. The streamer can reconnect Twitch on CertiFried as this channel.'), { code: 'other_account' });
}

export const defaultHandlers = makeDefaultHandlers({
    async streamInfo({ platform, channelId }) { return (await sbOf()).streamInfo.get({ profileId: null, platform, channelId }); },
    async profileFor(platform, channelId) { const [p] = await (await sbOf()).store.profilesForChannel(platform, channelId); return p?.profileId || null; },
    async setTitle({ platform, channelId, profileId, text }) {
        const sb = await sbOf();
        let r;
        if (platform === 'kick') r = await sb.kick.setTitle(channelId, text);
        else { await ownGrant(sb, profileId, channelId); r = await sb.helix.setTitle(profileId, text); }
        sb.streamInfo.forget(platform, channelId);
        return r;
    },
    async setCategory({ platform, channelId, profileId, text }) {
        const sb = await sbOf();
        let r;
        if (platform === 'kick') r = await sb.kick.setCategory(channelId, text);
        else { await ownGrant(sb, profileId, channelId); r = await sb.helix.setCategory(profileId, text); }
        sb.streamInfo.forget(platform, channelId);
        return r;
    },
    async followedAt({ profileId, userId, channelId }) {
        const sb = await sbOf();
        await ownGrant(sb, profileId, channelId);
        const tw = sb.control?.twitch;
        if (!tw) throw new Error('CertiFried is still starting');
        return tw.followedAt(profileId, userId);
    },
    async twitchUser(loginOrId) { return (await import('../../../utils/platforms/twitch.js')).getTwitchUser(String(loginOrId)); },
    async listCommands(channelRowId, prefix) {
        const { getAvailableCommands } = await import('../command-registry.js');
        const list = await getAvailableCommands(channelRowId);
        return list.filter((c) => !c.modOnly).map((c) => `${prefix}${c.key}`).sort();
    },
    async pageUrl(platform, channelId) { return pageUrlFor((await sbOf()).store, platform, channelId, BASE); },
});

export default defaultHandlers;
