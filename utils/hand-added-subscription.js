/**
 * A member someone set up by hand in a server keeps exactly that setup.
 *
 * Staff can route a member's stream to a channel of their choice (a dashboard add, /streamer, a self-promo join,
 * an imported list: tracking_origin 'external' or the older 'unknown'). Automatic tracking (Twitch and YouTube
 * auto-track, the Kick sweep, both cross-pollinate paths) must then add nothing more for that member in that
 * server: each extra subscription is a second announcement of the same person, usually in the auto-track
 * channel rather than the one staff picked (2026-12-24, Maple Hollow: hazelwren is hand-routed to
 * #hall-of-fame, and turning auto-track on added their TikTok to #family-live).
 *
 * Not counted: subscriptions automatic tracking made itself ('member'), so a server that sends each platform to
 * its own channel still gets every platform of an auto-tracked member; team subscriptions, which the team sync
 * owns; and removed ones (departed_at set), which announce nothing.
 */
import pool from './db.js';
import { linkedUserSql } from '../core/streamer-links.js';

/** `linked`: SQL for who a streamer is in that server (core/streamer-links.js linkedUserSql). */
export const handAddedSubscriptionSql = (linked) =>
    `SELECT sub.subscription_id FROM subscriptions sub
     JOIN streamers s ON sub.streamer_id = s.streamer_id
     WHERE sub.guild_id = ? AND ${linked} = ?
       AND sub.tracking_origin <> 'member' AND sub.team_subscription_id IS NULL AND sub.departed_at IS NULL
     LIMIT 1`;

/**
 * Whether this Discord member already has a hand-added subscription in this server.
 * @param {string} guildId
 * @param {string|null} discordUserId  no Discord link means nobody to protect: false
 * @param {{ execute?: Function, linked?: string }} [deps] a pool-like executor and the link's SQL (tests)
 * @returns {Promise<boolean>}
 */
export async function memberHasHandAddedSubscription(guildId, discordUserId, { execute = (...a) => pool.execute(...a), linked = null } = {}) {
    if (!guildId || !discordUserId) return false;
    const [rows] = await execute(handAddedSubscriptionSql(linked || await linkedUserSql()), [String(guildId), String(discordUserId)]);
    return rows.length > 0;
}
