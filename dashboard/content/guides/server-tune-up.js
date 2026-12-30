// Checked against: core/tune-up/ (tune-up-logic.js: what is suggested and why; tune-up-apply.js: backup and undo; build-layouts.js; tune-up-watch.js),
// dashboard/routes/api/features/tune-up.js (what only the owner may apply), views/partials/manage/tune-up.ejs, core/weekly-recap-manager.js, commands/info/server.js.
export default {
    slug: 'server-tune-up',
    title: 'Tune up your server, and a weekly recap',
    area: 'start',
    summary: 'Suggestions for your channels, roles and safety settings with the reason for each, a layout for a new server, and a summary every week.',
    result: {
        image: 'server-tune-up-page',
        caption: 'Suggestions for a server, each with what it is based on. Nothing changes until you tick it and select Apply.',
    },
    before: [
        'You need **Manage Server**. **Server tune-up** is on the dashboard under **Settings**, **Weekly recap** under **Insights**.',
    ],
    steps: [
        {
            title: 'Read the suggestions',
            text: [
                'On **Server tune-up** the bot looks at your channels, your roles and what staff did in the audit log. It lists what is worth changing and why: channels nobody writes in, roles nobody has, roles that can do more than they are used for, and Discord\'s own safety settings.',
                'A channel is only called quiet after at least 30 days of counting. Channels and roles that the bot\'s own settings use are never suggested for removal.',
            ],
            image: 'server-tune-up-page',
        },
        {
            title: 'Apply the ones you want',
            text: [
                'Tick them and select **Apply**. The bot makes a backup first. Under **History**, **Undo** takes back exactly what that run changed and leaves later changes alone.',
                'Taking powers from everyone in the server, or replacing Administrator on a role, can only be applied by the server owner.',
            ],
        },
        {
            title: 'Start a new server from a few answers',
            text: [
                '**Build a layout** asks what the server is for, how many people you expect and whether they talk in voice, and shows up to three layouts. Only what you do not have yet is made, and you can untick anything first.',
            ],
        },
        {
            title: 'Have it look again every week (optional)',
            text: [
                'With **Re-scan every week** on, the bot posts what is new since the last scan in the channel you choose. It never changes anything by itself.',
            ],
        },
        {
            title: 'Post a weekly recap (optional)',
            text: [
                'On **Weekly recap**, switch on **Post a recap every week** and choose the channel, the day and the hour. **Show me** draws it with your last seven days, and **Post a test** posts that once, marked as a test. It sums up the last seven days: messages, active and new members, the busiest channels and members, moderation actions and streams.',
                'Everybody who can see the channel can read it. A week with nothing to report is skipped.',
            ],
        },
        {
            title: 'Check the bot itself',
            text: [
                '`/server check` lists permissions the bot is missing and features that are on but not set up. The same check runs every day, and the overview of your server shows what it finds.',
            ],
            command: '/server check',
        },
    ],
    notes: [
        'The recap leaves out members who hide from leaderboards. Its hour is in your server\'s time zone, which is set on **General settings**.',
        'The backup is the same kind as on the **Backups** page, so you can also restore it there.',
    ],
    related: ['getting-started', 'backups', 'server-stats'],
};
