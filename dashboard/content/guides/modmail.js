// Checked against: dashboard/views/partials/manage/modmail.ejs, core/modmail-manager.js and modmail-format.js (the question in the DM,
// // notes, Manage Channels, one open conversation), core/staff-contact-panel.js, events/staffContactInteraction.js (the forms) and the staff-contact
// settings in core/feature-config-spec.js.
export default {
    slug: 'modmail',
    title: 'Modmail and staff contact',
    area: 'moderation',
    summary: 'Members reach your staff by writing to the bot, or with a button for a report. Staff answer from a private channel.',
    result: {
        image: 'modmail-panel',
        caption: 'The Staff contact panel: four buttons, each with a short form that only staff see.',
    },
    before: [
        'You need **Manage Server**. Both pages are on the dashboard under **Members**: **Modmail** and **Staff contact**. They work on their own, so you can use one without the other.',
    ],
    steps: [
        {
            title: 'Turn on modmail',
            text: [
                'On **Modmail**, switch on **Enable modmail**. Choose the **Staff role** that may read and answer, and a **Thread category** for the conversations. The bot needs **Manage Channels**.',
                '**Greeting** and **Closing message** are what the member reads when a conversation starts and ends. **Show me** draws both, and **Send me a test** sends them to you.',
            ],
            image: 'modmail-page',
        },
        {
            title: 'What a member does',
            text: [
                'They send the bot a direct message. The bot asks whether they want to contact your staff, and which server they mean if they are in several that use modmail. After that a private channel opens in your server and the staff role is mentioned.',
            ],
        },
        {
            title: 'Answer',
            text: [
                'What staff write in that channel goes to the member, and their answers come back to it. Start a message with `//` to keep it between staff.',
                'With **Anonymous staff replies** on, the member sees the name of your server and "Staff" instead of who wrote. The saved conversation still says who it was.',
            ],
        },
        {
            title: 'Close it',
            text: [
                '**Close** saves the conversation, tells the member and deletes the channel. **Block & close** also stops them from opening another one. Closed conversations are on the Modmail page, and a copy goes to the **Log channel** if you chose one.',
            ],
        },
        {
            title: 'Put up a contact panel (optional)',
            text: [
                '**Staff contact** posts and pins one message with the buttons **Report a user**, **Report a scam**, **Contact staff** and **Suggestion**. Choose the **Contact panel channel** and a staff channel for **Reports go to**, and save.',
                'In both reports a member can leave their name out, and add pictures or files. The bot posts those under the report, so it needs **Attach Files** in that staff channel.',
                'Choosing another channel moves the panel. Leaving the channel empty takes it down.',
            ],
        },
    ],
    notes: [
        'A member can have one open modmail conversation with your server at a time.',
        'Closed conversations are deleted a year after they closed. Open ones are kept.',
        'Tickets are the other way to do this: there the member writes in a channel of your server instead of a direct message. See [Support tickets](/docs/guides/support-tickets).',
    ],
    related: ['support-tickets', 'forms', 'moderation', 'privacy'],
};
