import { adultFeatureOf } from './feature-config-spec.js';
import { isAgeRestricted } from './nsfw-logic.js';

/*
 * Cannabis and grow commands answer only in channels marked age-restricted (18+) in Discord.
 *
 * Discord wants topics like these where people under 18 do not get to, and a channel marked age-restricted is that place:
 * an account under 18 cannot open it. The servers that use the commands were promised a week's notice on their settings
 * pages first, so the rule starts at ADULT_ONLY_FROM; until then everything answers as it always did.
 *
 *   adultRefusal(commandName, channel)   for every way in: slash commands (events/interactionCreate.js), /run, the chat
 *                                        bridge (core/universal-commands.js, all that custom bots have for these) and the
 *                                        old prefix commands (core/prefix-command-manager.js). It is Discord's rule, not a
 *                                        choice of the server, so it holds for administrators and the bot owner too.
 *   refusedHere(interaction)             for the buttons and forms of an answer that is still open
 *   mayPostHere(channel)                 for everything the bot posts by itself: the 4:20 clock (core/fourtwenty-panel.js), the
 *                                        toke leaderboard and the turns of a smoke circle (jobs/cannabis-scheduler.js), copies of
 *                                        grow journals (commands/community/grow-journal-handler.js), grow tips
 *                                        (events/scheduledGrowTips.js), grow reminders (jobs/grow-reminder-scheduler.js) and
 *                                        competitions (commands/community/grow-handlers.js)
 *
 * Which commands: those of the features with `adultOnly` in core/feature-config-spec.js. A thread counts as the channel it
 * belongs to. The settings pages say which of the chosen channels is not marked and what stops there
 * (core/adult-channel-notice.js). Two things are not lost with their channel: a grow reminder comes by DM, or waits where the
 * server has reminder DMs off, and a competition is announced where the command was used.
 *
 * Discord has a mark for the commands themselves too (`nsfw: true`). It is not used, on purpose: an app in the App Directory
 * may not have one command with it, and the main bot is kept fit for the directory (core/guild-scoped-deploy.js); where no
 * channel is marked the command would be gone without a word, and this says what to do; and custom bots register no slash
 * commands for these at all.
 */

export const ADULT_ONLY_FROM = new Date('2027-01-05T18:00:00Z');
/** The day of it in words, for every text that names it: "5 January 2027". */
export const ADULT_ONLY_FROM_DAY = ADULT_ONLY_FROM.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

export const ADULT_REFUSAL = 'This command works in channels marked 18+; staff can mark one under Edit channel, Overview, Age-restricted channel.';

export const adultRuleOn = () => Date.now() >= ADULT_ONLY_FROM.getTime();

/** May the bot post by itself in this channel? From the date on only where it is marked. */
export const mayPostHere = (channel) => !adultRuleOn() || isAgeRestricted(channel);

/** What to answer instead when this command may not run in this channel (null: a DM, or not known), else null. */
export function adultRefusal(commandName, channel) {
    return adultRuleOn() && adultFeatureOf(commandName) && !isAgeRestricted(channel) ? ADULT_REFUSAL : null;
}

/** A button or a form of one of these commands: tells the member and returns true when the channel is not marked. */
export async function refusedHere(interaction) {
    if (!adultRuleOn() || isAgeRestricted(interaction.channel)) return false;
    await interaction.reply({ content: ADULT_REFUSAL, ephemeral: true }).catch(() => {});
    return true;
}
