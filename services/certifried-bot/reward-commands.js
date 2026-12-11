/**
 * Reward commands for the channel bot (core/stream-bot/channel-basics/reward-commands.js): the handler wired to the shared db pool's
 * redemption counts, and the loader command-registry.js calls when no regular command matches. A remembered reward list that is
 * missing or old is refreshed in the background through the stream bot (allRewards on the Stream bot grant).
 */
import { makeRewardCommandHandler, rewardCommandsFor, refreshRewards } from '../../core/stream-bot/channel-basics/reward-commands.js';

let counts = null;
async function redemptionCounts() {
    if (!counts) {
        const [{ createRedemptionCounts }, { default: db }] = await Promise.all([import('../../core/twitch-redemption-counts.js'), import('../../utils/db.js')]);
        counts = createRedemptionCounts({ db });
    }
    return counts;
}

export const rewardCommandHandler = makeRewardCommandHandler({
    async forViewer(b, who, opts) { return (await redemptionCounts()).forViewer(b, who, opts); },
    async rewardTotal(b, rewardId, opts) { return (await redemptionCounts()).rewardTotal(b, rewardId, opts); },
});

/** Background refresh of one channel's reward list (best effort; at most once a minute per channel inside refreshRewards). */
async function refreshFor(channelId) {
    const sb = await (await import('../../core/stream-bot/index.js')).getStreamBot();
    const [p] = await sb.store.profilesForChannel('twitch', String(channelId));
    if (!p?.profileId) return;
    await refreshRewards({ store: sb.store, twitch: sb.control?.twitch, profileId: p.profileId, broadcasterId: String(channelId) });
}

/** channel: the tokes_channels row ({ id, platform, channel_id }). null when off, not Twitch, or unreadable. */
export async function loadRewardCommands(db, channel, feats) {
    return rewardCommandsFor({ db, channel, feats, refresh: () => refreshFor(channel.channel_id) });
}
