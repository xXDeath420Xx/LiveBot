/*
 * "Show me", "Post a test" and "when does the next one come", for every feature that posts by itself (29 December 2026).
 *
 * People switched such a feature on and could not see beforehand what would be posted, or when. Each of them has a small file in this
 * folder. Its message is made by the function that makes the real post, with the settings as they stand in the page's form, so what is
 * shown is what will be posted. Showing or testing counts nothing, remembers nothing as posted and pings nobody.
 *
 * On the page: partials/kit/_post-preview.ejs and js/post-preview.js. Routes: dashboard/routes/api/features/post-preview.js.
 *
 * A feature's file has a default export:
 *   settings({ guild, form, id })   its saved settings with the form's over them (form.js); null when `id` is no longer there
 *   build(s, ctx)     what would be posted now, ctx being { guild, user, now }, with `test` when it is going to be posted as a test:
 *       { message }       as the real renderer returns it: content, embeds, components, files
 *       { messages }      several, one after the other
 *       { more }          other messages the feature posts: drawn under it, not part of a test
 *       { nothing }       or a sentence that says why there is nothing to show
 *     and with it
 *       { from }          the real thing it was made from: "the newest video, 12 December"
 *       { example }       what is made up when there is nothing real yet: "there is no video yet, so the title and the picture are made up"
 *       { as }            { username, avatarURL } when it is posted under another name than the bot's
 *       { picture }       a picture the real post has and this one cannot, in words: a grey box says so
 *       { also }          one more sentence people should know when they look at it
 *       { reactions }     the emoji the bot puts under the first message
 *   next(s, ctx)      when the next one comes, to follow "Next post: ", or { missing: ['switch it on'] }; with `alone` nothing is added to it
 *                     about the channel. A sentence that is right without one comes as { text, alone }
 *   channel(s)        the channel it goes to. Left out for a message to a member: then the test goes to whoever asks for it
 *   needs             what the bot needs there besides View Channel, Send Messages and Embed Links; or a function of the settings
 *   send(channel, m)  when the real post is not sent with channel.send()
 *   word              "Next post" when it is not a post: 'Next message'
 */
import { MessageFlags, MessageFlagsBitField } from 'discord.js';
import logger from '../../utils/logger.js';
import { missingPermissions, permissionName } from '../bot-permissions.js';
import { resolveFeedTarget } from '../feed-target.js';
import { channelTag, isHiddenChannel } from '../hidden-channels.js';
import { actorIn, mayWriteIn } from '../staff-rights.js';
import { drawn } from './draw.js';
import { formOf } from './form.js';
import { testLine } from './test-mark.js';

