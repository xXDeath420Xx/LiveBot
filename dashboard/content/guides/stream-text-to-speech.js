// Checked against: dashboard/views/studio-web-tts.ejs and public/js/studio-web/tts.js (labels, controls, Try a message, licences), views/stream-bot/
// community-media.ejs (the OBS source, New address, bleeped words), core/stream-bot/tts/settings.js (sources and their defaults, all off; approval;
// !tts, !voice, !ttsmod), parse.js (voice: and (sound) tags), queue.js and index.js (hold, approval, points given back, paid messages wait for an
// open source), library.js (licences, non-commercial voices off), youtube/policy.js (no points on YouTube), moderation/settings.js (feature bans).
export default {
    slug: 'stream-text-to-speech',
    title: 'Text to speech: messages read aloud on stream',
    area: 'streams',
    summary: 'Let viewers have a message read out on your stream for points, Bits, tips, a resub or a channel point reward, and keep control of what is heard.',
    result: {
        image: 'stream-text-to-speech-page',
        caption: 'The Text to speech page while live: the controls, a message that waits for a moderator, and the next ones to be read.',
    },
    before: [
        'You need the [stream bot](/docs/guides/stream-bot) with your channel linked, and OBS or another program that can show a browser source.',
    ],
    steps: [
        {
            title: 'Put the source in OBS',
            text: [
                'On [Media and speech](/stream/bot/community/media), copy the address under **The OBS source**. In OBS, add a **Browser** source with it, 1920 by 1080, and tick **Control audio via OBS**.',
                'Whoever has the address can open the page, so do not show it on stream. **New address** makes another one and stops the old one at once.',
            ],
        },
        {
            title: 'Switch it on and choose where messages come from',
            text: [
                'On [Text to speech](/studio/web/tts), tick **Turn on text to speech**, then the sources you want under **Where messages come from**: a chat command for loyalty points, YouTube chat, Bits, tips, resub messages, KICKs or channel points. Each has its own minimum or price.',
                'For channel points, first make a reward that asks the viewer for text on [Channel point rewards](/studio/web/rewards) and leave **Skip the request queue** off. A message that is not read then gives the points back.',
                'Press **Save** when you are done.',
            ],
            command: '!tts Good luck with the boss',
            image: 'stream-text-to-speech-sources',
        },
        {
            title: 'Choose voices and sound bites',
            text: [
                '**Voices** lists every voice with its licence. Voices that may not be used to earn money are off; switch one on only if your channel earns nothing.',
                'Viewers put the tag of a voice and a colon in front of their text, and a sound bite in round brackets. Sound bites are your own [sounds](/stream/bot/sounds). `!voices` lists the voices in chat, and `!voice` with a name keeps one for all later messages of that viewer.',
                'A message with a voice marked as **Featured** or with a sound bite can cost more than a plain one.',
            ],
            command: '!tts amy: hello there (airhorn)',
        },
        {
            title: 'Decide who checks the messages',
            text: [
                '**Hold each message** waits a few seconds, so that a moderator can stop it before anybody hears it. With **Moderator approval**, messages wait until somebody says yes.',
                'A message with a word from **Never read** is not read at all. Swear words are bleeped: that list is on [Media and speech](/stream/bot/community/media).',
            ],
        },
        {
            title: 'Try it',
            text: [
                'Under **Try a message**, **Check** shows how a message is split into voices and sounds, and **Read it** plays it in OBS. That costs nothing.',
            ],
        },
        {
            title: 'While you are live',
            text: [
                'At the top of the page you can pause, skip, mute, replay the last message, clear what waits and change the volume.',
                'Moderators do the same in chat with `!ttsmod` and one of `pause`, `resume`, `skip`, `mute`, `unmute`, `clear`, `replay`, `approve` or `reject`.',
            ],
            command: '!ttsmod skip',
        },
    ],
    notes: [
        'Points are given back when a message is turned down, cleared or cannot be read, for example because the source is not open in OBS.',
        'On YouTube the command never costs or earns points, because YouTube does not allow it. Super Chats are not read.',
        'The voices are made on CertiFried\'s own server. There are no voices of celebrities.',
        'Under **Guide for viewers** you find a public page with your voices, your sound bites and what each source needs. It is shown while your public channel page is on.',
        'To keep one viewer out of it, use **Feature bans** on [Moderation settings](/studio/web/mod-settings).',
    ],
    related: ['stream-rewards-effects', 'stream-points', 'supporter-alerts'],
};
