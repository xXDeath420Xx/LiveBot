// Checked against: dashboard/server.js (/invite), dashboard/routes/home.js, core/manage-nav.js (AREAS), commands/admin/setup.js, core/setup-wizard.js,
// dashboard/views/home-places.ejs, manage-tailwind.ejs overview, core/setup-checklist.js,
// core/command-registration.js (slash and text commands), dashboard/views/partials/kit/_post-preview.ejs and core/post-previews (what gets posted).
export default {
    slug: 'getting-started',
    title: 'Get started with CertiFried',
    area: 'start',
    summary: 'Add the bot to your server, run /setup, and finish setting it up on the dashboard.',
    result: {
        image: 'getting-started-setup',
        caption: 'The reply to /setup. Only the person who ran it can see it.',
    },
    before: [
        'You need the **Manage Server** permission on the Discord server.',
    ],
    steps: [
        {
            title: 'Add the bot to your server',
            text: [
                'Open [Add to Discord](/invite), pick your server and select **Authorize**. This link asks only for the permissions the current features use.',
                'If you would rather manage a single permission, [add it with Administrator](/invite?admin=1) instead.',
            ],
        },
        {
            title: 'Run /setup',
            text: [
                'In any channel, type `/setup` and pick it from the list. The reply shows how many features are already running, which ones are one click away, and two menus.',
                '**The basics**, first in the list of presets, switches on raid detection, anti-nuke, phishing links and self-bot detection with mild settings, and gives them a channel for their alerts. It shows what it will do first and leaves alone what is on already.',
                '**Start from a preset…** also offers Streaming community, Gaming server, General community, Support / business and Just the safety net. A preset lists what **Apply** turns on now, what needs a channel or role from you first, and what to finish on the dashboard. **Or jump to a category…** lets you choose feature by feature.',
            ],
            command: '/setup',
        },
        {
            title: 'Open the dashboard',
            text: [
                'Go to [Home](/home) and log in with Discord. It lists every server where you have Manage Server and the bot is a member, next to your own Twitch, Kick and YouTube channels. Select your server to open its pages.',
                'A server\'s menu has eight areas: **Safety**, **Members**, **Community**, **Streams and feeds**, **Voice and music**, **Automation**, **Insights** and **Settings**. On a phone it opens with **Menu** at the bottom edge. **Find a page** finds a page by its name or by a word such as "raid".',
                'The button next to the logo says where you are. It goes to another server, to your channels or back to Home.',
            ],
            image: 'getting-started-home',
        },
        {
            title: 'Work through the setup checklist',
            text: [
                'The server overview shows your member and stream counts, then a **Setup checklist**. It starts with what most new servers set up in their first week, in this order: welcome messages, a server log channel, raid detection, phishing links, self-bot detection, the global ban network and support tickets. Then a mod log channel, an AutoMod rule, verification, anti-nuke and Discord\'s spammer check.',
                'While raid detection, anti-nuke, phishing links or self-bot detection is off, **Turn on the basics** at the top switches on the ones that are, in one go. It lists what each will do and where alerts go before anything changes, and you can undo it. The same button is at the top of **Protection settings**.',
                'Each **Set up** link opens the exact setting, and the first steps also have a **Guide** link to the guide for that feature. **Hide** removes the checklist; it also disappears once every step is done.',
            ],
            image: 'getting-started-overview',
        },
    ],
    notes: [
        'Admin, setup, moderation and private commands are in Discord\'s `/` menu. Game, fun and lookup commands, such as `/economy` and `/arcade`, are typed as an ordinary message that starts with `/`. Every command also works with `!`, `?`, `$` or `.` in front, or by mentioning the bot.',
        'The **Setup wizard** page (under Settings) lists the permissions the bot has and is missing, and the essential, recommended and optional steps.',
        'On pages where the bot posts something by itself, a line says when the next post comes, or what is still missing before one can. **Show me** draws it as Discord will show it, with the settings as they stand on the page, saved or not. **Post a test** posts it once in the chosen channel, marked as a test and without a ping; a message that goes to members is sent to you instead.',
        'Nothing is permanent: every setting can be changed or turned off later.',
        'The [command list](/commands) has every command with its options.',
    ],
    related: ['moderation', 'welcome', 'go-live-alerts'],
};
