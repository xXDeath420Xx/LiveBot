/*
 * Who is in a voice channel, from the server's voice states. channel.members leaves out everybody who is not cached, and
 * our bots cache 200 members per server (core/bot-manager.js): in a larger server a full channel can look empty there, and
 * somebody who has listened for a while is missing when they speak up. Users stay cached, so a bot is still known as one;
 * somebody nothing is known about counts as a person.
 */
export const isBotState = (state, client = state?.guild?.client) => (state?.member?.user ?? client?.users?.cache?.get?.(state?.id))?.bot === true;
export const statesIn = (guild, channelId) => [...(guild?.voiceStates?.cache?.values?.() ?? [])].filter((s) => s.channelId === channelId);
/** Without bots. */
export const peopleIn = (guild, channelId) => statesIn(guild, channelId).filter((s) => !isBotState(s, guild.client));
