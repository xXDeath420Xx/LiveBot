// Checked against: commands/admin/support.js + support/ticket.js, interactions/buttons/ticket_create.js,
// core/ticket-manager.js, core/ticket-rules.js (limits, claiming), core/ticket-ask-close.js, core/ticket-hours.js,
// dashboard/views/partials/manage/tickets.ejs.
export default {
    slug: 'support-tickets',
    title: 'Support tickets',
    area: 'moderation',
    summary: 'A button members press to open a private channel with your support team.',
    result: {
        image: 'tickets-discord',
        caption: 'The ticket panel, and the first message in a new ticket channel.',
    },
    before: [
        'You need **Manage Server** to set tickets up, on the dashboard or with `/support`. Create a category for ticket channels and a role for the people who answer them: that role is what it takes to work on a ticket.',
        'Discord shows `/support` to everybody with **Manage Messages**. If your support team does not have that permission, choose their role for the command under **Server Settings**, **Integrations** in Discord.',
    ],
    steps: [
        {
            title: 'Create a ticket panel',
            text: [
                'On the dashboard, open **Members**, then **Tickets**, and select **New panel**. The **Panel name**, **Ticket category** and **Support role** are required; the **Panel channel** is where the button is posted.',
                'Set the **Title**, **Description**, **Colour**, **Button text** and **Button emoji** members see. **Ticket channel name** can use `{username}`, `{number}` and `{id}`; the default is `ticket-{username}`.',
            ],
            image: 'tickets-page',
        },
        {
            title: 'Pick log and alert channels, and transcripts',
            text: [
                'The panel\'s **Log channel** gets a post each time a ticket closes. With **Save transcripts** on, the conversation is saved when the ticket closes and linked in that post. Openings, claims and transfers are logged under **Tickets** on the **Logging** page.',
                'The panel\'s **Alert channel** gets a **New Ticket Opened** post each time a ticket opens, with a **Join Ticket** button for staff. The **Default panel** form has its own.',
            ],
        },
        {
            title: 'Set limits, claiming and what closes a ticket',
            text: [
                'Under **Edit** on a panel, **Open tickets per member** is how many tickets one member can have open at once, across all panels. A new panel starts at 1; leave it empty for no limit.',
                '**Claim button** puts a Claim button in every new ticket. **Claimed ticket name** renames the channel when somebody takes it, for example to `claimed-{number}`, and **Only the claimer sees it** hides it from the rest of the staff until they let it go.',
                '**Close when the member leaves** closes the open tickets of someone who leaves the server.',
            ],
        },
        {
            title: 'Or set it up from Discord',
            text: [
                'Run `/support ticket setup` with the support role and category, then `/support ticket panel` in the channel where the button should go. Setup takes an optional log channel and alert channel; the panel takes an optional title, description and form.',
            ],
            command: '/support ticket setup support-role:@Moderators category:Support tickets log-channel:#mod-log',
        },
        {
            title: 'Answer tickets',
            text: [
                'A new ticket is a private channel only the member and the support role can see. In it, staff can use `/support ticket claim`, `unclaim`, `transfer member:`, `add user:` and `remove user:`. `/support ai-reply` writes a draft from the last 20 messages that only you see; nothing is sent.',
                'Close it with the **Close Ticket** button or `/support ticket close reason:`. The member gets a DM asking them to rate the help from 1 to 5 stars, and the channel is deleted a few seconds later. The average and the latest comments are under **Ratings** on the **Tickets** page.',
                'Under **Quiet tickets** in a panel\'s settings you can have staff reminded when a member waits too long for an answer, and have tickets closed when nobody writes in them any more. The member is told a day before. Both are off unless you set a number of days.',
            ],
            command: '/support ticket claim',
        },
        {
            title: 'Ask before you close',
            text: [
                'Not sure the member is done? `/support ticket ask-close` asks them in the ticket if it can be closed. **Yes, close it** closes it, and **No, keep it open** or a message from them keeps it open. **Ask to close button** in a panel\'s settings puts a button for it on each new ticket, and **Ask the member first** in a ticket\'s details on the dashboard does the same.',
                'With **Close without an answer after**, the ticket closes when that many hours pass without an answer. Leave it empty to wait for one. Delete the question to take it back.',
            ],
            command: '/support ticket ask-close',
        },
        {
            title: 'Set opening hours',
            text: [
                'Under **Opening hours** in a panel\'s settings you can say when members can open a ticket from it, for each day of the week and in the server\'s own time zone (**Core settings**). Outside these hours the button shows your **Text for closed hours** and when you open next.',
                'If you would rather not turn anybody away, choose **Open the ticket, with the text in it** under **When it is closed**. In a ticket that is open, the member can always write.',
            ],
        },
        {
            title: 'Ask questions up front with a form',
            text: [
                'A form asks the member questions before the ticket opens, and the answers are shown in the ticket. Create one with `/support forms create name:`, add questions with `/support forms add-question`, and attach it to a panel with `form-name:` on `/support ticket panel`.',
                'A question can ask for text, a number, a choice (**Pick One** shows every choice as a button), a member, role or channel, or a **Picture or File**. Files are posted in the ticket, so only the people in it can see them. Discord lets the bot post files of up to 20 MB, or more in a server with enough boosts.',
            ],
        },
    ],
    notes: [
        'Tickets from the panel that `/support ticket panel` posts are one per member at a time. Panels made on the dashboard have their own limit.',
        'Ticket numbers count up per server (#1, #2, ...) and are never reused. The welcome message, `{number}` in the channel name, the close log, the rating DM and the transcript all show the same number.',
        'The dashboard has six panel templates to start from.',
        'A transcript link opens only for the member who opened the ticket and the server\'s admins, after they log in. Closed tickets and their transcripts are deleted a year after the ticket closed, and closed modmail conversations a year after they closed. Open ones are kept.',
    ],
    related: ['moderation', 'privacy', 'raid-protection'],
};
