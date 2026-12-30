/*
 * Buy Me a Coffee page: the creators who announce here (core/buymeacoffee-manager.js). A row belongs to its creator; Add is the signed-in
 * person's own supporters, in the channel they pick. The rows are always open.
 */
import BuyMeACoffeeManager from '../buymeacoffee-manager.js';
import { textChannelProblem } from './channel-check.js';
import { channelName, no, yes } from './words.js';

export default {
    async edit({ guildId, user }, creatorId, values) {
        const problem = values.channel_id ? await textChannelProblem(guildId, values.channel_id) : null;
        if (problem) return no(problem);
        const r = await new BuyMeACoffeeManager(null).changeAnnounceAsAdmin(creatorId, guildId, values, user?.id);
        return r.ok ? yes('Saved', 'Changed a creator\'s supporter posts') : r;
    },
    async add({ guildId, guild, user }, { id }) {
        const problem = await textChannelProblem(guildId, id);
        if (problem) return no(problem);
        const bmc = new BuyMeACoffeeManager(null);
        if (!user?.id || !(await bmc.getLink(user.id))) return no('Link your own account first, on your Buy Me a Coffee page (the link is at the top of this page).');
        await bmc.setAnnounce(user.id, guildId, id, user.id);
        return yes('Added', `Added their own supporter posts in ${channelName(guild, id)}`);
    },
};
