// Checked against: dashboard/routes/stream.js and stream-connect.js, views/stream.ejs, public/js/stream.js (the page),
// services/stream-platforms.js (presets, own addresses), services/stream-store.js (8 destinations, allowed ports, 6-hour guest key),
// services/platforms (Add Platform: Twitch key read, Kick key pasted), stream-relay/src (relay.js: destinations are read when you go
// live, nothing recorded, a retry uses the key as it is then; destinations.js: -c copy; problems.js: 30 seconds),
// core/restream-alerts.js (the Discord message).
export default {
    slug: 'restream',
    title: 'Restream: one stream to several places',
    area: 'streams',
    summary: 'Stream once from OBS, and CertiFried sends it on to Twitch, YouTube, Kick and other places at the same time.',
    result: {
        image: 'restream-page',
        caption: 'The Restream page while live: your server URL and stream key, and three destinations getting the stream.',
    },
    before: [
        'Restream belongs to you, not to a Discord server. Open [the Restream page](/stream) and log in with Discord.',
        'You need your stream key for every place you want to stream to. Some platforms have rules about streaming elsewhere at the same time; those are between you and them.',
    ],
    steps: [
        {
            title: 'Point OBS at CertiFried',
            text: [
                'On [the Restream page](/stream), **Your Ingest** shows a **Server URL** and a **Stream Key**. In OBS, open **Settings**, then **Stream**, set **Service** to **Custom** and paste both. Streamlabs and other programs that can stream to a custom server work the same way.',
                'Keep the key to yourself: whoever has it can stream to all your destinations. The round arrow next to it makes a new one, and the old one stops working at once.',
            ],
        },
        {
            title: 'Add your destinations',
            text: [
                'Under **Destinations**, choose the platform, give it a name, paste your stream key for it and choose **Add destination**. For Twitch, YouTube and Kick the server address is filled in, and **Where do I find my stream key?** opens the right page there. You can add up to 8.',
                'TikTok and X give every streamer their own server address. Pick one of them and the form says where to copy the address and the key from. For any other place choose **Custom RTMP** and enter its `rtmp://` or `rtmps://` address; the port has to be the usual one, 1935 or 443.',
                '**Add Platform** signs you in instead. With Twitch, CertiFried reads your stream key itself; with Kick it fills in the address and you paste the key.',
            ],
        },
        {
            title: 'Go live',
            text: [
                'Choose **Start Streaming** in OBS. The page changes to **LIVE** and shows for each destination whether your stream has arrived there.',
                'Set up your destinations before you start: they are read when you go live, so one you add, remove or switch on or off during a stream counts from the next one.',
            ],
        },
        {
            title: 'When a destination drops',
            text: [
                'CertiFried connects again by itself, and the other destinations carry on. After about half a minute without a connection you get a Discord message that says which destination it is and why, and the same message is updated when it is back. Untick **Message me on Discord when a destination stops getting my stream** if you do not want them.',
                'Most of the time the stream key is wrong or has expired. Put in the new one with the key button next to the destination: the next try uses it, and you do not have to stop your stream.',
                '**Recent sessions** at the bottom keeps the result at every destination for your last 10 streams.',
            ],
        },
    ],
    notes: [
        'Your stream is passed on exactly as OBS sends it. Choose a resolution and a bitrate that every destination accepts.',
        'You upload one stream, however many destinations you have.',
        'The title and the category stay with each platform. For Twitch and Kick, the [stream bot](/stream/bot) can change them for you.',
        'Your stream only passes through our server. It is not recorded.',
        'Without a Discord account, [the quick page](/stream/quick) gives you a key that works for 6 hours in the browser you opened it with. It cannot message you when a destination drops.',
    ],
    related: ['stream-bot', 'studio', 'go-live-alerts'],
};
