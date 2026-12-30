// Checked against: dashboard/views/partials/manage/discord-native.ejs, dashboard/routes/api/features/welcome-screen.js,
// dashboard/routes/api/features/onboarding.js, dashboard/routes/api/features/discord-soundboard.js,
// dashboard/routes/api/features/scheduled-events.js, core/manage-nav.js, core/feature-config-spec.js (event-reminders),
// core/event-reminder-manager.js, core/event-reminder-helpers.js, core/event-cards.js, commands/community/schedule.js (discord and signup groups),
// core/command-registration.js, core/universal-commands.js (describePath), docs/command-split-2026-11-18.md.
export default {
    slug: 'discord-events',
    title: 'Server events, welcome screen and onboarding',
    area: 'tools',
    summary: 'Edit Discord\'s own welcome screen, onboarding, soundboard and server events from the dashboard, let people sign up for an event, and remind them before it starts.',
    result: {
        image: 'discord-events-discord',
        caption: 'The post the bot makes in your channel when a server event starts, with a ping for the role you chose.',
    },
    before: [
        'You need **Manage Server**. The editors are on the dashboard under **Settings**, then **Discord features**; sign-ups and reminders are under **Community**, then **Event sign-ups and reminders**.',
        'What you change in the editors is saved in Discord itself, so it shows in Server Settings as well.',
    ],
    steps: [
        {
            title: 'Set up the welcome screen and onboarding',
            text: [
                'On **Discord features**, open the **Welcome screen** tab. It and onboarding need a Community server (in Discord: Server Settings, Enable Community), and the bot needs **Manage Server**. Turn on **Show the welcome screen**, write a **Description** (up to 384 characters) and add up to five **Featured channels**, each with a description of up to 50 characters.',
                'The **Onboarding** tab has the on switch, the **Mode** and the **Default channels** new members can see straight away (up to 50). Discord needs at least 7 default channels, 5 of which members can talk in, before onboarding turns on. The questions themselves are edited in Discord, under Server Settings, Onboarding.',
            ],
        },
        {
            title: 'Add sounds to the server soundboard',
            text: [
                'The **Soundboard** tab uploads sounds to Discord\'s own soundboard: MP3 or OGG, up to 512 KB and 5.2 seconds, with a name of 2 to 32 characters. The bot\'s role needs **Create Expressions**; the page says so when it is missing.',
                'This is not the bot\'s own voice-channel soundboard, which has its own **Soundboard** page under **Voice and music**.',
            ],
        },
        {
            title: 'Create a server event',
            text: [
                'On the **Scheduled events** tab, select **New event**. Give it a **Name** and choose **Where**: a voice channel, a stage channel, or somewhere else. Pick the **Channel**, or type a **Location** (a link or an address) for an event outside Discord.',
                '**Starts** is in your local time and must be in the future. **Ends** is optional for voice and stage events but required for one outside Discord. Select **Create event**; the bot\'s role needs **Create Events**, and the page says so when it is missing. Each event in the list has a **Delete** button. To edit an event or make it repeat, use Discord.',
            ],
        },
        {
            title: 'Let people sign up for an event',
            text: [
                'This works without a Discord server event. On **Event sign-ups and reminders**, select **New event**. Give it a **Title**, a **Start** (in your own time zone) and a **Channel**; **Details**, a **Picture**, **Seats**, a **Reminder** and a **Role to ping** are optional. **Post event** puts a card in the channel that people answer with **I\'m in**, **Maybe** or **Can\'t come**, and the card shows who said what.',
                'With **Seats** filled in, whoever comes too late goes on a waiting list, and the first in line is mentioned under the card when a seat is free. The reminder mentions everybody who is in. An hour after the start the card closes; if you chose how often it **Repeats**, the card for the next time is posted then.',
            ],
            command: '/schedule signup create title:Movie night start:2027-01-15 20:00 timezone:Europe/London seats:8 reminder:30',
        },
        {
            title: 'Remind members and announce the start',
            text: [
                'For Discord server events: on **Event sign-ups and reminders**, turn on **DM reminders to members who clicked Interested** and set **Remind this many minutes before the start** (5 to 1440, 30 by default). Both reminders and announcements are off until you turn them on.',
                'Turn on **Post in a channel when an event starts**, then choose the **Start announcement channel** and, if you like, a **Role to ping in start announcements**. The post goes out once per event, when Discord marks it as started or when its start time passes.',
            ],
            command: '/schedule discord settings dm_reminders:True minutes_before:30 announce:True announce_channel:#announcements',
            image: 'discord-events-reminders',
        },
        {
            title: 'Make an event repeat',
            text: [
                'On **Event sign-ups and reminders**, under **Repeating Discord server events**, select **Add a repeating event**. Give it a **Name**, a **First start**, how often it **Repeats** (every day, week, 2 weeks or month) and a **Timezone**, which starts as your server\'s own. **Where** is a voice or stage channel, or a place outside Discord; **Length** is 15 to 1440 minutes.',
                'The bot makes the first event straight away and the next one when the last one is over. The bot\'s role needs **Create Events**. **Pause** and **Resume** are at each event on the list. In Discord it is `/schedule discord recurring-add`, for people with **Manage Events**.',
            ],
            command: '/schedule discord recurring-add name:Game night start:2026-12-04 20:00 repeat:Weekly timezone:Europe/London channel:Campfire',
        },
    ],
    notes: [
        'Reminder DMs go only to members who clicked **Interested** on the event, and a member gets at most 6 of them an hour. Each DM has a **Stop reminders from this server** button; `/schedule discord reminders enabled:False` does the same.',
        'Moving an event to a new start time sends its reminder and start announcement again for the new time. A start announcement is skipped if the bot was offline for the first 15 minutes after the start.',
        '`/schedule signup` posts, changes, lists and cancels the same events as the dashboard and needs **Manage Events**. You can only choose a channel you can write in and a role you may ping yourself. When a card is deleted in Discord, no reminder goes out for it and it does not repeat; **Post again** on the dashboard brings it back with its answers.',
        'Taking a repeating event off the list leaves the event that is planned already. `/schedule discord recurring-list` shows the ids, `recurring-pause id: paused:True` pauses one, and `recurring-remove id: cancel_upcoming:True` cancels its planned event as well.',
        'A repeating event that fails to create its next event 10 times in a row pauses itself; your server log says so when that log category is switched on, and the overview of the dashboard lists it. Fix the cause, then press **Resume**.',
        '`/schedule discord settings` needs **Manage Server**; the dashboard page has the same settings.',
    ],
    related: ['schedules', 'announcements', 'welcome', 'reminders-utilities'],
};
