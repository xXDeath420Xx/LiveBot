// Checked against: dashboard/views/partials/manage/forms.ejs, core/form-questions.js (answer formats, 25 choices), core/form-flow.js
// (one question at a time, review, 24 hours), core/form-panel.js, core/form-reply.js and form-inbox.js (saved replies, 30 days),
// commands/admin/support.js (/support forms), views/partials/manage/join-requests.ejs, core/join-request-tracker.js.
export default {
    slug: 'forms',
    title: 'Forms and join applications',
    area: 'tools',
    summary: 'Ask members questions from a button in Discord, read the answers on the dashboard, and see who approved join applications.',
    result: {
        image: 'forms-page',
        caption: 'A staff application with three questions, and below them where to post it.',
    },
    before: [
        'You need **Manage Server**. Both pages are on the dashboard under **Members**: **Forms** and **Join applications**.',
    ],
    steps: [
        {
            title: 'Make a form',
            text: [
                'On **Forms**, select **New form** and give it a name. The **Description** is shown with the button in Discord. Changes save as you make them, and **Live preview** shows what members will see.',
            ],
        },
        {
            title: 'Add the questions',
            text: [
                'Select **Add a question**. The **Answer format** can be a line of text, a paragraph, a number, a dropdown, checkboxes, or a member, role or channel to pick. Dropdowns and checkboxes take up to 25 choices, one per line.',
                'Members get one question at a time and see all their answers before they submit. Somebody who stops halfway can go on within 24 hours.',
            ],
            image: 'forms-page',
        },
        {
            title: 'Choose where the answers go',
            text: [
                'Every response is kept under **Responses** on the page. Under **Where responses go**, **Post to a channel** also posts each one in Discord.',
                '**DM me every response** and **Also DM** send them to you and to people you pick. **Test** checks that such a message arrives, because somebody\'s privacy settings can block it.',
            ],
        },
        {
            title: 'Post it',
            text: [
                'Under **Where it\'s posted**, choose a channel and select **Post**. Posting to a channel that already has the form updates that message.',
                'Under **Attach to a ticket panel**, a [ticket panel](/docs/guides/support-tickets) asks the questions before it opens the ticket.',
            ],
        },
        {
            title: 'Answer the people who applied',
            text: [
                'Write the answers you give often under **Saved replies**. They are buttons on the message you get for each response: one click, and the bot sends the reply to the applicant. A reply can have a rule, so that it is only suggested when an answer contains a certain text.',
                '**Answer them straight away** sends the matching reply without you. When the applicant writes back to the bot within 30 days, their message is passed on to you.',
            ],
        },
        {
            title: 'See who approved join applications',
            text: [
                'If people have to apply to join your server in Discord, **Join applications** lists every decision with the answers, who made it and how long it took. Discord does not write that in its audit log.',
                'You can search it, show one staff member\'s decisions and save the list with **Export CSV**. The bot reads new decisions every few minutes; **Sync now** does it at once.',
            ],
        },
    ],
    notes: [
        '`/support forms create`, `add-question`, `list` and `delete` do the basics in Discord. Everything else is on the page.',
        'Discord only keeps join applications for a limited time, so the oldest ones in the list are the oldest it still had when the bot first looked.',
    ],
    related: ['support-tickets', 'modmail', 'verification'],
};
