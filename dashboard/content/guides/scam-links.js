// Checked against: core/phishing-detection-manager.js, jobs/phishing-list-updater.js, core/image-blocklist.js,
// core/scam-text-classifier.js, core/safe-domains.js, utils/report-patterns.js, events/messageCreate.js,
// dashboard/views/partials/manage/phishing.ejs, dashboard/routes/api/features/phishing.js,
// migrations/120_phishing_scan_images.js, commands/admin/admin.js (blocklist group), core/link-filter.js,
// core/link-policy.js, commands/tools/link-filter.js, dashboard/views/partials/manage/link-filter.ejs,
// core/message-threat-logic.js, dashboard/views/partials/manage/message-threats.ejs, core/domain-reports.js,
// core/protection-alert.js, core/edited-message-checks.js, events/antiScamDetection.js,
// core/domain-report-logic.js, dashboard/views/partials/manage/domain-reports.ejs, commands/tools/tools.js (checkurl),
// dashboard/server.js (checkGuildAdmin), core/manage-nav.js, docs/command-split-2026-11-18.md.
export default {
    slug: 'scam-links',
    title: 'Scam links and scam images',
    area: 'moderation',
    summary: 'Delete known phishing links and scam pictures the moment they are posted, and decide which other sites members may link to.',
    result: {
        image: 'scam-links-discord',
        caption: 'The alert moderators get when phishing detection removes a link.',
    },
    before: [
        'On the dashboard you need **Manage Server** or a bot-manager role. Everything in this guide is under **Safety**: **Phishing links**, **Link filter**, **Message threats** and **Domain reports**.',
    ],
    steps: [
        {
            title: 'Turn on phishing detection',
            text: [
                'Open **Safety**, then **Phishing links**, and set the switch at the top of the page, next to **Phishing detection**, to On. It saves straight away. From then on every message from a member, and every edit of one, is checked against a list of known phishing and scam domains, built from three community lists and refreshed every 4 hours. A link to any part of a listed site counts.',
                'Sites where anybody can publish, such as Google Sites, Pastebin and link shorteners, are not removed for their name: your moderators get a card with the link and decide. Only the exact page that is on the list is removed.',
                '**Action on detection** is **Delete the message** unless you change it. The other choices are warn (a notice in the channel), mute (a timeout of 30 minutes unless you set **Mute length**, up to 7 days), kick and ban; the message is deleted with every one of them. Pick an **Alert channel** so moderators hear about each detection, then press **Save**. With none chosen, alerts go to your mod log, or else to your server log. **Send a test** posts a sample alert, marked as a test, and says why when it does not arrive.',
                '**Tell the member** sends a DM to whoever posted it. It says why the message was removed, what to do if somebody else is using their account, and to tell a moderator if the site is safe. Until you choose, it is on only where your commission filter or link filter sends a DM too. A member gets one of these every 10 minutes at most.',
            ],
            image: 'scam-links-page',
        },
        {
            title: 'Know what happens to scam images',
            text: [
                'With phishing detection on, the text in posted images is read as well, unless you turn off **Read text in posted images** on the Phishing page. An image that shows a domain on the phishing list, or at least three typical scam signs (a crypto casino, a giveaway, a promo code to enter, a "claim it now" instruction), gets the same action as a link. When the scam wording gave it away, the picture is also added to your server\'s list of blocked scam pictures, so copies of it are deleted as soon as they are posted.',
                'Anyone who posts a blocked scam picture in 3 different channels within 2 hours is banned, and their last day of messages is deleted. **Ban for scam pictures** on the Phishing page switches the ban off; the pictures are still deleted. To block the pictures in a scam post yourself, paste the link of the message under **Scam pictures** on that page, or use `/admin blocklist add` with it; an administrator can take pictures off the list there too, and `/admin blocklist list` and `/admin blocklist remove` manage the same list.',
            ],
        },
        {
            title: 'Choose which other sites are allowed',
            text: [
                '**Link filter** is off until you switch it on. It lets social and streaming sites, GIFs, Discord attachments and music through, removes link shorteners and commission marketplaces, and asks you once about every other site. With **Unrecognised domains** on **Ask me (message stays up)**, the default, the link waits under **Waiting for a decision**: **Allow domain** allows that site in your server from then on, and **Block and remove** deletes the message and blocks the site.',
                '**Tip and membership links** (Ko-fi, Patreon, Throne and similar) are asked about too unless you choose Allow or Remove. Staff are never checked: the owner, Administrators and anyone with Moderate Members, Manage Server or Manage Messages. Discord invites are left to the invite filter in [Spam filters](/docs/guides/spam-filters).',
                '**Remove rickrolls**, under **Settings** on the same page, takes down YouTube links to "Never Gonna Give You Up", whoever posts them. It is off until you switch it on, and works with the link filter on or off; `/link-filter rickrolls enabled:True` does the same.',
            ],
            command: '/link-filter enable unknown:review',
        },
        {
            title: 'Catch disguised links and QR codes',
            text: [
                '**Message threats** has extra checks, each off until you switch it on, except the **Scam wording alert**: it tells your moderators about a message that reads like a scam and never removes anything. **Obfuscated-URL "fake support" scam** catches a Discord link disguised so filters cannot read it, sent with support, ticket or appeal wording; its default action bans the member and deletes their last hour of messages. **QR codes in images** decodes QR codes in posted pictures and checks their links against the phishing list. **Image-text rules** act on your own words or patterns found in pictures.',
                '**Ignored channels and categories** on the same page switches off every automatic message protection in the channels you pick: the checks on the page, phishing, link, invite, scam-image and NSFW image checks, filtered words, the commission filter, AutoMod, adaptive spam, self-bot detection and AI moderation. Messages there never count towards a member\'s spam history, so a channel or category where members report scams with screenshots and links is safe to use. A category covers every channel in it (and every post and reply chain inside them), including channels made later. Leaked bot tokens are still removed there. **Check a link** shows whether the bot would block a link, and why.',
            ],
        },
        {
            title: 'Report a missed site or a wrong block',
            text: [
                'On **Domain reports**, paste the link and press **Check**. Then pick **Report: this is phishing** or **Dispute: this block is wrong**, write a **Reason** of at least 10 characters and press **Send to the reviewers**. The bot\'s owners review it: an approved report blocks the site in every server the bot protects, and an approved dispute lifts the block everywhere. The sender is told the outcome by DM, and the page keeps each report with its history.',
                'Members can do the same with `/tools checkurl`, typed as a message: the result has a **Report as phishing** or **Dispute this block** button. Moderators can also press **This was wrong** on the alert about a removed link; it asks why and sends the dispute.',
            ],
            command: '/tools checkurl url:example.com',
        },
    ],
    notes: [
        'Administrators and the server owner are never checked, so test with an account that is neither. Members on the **Protection settings** allowlist are skipped, and the pause on that page stops every action.',
        'Nobody is punished for a report: a moderator (Moderate Members) who pastes a phishing link, somebody who warns the others ("don\'t click this"), or a message that names the person it is about, by mention or user ID. The same goes for a forwarded message, which has no words of the member: it is removed, and staff decide about the member. The message is removed and forwarded to the **Report and evidence channel**, if you set one. Phishing detection and the check for known scam pictures also skip your **Exempt channels** and any channel whose name contains evidence, red-flag, report, mod-log, ban-appeal or ban-evidence.',
        'Big sites such as Discord, YouTube, Twitch and Steam are never flagged. To stop another domain being flagged in your server, add it under **Never flag these domains**.',
        'Phishing links has no command; set it on the dashboard. With **Keep a detection log** on (the default) each detection is recorded, and **Recent detections** on **Message threats** lists the last 50.',
        '`/tools checkurl` allows 20 checks a minute per person. Domain reports are limited to 5 per person an hour and 50 per server a day.',
    ],
    related: ['spam-filters', 'moderation', 'nsfw-protection', 'raid-protection'],
};
