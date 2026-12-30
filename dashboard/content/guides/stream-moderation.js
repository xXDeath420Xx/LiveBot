// Checked against: dashboard/views/studio-web-filters.ejs and public/js/studio-web/filters.js (rules, punishments, who is skipped, Try a
// message), services/certifried-bot/automod.js and link-permits.js (order of the rules, !permit for 60 seconds, new channels start with
// everything off), core/stream-bot/moderation/settings.js (what a lockdown switches on, its triggers, trusted commands), commands.js
// (!lockdown, !lockdown off, !sweep, !sweep undo, !ping and who may), automod-queue.js, views/studio-web-moderation.ejs and its script (Preview,
// Undo, Allow, Deny, unban requests), studio-web-mod-settings.ejs (section names, chat history 14 days, shared ban list), studio-web-chat-guard.ejs,
// studio-web-chat-history.ejs (log 90 days), studio-web-tester.ejs, dashboard/routes/kick-channel.js (the filters of a Kick channel).
export default {
    slug: 'stream-moderation',
    title: 'Keep your stream chat clean',
    area: 'streams',
    summary: 'Filters for links, spam and banned words in your chat, a lockdown and a sweep for rough moments, and a log of what was done.',
    result: {
        image: 'stream-moderation-filters',
        caption: 'The Chat filters page: every rule has its own switch, and below them you choose what happens to the viewer.',
    },
    before: [
        'Link your channel on [Connections](/stream/bot/connections) first; the [Stream bot guide](/docs/guides/stream-bot) goes through it.',
        'Nothing here does anything until you switch it on.',
    ],
    steps: [
        {
            title: 'Choose what the bot removes',
            text: [
                'Open [Chat filters](/studio/web/filters) and switch on the rules you want: links, capital letters, symbols, repeats, long messages, banned words and more. The number next to a rule says how much of it is allowed.',
                'Under **Banned words and phrases**, separate the words with commas. A word matches only on its own; `scam*` also catches "scammer". With **Catch look-alike spellings** on, "fr3e" counts as "free".',
                'While links are filtered, a moderator can type `!permit` and a name. That viewer may then post a link in the next 60 seconds.',
            ],
            command: '!permit wren_reads',
        },
        {
            title: 'Choose what happens to the viewer',
            text: [
                'The message is always removed. **What happens to the viewer** can add a time-out for each rule: every time, or only when somebody breaks a rule again soon after.',
                'You are never filtered. Under **Who the filters skip** you choose whether moderators, VIPs and subscribers are left alone as well.',
                '**Try a message** shows what the settings on the page would do, before you save them. The [message tester](/studio/web/tester) also shows which command, keyword or automation would answer.',
            ],
        },
        {
            title: 'Get a lockdown ready',
            text: [
                'A lockdown is for a wave of spam or a bot raid. On Twitch it can switch on followers-only, slow mode, Shield Mode and a stricter AutoMod; on Kick and YouTube it removes lines from people who never chatted before. You choose the set on [Moderation settings](/studio/web/mod-settings).',
                'You or a moderator start it with `!lockdown` and end it with `!lockdown off`, or with the button on the [moderation page](/studio/web/moderation). It also ends by itself once chat is quiet, and everything goes back to how it was.',
                'With **Start by itself** under **Lockdown: when**, it needs nobody, for example when many people chat for the first time at once. **Lockdown: live and offline** keeps chat locked between your streams.',
            ],
            command: '!lockdown',
        },
        {
            title: 'Sweep away what was just said',
            text: [
                '`!sweep` and a phrase removes every recent message with it. You and your moderators are never swept.',
                'On the [moderation page](/studio/web/moderation), **Preview** first shows what would go. A sweep can also time people out, and **Undo** lifts those time-outs again. A removed message cannot come back.',
            ],
            command: '!sweep cheap followers',
            image: 'stream-moderation-page',
        },
        {
            title: 'Answer what Twitch is holding',
            text: [
                'The same page lists the messages that Twitch\'s AutoMod holds back, with **Allow** and **Deny**, and what banned viewers wrote in their unban requests. Both are only on Twitch.',
                'A moderator who needs you types `!ping` and a message. It shows on this page and never on your stream.',
            ],
        },
        {
            title: 'Spoilers, backseating and harassment (optional)',
            text: [
                'On [Spoiler and backseat guard](/studio/web/chat-guard), list what you do not want spoiled about your game and choose what happens to such a message. CertiFried\'s own language models read the lines that look like it; questions and talk about what already happened are left alone.',
                '**Try a message** there shows what the guard would say about a line.',
            ],
        },
        {
            title: 'Look something up',
            text: [
                '[Chat history and log](/studio/web/chat-history) lists what your moderators and these tools did in the last 90 days.',
                'It can also keep your chat for 14 days, so that you can search for what somebody said. Switch that on with **Keep a searchable chat history** on [Moderation settings](/studio/web/mod-settings).',
            ],
        },
    ],
    notes: [
        'A Kick channel has the same filters on its own page: open the channel on [Kick](/kick).',
        'Somebody who is no moderator can still be given single commands, such as `!permit` or `!sweep`: add them under **Trusted viewers** on [Moderation settings](/studio/web/mod-settings).',
        '**Feature bans** on the same page keep one viewer out of text to speech, song requests or games without banning them from chat.',
        'The **Shared ban list** is optional: streamers who join pool their bans, and you choose what happens when somebody on it chats in your channel.',
        'If a caught message cannot be removed, the filters page says why. Most of the time Twitch has to be reconnected once.',
    ],
    related: ['stream-editors', 'stream-bot', 'kick-defender'],
};
