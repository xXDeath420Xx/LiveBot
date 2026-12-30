// Checked against: core/linked-accounts.js and views/settings-accounts.ejs, dashboard/routes/push.js with core/web-push/service.js (what can be sent, 30 an
// hour) and views/settings-notifications.ejs (iPhone, installing), dashboard/routes/sign-ins.js and views/settings-sign-ins.ejs (7 days).
export default {
    slug: 'your-account',
    title: 'Your account: linked accounts, notifications and sign-ins',
    area: 'start',
    summary: 'See every account you have linked, get alerts on your phone, and sign out browsers you no longer use.',
    result: {
        image: 'your-account-linked',
        caption: 'Linked accounts: what each one is for, who it is, and a button to unlink it.',
    },
    before: [
        'You only need to be signed in. All of this is about you, not about a server, and nobody else sees it.',
    ],
    steps: [
        {
            title: 'See your linked accounts',
            text: [
                'Open the menu behind your picture at the top right and choose [Linked accounts](/settings/accounts). It lists Twitch, Steam, Spotify, Throne, Buy Me a Coffee and the others, what each is for and whether you have linked it.',
                'Some are linked on the site and some with a command in Discord; the page says which. **Unlink** first tells you what stops. Your stream channels are listed below, with a button to the page where you manage them.',
            ],
            image: 'your-account-linked',
        },
        {
            title: 'Get notifications on your phone or computer',
            text: [
                'Choose [Notifications](/settings/notifications) in the same menu and switch on **Notifications on this device**. Your browser asks once whether the site may show them. **Send a test** shows that they arrive.',
                'On an iPhone or iPad, open the site in Safari first, tap Share and choose **Add to Home Screen**. Then open it from that icon and come back to this page.',
            ],
        },
        {
            title: 'Choose what you get',
            text: [
                'Under **What to send**, pick from mod alerts, go-live posts, **Something needs fixing** (when a feature of a server stopped working) and the others. Then tick the servers they may come from; only servers you manage are listed.',
                'A notification says what happened and where, never what anybody wrote.',
            ],
            image: 'your-account-notifications',
        },
        {
            title: 'Install the site as an app (optional)',
            text: [
                'Where your browser can do it, the same page has **Install the app**. It puts CertiFried MultiTool on your home screen or in your list of apps, and it opens in a window of its own.',
            ],
        },
        {
            title: 'Check who is signed in',
            text: [
                '[Your sign-ins](/settings/sign-ins) lists every browser that is signed in with your Discord account. Sign out one of them, or all but this one.',
                'With **Message me about new sign-ins** on, the bot sends you a message when a browser you have not used before signs in.',
            ],
        },
    ],
    notes: [
        'A sign-in ends by itself 7 days after you signed in.',
        'You get at most 30 notifications an hour. **Remove** under **Your devices** stops them for one device.',
        'What we keep about you can be downloaded or deleted under [Your data](/privacy/me).',
    ],
    related: ['privacy', 'getting-started', 'twitch-tools'],
};
