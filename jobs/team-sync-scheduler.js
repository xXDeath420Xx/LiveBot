import cron from '../core/schedule.js';
import logger from '../utils/logger.js';
import { checkTeams } from '../core/stream-checker.js';
import { hourlyMinute } from '../utils/stagger.js';

// Not at :00: other hourly jobs start there (ops audit 2026-11-22).
export const TEAM_SYNC_MINUTE = hourlyMinute('team-sync');

let schedulerTask = null;
let isSyncing = false;

/**
 * Sync every tracked team once (core/stream-checker.js). Run by the scheduler and by /admin teamsync all.
 * @returns {Promise<{success: boolean, message: string, results: Array<{guildId: string, team: string, success: boolean, message: string|null}>}>}
 */
export async function syncAllTeams() {
    if (isSyncing) {
        logger.warn('[Team Sync] Sync already in progress, skipping', { category: 'team-sync' });
        return { success: false, message: 'Team sync already in progress', results: [] };
    }

    isSyncing = true;
    const startTime = Date.now();
    try {
        const results = await checkTeams();
        const duration = ((Date.now() - startTime) / 1000).toFixed(2);
        const successCount = results.filter(r => r.success).length;
        logger.info(`[Team Sync] ${successCount}/${results.length} teams synced in ${duration}s`, { category: 'team-sync' });
        return { success: true, message: `Synced ${successCount} of ${results.length} teams in ${duration}s`, results };
    } catch (error) {
        logger.error('[Team Sync] Critical error during global sync:', { error: error.message, category: 'team-sync' });
        return { success: false, message: error.message, results: [] };
    } finally {
        isSyncing = false;
    }
}

/**
 * Start the team sync scheduler
 * Runs every hour to sync Twitch team members
 */
export function startTeamSyncScheduler(client) {
    if (schedulerTask) {
        logger.warn('[Team Sync Scheduler] Scheduler is already running', { category: 'team-sync' });
        return;
    }

    // Run every hour at TEAM_SYNC_MINUTE past
    schedulerTask = cron.schedule(`${TEAM_SYNC_MINUTE} * * * *`, async () => {
        logger.info('[Team Sync Scheduler] Running scheduled team sync', { category: 'team-sync' });
        await syncAllTeams();
    }, { name: 'team-sync' });

    logger.info(`[Team Sync Scheduler] Scheduler started (every hour at :${String(TEAM_SYNC_MINUTE).padStart(2, '0')})`, { category: 'team-sync' });

    // Live boards (one self-updating "who is live" message per team that has a board channel).
    import('../core/team-live-board.js')
        .then(m => m.startTeamLiveBoards())
        .catch(e => logger.error(`[Team Sync Scheduler] live boards failed to start: ${e.message}`, { category: 'team-sync' }));

    // Run initial sync after 2 minutes to let all bots initialize
    setTimeout(async () => {
        logger.info('[Team Sync Scheduler] Running initial team sync', { category: 'team-sync' });
        await syncAllTeams();
    }, 120000);
}

/**
 * Stop the team sync scheduler
 */
export function stopTeamSyncScheduler() {
    import('../core/team-live-board.js').then(m => m.stopTeamLiveBoards()).catch(() => {});
    if (schedulerTask) {
        schedulerTask.stop();
        schedulerTask = null;
        logger.info('[Team Sync Scheduler] Scheduler stopped', { category: 'team-sync' });
    } else {
        logger.warn('[Team Sync Scheduler] No scheduler running to stop', { category: 'team-sync' });
    }
}
