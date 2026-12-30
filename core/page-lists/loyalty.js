/* Loyalty points page: the rewards on offer, as /level loyalty reward-add and reward-remove (core/loyalty-manager.js). */
import { listRewards, getReward, addReward, updateReward, removeReward } from '../loyalty-manager.js';
import { getConfig, isEnabledValue } from '../feature-config.js';
import { NO_BOT, n, no, yes } from './words.js';

const gives = (r) => ({ role: ['Gives ', { role: r.role_id }], coins: `Gives ${n(r.amount)} coins`, xp: `Gives ${n(r.amount)} XP` }[r.reward_type] || 'Handed out by staff');
const reward = (v) => ({ name: v.name, description: v.description, cost: v.cost, type: v.reward_type, roleId: v.role_id, amount: v.amount, stock: v.stock });

export default {
    async rows({ guildId }) {
        const points = (await getConfig('loyalty', guildId)).points_name || 'points';
        return (await listRewards(guildId)).map((r) => ({
            id: r.id, name: r.name,
            state: r.stock !== null && Number(r.stock) === 0 ? ['Sold out', 'warn'] : null,
            facts: [`${n(r.cost)} ${points}`, gives(r), r.stock === null ? null : `${n(r.stock)} left`],
            can: ['edit', 'remove'],
            values: { name: r.name, cost: r.cost, reward_type: r.reward_type, role_id: r.role_id, amount: r.amount || null, stock: r.stock, description: r.description },
        }));
    },
    async add({ guildId, guild, user }, v) {
        if (!guild) return no(NO_BOT);
        const r = await addReward(guild, { ...reward(v), createdBy: user.id });
        if (!r.ok) return r;
        const on = isEnabledValue((await getConfig('loyalty', guildId)).enabled);
        return yes(`Added. ${on ? 'Members see it in /level loyalty rewards.' : 'Members see it once loyalty points are switched on.'}`, `Added the reward "${r.reward.name}" for ${n(r.reward.cost)} points`);
    },
    async edit({ guild, user }, id, v) {
        if (!guild) return no(NO_BOT);
        const r = await updateReward(guild, id, reward(v), user.id);
        return r.ok ? yes('Saved.', `Changed the reward "${r.reward.name}": ${n(r.reward.cost)} points`) : r;
    },
    async remove({ guildId }, id) {
        const r = await getReward(guildId, id);
        return await removeReward(guildId, id) ? yes('Removed. Nobody can redeem it any more.', `Removed the reward "${r.name}"`) : no('That reward is not on offer any more.');
    },
};
