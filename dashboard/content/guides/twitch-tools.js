// Checked against: dashboard/views/partials/manage/streaming.ejs (auto-track, live channel routing, teams and role-sync tabs),
// dashboard/views/manage-tailwind.ejs (pageMap: auto-track, teams, role-sync), dashboard/views/partials/add-team-modal.ejs,
// events/presenceUpdate.js (Streaming status with a twitch.tv link, role match, already-tracked skip), dashboard/routes/features/auto-track.js,
// core/auto-track-rules.js + core/auto-track-platforms.js (Streamer role option, YouTube status, linked Kick sweep: save, startup, 6 hours),
// commands/admin/systems.js (autotrack, Administrator), commands/admin/admin.js (teamsync, Manage Server), jobs/team-sync-scheduler.js (hourly),
// jobs/twitch-role-sync-scheduler.js (every 15 minutes, member links, role removal, auto-off), dashboard/views/partials/manage/twitch-clips.ejs,
// jobs/twitch-clip-checker.js (every 10 minutes, 5 per check, clipEmbed), commands/admin/alerts.js (clips group),
// dashboard/views/partials/manage/community-support.ejs, events/communitySupportTracker.js, commands/admin/shoutout.js (/alerts shoutout),
// core/command-mounts.js (shoutout under alerts), core/manage-nav.js, docs/command-split-2026-11-18.md.
export default {
    slug: 'twitch-tools',
    title: 'Auto-track, stream teams, Twitch roles and clips',
    area: 'streams',
    summary: 'Announce members who go live without adding them by hand, follow whole Twitch teams, give roles to your Twitch VIPs and moderators, and post new clips.',
    result: {
        image: 'twitch-tools-auto-track',
        caption: 'An auto-track mapping: Regulars who go live on Twitch are announced in #stream-alerts and get the Live now role.',
    },
    before: [
        'You need **Manage Server**. The pages are on the dashboard under **Streams and feeds**: **Auto-track**, **Stream teams**, **Twitch role sync**, **Twitch clips** and **Community support**.',
        'Go-live posts themselves (the default channel, the live role and the message) are set up as in [Go-live alerts](/docs/guides/go-live-alerts).',
    ],
    steps: [
        {
            title: 'Announce members who go live on Twitch',
            text: [
                'On **Auto-track**, under **Auto-track mappings**, choose a **Role** (or **Any member**), the **Announcement channel**, a **Live role**, **When the stream ends** and, if you like, a **Minimum level** members must reach first, then **Add mapping**. When a member with that role starts streaming on Twitch and Discord shows it in their status (Streaming, with a twitch.tv link), they are added as a streamer with those settings.',
                'Members already announced through self-promo, a team or a streamer you added are skipped, so nobody is announced twice.',
                'The first time a member is auto-tracked they also get your server\'s role named "Streamer" (or "Twitch Streamer"); divider roles and roles like "Live Streamer" are never given. Untick **Give the "Streamer" role** on the mapping when that role is one members pick for themselves. Tick **Also YouTube** to announce members whose Discord status shows them streaming on YouTube, and **Also Kick, for members who signed in to it** to announce the Kick channel of members who signed in to their Kick account on certifriedmultitool.com/stream; Kick is checked when you save the mapping and every six hours.',
                '**Live channel routing** above it sends some streamers somewhere else, for example subscribers to #subs-live. Give a rule a **Name**, a **Priority**, a **Live channel** and **Roles**; the highest priority rule that matches wins. Roles are checked again right before each post, so a lapsed subscriber falls back to the normal channel. A rule with no roles picks up your Twitch subscriber roles (tiers 1 to 3).',
            ],
            command: '/systems autotrack setup channel:#stream-alerts role:@Regulars',
            image: 'twitch-tools-auto-track',
        },
        {
            title: 'Follow a whole stream team',
            text: [
                'On **Stream teams**, choose **Add team**. **Twitch Team Name** is the last part of the team\'s address: for twitch.tv/team/mapleguild it is `mapleguild`. Pick an **Announcement Channel** (or the server default) and a **Live Role**.',
                'A **Live board channel** gets one message listing which team members are live right now, updated every minute. Use a channel nobody else posts in, so it stays at the top.',
                'Every member of the team is announced, and members who join the team later are picked up by the hourly team sync. Removing the team removes its streamers.',
            ],
            command: '/admin teamsync team team_name:mapleguild',
        },
        {
            title: 'Give Discord roles to your Twitch VIPs and moderators',
            text: [
                'On **Twitch role sync**, the broadcaster chooses **Connect Twitch account** and signs in. Pick the **VIP role** and the **Moderator role**, turn on **Sync roles** and choose **Save settings**.',
                'Linking a member to a Twitch account, and connecting another Twitch channel, decides who gets these roles. When one of them comes with staff permissions, only somebody who could give it in Discord can do that.',
                'Roles are checked every 15 minutes, or at once with **Sync now**, and taken away when someone stops being a VIP or moderator. The role goes to members who signed in to their Twitch account at certifriedmultitool.com/link/twitch, and to those you link under **Twitch moderators and VIPs**. Where the bot only thinks it knows who somebody is (it saw them streaming, they are on your streamer list, or the names match), they are listed under **Who are they on Twitch?**: nobody is given a role until you choose **Confirm**, and after **Not the same** the bot does not link them again. **Link high-confidence matches** applies every suggestion that scores 90 or more.',
                '**Add VIP** and **Add moderator** give the role on the broadcaster\'s Twitch channel straight away. **Remove Twitch VIP when they leave** takes away a member\'s Twitch VIP when they leave this Discord server.',
            ],
        },
        {
            title: 'Let Discord give a role for a Twitch fact (optional)',
            text: [
                'Discord can give a role by itself to members who are a Twitch partner, or a VIP or moderator on a Twitch channel the bot knows. In Discord, open **Server Settings**, then **Roles**, and pick the role. Under **Links**, select **Add requirement** and choose CertiFried Utility. A server that runs on [a bot of its own](/docs/guides/custom-bot) cannot use this.',
                'Each member connects once: they select the server\'s name in Discord, then **Linked Roles** and the role. Their Twitch account has to be linked as well, on [Linked accounts](/settings/accounts). The facts are brought up to date once a day.',
            ],
        },
        {
            title: 'Post new clips',
            text: [
                'On **Twitch clips**, type the **Twitch streamer** (a name or a twitch.tv link), choose the **Channel**, **Whose clips** (anyone\'s, or only the streamer\'s own) and the **Minimum views**, then **Add feed**.',
                'Only clips made after you add the feed are posted. Feeds are checked every 10 minutes and at most five clips go out per check. A clip below the minimum views is posted later, once it gets there.',
            ],
            command: '/alerts clips add streamer:rowanpike_plays channel:#stream-alerts',
            image: 'twitch-tools-clip',
        },
        {
            title: 'Reward members who raid and support',
            text: [
                'On **Community support**, turn on **Community support** and pick a **Raid channel**, a **Support channel** and a **Shoutout channel**. A post in the raid channel counts as a raid; a post in the support channel counts as support, or as a raid if it says "raided". The member mentions the streamer or posts their twitch.tv link.',
                'Under **Points**, raiding a non-affiliate is worth 10, raiding an affiliate 5 and a support post 3 unless you change them (1 to 100). Early on the 1st of each month (UTC) the top 10 supporters are posted in the shoutout channel, and their streams are announced there for that month.',
            ],
            command: '/alerts shoutout leaderboard',
        },
    ],
    notes: [
        'Auto-track sees Twitch and YouTube only while Discord shows the member as Streaming, and Kick only for members who linked a Kick channel. For TikTok, add the streamer on the Streamers page.',
        '`/admin teamsync exclude` stops team sync from adding a streamer again in this server, and `/admin teamsync include` lets it.',
        'If Twitch stops accepting the broadcaster\'s connection, role sync turns itself off and says so in the server log. Choose **Reconnect** on the Twitch role sync page to turn it back on.',
        'Clip posts show the title, the game, the length and the views, and say who made the clip.',
        '`/systems` and `/alerts` are for administrators by default.',
    ],
    related: ['twitch-analytics', 'go-live-alerts', 'stream-alert-options', 'self-promo'],
};
