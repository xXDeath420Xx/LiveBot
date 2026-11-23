import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { syncTwitchTeam } from './team-sync.js';
import { runStaggered } from '../utils/stagger.js';

const TEAM_GAP_MS = Math.max(0, Number(process.env.TEAM_SYNC_TEAM_GAP_MS ?? 50));

async function checkTeams(client) {
    logger.info('[Team Sync] ---> Starting hourly team sync @ ' + new Date().toLocaleTimeString(), { category: 'team-sync' });
    let connection;
    try {
        connection = await pool.getConnection();
        const [teamSubscriptions] = await connection.execute('SELECT id FROM twitch_teams');
        if (teamSubscriptions && teamSubscriptions.length > 0) {
            // One team at a time with an event-loop yield in between (was: every team at once, which stalled the
            // loop for ~0.9 s at :00 with ~27 bots). Teams of one bot share its Twitch rate limit anyway.
            await runStaggered(teamSubscriptions, (team) => syncTwitchTeam(team.id, client), { gapMs: TEAM_GAP_MS });
        }
    } catch (error) {
        logger.error('[Team Sync] CRITICAL ERROR in checkTeams:', { error });
    } finally {
        if (connection) connection.release();
        logger.info('[Team Sync] ---> Finished hourly team sync.', { category: 'team-sync' });
    }
}

export { checkTeams };