/** Every feature with a preview. The key is the one in the address and in the partial. */
export const FEATURES = Object.freeze({
    'go-live': () => import('./go-live.js'),
    'stream-ended': () => import('./stream-ended.js'),
    'free-games': () => import('./free-games.js'),
    'twitch-schedule': () => import('./twitch-schedule.js'),
    holiday: () => import('./holiday.js'),
    ...Object.fromEntries(Object.entries({ kofi: 'kofi', buymeacoffee: 'buymeacoffee', 'community-support': 'community', shoutout: 'shoutout', throne: 'throne' })
        .map(([key, part]) => [key, async () => ({ default: (await import('./supporters.js'))[part] })])),
    'fourthwall-order': () => import('./fourthwall.js'),
    'fourthwall-shop': async () => ({ default: (await import('./fourthwall.js')).shop }),
    ...Object.fromEntries(Object.entries({ poll: 'poll', 'poll-end': 'pollEnd', giveaway: 'giveaway' }).map(([key, part]) => [key, async () => ({ default: (await import('./votes.js'))[part] })])),
    'twitch-clip': () => import('./twitch-clip.js'),
    'game-news': () => import('./game-news.js'),
    'steam-watch': () => import('./steam-watch.js'),
    'join-request': () => import('./join-request.js'),
    timetable: () => import('./timetable.js'),
    weather: () => import('./weather.js'),
    modmail: () => import('./modmail.js'),
    'tiktok-video': () => import('./tiktok-video.js'),
    'scheduled-message': () => import('./scheduled-message.js'),
    reminder: () => import('./reminders.js'),
    'bump-reminder': async () => ({ default: (await import('./reminders.js')).bump }),
    'event-card': () => import('./event-card.js'),
    'event-dates': () => import('./event-dates.js'),
    'event-start': () => import('./events.js'),
    birthday: () => import('./birthday.js'),
    'birthday-card': async () => ({ default: (await import('./birthday.js')).card }),
    'event-reminder': async () => ({ default: (await import('./events.js')).reminder }),
    'holiday-countdown': async () => ({ default: (await import('./holiday.js')).countdown }),
    ...Object.fromEntries(['youtube', 'twitter', 'bluesky', 'rss', 'reddit', 'fortnite'].map((kind) => [`feed-${kind}`, async () => ({ default: (await import('./feeds.js'))[kind] })])),
    qotd: () => import('./qotd.js'),
    'weekly-recap': () => import('./weekly-recap.js'),
    'stream-roundup': () => import('./stream-roundup.js'),
    ...Object.fromEntries(Object.entries({ 'destiny-clan': 'clan', 'destiny-weekly': 'weekly', 'destiny-xur': 'xur' }).map(([key, part]) => [key, async () => ({ default: (await import('./destiny.js'))[part] })])),
});

/** An answer for the person at the page. */
export class PreviewError extends Error {
    constructor(message, status = 400) { super(message); this.status = status; }
}

const list = (words) => (words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words[0]);
const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);

async function open(guild, feature, { form, id, user } = {}, features = FEATURES) {
    if (!Object.hasOwn(features, feature)) throw new PreviewError('There is no preview for that.', 404);
    const { default: def } = await features[feature]();
    const s = await def.settings({ guild, form: formOf(form), id: id ? String(id) : null });
    if (!s) throw new PreviewError('That is no longer there. Reload the page.', 404);
    return { def, s, ctx: { guild, user, now: new Date() } };
}

const needsOf = (def, s) => (typeof def.needs === 'function' ? def.needs(s) : def.needs);

/** What keeps the bot from posting in that channel, to follow "Nothing comes yet: "; null when nothing does. */
export async function channelProblem(guild, id, needs = []) {
    if (!id) return 'choose a channel';
    const channel = guild.channels.cache.get(String(id)) ?? await guild.channels.fetch(String(id)).catch(() => null);   // an archived thread is not cached
    if (!channel) return 'the channel is gone, choose another one';
    if (isHiddenChannel(channel)) return 'the bot cannot see the channel, it needs View Channel there';
    const send = channel.isThread?.() ? 'SendMessagesInThreads' : 'SendMessages';
    const lacking = missingPermissions(guild.members.me, channel, ['ViewChannel', send, 'EmbedLinks', ...needs]);
    return lacking.length ? `the bot may not write in ${channelTag(channel)}, it needs ${list(lacking.map(permissionName))} there` : null;
}

/** When the next one comes, or everything that is still missing. */
async function line({ def, s, ctx }) {
    const next = await def.next(s, ctx);
    const missing = [...(next?.missing ?? [])];
    const problem = def.channel && !next?.alone ? await channelProblem(ctx.guild, def.channel(s), needsOf(def, s)) : null;
    if (problem) missing.push(problem);
    return missing.length ? { text: `Nothing comes yet: ${list(missing)}.`, tone: 'warn' } : { text: `${def.word ?? 'Next post'}: ${next.text ?? next}.`, tone: '' };
}

/** The line about the next post, for a page that just opened. */
export async function postLine(guild, feature, asked, features) {
    return { line: await line(await open(guild, feature, asked, features)) };
}

