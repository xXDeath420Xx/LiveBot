// Checked against: dashboard/views/studio-web-rewards.ejs and public/js/studio-web/rewards.js (New reward, Make a CertiFried copy, Add a rule, groups),
// core/stream-bot/effects/rewards.js (!rewards on|off <group>, limits), dashboard/routes/studio-web-effects.js (the copy is made switched off),
// views/studio-web-effects.ejs and public/js/studio-web/effects.js (Add an effect, Test, Open the board, Make Twitch reward, Refund, Run again),
// core/stream-bot/effects/settings.js and board.js (!fx, choices, amount, surprise effect, 72-hour log, refunds, YouTube viewers may only look).
export default {
    slug: 'stream-rewards-effects',
    title: 'Channel point rewards and effects',
    area: 'streams',
    summary: 'Make Twitch and Kick rewards on one page, and let viewers set something off on your stream with channel points or loyalty points.',
    result: {
        image: 'stream-rewards-effects-board',
        caption: 'The Effect board: what is running and waiting now, and the effects with their chat word, price and reward.',
    },
    before: [
        'You need the [stream bot](/docs/guides/stream-bot) with your Twitch or Kick channel linked. Twitch gives channel points to affiliates and partners only; the effect board also works with loyalty points.',
    ],
    steps: [
        {
            title: 'Make a reward',
            text: [
                'On [Channel point rewards](/studio/web/rewards), choose **New reward** under Twitch or Kick, give it a name and a cost, and save.',
                'Twitch and Kick let only the app that made a reward change it. A reward from elsewhere is marked as locked. **Make a CertiFried copy** makes the same one again, switched off, and says how to swap the two.',
            ],
            image: 'stream-rewards-effects-rewards',
        },
        {
            title: 'Make the automation that does the work',
            text: [
                'An effect runs one of your [automations](/stream/bot/automations). Make one with what should happen: a sound, another scene in OBS, a text on screen. It may stay switched off and its trigger does not matter, because the effect starts it directly.',
                'In its actions, `{args.viewer}` is the name of the viewer, `{args.option}` the choice and `{args.quantity}` the number they asked for.',
            ],
        },
        {
            title: 'Put it on the effect board',
            text: [
                'On [Effect board](/studio/web/effects), choose **Add an effect** and give it a name, a chat word, the automation and a price in loyalty points. **Test** tries it for free. Then choose **Open the board**.',
                'Viewers type `!fx` and the word. If the effect has choices, they add one, and a number at the end asks for several.',
            ],
            command: '!fx confetti',
        },
        {
            title: 'Take channel points for it',
            text: [
                '**Make Twitch reward** or **Make Kick reward** next to an effect makes a reward that starts it. If the effect fails, the channel points go back, as long as **Skip the request queue** stays off on the reward.',
                'If only the reward should start it, edit the effect and untick **Loyalty points can buy it**.',
            ],
        },
        {
            title: 'Let rewards switch themselves on and off',
            text: [
                'On [Channel point rewards](/studio/web/rewards), choose **Add a rule** next to a reward: only while you are live or offline, while the category or the title fits, or together with a group.',
                'A moderator switches a group in chat with `!rewards on` or `!rewards off` and its name. An automation can do it too.',
            ],
            command: '!rewards on boss',
        },
        {
            title: 'Keep an eye on it',
            text: [
                '**Pause** on the board turns new requests away and lets the queue wait. **Refund everything waiting** gives the points back.',
                'The requests of the last 72 hours are at the bottom, with **Refund** and **Run again**.',
            ],
        },
    ],
    notes: [
        'Effects run one after the other. Anything that fails gives the points back.',
        'An automation that needs your PC (keys, OBS, a game) needs [CertiFried Studio](/docs/guides/studio) connected. Without it the request is refunded.',
        'Viewers on YouTube can look at the board but not ask for effects: YouTube does not allow rewards for watching or chatting.',
        'With **List it on my public channel page**, viewers see every effect and its price on a page of their own.',
        '**Surprise effect** lets `!fx random` pick one for a fixed price.',
    ],
    related: ['stream-points', 'stream-text-to-speech', 'studio'],
};
