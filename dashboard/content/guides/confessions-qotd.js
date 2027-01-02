// Checked against: dashboard/views/partials/manage/confessions.ejs, dashboard/routes/features/confessions.js,
// commands/fun/fun.js (confess), commands/fun/fun-confess-handler.js, core/command-registration.js (the /fun confess
// slash exception), core/guild-shortcuts.js (/confess), core/feature-config-spec.js (qotd),
// core/page-lists/qotd.js, dashboard/views/partials/manage/feature-config.ejs, dashboard/views/partials/manage/_qotd.ejs,
// dashboard/routes/api/features/qotd.js, commands/community/qotd.js, core/qotd-channels.js, core/qotd-decks.js,
// core/qotd-poster.js, core/qotd-schedule.js, core/qotd-selector.js, jobs/qotd-scheduler.js, core/manage-nav.js, core/universal-commands.js (describePath), docs/command-split-2026-11-18.md.
export default {
    slug: 'confessions-qotd',
    title: 'Confessions and question of the day',
    area: 'community',
    summary: 'Let members post anonymously, and post a discussion question on a schedule, at a time in the timezone you choose.',
    result: {
        image: 'confessions-qotd-discord',
        caption: 'An anonymous confession as it is posted in the confession channel.',
    },
    before: [
        'You need **Manage Server**. Both pages are on the dashboard under **Community**: **Confessions** and **Question of the Day**. `/fun confess` and `/qotd` are in Discord\'s `/` menu.',
    ],
    steps: [
        {
            title: 'Set up confessions',
            text: [
                'Open **Confessions**. Turn on **Confessions**, choose the **Confession channel**, and select **Save**.',
                '**Length** sets the shortest and longest confession (10 to 1,000 characters unless you change it), and **Wait between confessions** how long a member waits before the next one (5 minutes by default, 0 for no wait).',
                'To check each one first, turn on **Require approval** and pick a **Review channel**. Each waiting confession is posted there with **Approve**, **Approve with warning** and **Reject** buttons, for people with Manage Server; the same choice is under **Waiting for review** on the page.',
                '**Approve with warning** asks for a short content warning, such as "self-harm". The confession is posted with that line in view and its text hidden until a member clicks it.',
                'Under **Who can review**, choose roles whose members can use those buttons without Manage Server. They decide in the review channel only: the roles do not open the dashboard page or show who sent a confession.',
            ],
        },
        {
            title: 'How members confess',
            text: [
                'Members pick `/fun confess` from the `/` menu, or `/confess` where your server has it, and type into the form that opens. It stays a slash command so nobody sees who typed it.',
                'The confession is posted as **Confession #** and its number, marked Anonymous. Members never see who sent it. The server owner and members with Administrator can select **Show sender** on the page for 30 days, to deal with abuse; each look is written to the audit log.',
            ],
            command: '/fun confess',
        },
        {
            title: 'Add a question of the day channel',
            text: [
                'Open **Question of the Day** and select **Add a channel**. Choose the **Channel**, where the questions come from, and **When**: every day, on chosen days, or every set number of minutes. The **Timezone** starts as your server\'s own (**General settings**), so 09:00 is nine in the morning there all year.',
                'The first question comes at the next of those times, not at once. **What gets posted** at the channel says when, and **Show me** draws the question as it will look. Daily and weekly channels ask once per local day, up to 5 minutes after the time you set.',
                '**Edit** at the channel has the rest: the **Title**, roles to **Ping**, a thread for each question, pinning, questions or polls, and topics to leave out.',
            ],
            command: '/qotd setup channel channel:#general schedule:Daily time:09:00 timezone:Europe/London',
            image: 'confessions-qotd-qotd-discord',
        },
        {
            title: 'Choose the questions',
            text: [
                '**Questions from** at a channel is our library, a deck of your own, or your deck first and then the library. A library question does not come back in your server for 90 days, or the number of days you set. A deck is asked through once before it starts over.',
                'Make a deck under **Your decks** and write its questions, one per line. A question with 2 to 10 answers is asked as a poll where the channel asks polls. Suggestions sent with `/qotd suggest` wait under **Member suggestions**; **Approve** adds one to a deck.',
                '**What comes next** lists the coming questions with their times. **Ask next** at a question of a deck puts it in the queue, which is asked first. **Post one now** at the channel, or `/qotd post`, asks the next question at once and counts as the question of that day.',
            ],
            command: '/qotd post',
        },
    ],
    notes: [
        'The switch at the top of the Question of the Day page stops every scheduled question. **Post one now** and `/qotd post` still work.',
        'A new channel starts with what is under **For new channels** on the page: every day at 09:00 unless you change it.',
        'Every `/qotd` command needs Manage Server except `/qotd suggest`, which any member can use. A command without a channel is about the one you type it in, or the only one that is set up.',
        'Confessions are off until you save the page with **Confessions** on.',
    ],
    related: ['community', 'levels', 'giveaways-polls', 'privacy'],
};
