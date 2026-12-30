/* Minigames page: the server's tree, as /tree plant, show, rename and chop (core/growtree). Works at the bot, which posts it. One tree per server. */
import pool from '../../utils/db.js';
import { getTree, plantTree, renameTree, removeTree, MAX_PLANT_HEIGHT } from '../growtree/manager.js';
import { buildTreeMessage } from '../growtree/display.js';
import { channelName, count, n, no, yes } from './words.js';

const BAD_NAME = 'Names may use letters, numbers, spaces, - and \' (36 at most).';

/** Post the tree with its water button. */
async function show(guild, channelId, intro = null) {
    const payload = await buildTreeMessage(await getTree(guild.id), guild);
    return guild.channels.cache.get(channelId).send({ ...(intro ? { content: intro } : {}), ...payload, allowedMentions: { parse: [] } }).then(() => true, () => false);
}

export default {
    inBot: true,
    async rows({ guildId }) {
        const t = await getTree(guildId);
        if (!t) return [];
        const [[{ gardeners }]] = await pool.execute('SELECT COUNT(*) AS gardeners FROM gat_contributors WHERE guild_id = ?', [guildId]);
        return [{
            id: guildId, name: t.name,
            facts: [`${n(t.size)} ft tall`, Number(gardeners) ? `Watered by ${count(gardeners, 'member', 'members')}` : 'Nobody has watered it yet', ['Planted by ', { user: t.plantedBy }],
                t.lastWateredAt ? ['Last watered ', { at: t.lastWateredAt * 1000 }] : null],
            can: ['post', 'edit', 'remove'], values: { name: t.name },
        }];
    },
    async addOff({ guildId }) {
        return await getTree(guildId) ? 'A server has one tree.' : null;
    },
    async add({ guild, user }, v) {
        const r = await plantTree(guild.id, user.id, String(v.name).trim(), Math.random, { height: v.height });
        if (!r.ok) return no({ exists: 'There is a tree here already.', height: `It can be 3 to ${n(MAX_PLANT_HEIGHT)} ft high.` }[r.reason] || BAD_NAME);
        const intro = v.height ? `🌳 **${r.tree.name}** picks up where it left off, at **${r.tree.size}ft**.` : `🌱 **${r.tree.name}** has been planted! Everyone press 💧 — but you can't water twice in a row.`;
        const said = await show(guild, v.channel_id, intro);
        const where = channelName(guild, v.channel_id);
        return yes(said ? `Planted. Members water it in ${where}.` : `Planted, but the bot could not post it in ${where}.`, `Added the tree "${r.tree.name}"`);
    },
    async edit({ guildId }, id, v) {
        const name = String(v.name).trim();
        const r = await renameTree(guildId, name);
        return r.ok ? yes('Renamed. Its next message shows the new name.', `Changed the tree's name to "${name}"`) : no(r.reason === 'name' ? BAD_NAME : 'There is no tree here any more.');
    },
    async remove({ guildId }) {
        return await removeTree(guildId) ? yes('The tree is gone, along with everybody\'s waterings.', 'Removed the tree') : no('There is no tree here any more.');
    },
    actions: {
        async post({ guild }, id, v) {
            const where = channelName(guild, v.channel_id);
            if (!await getTree(guild.id)) return no('There is no tree here any more.');
            return await show(guild, v.channel_id) ? yes(`Posted in ${where}.`, `Posted the tree in ${where}`) : no(`The bot could not post in ${where}.`);
        },
    },
};
