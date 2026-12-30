/*
 * What some features need before they work: the channels they post in and the roles they give (29 December 2026).
 *
 * The daily check (core/perm-drift.js) goes through all of them for the overview. The page itself says them too, at the top, as it is
 * when the page is opened (pageProblems there), except those that are `said` further down on it by the line "What gets posted"
 * (core/post-previews). It is shown on the dashboard only: nothing about it is posted in the server, and nobody gets a message.
 *
 * Each entry reads its settings with rows(sql, params), which answers [] when a table is not there, and returns needs as
 * core/perm-drift-logic.js describes them. A feature that is off needs nothing.
 */
import { CHANNEL_PERMS } from './perm-drift-logic.js';

const on = (v) => v === 1 || v === true || v === '1';
const channel = (id, feature, perms = CHANNEL_PERMS) => ({ kind: 'channel', id: String(id), feature, perms });
const said = (need) => ({ ...need, said: true });

/**
 * A switch that is on while nothing is chosen for it, most often the channel it posts to: the server believes that something works,
 * and nothing comes. A row counts when one of the switches in `on` is on and every column in `to` is empty (`each: true`: one empty
 * column is enough). The next such switch is one more row here; tests/page-needs.test.js runs over all of them.
 *
 *   page     where it is put right          table     a table with a guild_id
 *   said     as above                       managed   or a feature kept in guild_feature_config
 *
 * Not here, because empty means something else there: features that then post where the command was used, or in every channel
 * (auto-publish), and the protections, whose alerts go to the mod log instead (core/settings-agreement.js, silentProtections).
 */
