/**
 * "Give to everyone who qualifies" (Leveling page, under the rewards): a level reward is given when a member levels up past it, so
 * members who were already past it when it was added went without. This gives everybody the rewards of the level they are on.
 *
 * The rules are those of a level-up: with "keep only the highest" the lower reward roles go. Nobody loses a role for being below its
 * level, nothing is announced, and the server's log gets one entry for the whole run. It runs in the process of the server's own bot;
 * the page asks for the progress (core/job-progress.js). Starting it again only gives what is still missing.
 */
import { PermissionFlagsBits } from 'discord.js';
import { jobBoard } from './job-progress.js';
import { logFeatureEvent, userLabel } from './feature-log.js';
import logger from '../utils/logger.js';
import pool from '../utils/db.js';

const PACE_MS = 1100;   // about one role change a second, like "Give to existing members" for auto roles
const runs = jobBoard('level-rewards');

/** { running, total, checked, given, failed, error } of the running or last run, or null. */
export const rewardRunStatus = (guildId) => runs.status(guildId);

/**
 * @param {import('./leveling-manager.js').default} manager  of the bot that serves the server
 * @param {string} guildId
 * @param {string|null} startedBy  user id
 * @returns {Promise<{ started: boolean, error?: string }>} error: a sentence for the page
 */
export async function startRewardRun(manager, guildId, startedBy = null, { paceMs = PACE_MS } = {}) {
    const refuse = (error) => ({ started: false, error });
    const guild = manager.client.guilds.cache.get(guildId);
    if (!guild) return refuse('The bot is not in this server right now.');
    if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageRoles)) return refuse('The bot needs the Manage Roles permission.');
    const rewards = await manager.getRoleRewards(guildId);
    if (!rewards.some((r) => guild.roles.cache.get(String(r.role_id))?.editable)) {
        return refuse('The bot cannot give any of the reward roles. Move its own role above them in Server Settings > Roles.');
    }
    const [members] = await pool.execute('SELECT user_id, level FROM user_levels WHERE guild_id = ? AND level >= ?',
        [guildId, Math.min(...rewards.map((r) => Number(r.level)))]);
    const job = await runs.start(guildId, { total: members.length, checked: 0, given: 0, failed: 0 });
    if (!job) return refuse('This is running already.');

    giveAll(manager, guild, members, rewards, job, paceMs)
        .then(() => {
            void logFeatureEvent(() => guild, 'xp.roleReward', () => ({
                title: 'Level rewards given to everyone who qualifies',
                fields: [['Members checked', job.checked], ['Roles given', job.given], ['Could not be given', job.failed || null], ['Started by', userLabel(startedBy)]],
            }));
        }, (error) => {
            job.error = 'It stopped part way. Start it again to give the rest.';
            logger.error(`[LevelRewards] run stopped in ${guildId}: ${error.message}`, { guildId, stack: error.stack });
        })
        .finally(() => runs.finish(guildId, job));
    return { started: true };
}

async function giveAll(manager, guild, members, rewards, job, paceMs) {
    const config = { ...await manager.getConfig(guild.id), remove_reward_on_loss: 0 };
    for (const { user_id: userId, level } of members) {
        const member = await guild.members.fetch(String(userId)).catch(() => null);   // null: has left, their XP is kept
        if (member && !member.user.bot) {
            const { added, removed, skipped } = await manager.applyRewardRoles(member, Number(level), config, { rewards, reason: 'Level reward for a level already reached', quiet: true });
            job.given += added.length;
            job.failed += skipped.length;
            if (added.length + removed.length) await new Promise((r) => setTimeout(r, paceMs * (added.length + removed.length)));
        }
        job.checked++;
    }
}
