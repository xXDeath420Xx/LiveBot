// Checked against: dashboard/views/manage-tailwind.ejs (pageMap: announcements = the streaming partial's appearance tab, stream-ended = its
// streamers tab), dashboard/views/partials/manage/streaming.ejs (Announcement defaults, When a stream ends, Live role check, Recently removed),
// dashboard/views/partials/manage/live-style.ejs, dashboard/routes/api/features/live-style.js, core/stream-render-style.js (STYLES,
// STYLE_LABELS, streamer > channel > guild), core/go-live-pings.js (the button, 100 names per message), dashboard/views/partials/manage/tiktok.ejs, jobs/tiktok-video-checker.js (every 90 seconds to 10 minutes,
// View on TikTok button, 8 MB file), core/manage-nav.js.
export default {
    slug: 'stream-alert-options',
    title: 'Alert style, stream end and TikTok videos',
    area: 'streams',
    summary: 'Choose how go-live posts look for the server, a channel or one streamer, let members ask to be mentioned next time, choose what happens to a post when the stream ends, and post new TikTok videos.',
    result: {
        image: 'stream-alert-options-style',
        caption: 'Live announcement style: the server uses the custom card, and one streamer keeps the platform preview.',
    },
    before: [
        'You need **Manage Server**. The pages are on the dashboard under **Streams and feeds**: **Live alert style**, **When a stream ends** and **TikTok**. Set up the streamers first, as in [Go-live alerts](/docs/guides/go-live-alerts).',
    ],
    steps: [
        {
            title: 'Choose how go-live posts look',
            text: [
                'On **Live alert style**, under **Live announcement style**, set the **Server default**: the platform\'s own live preview with the streamer\'s avatar (used when nothing is set), or a custom card the bot draws (the same layout on every platform, never a missing thumbnail).',
                '**Per live channel** and **Per streamer** change it for one channel or one streamer. The most specific setting wins: a streamer\'s style follows them into every channel, and anyone left on **Inherit** follows their channel.',
                'The same page has the announcement defaults. **Post as the streamer** posts with the streamer\'s name and avatar instead of the bot\'s (it needs Manage Webhooks in the channel), and members with one of the **Roles never announced** are never posted.',
            ],
            image: 'stream-alert-options-style',
        },
        {
            title: 'Let members choose who they are told about',
            text: [
                'On **Live alert style**, turn on **Button "Tell me next time"** (or use `/systems live-style tell-me`). Every go-live post then has that button. A member who presses it is mentioned in the server the next time that streamer goes live, and every time after that; pressing it again stops it.',
                'Only the members who chose the streamer and can see the channel are mentioned, in a message of its own before the post, next to the **Ping role** if you set one. With more than 100 of them the bot sends several messages, because Discord notifies at most 100 people per message. Nobody gets a direct message.',
                'Each member finds their own list under **Settings** on the website and in `/privacy status`, and can take any of them back there. The page tells you how many members use it, not who.',
            ],
        },
        {
            title: 'Show several servers in one live channel',
            text: [
                'If you run more than one server, **One live channel for several servers** on the same page fills a channel with everybody who is live in the servers you choose: one card per person, gone when the stream ends, without pings. The go-live posts of each server stay as they are.',
                'You can choose the servers where you have Manage Server and the bot is a member. The staff of a server see on their own page where its streamers are shown, and can end that there.',
            ],
        },
        {
            title: 'Decide what happens when a stream ends',
            text: [
                'On **When a stream ends**, turn on **Edit on end** to rewrite the post as a "stream ended" summary (with a link to the recording: the VOD on Twitch, the replay on YouTube, past streams on Kick), or **Keep on end** to leave it exactly as it was posted. With both off the post is deleted. Only one of the two can be on.',
                '**Save default** sets this for every streamer added from now on, however they are added: the dashboard, `/socials streamer add`, auto-track or team sync. Streamers you already have keep their own setting until you choose **Apply to all streamers**.',
                '**Live role check** on the same page checks every live role in use: that it still exists, that the bot can give it, and who still has it without being live. Choose **Run check**.',
            ],
        },
        {
            title: 'Post new TikTok videos',
            text: [
                'On **TikTok**, type the **TikTok username** (with or without the @), choose where to **Post videos to**, a **Role to mention** if you want one, and a **New video message**, then **Add creator**. The message can use `{username}`, `{title}`, `{description}`, `{url}` and `{everyone}`.',
                'New videos are looked for every few minutes. Each post has a **View on TikTok** button, and the video file itself when it is no bigger than 20 MB (50 MB in a server with boost level 2, 100 MB with level 3); a bigger one is posted as a link. **Stop video feed** pauses one creator; **Video feed channel for everyone** moves every creator\'s videos to one channel.',
                'If one creator posts about different things, use **Send some videos to another channel**: write the words or hashtags of a topic and choose its channel. A new video with one of these words in the caption goes there, all others stay where they are.',
            ],
        },
    ],
    notes: [
        'TikTok live alerts are run from the Streamers page with the other platforms; any TikTok creator added there is checked for live streams.',
        'Streamers taken off the list, by staff or because the member left, stay under **Recently removed** on the Streamers page for 30 days and can be put back as they were. Only staff can do that for one they took off: a member who signs that stream up again is told to ask you. A streamer marked **Paused** on the list is not announced; the reason is beside it, and **Start again** ends the pause.',
        'The announcement text above the post can use `{streamer}`, `{platform}`, `{game}`, `{title}`, `{url}` and `{everyone}`. The post under it is drawn with the last stream of one of your streamers, and **Post a test** posts it to the default channel, marked as a test, without pinging anyone.',
    ],
    related: ['go-live-alerts', 'twitch-tools', 'social-feeds'],
};
