/*
 * Members of a server who are live on Twitch and whom the server does not follow yet.
 *
 * "Rescan live" (dashboard, /livecheck, /subs rescan) asked only about streamers on the server's list. A server with an empty list heard
 * "0", with its owner live at that moment (30 December 2026). The scan now names those members, and staff decide: nobody is added here.
 *
 * Who counts: the Twitch account Discord showed a member streaming on in THIS server, or the one they or staff linked here
 * (community_twitch_links; a match by name alone, 'guess', does not count). Whether they are live is Twitch's answer, never Discord's.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { liveStreams } from '../utils/platforms/twitch.js';
import { findBlockedStreamer, isDiscordUserBlocked } from './streamer-blocklist.js';
import { rescanGuildStreamers } from './stream-manager.js';
import { requestAutoTrackScan } from '../events/presenceUpdate.js';

/** How long the bot gets to write down whom Discord shows streaming (it may be another process). */
export const LOOK_MS = 5000;

// Anybody with a row here is left out, paused and removed ones too: the page has its own buttons for those.
const LINKED = `SELECT l.discord_user_id, l.twitch_username, l.twitch_user_id FROM community_twitch_links l
  WHERE l.guild_id = ? AND l.link_source <> 'guess'
    AND NOT EXISTS (SELECT 1 FROM subscriptions sub JOIN streamers s ON s.streamer_id = sub.streamer_id
                     WHERE sub.guild_id = l.guild_id AND s.platform = 'twitch' AND (s.platform_user_id = l.twitch_user_id OR s.username = l.twitch_username))`;

/** Which of these people are in the server, or null when that cannot be asked right now. */
async function membersHere(guild, ids) {
    if (!guild?.members?.fetch) return null;
    const here = new Map();
    for (let i = 0; i < ids.length; i += 100) {
        const found = await guild.members.fetch({ user: ids.slice(i, i + 100) }).catch(() => null);
        if (!found) return null;
        for (const [id, m] of found) here.set(String(id), m.displayName || m.user?.username || null);
    }
    return here;
}

/**
 * @returns {Promise<{ known: number, noAnswer: number, live: Array<{ userId: string, name: string|null, login: string, title: string, game: string, viewers: number }> }>}
 *   known: members with a Twitch account who are not followed. noAnswer: those Twitch said nothing about.
 */
export async function liveMembersNotFollowed(guildId, guild, { db = pool, ask = liveStreams, blocked = findBlockedStreamer, userBlocked = isDiscordUserBlocked } = {}) {
    const [rows] = await db.execute(LINKED, [String(guildId)]);
    const here = rows.length ? await membersHere(guild, rows.map((r) => String(r.discord_user_id))) : null;
    const linked = here ? rows.filter((r) => here.has(String(r.discord_user_id))) : rows;
    if (!linked.length) return { known: 0, noAnswer: 0, live: [] };

    const answers = await ask(linked.map((r) => ({ username: r.twitch_username, platform_user_id: r.twitch_user_id })));
    const live = [];
    let noAnswer = 0;
    for (const r of linked) {
        const login = r.twitch_username.toLowerCase();
        if (!answers.has(login)) { noAnswer++; continue; }
        const stream = answers.get(login);
        if (!stream || live.some((x) => x.login === login)) continue;
        if (await blocked(guildId, { platform: 'twitch', platformUserId: r.twitch_user_id, username: login }) || await userBlocked(guildId, r.discord_user_id)) continue;
        live.push({ userId: String(r.discord_user_id), name: here?.get(String(r.discord_user_id)) || null, login, title: stream.title || '', game: stream.game_name || '', viewers: Number(stream.viewer_count) || 0 });
    }
    live.sort((a, b) => b.viewers - a.viewers);
    return { known: linked.length, noAnswer, live };
}

/** The whole scan: the streamers on the list, then the members who are not on it. The second part failing never loses the first. */
export async function rescanServer(guildId, guild, { fresh = true, lookMs = LOOK_MS, rescan = rescanGuildStreamers, look = requestAutoTrackScan, members = liveMembersNotFollowed } = {}) {
    const asked = Date.now();
    look(guildId);
    const result = await rescan(guildId, { fresh });
    const left = lookMs - (Date.now() - asked);
    if (left > 0) await new Promise((r) => setTimeout(r, left));
    try { result.members = await members(guildId, guild); }
    catch (err) {
        logger.warn(`[LiveMembers] Members of ${guildId} could not be checked: ${err.message}`, { category: 'streams' });
        result.members = null;
    }
    return result;
}

/** The lines for the slash commands. */
export function membersText(members) {
    if (!members) return 'Members who are not on the list could not be checked this time.';
    if (!members.live.length) return '';
    const shown = members.live.slice(0, 15).map((m) => `\u2022 <@${m.userId}>: [${m.login}](https://twitch.tv/${m.login})`);
    if (members.live.length > shown.length) shown.push(`and ${members.live.length - shown.length} more`);
    return shown.join('\n');
}
