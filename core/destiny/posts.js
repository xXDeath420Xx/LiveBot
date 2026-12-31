/*
 * What the bot does for Destiny 2 without being asked: joins and leaves of the clans, the weekly post, Xûr, the roles
 * of clan members, and the numbers of the leaderboards.
 * Run by jobs/destiny-scheduler.js in one process for all servers.
 */
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { channelProblem } from '../post-previews/index.js';
import { isSetUp, stopsAll } from './bungie.js';
import { forgetMembers, lookAtClan, noteMiss } from './clans.js';
import { dueAccounts, readAccount } from './links.js';
import { clanChangeMessage } from './messages.js';
import { runRoles as lookAtAllRoles } from './roles.js';
import { postWeekIfDue, thisWeek } from './weekly.js';
import { noteVisit, postXurIfDue, xurNow } from './xur.js';

export { refreshDefinitions } from './definitions.js';

const FOR_A_JOB = { maxWait: 30_000 };
const guildOf = (guildId) => globalThis.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId) || null;

/** Post in a channel of a server. Resolves with a sentence when the channel cannot be used; throws when Discord did not take the message. */
export function sender(guildId, { guildFor = guildOf } = {}) {
    return async (channelId, message) => {
        const guild = guildFor(guildId);
        if (!guild) throw new Error('the bot is not connected there');
        const problem = await channelProblem(guild, channelId);
        if (problem) return `Joins and leaves could not be posted: ${problem}.`;
        const channel = guild.channels.cache.get(String(channelId)) ?? await guild.channels.fetch(String(channelId));
        await channel.send(message);
        return null;
    };
}

/** Is Destiny on anywhere, and is there a key? Nothing is asked for otherwise. */
export async function anybodyThere() {
    if (!isSetUp()) return false;
    const [[row]] = await pool.execute('SELECT 1 AS yes FROM destiny_settings WHERE enabled = 1 LIMIT 1');
    return !!row;
}

/**
 * What is not needed any more goes, whether or not anybody has Destiny on or there is a key: who was in a clan whose joins and leaves are not
 * posted, or that could not be looked at for a day, and which week or visit was posted last where that post is off. Switched on again, a
 * post begins like the first time.
 */
export async function forgetWhatIsOff() {
    const [off] = await pool.execute(
        `SELECT c.guild_id, c.clan_id FROM destiny_clans c LEFT JOIN destiny_settings s ON s.guild_id = c.guild_id
          WHERE c.seeded_at IS NOT NULL AND (COALESCE(s.enabled, 0) = 0 OR s.clan_posts = 0 OR c.checked_at IS NULL OR c.checked_at < NOW() - INTERVAL 1 DAY)`);
    for (const c of off) await forgetMembers(c.guild_id, c.clan_id);
    await pool.execute('UPDATE destiny_settings SET last_week = NULL WHERE last_week IS NOT NULL AND (enabled = 0 OR weekly_enabled = 0)');
    await pool.execute('UPDATE destiny_settings SET last_xur = NULL WHERE last_xur IS NOT NULL AND (enabled = 0 OR xur_enabled = 0)');
}

export async function runClans({ guildFor } = {}) {
    await forgetWhatIsOff();
    const [rows] = await pool.execute('SELECT c.*, s.clan_channel_id FROM destiny_clans c JOIN destiny_settings s ON s.guild_id = c.guild_id AND s.enabled = 1 AND s.clan_posts = 1 ORDER BY c.tried_at');
    const done = {};
    for (const row of rows) {
        const send = sender(row.guild_id, { guildFor });
        try {
            const what = await lookAtClan(row, (change) => send(row.clan_channel_id, clanChangeMessage(row.guild_id, change)), FOR_A_JOB);
            done[what] = (done[what] || 0) + 1;
        } catch (err) {
            if (stopsAll(err)) break;
            logger.warn(`[Destiny] ${row.guild_id}: a clan could not be looked at: ${err.message}`);
            await noteMiss(row, err.kind ? err.message : 'The last looks did not work. It is tried again.');
        }
    }
    return done;
}

export async function runWeekly({ guildFor, now } = {}) {
    const [rows] = await pool.execute('SELECT guild_id, weekly_channel_id, last_week FROM destiny_settings WHERE enabled = 1 AND weekly_enabled = 1 AND weekly_channel_id IS NOT NULL');
    if (!rows.length) return {};
    const week = await thisWeek(FOR_A_JOB);
    const done = {};
    for (const row of rows) {
        const what = await postWeekIfDue(row, week, sender(row.guild_id, { guildFor }), { now });
        done[what] = (done[what] || 0) + 1;
    }
    return done;
}

export async function runXur({ guildFor, now } = {}) {
    const [rows] = await pool.execute('SELECT guild_id, xur_channel_id, last_xur FROM destiny_settings WHERE enabled = 1 AND xur_enabled = 1 AND xur_channel_id IS NOT NULL');
    if (!rows.length) return {};
    const xur = await xurNow(FOR_A_JOB);   // an answer that is none ends here: nothing is noted and nothing posted
    const visit = await noteVisit(xur.here, now);
    const done = {};
    for (const row of rows) {
        const what = await postXurIfDue(row, visit, xur, sender(row.guild_id, { guildFor }));
        done[what] = (done[what] || 0) + 1;
    }
    return done;
}

export const runRoles = (options = {}) => lookAtAllRoles({ ...options, ...FOR_A_JOB });

export async function runLinks(limit = 40) {
    let read = 0;
    for (const row of await dueAccounts(limit)) {
        try { await readAccount(row, FOR_A_JOB); read++; } catch (err) {
            if (stopsAll(err)) break;
            logger.warn(`[Destiny] a linked account could not be read: ${err.message}`);
        }
    }
    return read;
}
