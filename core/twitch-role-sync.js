/**
 * The rules of the Twitch role sync (jobs/twitch-role-sync-scheduler.js does the work), above all: what rests on a guess.
 *
 * Until 29 December 2026 the sync also gave the moderator and VIP role on links the bot had made because names are alike. It no longer
 * does, but whoever got a role that way still has it. The Role sync page lists them (partials/manage/role-guesses.ejs), and the overview
 * counts them among the things that need attention (core/settings-agreement.js). Nothing is posted and nobody gets a message.
 *   Confirm        the link becomes one that staff made: POST /manage/:guildId/twitch-role-sync/link
 *   Not the same   the link is forgotten and never offered again (twitch_link_refusals, migration 714), unless the member signs in to that
 *                  account or staff link it by hand
 */
import pool from '../utils/db.js';
import { ROLE_LINK_SOURCES, twitchMemberLinks } from './streamer-links.js';

/**
 * The day the sync lets go of links that are only a guess from the name: it takes back the role that rests on one and forgets the guess.
 * 'YYYY-MM-DD', from 00:00 UTC. null: nothing is taken, the list just waits. The page names the day once there is one.
 */
export const GUESSES_END = null;
export const guessesEnded = (end = GUESSES_END, now = Date.now()) => !!end && now >= Date.parse(end);

/** "Sync roles" is on for this server. Its own switch since migration 639; `enabled` says that the channel is connected. */
export const syncsRoles = (config) => Number(config?.enabled) === 1 && Number(config?.sync_roles ?? 1) === 1;

/** Which of the two synced roles this member has here: 'moderator', 'VIP'. */
export const syncedRolesOf = (config, member) => [[config?.mod_role_id, 'moderator'], [config?.vip_role_id, 'VIP']]
    .filter(([id]) => id && member?.roles?.cache?.has(id)).map(([, name]) => name);

export async function roleSyncConfig(guildId, db = pool) {
    const [[config]] = await db.execute('SELECT * FROM twitch_role_sync_config WHERE guild_id = ?', [String(guildId)]);
    return config || null;
}

const DAY = 86_400_000;

/**
 * The members who count as a moderator or VIP of the Twitch channel only because of a link nobody confirmed.
 * @returns {Promise<Array<{ userId: string, twitchId: string, login: string, kind: 'guess'|'seen'|'streamer', roles: string[], taken: boolean }>>}
 *   roles  'moderator', 'VIP': what the account is on Twitch as of the last sync, where the server has chosen a role for it
 *   taken  another member is linked to that account for certain
 */
export async function waitingGuesses(guildId, db = pool) {
    const config = await roleSyncConfig(guildId, db);
    if (!syncsRoles(config)) return [];
    const [rows] = await db.execute(
        'SELECT discord_user_id, twitch_user_id, twitch_username, is_vip, is_mod, last_synced FROM twitch_role_sync_members WHERE guild_id = ? AND (is_vip = 1 OR is_mod = 1)', [String(guildId)]);
    // The sync writes the row of everybody it finds in the server, every 15 minutes: an older row is of somebody who left.
    const here = rows.filter((r) => new Date(r.last_synced) > Date.now() - DAY);
    if (!here.length) return [];
    const surest = new Map(), owner = new Map();
    for (const l of await twitchMemberLinks(guildId, db)) {
        if (!surest.has(l.discord_user_id)) surest.set(l.discord_user_id, l);
        if (l.trusted) owner.set(l.twitch_user_id, l.discord_user_id);
    }
    return here.map((r) => {
        const link = surest.get(r.discord_user_id);
        const roles = [[config.mod_role_id && r.is_mod, 'moderator'], [config.vip_role_id && r.is_vip, 'VIP']].filter(([is]) => is).map(([, name]) => name);
        if (!link || link.trusted || link.twitch_user_id !== String(r.twitch_user_id) || !roles.length) return null;
        return { userId: r.discord_user_id, twitchId: link.twitch_user_id, login: r.twitch_username || link.twitch_username, kind: link.kind, roles, taken: owner.has(link.twitch_user_id) };
    }).filter(Boolean).sort((a, b) => a.roles[0].localeCompare(b.roles[0]) || String(a.login).localeCompare(String(b.login)));
}

/** "Not the same": this member is not that Twitch account. The link goes and does not come back; a role they have is for staff to decide. */
export async function notTheSame(guildId, { userId, twitchId }, db = pool) {
    const pair = [String(guildId), String(userId), String(twitchId)];
    await db.execute('INSERT IGNORE INTO twitch_link_refusals (guild_id, discord_user_id, twitch_user_id) VALUES (?, ?, ?)', pair);
    await db.execute(
        `DELETE FROM community_twitch_links WHERE guild_id = ? AND discord_user_id = ? AND twitch_user_id = ? AND link_source NOT IN (${ROLE_LINK_SOURCES.map(() => '?').join(', ')})`,
        [...pair, ...ROLE_LINK_SOURCES]);
    await db.execute('DELETE FROM twitch_role_sync_members WHERE guild_id = ? AND discord_user_id = ? AND twitch_user_id = ?', pair);
}

/** The sync lets go of a guess from the name (GUESSES_END): from now on it knows nothing about this member, and touches no role they get later. */
export async function forgetGuess(guildId, userId, db = pool) {
    const who = [String(guildId), String(userId)];
    await db.execute("DELETE FROM community_twitch_links WHERE guild_id = ? AND discord_user_id = ? AND link_source = 'guess'", who);
    await db.execute('DELETE FROM twitch_role_sync_members WHERE guild_id = ? AND discord_user_id = ?', who);
}

export default { GUESSES_END, guessesEnded, syncsRoles, syncedRolesOf, roleSyncConfig, waitingGuesses, notTheSame, forgetGuess };