/** What would be posted, ready to be drawn. */
export async function showPost(guild, feature, asked, features) {
    const at = await open(guild, feature, asked, features);
    const { message, messages = [message], more = [], nothing, from, example, also, as, picture, reactions } = await at.def.build(at.s, at.ctx);
    return {
        line: await line(at),
        messages: nothing ? [] : await Promise.all([...messages, ...more].map((m, i) => drawn(guild, m, { as, picture, reactions: i ? [] : reactions }))),
        note: [nothing ?? (example ? `Example: ${example}.` : from ? `Made from ${from}.` : null), also, more.length ? 'A test posts the first of them.' : null].filter(Boolean).join(' ') || null,
        example: !!example,
    };
}

/** No button of a test does anything; links still open. */
function switchedOff(component) {
    const c = typeof component?.toJSON === 'function' ? component.toJSON() : { ...component };
    if (Array.isArray(c.components)) c.components = c.components.map(switchedOff);
    if (c.accessory) c.accessory = switchedOff(c.accessory);
    if ([2, 3, 5, 6, 7, 8].includes(c.type) && c.style !== 5) c.disabled = true;
    return c;
}

/** The same message as a test: it says so on top, pings nobody, and no phone rings for it. */
export function asTest(message, by) {
    const { username, avatarURL, withComponents, content, components = [], flags, ...rest } = message;
    const said = testLine(by);
    const all = new MessageFlagsBitField(flags ?? 0).add(MessageFlags.SuppressNotifications);
    const off = components.map(switchedOff);
    return {
        ...rest, flags: all.bitfield, allowedMentions: { parse: [] },
        ...(all.has(MessageFlags.IsComponentsV2) ? { components: [{ type: 10, content: said }, ...off] }
            : { content: `${said}\n${content ?? ''}`.trim().slice(0, 2000), components: off }),
    };
}

/** The channel of the form, when this person may write there: the bot never writes for somebody where they cannot. */
async function whereToTest({ def, s, ctx: { guild, user } }) {
    const id = def.channel(s);
    const problem = await channelProblem(guild, id, needsOf(def, s));
    if (problem) throw new PreviewError(`${capital(problem)}.`);
    const place = guild.channels.cache.get(String(id)) ?? await guild.channels.fetch(String(id)).catch(() => null);
    const actor = await actorIn(guild, user.id);
    if (!place || !await mayWriteIn(actor, place)) throw new PreviewError(`You cannot write in ${place ? channelTag(place) : 'that channel'} yourself, so the bot does not post there for you.`, 403);
    const { channel } = await resolveFeedTarget(guild.client, id, { guildId: guild.id });   // opens an archived thread, as the real post does
    if (!channel) throw new PreviewError('The bot cannot post in that channel. Choose another one.');
    return channel;
}

/** Post it as a test, or send it to the person who asks when members get it as a direct message. */
export async function testPost(guild, feature, asked, features) {
    const at = await open(guild, feature, asked, features);
    const { message, messages = [message], nothing } = await at.def.build(at.s, { ...at.ctx, test: true });
    if (nothing) throw new PreviewError(nothing);
    const by = at.ctx.user.id;
    const to = at.def.channel ? await whereToTest(at) : await guild.client.users.fetch(by);
    const sent = [];
    try {
        for (const m of messages) sent.push(await (at.def.send ? at.def.send(to, asTest(m, by)) : to.send(asTest(m, by))));
    } catch (error) {
        logger.info(`[PostPreview] test of ${feature} in ${guild.id} refused: ${error.message}`);
        throw new PreviewError(at.def.channel ? `Discord did not take it: ${error.message}` : 'Discord did not deliver it. Allow direct messages from members of this server, then try again.');
    }
    logger.info(`[PostPreview] test of ${feature}`, { guildId: guild.id, by, channelId: to.id });
    return { text: at.def.channel ? `Posted in ${channelTag(to)}, marked as a test. Nobody was pinged.` : 'Sent to you as a direct message, marked as a test.', url: sent[0]?.url ?? null };
}
