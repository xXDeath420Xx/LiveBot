/**
 * Wave A ready-made commands (!uptime !game !title !followage !accountage !lurk !commands) for the channel bot. The logic and the
 * default reply texts are in core/stream-bot/channel-basics/defaults.js; this file wires them to the running stream bot:
 *   stream info   the stream bot's 60 s cache (Twitch with the app token, Kick with the app token)
 *   title / game  the streamer's own Stream bot grant (Twitch, channel:manage:broadcast) or the Kick channel bot sign-in
 *   follow age    GET /helix/channels/followers?broadcaster_id&user_id on the streamer's grant (moderator:read:followers)
 *   account age   GET /helix/users (app token)
 * Rows: migrations/503_wave_a_channel_basics.js. They start off in every channel (command-registry.js DEFAULT_KEYS).
 * !redeems (migration 529): rewards / forViewer of core/twitch-redemption-counts.js on the shared db pool.
 * Wave G fun defaults pack (!8ball !lovemeter !vanish !winner !emotes; rows: migrations/510_wave_g_economy.js), also off:
 *   vanish        a 1-second timeout of the viewer who asked, on the streamer's own grant (moderator:manage:banned_users)
 *   winner        a random chatter of the last 15 minutes (the channel bot's own in-memory list, services/certifried-bot/giveaway.js)
 *   emotes        GET /helix/chat/emotes?broadcaster_id (app token)
 */
import { makeDefaultHandlers } from '../../../core/stream-bot/channel-basics/defaults.js';
import { pageUrlFor } from '../../../core/stream-bot/channel-basics/public-page.js';

const BASE = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');
const sbOf = async () => (await import('../../../core/stream-bot/index.js')).getStreamBot();

let counts = null;
async function redemptionCounts() {
    if (!counts) {
        const [{ createRedemptionCounts }, { default: db }] = await Promise.all([import('../../../core/twitch-redemption-counts.js'), import('../../../utils/db.js')]);
        counts = createRedemptionCounts({ db });
    }
    return counts;
}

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
        return list.filter((c) => !c.modOnly && !c.broadcasterOnly).map((c) => `${prefix}${c.key}`).sort();
    },
    async pageUrl(platform, channelId) { return pageUrlFor((await sbOf()).store, platform, channelId, BASE); },
    // Wave G fun defaults pack (!vanish, !winner, !emotes).
    async timeoutUser({ profileId, channelId, userId, seconds, reason }) {
        const sb = await sbOf();
        await ownGrant(sb, profileId, channelId);
        if (!sb.control?.twitch?.ban) throw new Error('CertiFried is still starting');
        await sb.control.twitch.ban(profileId, { userId: String(userId), seconds, reason });
        return { ok: true };
    },
    // !redeems: per-viewer channel point counts through the shared module (same rules as the dashboard and /redeems).
    async redemptionRewards(channelId, opts) { return (await redemptionCounts()).rewards(channelId, opts); },
    async viewerRedemptions(channelId, who, opts) { return (await redemptionCounts()).forViewer(channelId, who, opts); },
    async recentChatters(channelRowId, minutes) { return (await import('../giveaway.js')).giveaways.recentChatters(channelRowId, minutes); },
    async channelEmotes(platform, channelId) {
        if (platform !== 'twitch' || !/^\d{1,20}$/.test(String(channelId))) return [];
        const [{ default: axios }, { getAccessToken }] = await Promise.all([import('axios'), import('../../../utils/platforms/twitch.js')]);
        const token = await getAccessToken();
        const r = await axios.get('https://api.twitch.tv/helix/chat/emotes', { params: { broadcaster_id: String(channelId) }, timeout: 10_000,
            headers: { 'Client-ID': process.env.TWITCH_CLIENT_ID, Authorization: `Bearer ${token}` } });
        return (r.data?.data || []).map((e) => e.name).filter(Boolean);
    },
});

export default defaultHandlers;
