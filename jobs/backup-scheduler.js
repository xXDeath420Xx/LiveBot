/**
 * Automatic backups (utils/backup-utils.js snapshots, creator 'auto-scheduler').
 *
 *   weekly   every server once a week, from Sunday 04:00 UTC on; the newest 4 of a server are kept
 *   first    a server the bot has just joined: one a few minutes later, before anything is changed there; always kept
 *
 * There is no fixed moment to miss: every few minutes this looks which servers have no automatic backup yet for the
 * running week, and makes those. It used to be one cron line for Sunday 04:00. On 29 November 2026 a deploy restarted
 * the bot 54 seconds into the run, so 19 servers got a backup and nobody else; on 13 December nobody did, because
 * node-cron looks once a second and skips a run whose second the process spent busy (it was blocked for 1.1 s then).
 */
import logger from '../utils/logger.js';
import pool from '../utils/db.js';
import { createSnapshot, saveBackup } from '../utils/backup-utils.js';
import { backupFacts, backupGaps } from '../core/backup-facts.js';
import { logFeatureEvent } from '../core/feature-log.js';

const LOG = '[BackupScheduler]';
const CREATOR = 'auto-scheduler';
const MINUTE = 60_000;
const WEEK = 7 * 24 * 60 * MINUTE;
const KEEP_WEEKLY = 4;
const TICK_MS = 5 * MINUTE;
const SETTLE_MS = 3 * MINUTE;    // after joining: give Discord time to send the server's roles and channels
const RETRY_MS = 60 * MINUTE;    // after a failed backup of a server
const PACE_MS = 2000;            // between servers, to go easy on Discord

let timer = null;
let running = false;
const failures = new Map();      // guildId -> { at, week }

/** The Sunday 04:00 UTC the week of `now` began with. */
export function weekStart(now) {
    const d = new Date(now);
    const sunday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - d.getUTCDay(), 4);
    return sunday <= now ? sunday : sunday - WEEK;
}

/**
 * Which automatic backup a server needs now.
 * @param {{ now: number, joinedAt?: number|null, lastAt?: number|null }} p  lastAt: its newest automatic backup
 * @returns {'first'|'weekly'|null}
 */
export function dueBackup({ now, joinedAt = null, lastAt = null }) {
    if (joinedAt && now - joinedAt < SETTLE_MS) return null;
    if (joinedAt && now - joinedAt < WEEK && (lastAt || 0) < joinedAt) return 'first';
    return (lastAt || 0) < weekStart(now) ? 'weekly' : null;
}

async function pruneWeekly(db, guild) {
    const [weekly] = await db.execute(
        "SELECT id FROM server_backups WHERE guild_id = ? AND snapshot_name LIKE 'Auto Weekly%' ORDER BY created_at DESC", [guild.id]);
    const old = weekly.slice(KEEP_WEEKLY).map(b => b.id);
    if (!old.length) return;
    await db.execute(`DELETE FROM server_backups WHERE id IN (${old.map(() => '?').join(',')})`, old);
    logger.info(`${LOG} Pruned ${old.length} old auto-backups for ${guild.name}`);
    void logFeatureEvent(() => (guild), 'backup.pruned', () => ({
        title: '🧹 Old Auto Backups Pruned',
        description: `${old.length} older weekly backup(s) were deleted to keep the newest ${KEEP_WEEKLY}.`,
        fields: [['Deleted', old.length], ['Kept', KEEP_WEEKLY]],
    }));
}

