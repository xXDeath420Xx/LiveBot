/*
 * Community goals page: as /arcade goals create, add and cancel (core/community-goals-manager.js). Works at the bot: a goal posts and pings,
 * and one that is reached pays the members who helped.
 */
import { listGoals, getGoal, createGoal, updateGoal, cancelGoal, removeGoal, adjustCustom } from '../community-goals-manager.js';
import { GOAL_TYPES, parseReward, hasReward, percent } from '../community-goal-logic.js';
import { channelName, n, no, yes } from './words.js';

const STATES = { active: ['Running', 'ok'], completed: ['Reached', 'ok'], failed: ['Not reached', ''], cancelled: ['Cancelled', ''] };
const reward = (v) => ({ coins: v.coins || 0, xp: v.xp || 0, role_id: v.role_id || null });

function rewardFact(goal) {
    const r = parseReward(goal.reward_json);
    if (!hasReward(r)) return null;
    const parts = [r.coins ? `${n(r.coins)} coins` : null, r.xp ? `${n(r.xp)} XP` : null, r.role_id ? { role: r.role_id } : null].filter(Boolean);
    return ['Everybody who helps gets ', ...parts.flatMap((p, i) => (i ? [' and ', p] : [p]))];
}

export default {
    inBot: true,
    async rows({ guildId }) {
        return (await listGoals(guildId, { includeFinished: true, limit: 100 })).map((g) => {
            const type = GOAL_TYPES[g.goal_type] || GOAL_TYPES.custom;
            const r = parseReward(g.reward_json);
            const running = g.status === 'active';
            return {
                id: g.id, name: g.title || type.label, state: STATES[g.status] || [g.status, ''],
                facts: [`${n(g.current_value)} of ${n(g.target_value)} ${type.unit} (${percent(g.current_value, g.target_value)}%)`,
                    running && g.ends_ms ? ['Ends ', { at: Number(g.ends_ms) }] : null,
                    g.completed_ms ? ['Reached ', { at: Number(g.completed_ms) }] : null,
                    g.channel_id ? ['Posted in ', { channel: g.channel_id }] : null, rewardFact(g)],
                can: running ? ['stop', 'edit'] : g.reward_status === 'pending' ? [] : ['remove'],
                values: {
                    title: g.title, description: g.description, goal_type: g.goal_type, target_value: g.target_value, current_value: g.current_value,
                    ends_at: g.ends_ms ? Number(g.ends_ms) : null, channel_id: g.channel_id, coins: r.coins || null, xp: r.xp || null, role_id: r.role_id,
                },
            };
        });
    },
    async add({ guild, user }, v) {
        const channel = guild.channels.cache.get(v.channel_id);
        const r = await createGoal({
            guild, createdBy: user.id, title: v.title, description: v.description, type: v.goal_type, target: v.target_value, endsAt: v.ends_at, channel, reward: reward(v),
        });
        if (!r.ok) return r;
        return yes(r.goal.message_id ? `The goal runs and is posted in ${channelName(guild, v.channel_id)}.` : `The goal runs, but the bot could not post it in ${channelName(guild, v.channel_id)}.`,
            `Added the goal "${r.goal.title}": ${n(r.goal.target_value)} ${GOAL_TYPES[v.goal_type].unit}`);
    },
    async edit({ guild, user }, id, v) {
        const before = await getGoal(guild.id, id);
        let r = await updateGoal(guild, id, { title: v.title, description: v.description, target: v.target_value, endsAt: v.ends_at, reward: reward(v) }, user.id);
        if (!r.ok) return r;
        // A custom goal is moved by hand (/arcade goals add); reaching the target closes it as usual.
        if (before.goal_type === 'custom' && v.current_value !== null && Number(v.current_value) !== Number(before.current_value)) r = await adjustCustom(guild, id, v.current_value, 'set', user.id);
        if (!r.ok) return r;
        return yes(r.goal.status === 'completed' ? 'Saved. The goal is reached with that.' : 'Saved. The post shows it.', `Changed the goal "${r.goal.title}": ${n(r.goal.current_value)} of ${n(r.goal.target_value)}`);
    },
    async remove({ guildId }, id) {
        const g = await getGoal(guildId, id);
        return await removeGoal(guildId, id) ? yes('Removed.', `Removed the goal "${g.title}" from the list`) : no('That goal cannot be removed right now. Reload the page.');
    },
    actions: {
        async stop({ guild }, id) {
            const g = await cancelGoal(guild, id);
            return g ? yes('The goal is cancelled, and its post says so.', `Stopped the goal "${g.title}"`) : no('That goal is over already.');
        },
    },
};
