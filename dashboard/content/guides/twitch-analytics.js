// Checked against: dashboard/views/twitch-analytics.ejs (tabs, stream controls, Alerts and tools), dashboard/routes/twitch-analytics-page.js (ranges,
// share links), dashboard/services/twitch-alert-settings.js, dashboard/views/partials/manage/streaming.ejs (Role sync and Analytics tabs, thresholds),
// dashboard/routes/auth-twitch-broadcaster.js (connect, history import), jobs/twitch-analytics-aggregator.js (snapshots every minute, the four
// detectors), core/twitch-analytics-alerts.js, core/twitch-analytics-cron.js (unfollows hourly, summary Mondays 09:00 UTC),
// core/twitch-integrity-report.js (signs A to E and the two results), data_retention_policy (chat text 90 days, streams a year).
export default {
    slug: 'twitch-analytics',
    title: 'Twitch analytics and the integrity report',
    area: 'streams',
    summary: 'Connect your Twitch channel to see who watches and when, get told in Discord about hype trains, unfollows and suspicious activity, and print a report that shows whether your viewers look real.',
    result: {
        image: 'twitch-analytics-audience',
        caption: 'The Audience tab for the last 30 days. The arrows compare with the 30 days before.',
    },
    before: [
        'You need **Manage Server**. The broadcaster signs in with their own Twitch account once; a server has one connected channel.',
        'Viewers, chat and follows are counted from the day you connect, because Twitch does not give out the time before. Clips, past videos and the current totals of followers and subscribers are fetched at once.',
    ],
    steps: [
        {
            title: 'Connect the channel',
            text: [
                'On the dashboard under **Streams and feeds**, open **Twitch role sync** and choose **Connect Twitch account**. The broadcaster signs in on Twitch and approves the read permissions. The VIP and moderator roles on that page are optional: with **Sync roles** off you get the numbers and no roles.',
                'Open **Streamers**, then the **Analytics** tab, then **Open full analytics**. The page fills while the channel is live: one measurement a minute.',
            ],
        },
        {
            title: 'Read the numbers',
            text: [
                'Choose 24 hours, 7, 30 or 90 days at the top. **Live** is the stream that is running now. **Audience** has live time, viewers, chat, follows, the hours you stream and who chats. **Content** has categories, clips, past videos and stream markers. **Operations** has subs, bits, ads, channel points, hype trains, polls, what moderators did, alerts and past streams.',
                '**Grant write permissions** adds **Stream controls** to the Live tab: title and category, polls, predictions, raids, ads, Shield Mode and bans. It is a second, separate approval on Twitch, and everything done there is listed in the **Action log**.',
            ],
            image: 'twitch-analytics-audience',
        },
        {
            title: 'Get told in Discord',
            text: [
                'On the **Alerts and tools** tab, choose an **Alert channel** and tick what you want to hear about: hype trains, a new viewer record, goals, incoming raids, people on your watch list, and a weekly summary on Mondays. **Unfollow channel** posts who unfollowed; followers are checked every hour, because Twitch does not report it.',
                'The same tab has the **Watch list**, **Ban known bots on sight** and **KumaBot Defender** (both need write permissions), the AI options, and **Share links**: a public page with Audience and Content only, and overlays for OBS. **Take back** ends a link at once.',
            ],
            image: 'twitch-analytics-alerts',
        },
        {
            title: 'Know what a suspicious activity alert means',
            text: [
                'These alerts have their own channel, on **Streamers**, tab **Analytics**, so moderators can have them to themselves. The limits below are where you start; **Detector thresholds** on that tab changes them.',
                '**Possible view-bot activity**: at least 50 viewers and almost no chat for 10 minutes in a row, with fewer than 10 people in the chat list. **Follow spike**: 10 or more new follows in one minute. **Moderator action spike**: 5 or more bans and deletions in one minute. **Possible targeted harassment**: one person mentioned by 5 different people within 5 minutes without having replied to them.',
                'An alert is a reason to look, not proof. Raids are never reported as suspicious. Mark each alert **False alarm** or **Real, handled**; both stay in the integrity report.',
            ],
        },
        {
            title: 'Print the integrity report',
            text: [
                'Under **Operations**, **Anomaly alerts**, the **Channel integrity report** opens as a page, a PDF or an image. It covers 90 days and answers two questions: does the viewer count look inflated, and do the accounts in chat look automated.',
                'It looks for five signs and prints what it measured next to the limit for each: silent accounts that join and leave in the same minute (A), many accounts created in the same week (B), viewers who arrive and leave as a block (C), accounts on a public list of known bots (D), and a viewer count that moves together with those listed accounts (E). C and E decide about the viewer count, A, B and D about the chat accounts.',
                'A sign that could not be measured says so and counts for neither side. The report describes how the numbers behaved, never who was behind it. Account names are not used as evidence.',
            ],
        },
    ],
    notes: [
        'What people write in chat is kept only while **Chat sampling** is on, and for 90 days. Streams are kept for a year. On [/privacy/viewer](/privacy/viewer) a viewer can stop their chat from being kept, or stop being tracked at all.',
        'The AI is off until you switch it on and runs on CertiFried\'s own computers. Google\'s AI is used only if you tick **Allow Google Gemini**.',
        'If Twitch stops accepting the connection, the Twitch role sync page says so. Choose **Reconnect** there.',
    ],
    related: ['twitch-tools', 'go-live-alerts', 'stream-bot'],
};
