// Checked against: dashboard/views/partials/manage/auto-purge.ejs and smart-purge.ejs, core/purge-rules.js (a minute to a year, dry run, exempt posts),
// commands/admin/admin.js (/admin mod purge, up to 100 messages).
export default {
    slug: 'clear-channels',
    title: 'Clear a channel on a schedule',
    area: 'tools',
    summary: 'Empty a channel every day, or have each message disappear after a set time.',
    result: {
        image: 'clear-channels-page',
        caption: 'Two smart purge rules: one deletes promotion posts after a day, the other keeps a channel to pictures.',
    },
    before: [
        'You need **Manage Server**. Both pages are on the dashboard under **Automation**: **Auto purge** and **Smart purge rules**. The bot needs **Manage Messages** and **Read Message History** in the channel.',
        'Deleted messages cannot be brought back.',
    ],
    steps: [
        {
            title: 'Pick the one you need',
            text: [
                '**Auto purge** empties a whole channel at a set time, so a message posted a minute before is gone after a minute. **Smart purge rules** gives every message the same time, counted from when it was posted, and can delete only some of them.',
            ],
        },
        {
            title: 'Empty a channel on a clock',
            text: [
                'On **Auto purge**, choose the channel and either a time of day or a number of hours from 1 to 168. The time is in your server\'s time zone, which is set on **General settings**. Pinned messages stay.',
            ],
        },
        {
            title: 'Give every message its own time',
            text: [
                'On **Smart purge rules**, name the rule, choose the channel and set **Delete after**, from a minute to a year. The presets fill in common cases, such as pictures only, or links that go after an hour.',
                'With no filters the rule takes every message. With filters it takes messages with certain phrases, of a certain length or by certain roles or members, or everything except those. Pinned messages, bots and roles can be left alone under **Never delete**.',
            ],
            image: 'clear-channels-page',
        },
        {
            title: 'Try it first',
            text: [
                'With **Dry run** on, the rule only counts what it would delete. Look at the number in the list, and switch it off once it is what you expected. A rule also works through the messages that were there before it.',
            ],
        },
    ],
    notes: [
        'Discord lets bots delete messages older than 14 days only one by one, so a channel with a long history is cleared slowly.',
        'To clear up to 100 recent messages once, use `/admin mod purge`.',
    ],
    related: ['moderation', 'announcements', 'self-promo'],
};
