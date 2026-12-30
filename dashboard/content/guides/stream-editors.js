// Checked against: core/stream-bot/activity/editors.js (the parts and their pages, one-time link for 7 days, 20 editors, everything else refused,
// changes count after at most 20 seconds), log.js (180 days, no secrets), dashboard/routes/studio-web-wave-h.js, views/studio-web-editors.ejs,
// studio-web-editor-accept.ejs and their scripts (labels), dashboard/routes/stream-bot.js (servers an editor of automations can choose),
// core/stream-bot/moderation/settings.js and commands.js (trusted viewers, what moderators may type).
export default {
    slug: 'stream-editors',
    title: 'Let somebody help with your stream tools',
    area: 'streams',
    summary: 'Give a moderator or a friend parts of your stream bot, such as commands or giveaways, without giving away your login.',
    result: {
        image: 'stream-editors-page',
        caption: 'Editors and activity: who may change what, an invite that was not used yet, and the form for another one.',
    },
    before: [
        'Your helper needs a Discord account to log in with. They do not have to be in your server.',
    ],
    steps: [
        {
            title: 'Decide how much help you need',
            text: [
                'Your moderators on Twitch and Kick can already type commands such as `!permit`, `!lockdown` and `!sweep` in your chat.',
                'Somebody who is no moderator can be given single commands: add them under **Trusted viewers** on [Moderation settings](/studio/web/mod-settings).',
                'To let somebody change settings on the website, make them an editor. The next steps show how.',
            ],
        },
        {
            title: 'Make an invite link',
            text: [
                'On [Editors and activity](/studio/web/editors), type a name, so that you know who the link is for, and tick what they may change: commands, timers, chat filters, moderation, channel point rewards, automations or giveaways. Next to each part you see the pages it opens.',
                'Choose **Make an invite link**, copy the link and send it to them. It works once, for 7 days, and is not shown again.',
            ],
        },
        {
            title: 'What your helper does',
            text: [
                'They open the link, log in with their own Discord account and choose **Accept**. After that they open [Editors and activity](/studio/web/editors) and choose **Work on this channel**.',
                'From then on, the pages you gave them show your channel, and every other page about a channel stays closed. **Stop working on it** takes them back to their own.',
            ],
        },
        {
            title: 'Change it or take it away',
            text: [
                'Tick or untick the parts next to their name. That counts within a minute, also while they are working. **Remove** ends their access.',
            ],
        },
        {
            title: 'See who changed what',
            text: [
                '**Activity** on the same page lists every change with the time, the person, and how it was before and after. It keeps 180 days. Secrets such as tokens and prize keys are never written there.',
            ],
        },
    ],
    notes: [
        'Connections, devices, imports, overlays, points and the store stay yours alone. The page names everything an editor cannot open.',
        'Automations can write in your chat and control your stream. Give that part only to somebody you trust with it.',
        'People who are your editors on Twitch are listed as suggestions. They need an invite link too, because Twitch names are not CertiFried accounts.',
        'You can have up to 20 editors.',
    ],
    related: ['stream-moderation', 'stream-bot', 'switch-chat-bots'],
};
