import cron from '../core/schedule.js';
import logger from '../utils/logger.js';
import { dbStore, refreshPresetPanel } from '../core/timezone-roles.js';

let task = null;
let initialTimer = null;
let running = false;

/**
 * Keep the time zone roles dropdowns current: every 10 minutes each installed preset's options get the
 * zone's current UTC offset and local time (core/timezone-roles.js refreshPresetPanel), and the posted
 * panel is edited in place. Offsets change at DST switches; the local time changes all the time.
 *
 * Clients are resolved per guild from global.botManager, so one schedule covers the main bot and every
 * custom bot (as jobs/fourtwenty-panel-scheduler.js does).
 */
export async function refreshAllTimezonePanels() {
    if (running) return;
    running = true;
    try {
        const presets = await dbStore().listPresets();
        for (const p of presets) {
            const botClient = global.botManager?.getClientForGuild?.(p.guild_id);
            if (!botClient) continue;
            const live = await refreshPresetPanel({ guildId: p.guild_id, botClient }).catch(err => {
                logger.warn(`[TimezoneRoles] Refresh failed for ${p.guild_id}: ${err.message}`);
                return 'failed';
            });
            if (live !== 'updated') logger.debug?.(`[TimezoneRoles] ${p.guild_id}: ${live}`);
        }
    } catch (err) {
        logger.warn(`[TimezoneRoles] Refresh pass failed: ${err.message}`);
    } finally {
        running = false;
    }
}

// eslint-disable-next-line no-unused-vars
export function startTimezoneRolesRefresh(client) {
    if (task) return;
    task = cron.schedule('20 */10 * * * *', () => refreshAllTimezonePanels(), { name: 'timezone-panels' });
    initialTimer = setTimeout(() => { refreshAllTimezonePanels(); }, 90_000);
    logger.info('[TimezoneRoles] Panel refresh started (every 10 minutes)');
}

export function stopTimezoneRolesRefresh() {
    task?.stop();
    task = null;
    clearTimeout(initialTimer);
}
