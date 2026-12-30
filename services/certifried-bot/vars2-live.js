/*
 * Variable pack 2 wired to the running bot (services/certifried-bot/vars2.js has the rules and the tests). Every lookup is lazy
 * (only for tokens a reply uses) and cached briefly in vars2.js.
 *   chatters / chatter   the channel bot's in-memory list of who chatted (giveaway.js; never stored)
 *   followed_on          GET /helix/channels/followers on the streamer's Stream bot grant (moderator:read:followers)
 *   created_on, emotes   app token (utils/platforms/twitch.js)
 *   games                twitch_category_rank_snapshots (the analytics cron's category samples) since the stream started
 *   downtime             stream_highlight_streams (the stream bot's stream lifecycle)
 *   youtube_latest       the public RSS feed of the profile's linked YouTube channel (no API quota)
 *   lastfm               the streamer's own verified Last.fm link (lastfm_accounts) and LASTFM_API_KEY
 *   charity, queue       Helix on the streamer's grant (channel:read:charity; channel:read:redemptions)
 *   session              this stream's numbers (core/stream-bot/stream-numbers.js)
 */
import { createVars2 } from './vars2.js';

const sbOf = async () => (await import('../../core/stream-bot/index.js')).getStreamBot();
const poolOf = async () => (await import('../../utils/db.js')).default;

async function rssLatest(channelId) {
    if (!/^UC[A-Za-z0-9_-]{22}$/.test(String(channelId))) return null;
    const { safeFetch } = await import('../../utils/safe-fetch.js');
    const r = await safeFetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`, { accept: 'application/atom+xml, text/xml;q=0.9' });
    if (r?.status !== 200) return null;
    const text = String(r.text || '');
    const entry = text.split('<entry>')[1];
    if (!entry) return null;
    const id = (entry.match(/<yt:videoId>([A-Za-z0-9_-]{6,20})<\/yt:videoId>/) || [])[1];
    const title = (entry.match(/<title>([^<]{0,200})<\/title>/) || [])[1] || '';
    const unesc = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    return id ? { title: unesc(title), url: `https://youtu.be/${id}` } : null;
}

export const liveVars2 = createVars2({
    async profileFor(platform, channelId) { const [p] = await (await sbOf()).store.profilesForChannel(platform, channelId); return p?.profileId || null; },
    async recentChatters(channelRowId, minutes) { return (await import('./giveaway.js')).giveaways.recentChatters(channelRowId, minutes); },
    async followedAt({ profileId, userId }) {
        const sb = await sbOf();
        const tw = sb.control?.twitch;
        if (!tw) return null;
        return tw.followedAt(profileId, userId);
    },
    async twitchUser(id) { return (await import('../../utils/platforms/twitch.js')).getTwitchUser(String(id)); },
    async streamInfo({ platform, channelId }) { return (await sbOf()).streamInfo.get({ profileId: null, platform, channelId }); },
    async categorySamples(broadcasterId, sinceIso) {
        const since = Number.isFinite(Date.parse(sinceIso)) ? new Date(Date.parse(sinceIso)) : new Date(Date.now() - 12 * 3600_000);
        const [rows] = await (await poolOf()).query('SELECT recorded_at, game_name FROM twitch_category_rank_snapshots WHERE broadcaster_id = ? AND recorded_at >= ? ORDER BY recorded_at LIMIT 500', [String(broadcasterId), since]);
        return rows.map((r) => ({ at: new Date(r.recorded_at).toISOString(), game: r.game_name }));
    },
    async lastStreamEnd(profileId) {
        const [rows] = await (await poolOf()).query('SELECT ended_at FROM stream_highlight_streams WHERE profile_id = ? AND ended_at IS NOT NULL ORDER BY ended_at DESC LIMIT 1', [Number(profileId)]);
        return rows[0]?.ended_at ? new Date(rows[0].ended_at).toISOString() : null;
    },
    async commandReply(channelRowId, name, ctx) {
        const [rows] = await (await poolOf()).query('SELECT response FROM tokes_custom_commands WHERE channel_id = ? AND command_name = ? AND is_enabled = 1', [Number(channelRowId), name]);
        if (!rows[0]) return '';
        const { renderCommandReply } = await import('./command-reply.js');
        return renderCommandReply(rows[0].response, ctx);
    },
    async emotes(platform, channelId) {
        if (platform !== 'twitch') return [];
        const [{ default: axios }, { getAccessToken }] = await Promise.all([import('axios'), import('../../utils/platforms/twitch.js')]);
        const token = await getAccessToken();
        const r = await axios.get('https://api.twitch.tv/helix/chat/emotes', { params: { broadcaster_id: String(channelId) }, timeout: 10_000,
            headers: { 'Client-ID': process.env.TWITCH_CLIENT_ID, Authorization: `Bearer ${token}` } });
        return (r.data?.data || []).map((e) => e.name).filter(Boolean);
    },
    async youtubeLatest(profileId) {
        const yt = (await (await sbOf()).store.listChannels(profileId)).find((c) => c.platform === 'youtube');
        return yt ? rssLatest(yt.platform_user_id) : null;
    },
    async lastfmNow(profileId) {
        if (!process.env.LASTFM_API_KEY) return null;
        const sb = await sbOf();
        const p = await sb.store.getProfile(profileId);
        if (!p?.ownerDiscordId) return null;
        const { verifiedLastfmName } = await import('../../handlers/music/lastfm.js');
        const name = await verifiedLastfmName(await poolOf(), String(p.ownerDiscordId));
        if (!name) return null;
        const { default: LastFM } = await import('../../utils/services/lastfm-api.js');
        const t = (await new LastFM().getRecentTracks(name, 1))?.[0];
        if (!t) return null;
        const artist = t.artist?.['#text'] || t.artist?.name || '';
        return `${t['@attr']?.nowplaying === 'true' ? '' : 'last played: '}${artist ? `${artist} - ` : ''}${t.name || ''}`.trim();
    },
    async charity(profileId) {
        const sb = await sbOf();
        const { data } = await sb.helix.call(profileId, 'GET', '/charity/campaigns', { query: (me) => ({ broadcaster_id: me.userId }), need: ['channel:read:charity'] });
        return data?.data?.[0] || null;
    },
    async sessionValue(profileId, name) {
        const [sb, { sessionValues, sessionValue }] = await Promise.all([sbOf(), import('../../core/stream-bot/stream-numbers.js')]);
        return sb.numbers ? sessionValue(sessionValues(await sb.numbers.of(profileId)), name) : '';
    },
    async queuePosition(profileId, userId) {
        const sb = await sbOf();
        const { data: rewards } = await sb.helix.call(profileId, 'GET', '/channel_points/custom_rewards', { query: (me) => ({ broadcaster_id: me.userId, only_manageable_rewards: 'true' }), need: ['channel:read:redemptions'] });
        const all = [];
        for (const r of (rewards?.data || []).slice(0, 10)) {
            const { data } = await sb.helix.call(profileId, 'GET', '/channel_points/custom_rewards/redemptions',
                { query: (me) => ({ broadcaster_id: me.userId, reward_id: r.id, status: 'UNFULFILLED', sort: 'OLDEST', first: 50 }), need: ['channel:read:redemptions'] });
            for (const x of data?.data || []) all.push({ user: String(x.user_id), at: Date.parse(x.redeemed_at) || 0 });
        }
        all.sort((a, b) => a.at - b.at);
        const i = all.findIndex((x) => x.user === String(userId));
        return { position: i >= 0 ? i + 1 : 0, total: all.length };
    },
});

export default liveVars2;
