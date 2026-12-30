import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { syncTwitchTeam } from './team-sync.js';
import { runStaggered } from '../utils/stagger.js';

const TEAM_GAP_MS = Math.max(0, Number(process.env.TEAM_SYNC_TEAM_GAP_MS ?? 50));

/**
 * Every tracked Twitch team, once, through the bot that serves the team's server (that bot sees its members and posts in its
 * server log). Until 2026-12-29 every one of ~49 bots went through every team, 245 questions to Twitch an hour for 5 teams.
 * One team at a time with an event-loop yield in between.
 * -> [{ guildId, team, success, message }]
 */
async function checkTeams({ sync = syncTwitchTeam } = {}) {
    const [teams] = await pool.execute('SELECT id, guild_id, team_name FROM twitch_teams');
    const done = await runStaggered(teams, (team) => sync(team.id, global.botManager?.getClientForGuild?.(String(team.guild_id)) || null), { gapMs: TEAM_GAP_MS });
    return teams.map((team, i) => {
        const { value, reason } = done[i];
        if (reason) logger.error(`[Team Sync] ${team.team_name} failed:`, { error: reason.message, guildId: team.guild_id, category: 'team-sync' });
        return { guildId: String(team.guild_id), team: team.team_name, success: !reason && value?.success !== false, message: reason?.message || value?.message || null };
    });
}

export { checkTeams };
