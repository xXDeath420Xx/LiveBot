// Checked against: dashboard/views/partials/manage/free-games.ejs, dashboard/routes/api/features/free-games.js (add, edit, filters,
// SUBSCRIPTION_TOGGLES), core/post-previews (show and test), core/free-games-manager.js (buildAnnouncementEmbed, the message text), jobs/free-games-scheduler.js
// (one store every 15 minutes), commands/admin/alerts.js (freegames, gamenews groups, Administrator), dashboard/views/partials/manage/game-news.ejs,
// dashboard/routes/api/features/game-news.js (5 to 1440 minutes, custom providers), core/game-news-presets.js (75 presets, fortnite-news),
// core/game-patch-watcher-manager.js (the post, keyword filters), core/feature-config-spec.js (steam-watch), core/steam-watcher-manager.js (5 and 15 minutes), core/manage-nav.js (Game news & deals),
// commands/info/media.js (steam group, Manage Channels), jobs/steam-watch-scheduler.js, dashboard/views/partials/manage/steam-library.ejs,
// commands/games/steam-library.js, jobs/steam-library-sync.js, commands/games/destiny.js, core/destiny, jobs/destiny-scheduler.js, dashboard/views/partials/manage/destiny.ejs, docs/command-split-2026-11-18.md (/media is text, /steam and /alerts are slash).
export default {
    slug: 'game-news',
    title: 'Free games, patch notes, Steam and Destiny 2',
    area: 'tools',
    summary: 'Post free games and game patch notes in a channel, watch Steam games, see who owns what for game nights, and look up Destiny 2 careers and clans.',
    result: {
        image: 'game-news-discord',
        caption: 'A free game alert: the store, the old price struck through, how long it stays free, and links to claim it.',
    },
    before: [
        'You need **Manage Server**. The pages are on the dashboard under **Streams and feeds**: **Free games**, **Game news**, **Steam library**, **Steam Watch** and **Destiny 2**.',
    ],
    steps: [
        {
            title: 'Post free games in a channel',
            text: [
                'On **Free games**, choose the **Channel**, a **Role to mention** if you want one, and the **Message text** (up to 200 characters; left empty, the standard Free Game Alert line is used). Choose **Add subscription**. Each channel can have one subscription.',
                'A new subscription posts free-to-keep games from Steam, Epic Games, GOG and Prime Gaming. **Filters** changes that: the offers (**Free to keep**, **DLC & expansions**), the stores, and the platforms Windows, macOS and Linux. GOG is checked like the others but rarely gives a game away, and claiming a Prime Gaming game needs an Amazon Prime subscription.',
                'While you fill in the form, the newest free game is drawn as it will be posted. **Send test** in the list posts the newest one that gets through the filters to that channel, marked as a test, without pinging anyone. The stores are checked one at a time, one every 15 minutes, and new alerts go out every 15 minutes.',
            ],
            command: '/alerts freegames subscribe channel:#free-games mention-role:@Gamers',
            image: 'game-news-free-games',
        },
        {
            title: 'Follow patch notes and game news',
            text: [
                'On **Game news**, pick a title under **Game or source** from the catalogue of 75 games, Fortnite and Call of Duty included, or choose **Custom source**: an RSS or Atom feed, a game\'s Steam news by its app ID (only the developer\'s own posts), or an X account.',
                'Choose the **Channel**, a **Role to ping** if you want one, and **Check every** (from 15 minutes to 24 hours). **Only post if it mentions** and **Never post if it mentions** take words separated by commas, so one busy feed can be split over two channels.',
                'A new watcher first notes what the source already has, so it starts with the next new item. **Show me** fetches the newest item and draws it as it would be posted, and **Post a test** posts it once, marked as a test.',
            ],
            command: '/alerts gamenews add channel:#game-news game:Fortnite',
        },
        {
            title: 'Watch a Steam game for news, prices and workshop items',
            text: [
                'On the **Steam Watch** page, **Watch a game** asks what to post (news, price changes, Workshop items, games that are free for a while or Valve news), the game\'s name or app ID, the channel and whom to ping. Each one can be moved to another channel, paused or removed there, and **Price currency** is the one for price alerts. A game that is free, not out yet or sold only in packages has no price to watch: the list then says **No price** and why. **What a watch posts** on the page draws one post of each kind you have.',
                'The bot looks every 5 minutes, and every 15 at the Workshop. In Discord, type `/media steam watch` as a message with the game, what to watch and the channel; `/media steam watchers` lists them with their IDs and `/media steam unwatch` removes one. Watching, unwatching, mentions, the currency and `check` need **Manage Channels**; `news`, `price`, `search` and `watchers` are for everyone.',
            ],
        },
        {
            title: 'See who owns what for game nights',
            text: [
                'Members link their Steam with `/steam link`, which opens Steam\'s own sign-in. Only their list of owned games is kept; their SteamID is never shown, not even to you.',
                '`/steam who` lists who here owns a game, `/steam common` the games a group all own (your voice channel if you pick nobody), and `/steam night` posts a game night card with RSVP buttons.',
                'On **Steam library**, choose a **Board channel** and **Post board** for a live list of the most-owned games with **Link Steam**, **Refresh** and **Remove me** buttons. **Games on the board** is 5 to 30, and **Only list games owned by at least** 1 to 50 members.',
            ],
            command: '/steam night game:Stardew Valley when:Friday 9pm EST',
        },
        {
            title: 'Look up Destiny 2 careers and follow your clan',
            text: [
                'Switch **Destiny 2** on, on the page of that name. `/destiny profile` then shows the characters, time played and titles of any Bungie name; `/destiny stats` has PvE, the Crucible, Trials, Iron Banner and Gambit, `/destiny clears` the raids and dungeons, `/destiny weapons` the weapons used most and `/destiny loadout` what a character wears.',
                'Members say with `/destiny link` which Bungie name is theirs. Then nobody has to type it any more, and **Leaderboards** compares them. The button **Sign in with Bungie** under it proves that the account is theirs and takes it over from anybody who only typed the name. **Linked members** shows who is confirmed, and you can remove a link there.',
                'Under **Clans**, add your clan by name, number or its address on Bungie.net. `/destiny clan` shows its members and who is online. **Post who joins and leaves the clans**, **Post after the weekly reset** and **Post when Xûr arrives** each have a channel of their own, and **Show me** draws the post first. `/destiny xur` says what he has at any time.',
                'For clan roles, open **Roles for its members** under the clan, choose a role for every member and, if you like, one for a rank, and switch on **Roles for clan members**. The bot gives them to members who signed in with Bungie and takes back only what it gave, once somebody is out of the clan in two looks in a row. Switch it off or remove the clan, and it asks whether they keep the role.',
            ],
            command: '/destiny clears kind:Raids player:Name#1234',
        },
    ],
    notes: [
        'The `/alerts` commands are for administrators by default; the dashboard needs Manage Server. `/alerts freegames current` shows the free games right now and `/alerts gamenews catalogue` lists every game you can pick by name.',
        'Epic Games alerts link to the store page and to the Epic Games Launcher; the other stores link to the store page.',
        'Fortnite news is read from fortnite.com/news; most other titles use the game\'s Steam news or the publisher\'s feed.',
        'Steam libraries are read again about once a day, and when a member uses `/steam refresh`. A private game list counts as no games. Members who leave drop off the tally at once and are deleted after 30 days; `/steam unlink everywhere:true` deletes a member\'s link and games from every server.',
        '**Allow pasted profile links** on the Steam library page lets members paste a profile link instead of signing in. Anyone could paste someone else\'s, so turn it off to require Steam sign-in.',
        'Destiny 2 data comes from Bungie.net, and CertiFried is not affiliated with Bungie. What a player keeps private there is not shown, and of the vendors only Xûr is part of it: what the others sell differs from character to character. When Xûr comes and goes Bungie does not say, only when his stock changes. Linked accounts are read twice a day for the leaderboards; whoever opted out of leaderboards with `/privacy opt-out` is not on them.',
    ],
    related: ['social-feeds', 'announcements', 'chat-games'],
};
