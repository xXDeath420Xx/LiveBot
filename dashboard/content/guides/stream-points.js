// Checked against: dashboard/views/stream-bot/viewers-settings.ejs and core/stream-bot/viewers/settings.js (name, earning, ranks, gambling off by default),
// viewers/seed.js (the commands), views/stream-bot/community-games.ejs, community-more.ejs, community-store.ejs and _community-commands.ejs (labels, Turn all
// on), core/stream-bot/community/shop.js (!store, !redeem, delivery, refunds), views/studio-web-economy.ejs, public/js/studio-web/economy.js and
// core/stream-bot/economy/settings.js (the games, drops, tiers, season pass, everything off by default), views/stream-bot/viewers.ejs and viewer.ejs (changing
// points, linking accounts), import.ejs (points from a spreadsheet), youtube/policy.js (no points on YouTube), viewers/privacy.js (400 and 30 days).
export default {
    slug: 'stream-points',
    title: 'Points, games and a store for your viewers',
    area: 'streams',
    summary: 'Viewers earn points by watching, play for them in chat and spend them in your store. It is free for everyone, and nobody can buy points.',
    result: {
        image: 'stream-points-store',
        caption: 'The store: what viewers can get for their points, how many are left and what happens when somebody redeems one.',
    },
    before: [
        'You need the [stream bot](/docs/guides/stream-bot) with your Twitch or Kick channel linked.',
    ],
    steps: [
        {
            title: 'Name your points and say how they are earned',
            text: [
                'Open [the settings for viewers and points](/stream/bot/viewers/settings). **Keep viewer records** has to be on. Type a name, such as leaves, and choose how many points people get for watching while you are live, and for a follow, a sub, Bits, Kicks or a raid.',
                '**Ranks** are names for loyal viewers, by hours watched or by points.',
            ],
        },
        {
            title: 'Add the chat commands',
            text: [
                'At the bottom of that page, **Add the chat commands** adds `!points`, `!top`, `!give` and `!gamble`, and two for moderators. Each is an automation and starts switched off: switch on what you want on [Automations](/stream/bot/automations).',
            ],
            command: '!points',
        },
        {
            title: 'Choose the games',
            text: [
                '[Chat games](/stream/bot/community/games) has slots, duels, heists, raffles and a line-up for viewers who want to play with you. [More games](/stream/bot/community/more) has auctions, emote bingo and vote kick. [Points games and economy](/studio/web/economy) has roulette, fishing, race betting, hangman, trivia and more.',
                'Switch on a game, set the smallest and the largest bet, and save. Then choose **Add the chat commands** on the same page. They start switched off too; all of them are listed on [Automations](/stream/bot/automations).',
            ],
            command: '!slots 100',
            image: 'stream-points-games',
        },
        {
            title: 'Open a store',
            text: [
                'On [the store page](/stream/bot/community/store), add an item with a name and a cost. **Run this automation** says what happens when somebody gets it: a sound, a text on screen, another scene. You can also hand items over yourself.',
                'Viewers type `!store` to see the items and `!redeem` with a name or a number. Under **Recent redemptions** you can give the points back.',
            ],
            command: '!redeem hydrate',
        },
        {
            title: 'Drops, tiers and a season (optional)',
            text: [
                '[Points games and economy](/studio/web/economy) can also drop points into chat now and then: the first few people to type the word get them.',
                'With **Loyalty tiers**, regulars earn faster. The **Season pass** gives badges and store items for watching and chatting. It is free for everyone and can never be bought.',
            ],
        },
        {
            title: 'Look after the points',
            text: [
                'Open somebody on [Viewers and points](/stream/bot/viewers) to add or take points with a note, to see where their points came from, and to link their Twitch and Kick accounts.',
            ],
            image: 'stream-bot-viewers',
        },
    ],
    notes: [
        'Viewers on YouTube do not earn or spend points: YouTube does not allow rewards for watching or chatting. Their watch time is still counted.',
        'Points have no money value. `!gamble` stays off until you allow it in the settings.',
        'Coming from another bot? [Import](/stream/bot/import) takes over points and watch time from a spreadsheet.',
        'Kick has no list of who is watching, so on Kick only people who chat earn points for watching.',
        'A viewer\'s record is deleted 400 days after they were last seen, 30 days on YouTube.',
    ],
    related: ['stream-rewards-effects', 'switch-chat-bots', 'stream-bot'],
};