export const NOTHING_CHOSEN = Object.freeze([
    { key: 'twitch-alerts:no-channel', feature: 'Twitch alerts', page: 'role-sync', table: 'twitch_analytics_alerts_config', to: ['alert_channel_id'],
        on: ['notify_hype_train', 'notify_record_peak', 'notify_goal_reached', 'notify_raid_in', 'notify_chatter_watch', 'ai_prediction_commentary'],
        text: 'Alerts about your Twitch channel are ticked, but no alert channel is chosen, so none of them is posted.',
        fix: 'Open Twitch analytics from the Twitch role sync page and choose an alert channel under Alerts and tools, or untick them.' },
    { key: 'twitch-weekly:no-channel', feature: 'Weekly Twitch summary', page: 'role-sync', table: 'twitch_analytics_alerts_config', on: ['weekly_digest_enabled'], to: ['alert_channel_id', 'weekly_digest_dm_user_id'],
        text: 'The weekly Twitch summary is ticked, but there is neither an alert channel nor a member to send it to, so it is not sent.',
        fix: 'Open Twitch analytics from the Twitch role sync page and choose an alert channel under Alerts and tools, or untick it.' },
    { key: 'welcome:goodbye-no-channel', feature: 'Farewell messages', page: 'welcome', table: 'welcome_settings', on: ['goodbye_enabled'], to: ['goodbye_channel_id'],
        text: 'Farewell messages are switched on, but no farewell channel is set, so nothing is posted when someone leaves.',
        fix: 'Pick a farewell channel on the Welcome messages page, or switch farewells off.' },
    { key: 'welcome:ban-no-channel', feature: 'Ban announcements', page: 'welcome', table: 'welcome_settings', on: ['ban_enabled'], to: ['ban_channel_id'],
        text: 'Ban announcements are switched on, but no ban channel is set, so bans are not announced.',
        fix: 'Pick a ban channel on the Welcome messages page, or switch ban announcements off.' },
    { key: 'welcome:boost-nothing', feature: 'Boost thanks', page: 'welcome', table: 'welcome_settings', on: ['boost_enabled'], to: ['boost_channel_id', 'boost_role_id'],
        text: 'Boost thanks are switched on, but neither a channel nor an extra role is set, so nothing happens when somebody boosts.',
        fix: 'Pick a boost channel or an extra role on the Welcome messages page, or switch boost thanks off.' },
    { key: 'event-schedule:no-channel', feature: 'Event schedule', page: 'event-schedule', table: 'event_schedule_config', on: ['is_enabled'], to: ['channel_id'],
        text: 'The event calendar is switched on, but no channel is set, so it is not posted.',
        fix: 'Pick a channel on the Event schedule page.' },
    { key: 'event-reminders:no-channel', said: true, feature: 'Event start posts', page: 'event-reminders', managed: 'event-reminders', on: ['announce_enabled'], to: ['announce_channel_id'],
        text: 'Posts at the start of a Discord event are switched on, but no channel is chosen, so none are made.',
        fix: 'Choose the start announcement channel on the Event reminders page, or switch the posts off.' },
    { key: 'birthday:no-channel', said: true, feature: 'Birthdays', page: 'birthday', table: 'birthday_config', on: ['enabled'], to: ['announcement_channel_id'],
        text: 'Birthdays are switched on, but no channel is chosen, so nobody is congratulated.',
        fix: 'Choose a channel on the Birthdays page, or switch birthdays off.' },
    { key: 'weekly-recap:no-channel', said: true, feature: 'Weekly recap', page: 'weekly-recap', table: 'weekly_recap_config', on: ['enabled'], to: ['channel_id'],
        text: 'The weekly recap is switched on, but no channel is chosen, so it is not posted.',
        fix: 'Choose a channel on the Weekly recap page, or switch the recap off.' },
    { key: 'confessions:no-channel', feature: 'Confessions', page: 'confessions', table: 'confession_config', on: ['enabled'], to: ['channel_id'],
        text: 'Confessions are switched on, but no channel is chosen, so none can be posted.',
        fix: 'Choose a channel on the Confessions page, or switch them off.' },
    { key: 'suggestions:no-channel', feature: 'Suggestions', page: 'suggestions', table: 'suggestion_config', on: ['enabled'], to: ['suggestions_channel_id'],
        text: 'Suggestions are switched on, but no channel is chosen, so nobody can send one.',
        fix: 'Choose a channel on the Suggestions page, or switch them off.' },
    { key: 'self-promo:no-channel', feature: 'Self-promo', page: 'self-promo', table: 'self_promo_config', on: ['enabled'], to: ['channel_id'],
        text: 'Self-promo is switched on, but no channel is chosen, so links to streams are not picked up anywhere.',
        fix: 'Choose a channel on the Self-promo page, or switch it off.' },
    { key: 'community-support:no-channel', feature: 'Community support', page: 'community-support', table: 'community_support_config', on: ['enabled'], to: ['raid_channel_id', 'support_channel_id'],
        text: 'Community support is switched on, but neither a raid channel nor a support channel is chosen, so nobody can earn points.',
        fix: 'Choose one of them on the Community support page, or switch it off.' },
    { key: 'stream-roundup:no-channel', said: true, feature: 'Monthly round-up', page: 'streamers', managed: 'stream-roundup', on: ['enabled'], to: ['channel_id'],
        text: 'The monthly round-up of the streamers is switched on, but no channel is chosen, so it is not posted.',
        fix: 'Choose a channel under Monthly round-up on the Streamers page, or switch it off.' },
    { key: 'stream-requests:no-channel', feature: 'Stream requests', page: 'stream-signup', managed: 'stream-requests', on: ['enabled'], to: ['panel_channel_id', 'requests_channel_id'], each: true,
        text: 'Members can ask to be announced, but a channel for the button or for the requests is missing, so nobody can ask.',
        fix: 'Choose both channels on the Streamer sign-up page, or switch requests off.' },
    { key: 'throne-birthdays:no-channel', feature: 'Throne birthday reminders', page: 'throne', table: 'throne_guild_settings', on: ['birthday_reminder'], to: ['birthday_channel_id'],
        text: 'Throne birthday reminders are switched on, but no channel is chosen, so none are posted.',
        fix: 'Choose a channel under Extras on the Throne page, or switch them off.' },
    { key: 'throne-recap:no-channel', feature: 'Throne monthly recap', page: 'throne', table: 'throne_guild_settings', on: ['monthly_spotlight'], to: ['spotlight_channel_id'],
        text: 'The monthly Throne recap is switched on, but no channel is chosen, so it is not posted.',
        fix: 'Choose a channel under Extras on the Throne page, or switch it off.' },
]);

/** Is something on here for which nothing is chosen? `row`: the saved settings, or nothing. */
export function nothingChosen(rule, row) {
    if (!row || !rule.on.some((c) => on(row[c]))) return false;
    const empty = (c) => row[c] == null || String(row[c]).trim() === '';
    return rule.each ? rule.to.some(empty) : rule.to.every(empty);
}

async function switchNeeds(page, guildId, rows) {
    const out = [];
    for (const rule of NOTHING_CHOSEN.filter((r) => r.page === page)) {
        const list = rule.table ? await rows(`SELECT * FROM ${rule.table} WHERE guild_id = ?`, [guildId])
            : (await rows('SELECT config FROM guild_feature_config WHERE guild_id = ? AND feature_key = ?', [guildId, rule.managed])).map((r) => (typeof r.config === 'string' ? JSON.parse(r.config) : r.config));
        if (list.some((row) => nothingChosen(rule, row))) out.push({ kind: 'setup', key: `setup:${rule.key}`, feature: rule.feature, text: rule.text, fix: rule.fix, ...(rule.said ? { said: true } : {}) });
    }
    return out;
}

