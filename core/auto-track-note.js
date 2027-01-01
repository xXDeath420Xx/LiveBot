/*
 * A member's stream was put on a server's list by automatic tracking (events/presenceUpdate.js, core/auto-track-platforms.js):
 * staff did not do it, so it is written down where staff look.
 *
 *   subscriptions.auto_added_at (migration 795)   when; the Streamers page says "Added automatically" by the name
 *   dashboard_changes                              one line in the page's history, under the name "Auto-track"
 *
 * The line names the channel, which the server now announces in public, and not the member. Neither write may stop the tracking, and a
 * database without the column tracks as before.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { recordChange } from './dashboard-changes.js';

const PLATFORM = { twitch: 'Twitch', youtube: 'YouTube', kick: 'Kick' };
/** How the stream came to be known, for the history line. */
const HOW = {
    status: 'the first time Discord showed a member streaming there',
    signin: 'for a member who signed in to that account',
    linked: 'with another account of the same member',
};

/** The history line of one automatic add. */
export function autoAddedSummary({ platform, name, how = 'status' }) {
    return `Added automatically: ${String(name || 'a channel').slice(0, 100)} on ${PLATFORM[platform] || platform}, ${HOW[how] || HOW.status}.`;
}

/**
 * @param {{ guildId: string, streamerId?: number|string, platformUserId?: string, platform: string, name: string,
 *           how?: 'status'|'signin'|'linked' }} added   the row is known by streamerId, or by platform and platformUserId
 * @returns {Promise<boolean>} whether the history line was written
 */
export async function noteAutoAdded({ guildId, streamerId = null, platformUserId = null, platform, name, how = 'status' }, { db = pool, record = recordChange } = {}) {
    try {
        if (streamerId) {
            await db.execute('UPDATE subscriptions SET auto_added_at = NOW() WHERE guild_id = ? AND streamer_id = ? AND auto_added_at IS NULL',
                [String(guildId), streamerId]);
        } else if (platformUserId) {
            await db.execute(
                `UPDATE subscriptions sub JOIN streamers s ON s.streamer_id = sub.streamer_id SET sub.auto_added_at = NOW()
                  WHERE sub.guild_id = ? AND s.platform = ? AND s.platform_user_id = ? AND sub.auto_added_at IS NULL`,
                [String(guildId), platform, String(platformUserId)]);
        }
    } catch (err) {
        if (err?.code !== 'ER_BAD_FIELD_ERROR') logger.warn(`[AutoTrack] The automatic add in ${guildId} was not marked: ${err.message}`, { category: 'streams' });
    }
    try {
        const id = await record({
            guildId, user: { id: null, username: 'Auto-track' }, page: 'streamers', method: 'AUTO', route: 'auto-track',
            summary: autoAddedSummary({ platform, name, how }),
        });
        return id != null;
    } catch (err) {
        logger.warn(`[AutoTrack] The automatic add in ${guildId} was not written to the history: ${err.message}`, { category: 'streams' });
        return false;
    }
}

export default { autoAddedSummary, noteAutoAdded };
