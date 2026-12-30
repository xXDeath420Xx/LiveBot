/* Creator Showcase page: the channels, as /creator showcase add and remove (core/showcase-manager.js). The rows are always open. */
import { setShowcaseChannel, addShowcaseChannel } from '../showcase-manager.js';
import { textChannelProblem } from './channel-check.js';
import { channelName, no, yes } from './words.js';

export default {
    async edit({ guildId, guild }, id, { enabled }) {
        return await setShowcaseChannel(guildId, id, !!enabled) ? yes('Saved', `Changed the showcase in ${channelName(guild, id)}: ${enabled ? 'on' : 'off'}`)
            : no('That channel is not on the list any more. Reload the page.');
    },
    async add({ guildId, guild, user }, { id }) {
        const problem = await textChannelProblem(guildId, id);
        if (problem) return no(problem);
        await addShowcaseChannel(guildId, id, user?.id);
        return yes('Added', `Added the showcase in ${channelName(guild, id)}`);
    },
};