/** What a page needs beyond its switches: channels the bot may post in, roles it may give. */
const OWN_NEEDS = {
    async confessions(guildId, rows) {
        const [c] = await rows('SELECT enabled, channel_id, require_approval, mod_channel_id FROM confession_config WHERE guild_id = ?', [guildId]);
        if (!c || !on(c.enabled)) return [];
        const needs = c.channel_id ? [channel(c.channel_id, 'Confessions')] : [];
        if (on(c.require_approval) && c.mod_channel_id) needs.push(channel(c.mod_channel_id, 'Confession review'));
        return needs;
    },

    async starboard(guildId, rows) {
        return (await rows('SELECT channel_id, name FROM starboard_config WHERE guild_id = ? AND enabled = 1', [guildId]))
            .map((b) => channel(b.channel_id, b.name ? `Starboard "${b.name}"` : 'Starboard'));
    },

    async birthday(guildId, rows) {
        const [c] = await rows('SELECT enabled, announcement_channel_id, birthday_role_id, cards_enabled, card_channel_id FROM birthday_config WHERE guild_id = ?', [guildId]);
        if (!c || !on(c.enabled)) return [];
        const needs = c.announcement_channel_id ? [said(channel(c.announcement_channel_id, 'Birthdays'))] : [];
        if (on(c.cards_enabled) && c.card_channel_id) needs.push(said(channel(c.card_channel_id, 'Birthday cards')));
        if (c.birthday_role_id) needs.push({ kind: 'role', id: String(c.birthday_role_id), feature: 'Birthday role' });
        return needs;
    },

    async 'scheduled-messages'(guildId, rows) {
        return (await rows("SELECT channel_id, COALESCE(embed_data, '') <> '' AS embed FROM scheduled_announcements WHERE guild_id = ? AND enabled = 1", [guildId]))
            .map((m) => channel(m.channel_id, 'Scheduled messages', on(m.embed) ? CHANNEL_PERMS : ['ViewChannel', 'SendMessages']));
    },

    async 'event-reminders'(guildId, rows) {
        const [r] = await rows("SELECT config FROM guild_feature_config WHERE guild_id = ? AND feature_key = 'event-reminders'", [guildId]);
        const c = (typeof r?.config === 'string' ? JSON.parse(r.config) : r?.config) ?? {};
        return on(c.announce_enabled) && c.announce_channel_id ? [said(channel(c.announce_channel_id, 'Event announcements'))] : [];
    },

    async 'vc-sounds'(guildId, rows) {
        const [c] = await rows('SELECT enabled FROM vc_sound_config WHERE guild_id = ?', [guildId]);
        if (!c || !on(c.enabled)) return [];
        // The same clips as core/vc-sound-manager.js getSounds(): the server's own and the default ones.
        if ((await rows("SELECT 1 FROM vc_sound_files WHERE enabled = 1 AND guild_id IN (?, 'default') LIMIT 1", [guildId])).length) return [];
        return [{
            kind: 'setup', key: 'setup:vc-sounds:no-clip', feature: 'VC sound drops',
            text: 'Sound drops are switched on, but there is no clip to play, so nothing is heard.', fix: 'Add a clip on the VC sound drops page, or switch the drops off.',
        }];
    },

    async qotd(guildId, rows) {
        const list = await rows('SELECT channel_id, thread_enabled, pin_message FROM qotd_channels WHERE guild_id = ? AND enabled = 1', [guildId]);
        if (!list.length || !(await (await import('./qotd-channels.js')).qotdEnabledFor(guildId))) return [];   // switched off: core/settings-agreement.js
        return list.map((r) => said(channel(r.channel_id, 'Question of the Day', [...CHANNEL_PERMS, ...(on(r.thread_enabled) ? ['CreatePublicThreads'] : []), ...(on(r.pin_message) ? ['PinMessages'] : [])])));
    },
};

/** page -> (guildId, rows) => needs */
export const PAGE_NEEDS = Object.freeze(Object.fromEntries([...new Set([...Object.keys(OWN_NEEDS), ...NOTHING_CHOSEN.map((r) => r.page)])].map((page) =>
    [page, async (guildId, rows) => [...await switchNeeds(page, guildId, rows), ...(await OWN_NEEDS[page]?.(guildId, rows) ?? [])]])));
