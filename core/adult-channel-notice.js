/*
 * What a server is told about the 18+ rule for cannabis and grow commands (core/adult-channels.js).
 *
 *   adultChannelState(guild, feature)   its channels: which are marked 18+, and which of the ones chosen for the feature are
 *                                       not. Read by the Cannabis community and Grow toolkit pages (partials/manage/
 *                                       _adult-channels.ejs, through dashboard/services/manage-sections.js) and by the
 *                                       daily check
 *   adultChannelNeed(state)             the line for the overview's "needs attention" list (core/settings-agreement.js), or
 *                                       null. That list is only ever shown on the dashboard: nothing is posted, nobody
 *                                       gets a DM
 *
 * What the bot writes by itself: the 4:20 clock and the copies of grow journals stop in a channel that is not marked, from the same
 * date on; the rest goes on until the server marks the channel or chooses another one. The page says which is which.
 */
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { isAgeRestricted } from './nsfw-logic.js';
import { ADULT_ONLY_FROM, ADULT_ONLY_FROM_DAY, adultRuleOn } from './adult-channels.js';
import { getSpec } from './feature-config-spec.js';
import { getConfig, isEnabledValue, normaliseIdList } from './feature-config.js';

/** "5 January 2027, 18:00 UTC" */
export const ADULT_ONLY_FROM_TEXT = `${ADULT_ONLY_FROM_DAY}, ${ADULT_ONLY_FROM.toISOString().slice(11, 16)} UTC`;

// Channel types Discord can mark. A thread or a forum post has no mark of its own: it counts as the channel it is in.
const MARKABLE = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildMedia, ChannelType.GuildVoice, ChannelType.GuildStageVoice]);
export const canBeMarked = (channel) => MARKABLE.has(channel?.type);

/** May the bot mark this channel? */
export function botCanMark(channel) {
    const me = channel.guild?.members?.me;
    return !!(me && channel.permissionsFor?.(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ManageChannels]));
}

// Channel settings that say where a command may be used. In every other channel a setting names, the bot posts by itself.
const WHERE_COMMANDS_WORK = new Set(['allowed_channels', 'circle_channel_id']);
// What the bot no longer posts in a channel that is not marked (mayPostHere in core/adult-channels.js).
const STOPS = new Set(['journal_channel_id', '4:20 clock']);
// Channels the bot posts in that are not a setting on the page.
const POSTS_ELSEWHERE = {
    cannabis: ['4:20 clock', 'SELECT DISTINCT channel_id FROM fourtwenty_panels WHERE guild_id = ?'],
    grow: ['Grow reminders', 'SELECT DISTINCT channel_id FROM grow_reminders WHERE guild_id = ? AND is_active = TRUE AND channel_id IS NOT NULL'],
};

/**
 * @param {import('discord.js').Guild} guild
 * @param {'cannabis'|'grow'} feature
 * @returns {Promise<{ feature: string, on: boolean, started: boolean, marked: object[], chosen: object[], markable: object[],
 *   limited: boolean, nowhere: boolean }>}
 *   marked    [{ id, name }] every channel marked 18+
 *   chosen    [{ id, name, commands: string[], posts: string[], stops: string[], canMark }] chosen for this feature and not marked;
 *             what for. stops: what the bot posts there by itself and no longer does once the rule applies; posts: what goes on
 *   markable  [{ id, name }] every other channel the bot could mark
 *   limited   the commands only work in chosen channels here
 *   nowhere   there is no channel left where the commands answer once the rule applies
 */
export async function adultChannelState(guild, feature, { db = pool } = {}) {
    const spec = getSpec(feature);
    const config = await getConfig(feature, guild.id);
    const uses = new Map();   // channel id -> { commands, posts, stops }
    const use = (id, kind, label) => {
        if (!id) return;
        const thread = guild.channels.cache.get(String(id));
        const key = String(thread?.isThread?.() ? thread.parentId : id);
        if (!uses.has(key)) uses.set(key, { commands: [], posts: [], stops: [] });
        uses.get(key)[kind].push(label);
    };
    for (const field of spec.fields.filter((f) => f.type === 'channel' || f.type === 'channels')) {
        const where = WHERE_COMMANDS_WORK.has(field.key);
        // "Leaderboard channel" is the setting; what the bot posts is the leaderboard.
        for (const id of normaliseIdList(config[field.key])) use(id, where ? 'commands' : STOPS.has(field.key) ? 'stops' : 'posts', where ? field.label : field.label.replace(/ channel$/, ''));
    }
    const [label, sql] = POSTS_ELSEWHERE[feature];
    try {
        const [rows] = await db.execute(sql, [guild.id]);
        for (const r of rows) use(r.channel_id, STOPS.has(label) ? 'stops' : 'posts', label);
    } catch (err) {
        logger.debug(`[AdultChannels] ${label} of ${guild.id} not read: ${err.message}`);
    }

    const byName = (a, b) => a.name.localeCompare(b.name);
    const channels = [...guild.channels.cache.values()].filter(canBeMarked);
    const marked = channels.filter(isAgeRestricted);
    const open = channels.filter((c) => !isAgeRestricted(c));
    const allowed = normaliseIdList(config.allowed_channels).filter((id) => guild.channels.cache.has(id));
    return {
        feature, on: isEnabledValue(config.enabled), started: adultRuleOn(),
        marked: marked.map((c) => ({ id: c.id, name: c.name })).sort(byName),
        chosen: open.filter((c) => uses.has(c.id)).map((c) => ({ id: c.id, name: c.name, ...uses.get(c.id), canMark: botCanMark(c) })).sort(byName),
        markable: open.filter((c) => !uses.has(c.id) && botCanMark(c)).map((c) => ({ id: c.id, name: c.name })).sort(byName),
        limited: allowed.length > 0,
        nowhere: allowed.length ? !allowed.some((id) => isAgeRestricted(guild.channels.cache.get(id))) : marked.length === 0,
    };
}

/**
 * The overview's line: for every server that has the feature on until the date, afterwards only when the commands answer nowhere or
 * something the bot posts by itself has stopped.
 */
export function adultChannelNeed({ feature, on, started, marked, limited, nowhere, chosen = [] }) {
    const stops = chosen.flatMap((c) => (c.stops || []).map((what) => `${what} in #${c.name}`)).join(', ');
    if (!on || (started && !nowhere && !stops)) return null;
    const { label } = getSpec(feature);
    const need = { key: `adult-channels:${feature}`, feature: label, page: feature };
    if (started) {
        const silent = nowhere ? `The ${label} commands only answer in channels marked 18+ in Discord. ${limited ? 'None of the channels they are limited to is marked' : 'No channel here is marked'}, so they answer nowhere.` : '';
        return { ...need, text: [silent, stops && `Not posted any more, because the channel is not marked 18+ in Discord: ${stops}.`].filter(Boolean).join(' '),
            fix: 'Mark a channel on the page, or in Discord under Edit channel, Overview, Age-restricted channel.' };
    }
    const n = marked.length;
    return { ...need, text: `From ${ADULT_ONLY_FROM_TEXT}, the ${label} commands only answer in channels marked 18+ in Discord. ${n ? `${n} channel${n === 1 ? ' is' : 's are'} marked here` : 'No channel is marked here yet'}.${stops ? ` These stop too until their channel is marked: ${stops}.` : ''}`,
        fix: 'The page lists your channels and shows how to mark one.' };
}

export default { adultChannelState, adultChannelNeed, canBeMarked, botCanMark };
