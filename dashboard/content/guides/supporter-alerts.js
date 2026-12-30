// Checked against: dashboard/views/partials/manage/throne.ejs (tracked creators, Alerts, Extras, Featured wishlist, Instant gift alerts),
// core/throne-manager.js (the gift post and View Wishlist button), utils/scrapers/throne-scraper.js (Purchased or Crowdfunded),
// commands/community/throne.js and throne-handler.js (track needs Manage Server), dashboard/views/partials/manage/kofi.ejs,
// dashboard/routes/api/features/kofi.js and core/kofi-manager.js (31 days, 1 to 365), dashboard/views/partials/manage/fourthwall.ejs,
// dashboard/routes/api/features/fourthwall.js, core/fourthwall-shop-tracker.js (every 10 minutes, public pages), migrations/113 and 341
// (switch defaults), core/fourthwall-manager.js and core/fourthwall-events.js (own shop), core/fourthwall-helpers.js (CATEGORIES: what is on
// from the start), commands/community/fourthwall.js and fourthwall-handler.js (setup modal), core/command-mounts.js
// (kofi and throne under /creator), core/manage-nav.js (Social feeds & creators), docs/command-split-2026-11-18.md.
export default {
    slug: 'supporter-alerts',
    title: 'Throne, Ko-fi and Fourthwall alerts',
    area: 'streams',
    summary: 'Post Throne wishlist gifts and changes, thank Ko-fi supporters with a post and a role, and announce changes in a Fourthwall shop.',
    result: {
        image: 'supporter-alerts-discord',
        caption: 'A Throne gift alert: who gifted which item, its value, and a button to the wishlist.',
    },
    before: [
        'You need **Manage Server**. The pages are on the dashboard under **Streams and feeds**: **Throne wishlists**, **Ko-fi** and **Fourthwall shop**.',
        'CertiFried only reads these notifications. It never handles payments or sees payment details.',
    ],
    steps: [
        {
            title: 'Track a Throne wishlist',
            text: [
                'On **Throne wishlists**, under **Tracked creators**, type the **Throne username**, choose where to **Post in**, tick **New items**, **Gifts** and **Contributions** as you like, and choose **Track creator**. Wishlists are checked about every two minutes.',
                'Under **Alerts**, pick what is posted for every tracked creator: **New wishlist items**, **Removed items**, **Gifts**, **Contributions**, **Milestones** (every 10th gift, and a crowdfunded item being fully funded) and **Price changes** of at least the **Price change threshold** (1 to 50 percent). **Post every alert in** sends them all to one channel. These switches save as you change them.',
            ],
            command: '/creator throne track username:sorrelquinnart channel:#announcements',
            image: 'supporter-alerts-throne',
        },
        {
            title: 'Add Throne extras',
            text: [
                'Under **Extras**: **Preview Throne links** replies with a wishlist card when someone posts a throne.com link, **Birthday reminders** posts 1 to 14 days before a tracked creator\'s birthday (when their Throne profile shows one), and **Monthly spotlight** posts a recap of the month on the 1st.',
                'For gift alerts within seconds instead of minutes, choose **Create URL** under **Instant gift alerts** and give the address to the creator privately. They paste it into throne.com under Settings, Integrations, Webhooks. The regular check keeps running as a backup. With a **Creator** named, only gifts for that Throne account are posted; a gift for another name, for example after a rename, waits on the page until you accept the name.',
            ],
        },
        {
            title: 'Thank Ko-fi supporters and give them a role',
            text: [
                'On **Ko-fi**, open Ko-fi\'s Settings, then API. Paste the **Verification token** on the dashboard and save, then copy the **Webhook URL** shown into Ko-fi\'s webhook field and turn on **Process Ko-fi payments**.',
                'Under **Thank-you post**, choose the **Channel** and, if you like, a **Message** with `{user}`, `{amount}` and `{tier}`. Supporters who asked Ko-fi to keep their payment private are shown as "Someone". The post is drawn under it with an example payment, and **Post a test** posts it once without a ping.',
                'Under **Tiers and roles**, choose a **Role to give** and either the **Ko-fi tier name** (it must match the membership exactly) or **Or a minimum amount** for one-off tips. Each payment keeps the role for **How long a perk lasts** (31 days unless you change it, up to 365), and it is removed when that runs out.',
                'Members link their Ko-fi with `/creator kofi link`, which gives them a one-time code to put in their Ko-fi message. After that, renewals are matched by email.',
            ],
        },
        {
            title: 'Announce changes in a Fourthwall shop',
            text: [
                'On **Fourthwall shop**, type the **Shop address** (for example `name-shop.fourthwall.com`), choose where to **Post in** and choose **Track shop**. It works from the shop\'s public pages, so any shop can be tracked without a login. Shops are checked every 10 minutes; the first check only records what is there.',
                'Each shop has switches for **Products** (new products, sold out, back in stock, price drops and sales, price rises), **Sizes and variants** and **Listing changes**. Price rises, sold-out products, sizes added or removed, name changes and new images start off.',
            ],
            command: '/fourthwall track shop:name-shop channel:#announcements',
        },
        {
            title: 'Post orders and donations from your own Fourthwall shop',
            text: [
                'In Fourthwall, open **Settings**, then **For developers**, as a super admin of the shop. Create an API user under Open API and copy the signing secret from the webhook section. On **Fourthwall shop**, under **Your own shop**, fill in the **API username**, **API password** and **Signing secret** and choose **Connect shop**. CertiFried sets up the webhook itself.',
                'Choose a **Default channel**, or a channel for each kind of event. Orders, donations, memberships and giveaways are on from the start; promotions, newsletter sign-ups, thank-you messages and abandoned carts are off until you choose where they go. Customers are shown as "Supporter #1234" unless you turn on **Show customer names**, and their email address is never shown.',
                'To try it, choose **Send test notification** in Fourthwall, next to the webhook. If the page says that events do not fit the signing secret, copy the secret again and connect the shop once more.',
            ],
            command: '/fourthwall setup',
        },
    ],
    notes: [
        '`/creator throne featured` shows the wishlist set under **Featured wishlist**; members can browse any wishlist with `/creator throne wishlist`.',
        'The Ko-fi supporters list on the dashboard shows the 25 most recent supporters. Treat the Ko-fi webhook URL and the Throne instant alert URL like passwords.',
        'For your own stream, the same Ko-fi, Fourthwall and Throne events can start automations in the [Stream bot](/docs/guides/stream-bot).',
    ],
    related: ['stream-bot', 'twitch-tools', 'social-feeds'],
};