/** Make every automatic backup that is due. Returns { made, failed }. */
export async function runDueBackups({ botManager = global.botManager, db = pool, now = Date.now(), snapshotOf = createSnapshot, save = saveBackup, paceMs = PACE_MS } = {}) {
    if (!botManager) { logger.warn(`${LOG} No botManager available`); return { made: 0, failed: 0 }; }
    if (botManager.isStarting?.()) return { made: 0, failed: 0 };   // some bots are not online yet

    const [rows] = await db.execute(
        'SELECT guild_id, UNIX_TIMESTAMP(MAX(created_at)) AS last_s FROM server_backups WHERE created_by_id = ? GROUP BY guild_id', [CREATOR]);
    const lastAt = new Map(rows.map(r => [String(r.guild_id), Number(r.last_s) * 1000]));
    const due = new Map();   // guildId -> [guild, kind]
    for (const [, client] of (botManager.allClientEntries?.() || botManager.clients)) {
        if (!client.isReady()) continue;
        for (const [guildId, listed] of client.guilds.cache) {
            if (due.has(guildId)) continue;
            // The bot that serves the server, not whichever client lists it first: it sees the most there.
            const guild = botManager.getClientForGuild?.(guildId)?.guilds.cache.get(guildId) || listed;
            const kind = guild.available === false ? null : dueBackup({ now, joinedAt: guild.joinedTimestamp, lastAt: lastAt.get(guildId) });
            if (kind && !(now - (failures.get(guildId)?.at ?? -Infinity) < RETRY_MS)) due.set(guildId, [guild, kind]);
        }
    }
    if (!due.size) return { made: 0, failed: 0 };

    logger.info(`${LOG} Backing up ${due.size} guilds`);
    const date = new Date(now).toISOString().slice(0, 10);
    let made = 0;
    let failed = 0;
    for (const [guildId, [guild, kind]] of due) {
        const name = kind === 'first' ? `First backup — ${date}` : `Auto Weekly — ${date}`;
        try {
            const snapshot = await snapshotOf(guild);
            await save(guildId, name, snapshot, CREATOR);
            made++;
            failures.delete(guildId);
            const m = snapshot.meta || {};
            void logFeatureEvent(() => (guild), 'backup.autoCreated', () => ({
                title: kind === 'first' ? 'First backup created' : '🗓️ Weekly Backup Created',
                description: kind === 'first'
                    ? `The server as it was when the bot joined was saved as **${name}**. A backup follows every week.`
                    : `The weekly automatic backup **${name}** was saved. The last ${KEEP_WEEKLY} weekly backups are kept.`,
                fields: [
                    ['Name', name],
                    ['Roles', m.roleCount],
                    ['Channels', m.channelCount],
                    ['Emojis', m.emojiCount],
                    ['Members', snapshot.discord?.members?.length],
                    ['Bot settings', m.configTablesCount != null ? `${m.configTablesCount} tables (${m.configRowsCount} rows)` : null],
                    ['Not complete', backupGaps(backupFacts(snapshot)).join('\n') || null, false],
                ],
            }));
            await pruneWeekly(db, guild).catch(() => { /* prune is best-effort */ });
        } catch (error) {
            failed++;
            const week = weekStart(now);
            const told = failures.get(guildId)?.week === week;
            failures.set(guildId, { at: now, week });
            logger.error(`${LOG} Failed backup for ${guild.name} (${guildId}):`, { error: error.message });
            // Said once a week per server; the hourly attempts after it are quiet.
            if (!told) void logFeatureEvent(() => (guild), 'backup.failed', () => ({
                title: '❌ Backup Failed',
                description: 'This week\'s automatic backup could not be saved. It is tried again every hour, or create one now from the dashboard.',
                fields: [['Action', 'Automatic backup'], ['Why', String(error.message || 'Unknown error').slice(0, 300), false]],
            }));
        }
        if (paceMs) await new Promise(r => setTimeout(r, paceMs));
    }
    logger.info(`${LOG} Cycle complete — ${made} success, ${failed} failed out of ${due.size} guilds`);
    return { made, failed };
}

export function startBackupScheduler() {
    if (timer) { logger.info(`${LOG} Already running`); return; }
    if (process.env.CF_OFFLINE_MODE === '1') return;   // staging has no servers to back up
    timer = setInterval(async () => {
        if (running) return;
        running = true;
        try { await runDueBackups(); } catch (error) { logger.error(`${LOG} Error in backup cycle:`, { error: error.message }); }
        running = false;
    }, TICK_MS);
    timer.unref?.();
    logger.info(`${LOG} Started — weekly backups from Sunday 4:00 AM UTC, a first one after joining a server`);
}

export function stopBackupScheduler() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
    logger.info(`${LOG} Stopped`);
}
