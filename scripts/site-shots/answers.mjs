/*
 * What pages of the dashboard ask for after they are drawn, answered with Maple Hollow's invented data: the parts that are on many
 * pages, or below the edge of the picture. A scene that shows one of them answers the address itself (ctx.stub); that answer wins.
 * The shapes are the ones of the routes named at each line (dashboard/routes/...). An address nobody answers still fails the picture.
 *
 *   commonAnswers(demo) -> [[pattern, (pathname, req) => answer, or null for none], ...]
 */

/**
 * The line about the next post in the row with "Show me" (core/post-previews, routes/api/features/post-preview.js), by feature. The message itself
 * (a POST) belongs to the scene whose picture shows it.
 */
const NEXT = {
    'event-start': 'Next post: on Friday at 20:00, your server\'s time.',
    'event-reminder': 'Next message: on Friday at 19:30, your server\'s time.',
    'free-games': 'Next post: when a store gives away the next game.',
    modmail: 'Next message: when a member writes to the bot and chooses this server.',
    'stream-roundup': 'Next post: on 1 December at 12:00, your server\'s time.',
    'go-live': 'Next post: when a tracked streamer goes live.',
    'stream-ended': 'Next change: when a stream ends.',
    weather: 'Next message: when the National Weather Service warns about a place a member saved, only to that member. 3 members have saved one.',
};

export function commonAnswers(demo) {
    const { guild, member: M, D } = demo;
    const at = (path) => new RegExp(`^/api/guilds/\\d+/${path}/?$`);
    const person = (m) => ({ id: m.id, username: m.username, displayName: m.displayName, avatar: null, inServer: true });
    return [
        // on every page: the line about missing Twitch permissions (stream-bot-permissions.js)
        [/^\/stream\/bot\/api\/permissions$/, () => ({ ok: true, banner: { show: false, items: [] } })],
        [at('preview/[a-z-]+'), (pathname, req) => (req && req.method !== 'GET' ? null : { line: { text: NEXT[pathname.split('/preview/')[1].replace(/\/$/, '')] || 'Next post: tomorrow at 18:00, your server\'s time.', tone: '' } })],
        // protection
        [at('protection-settings/trusted'), () => ({ canChange: true, users: [] })],                                   // protection-settings.js
        [at('global-ban/reports'), () => ({ success: true, canVote: true, why: null, open: 0, reports: [] })],          // features/global-ban.js
        [at('global-ban/appeals'), () => ({ success: true, canAccept: true, why: null, appeals: [] })],
        [at('scam-pictures'), () => ({ canChange: true, why: null, copies: 'Copies of these pictures are deleted.', pictures: [
            { id: 4, label: 'Fake casino, "claim your $2,700"', at: D(2026, 11, 12, 18), shared: false, by: M.juniper?.displayName || 'Juniper Vale', automatic: false }] })],
        // moderation
        [at('mod-reasons'), () => ({ reasons: [{ alias: 'spam', reason: 'Spam or advertising', uses: 14, last: D(2026, 11, 17, 9) }, { alias: 'raid', reason: 'Part of a raid', uses: 6, last: D(2026, 11, 2, 21) }] })],
        [at('moderation/ban-requests'), () => ({ channelId: null, approverRoleIds: [], requesterRoleIds: [] })],
        [at('insight/ban-log'), () => ({ rows: [] })],
        [at('erase'), () => ({ canErase: true, why: null, waiting: 0, channels: [], job: null, earlier: [],
            settings: { enabled: false, on_leave: false, on_kick: false, on_ban: false, include_mentions: false, exempt_mod_logs: true, archive_before: true, grace_minutes: 10 } })],   // member-erase.js
        [at('automod/rules'), () => ({ rules: [], eventTypes: {}, triggerTypes: {}, actionTypes: {} })],
        [at('automod/whitelist'), () => ({ success: true, whitelist: [] })],
        [at('message-patterns'), () => ({ patterns: [] })],
        // members
        [at('leveling-admin/members'), () => ({ top: true, members: [[M.pip, 31, 412], [M.fennel, 27, 1980], [M.rowan, 24, 77]].filter(([m]) => m)
            .map(([m, level, xp]) => ({ user: person(m), level, xp, totalXP: level * level * 100 + xp, xpForNextLevel: (level + 1) * 220, hasRow: true })) })],
        [at('leveling-admin/xp-event'), () => ({ current: null, recent: [] })],
        [at('leveling-admin/give-rewards'), () => ({ run: null })],
        [at('leveling-admin/reset'), () => ({ reset: null })],
        [at('autoroles/backfill'), () => ({ success: true, status: null })],
        [at('role-invites'), () => ({ success: true, links: [], problem: null, paused: false })],
        // streams, events, music
        [at('shared-live'), () => ({ shared: null, choices: [{ id: guild.id, name: guild.name }], elsewhere: [] })],
        [at('streaming/teams/excluded'), () => ({ success: true, excluded: [] })],
        [at('stream-roundup'), () => ({ success: true, zone: 'Europe/London', last: 'Last post: October 2026.' })],
        [at('staff-links'), () => ({ on: false, channels: [], roles: [] })],
        [at('event-cards'), () => ({ events: [], polls: [] })],
        [at('event-cards/calendar'), () => ({ link: null })],
        [at('music-panel'), () => ({ channelId: null, channel: null })],
    ];
}

export default { commonAnswers };
