/*
 * POST /manage/:guildId/edit-adult-channel: "Mark #channel as age-restricted" on the Cannabis community and Grow toolkit pages
 * (views/partials/manage/_adult-channels.ejs).
 *
 * Marking a channel hides it from everybody under 18, so it takes what it takes in Discord: Manage Channels, for the person who
 * presses the button and for the bot. Discord's audit log names the person, because there it is the bot that changed the channel.
 */
import logger from '../../utils/logger.js';
import { isAgeRestricted } from '../../core/nsfw-logic.js';
import { canBeMarked, botCanMark } from '../../core/adult-channel-notice.js';
import { ADULT_FEATURES } from '../../core/feature-config-spec.js';
import { actorIn, refuseAction } from '../../core/staff-rights.js';
import { recordChange } from '../../core/dashboard-changes.js';

// X-Audit-Log-Reason is ASCII only.
const ascii = (text) => String(text).replace(/[^\x20-\x7E]/g, '').trim();

export function registerAdultChannelRoute(app, { checkAuth, checkGuildAdmin, record = recordChange }) {
    app.post('/manage/:guildId/edit-adult-channel', checkAuth, checkGuildAdmin, async (req, res) => {
        const guild = req.guildObject;
        const page = ADULT_FEATURES.has(req.body?.page) ? req.body.page : 'cannabis';
        const answer = (ok, text) => (req.xhr
            ? res.status(ok ? 200 : 400).json(ok ? { success: true, message: text } : { success: false, error: text })
            : res.redirect(`/manage/${req.params.guildId}?page=${page}&${ok ? 'success' : 'error'}=${encodeURIComponent(text)}`));

        const channel = guild.channels.cache.get(String(req.body?.channelId || ''));
        if (!channel || !canBeMarked(channel)) return answer(false, 'Pick one of the channels of this server.');
        if (isAgeRestricted(channel)) return answer(true, `#${channel.name} is marked already.`);
        const actor = await actorIn(guild, req.user.id);
        if (actor?.member) actor.permissions = channel.permissionsFor(actor.member) ?? actor.permissions;   // with the channel's own rules
        const refused = refuseAction(actor, 'channel');
        if (refused) return answer(false, refused);
        if (!botCanMark(channel)) return answer(false, `The bot does not have Manage Channels in #${channel.name}. Mark it in Discord: Edit channel, Overview, Age-restricted channel.`);
        try {
            await channel.edit({ nsfw: true, reason: ascii(`Marked as age-restricted on the dashboard by ${req.user.username} (${req.user.id})`) });
        } catch (error) {
            logger.warn(`[AdultChannels] marking ${channel.id} in ${guild.id} failed: ${error.message}`);
            return answer(false, `Discord refused, so #${channel.name} is not marked. Check the bot's rights in that channel and try again.`);
        }
        res.locals.changeLogged = true;   // the middleware's own row would not name the channel
        await record({ guildId: guild.id, user: req.user, page, method: 'POST', route: 'form edit-adult-channel', summary: `Marked #${channel.name} as age-restricted (18+)` });
        return answer(true, `#${channel.name} is marked as age-restricted now.`);
    });
}

export default { registerAdultChannelRoute };
