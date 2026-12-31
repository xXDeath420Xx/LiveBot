/*
 * The posts on the page "Destiny 2": who joined and who left a clan (with made-up names, nobody's leaving is shown again), the weekly post
 * with what Bungie names right now, and what Xûr has.
 */
import { BungieError, isSetUp } from '../destiny/bungie.js';
import { clansOf } from '../destiny/clans.js';
import { clanChangeMessage, weeklyMessage, xurMessage } from '../destiny/messages.js';
import { lastTuesday, thisWeek } from '../destiny/weekly.js';
import { xurNow } from '../destiny/xur.js';
import { getConfig, isEnabledValue } from '../feature-config.js';
import { serverTime } from './when.js';

const settingsFor = (on, channel) => async ({ guild, form }) => {
    const saved = await getConfig('destiny', guild.id);
    return { enabled: form.on('enabled', isEnabledValue(saved.enabled)), on: form.on(on, isEnabledValue(saved[on])), channelId: form.id(channel, saved[channel]) };
};
const missing = (s) => [s.enabled ? null : 'switch Destiny 2 on', s.on ? null : 'switch the post on', isSetUp() ? null : 'the bot has no access to Bungie yet'].filter(Boolean);

export const clan = {
    settings: settingsFor('clan_posts', 'clan_channel_id'),
    channel: (s) => s.channelId,
    async next(s, { guild }) {
        const lacking = [...missing(s), ...((await clansOf(guild.id)).length ? [] : ['add a clan'])];
        return lacking.length ? { missing: lacking } : 'within half an hour after somebody joined or left';
    },
    async build(s, { guild }) {
        const [first] = await clansOf(guild.id);
        const change = { clan: first || { name: 'Your clan', tag: 'CLAN' }, joined: [{ name: 'New Guardian#0001' }], left: [{ name: 'Old Guardian#0002' }] };
        return { message: clanChangeMessage(guild.id, change), example: 'the two names are made up' };
    },
};

export const weekly = {
    settings: settingsFor('weekly_enabled', 'weekly_channel_id'),
    channel: (s) => s.channelId,
    async next(s, { guild, now }) {
        const lacking = missing(s);
        if (lacking.length) return { missing: lacking };
        const { week } = await thisWeek().catch(() => ({}));
        return serverTime(guild.id, new Date(week?.to ?? lastTuesday(now.getTime()) + 7 * 86_400_000), now);
    },
    async build(s, { guild }) {
        try {
            return { message: weeklyMessage(guild.id, await thisWeek()), from: 'what Bungie names this week' };
        } catch (err) {
            if (err instanceof BungieError) return { nothing: err.message };
            throw err;
        }
    },
};

export const xur = {
    settings: settingsFor('xur_enabled', 'xur_channel_id'),
    channel: (s) => s.channelId,
    async next(s) {
        const lacking = missing(s);
        return lacking.length ? { missing: lacking } : { text: 'within a quarter of an hour after Xûr arrives' };
    },
    async build(s, { guild }) {
        try {
            const now = await xurNow();
            return now.here ? { message: xurMessage(guild.id, now, { arrived: true }), from: 'what he has right now' } : { nothing: 'Xûr is not here right now, so there is nothing to show.' };
        } catch (err) {
            if (err instanceof BungieError) return { nothing: err.message };
            throw err;
        }
    },
};
