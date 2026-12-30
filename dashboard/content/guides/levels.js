// Checked against: core/leveling-manager.js, core/leveling-settings.js, commands/community/level.js,
// commands/community/rankcard.js, utils/rank-card-generator.js, dashboard/routes/public-leaderboard.js,
// jobs/leveling-monthly-reset.js, dashboard/views/partials/manage/leveling.ejs (curves, reaction XP, Stream XP, boosts, no-XP lists, Member XP),
// core/level-periods.js (this week, this month), core/level-import.js (levels from another bot).
export default {
    slug: 'levels',
    title: 'Levels, role rewards and rank cards',
    area: 'community',
    summary: 'Members earn XP for chatting, level up, and get roles at the levels you choose.',
    result: {
        image: 'levels-discord',
        caption: 'A level-up post with a role reward, then the rank card a member gets from /level rank.',
    },
    steps: [
        {
            title: 'Turn on leveling',
            text: [
                'Leveling is off until you turn it on. On the dashboard, open **Community**, then **Leveling**, and switch it on.',
                'Each message earns 15 XP plus a random 0 to 9, at most once every 60 seconds per member. Change both with `xp_per_message` and `cooldown`, or on the page.',
            ],
            command: '/level setup enabled:True',
            image: 'levels-page',
        },
        {
            title: 'Choose where level-ups are announced',
            text: [
                '**Announce level-ups in** can be the channel the member was talking in, a DM to the member, a fixed channel, or nowhere. The **Message** can use `{user}` (a mention), `{username}`, `{level}` and `{server}`; the default is "Congrats {user}! You reached **Level {level}**!".',
                '**Announce every** and **Only levels with a role reward** keep the channel quiet on busy servers.',
            ],
        },
        {
            title: 'Add role rewards',
            text: [
                'In **Role rewards**, enter a **Level** and a **Role to give**, then select **Add reward**. **Earlier rewards** decides whether members keep every reward role or only the highest.',
                'The bot needs Manage Roles, and can only give roles below its own highest role. You can only add a role you could give by hand in Discord: below your own highest role, and without permissions you do not have.',
            ],
            command: '/level role-reward add level:15 role:@Sapling',
        },
        {
            title: 'Set how fast XP comes in',
            text: [
                'Under **XP rate**, **Level curve** is what each level costs. **Steeper each level** is the usual one: 155 XP for level 1, 1,100 for level 10. **Linear** adds 100 XP a level: 75 for level 1, 975 for level 10, the same as Arcane\'s Linear curve. When you change it, everybody keeps their XP and moves to the level it is worth on the new curve.',
                '**XP per message** with an **Up to** gives a random amount between the two. **Weekend multiplier** changes what Saturday and Sunday are worth.',
                '**Reaction XP** gives XP for adding reactions, for getting them, or both. **Stream XP** gives XP to members who watch, chat in or raid each other\'s Twitch streams; they link Twitch once at [/link/twitch](/link/twitch). Both are off until you switch them on.',
            ],
        },
        {
            title: 'Leave channels and roles out, or give them more',
            text: [
                'Under **No-XP channels and roles**, pick the channels where nobody earns XP, such as a bot channel, and the roles that never earn any.',
                '**XP boosts** does the opposite: a role or a channel can earn from 0.25 to 5 times the usual XP, for example for server boosters.',
            ],
        },
        {
            title: 'Change a member\'s XP',
            text: [
                'Under **Member XP**, find the member and add XP, remove it, set the total or put them on a level. Their reward roles follow, and the change goes to the audit log. This is also how members who were already past a level get a reward you add later.',
            ],
        },
        {
            title: 'Show rank cards',
            text: [
                'Anyone can run `/level rank` for their card, or add `user:` for someone else\'s. Members style their own card with `/rankcard`: a preset such as `/rankcard background preset name:forest`, colours with `/rankcard color`, and `/rankcard preview` to check it.',
                'The **Rank Cards** page decides whether members may customise their card and from which level.',
            ],
            command: '/level rank',
            image: 'levels-rank-card',
        },
        {
            title: 'Share the leaderboard',
            text: [
                '`/level leaderboard` shows the top 10 per page in Discord. Every server with leveling on also has a public leaderboard page at `/lb/` followed by the server ID; members who opted out of leaderboards or turned message logging off are left out. Share the link in Discord and the preview shows the first five; Discord keeps a preview for about half an hour, so it says when the standings are from.',
                'Both can show **This week** or **This month** instead of all time: the XP earned since Monday or the first of the month, in the timezone set on **General settings**. The page has a tab for each, and in Discord it is `/level leaderboard period:This week`. Voice XP counts on these two boards, and XP that staff add does too. Putting somebody on a level does not.',
            ],
            command: '/level leaderboard',
        },
        {
            title: 'Bring levels over from another bot',
            text: [
                'At the bottom of **Leveling**, open **Levels from another bot**. **Open your MEE6 board** opens your own board as data: copy everything on it and paste it into **The list**. If it says you are not allowed, switch on **Make my server\'s leaderboard public** under Leaderboard in MEE6\'s dashboard. MEE6 does not let bots read its boards, so the bot cannot fetch it for you.',
                'For any other bot, paste or pick a file with one member per line: an ID, a mention or a username, and then the level or the XP. Choose what stays as it was there: the level, the XP, or both, in which case your server takes over MEE6\'s level curve.',
                'Select **Show what changes**, look through it and select **Save these levels**. Members who have more here keep it, unless you switch on **Replace what members have here**. No level-up is posted. For the reward roles, use **Give to everyone who qualifies** under **Role rewards**.',
            ],
        },
        {
            title: 'Reward members for coming back',
            text: [
                'Loyalty points are apart from levels: a member earns some for every day they are active, more for days in a row. Switch **Loyalty Points** on, then use **Add a reward** on that page for what they can buy: a role, coins, XP or something your staff hand out. Each can be changed, sold out or removed at any time.',
                'Members see their points with `/level loyalty balance`, the rewards with `/level loyalty rewards`, and buy one with `/level loyalty redeem`. `/level loyalty reward-add` adds one from Discord.',
            ],
            command: '/level loyalty rewards',
        },
    ],
    notes: [
        'Reaching level L from the one before takes 5 × L² + 50 × L + 100 XP: 155 XP for level 1, then another 220 for level 2.',
        'Members also earn voice XP (5 a minute by default). It is shown separately and does not change their level. Time in voice is counted per channel, so a no-XP or boosted voice channel applies only to the time spent in it, and a bot restart does not lose it.',
        'The cooldown can be 10 to 300 seconds, on the page and in `/level setup`.',
        'For a double-XP weekend, run `/level xp-event start multiplier:2 duration:2d`.',
        'Levels can reset on a schedule: off by default, every 30 days when on, and the first reset comes that long after you switch it on. **Reset all levels** at the bottom of the page does it at once. `/level reset` puts one member back to level 0 and needs Administrator. Each of them takes back the level reward roles and empties the boards of this week and this month for whoever is reset.',
        'Members who were past a level before you added its reward get the role with **Give to everyone who qualifies**, under the list of rewards.',
    ],
    related: ['reaction-roles', 'community', 'economy'],
};
