// Checked against: core/feature-config-spec.js (the translation page: fields, defaults, hints), core/manage-nav.js (the page sits under Music & voice),
// the translate context menu, flag reactions, auto channels, voice captions and read-aloud code, and /tools translate (my-language, opt-out, opt-in),
// core/translate/translator.js (Google first, our own translator when Google fails), text.js maskTokens (what is taken out before the text is sent),
// captions.js (the notices in the voice channel).
export default {
    slug: 'translation',
    title: 'Translation',
    area: 'music',
    summary: 'Let members read each other in any of 50 languages: translate any message on request, react with a flag, translate whole channels, and show translated voice captions.',
    result: {
        image: 'translation-discord',
        caption: 'A member reacts with a flag, and the bot replies under the message with the translation, pinging nobody.',
    },
    before: [
        'You need **Manage Server**. The page is **Translation**, under **Voice and music** on the dashboard.',
        'Any of 50 languages are supported, from Arabic to Vietnamese. Right-click **Translate** works for every member even if you never turn translation on.',
    ],
    steps: [
        {
            title: 'Let members translate a message for themselves',
            text: [
                'Nothing to set up. A member right-clicks (or long-presses) any message, picks **Apps**, then **Translate**, and gets a private reply that only they can see. Anyone can have the same in every server and in private chats: see [your own tools](/docs/guides/your-tools).',
                'The reply is in the member\'s own language: the one they chose with `/tools translate my-language`, otherwise their language on this bot, otherwise their Discord language, otherwise English.',
            ],
            command: '/tools translate my-language language:Deutsch',
        },
        {
            title: 'Turn on translation for your server',
            text: [
                'On **Translation**, turn on **Turn on translation features** and tick **Languages your members use**. Pick at least two; with fewer, English, German and Spanish are used. A channel reply carries at most 5 translations, taken in the order of the list.',
                'Everything below, apart from right-click Translate, needs this switch on.',
            ],
        },
        {
            title: 'Translate when someone reacts with a flag',
            text: [
                'With **Translate when someone reacts with a flag** on (it is on to start with), a member reacts to a message with a flag and the bot replies with the translation. A language needs a flag for this: the English and American flags give English, the German, Austrian and Swiss flags give German, the Brazilian flag gives Brazilian Portuguese and the Portuguese flag gives Portuguese, and so on. Esperanto, Basque and Galician have no flag, so a reaction cannot ask for them (they work everywhere else, and are shown by name).',
                'The reply pings nobody. **Remove flag translations after (minutes)** deletes it for you (10 to start, 0 keeps it).',
            ],
        },
        {
            title: 'Translate a whole channel',
            text: [
                'Under **Translate every message in these channels**, pick the channels. Each new message gets one quiet reply with its translation into every other language your server uses.',
                'If the author edits the message within 10 minutes, the reply is updated. If the message is deleted, so is the reply.',
                'It skips commands, bots, messages that are only links or emoji, very short messages, and members who opted out.',
            ],
        },
        {
            title: 'Translate voice captions',
            text: [
                'Turn on **Translate voice captions**. Whenever live captions are running in a voice channel (staff start them with `/voice transcribe start`), each spoken phrase shows its translations underneath. See the [AI assistant, images, text to speech and captions](/docs/guides/ai-assistant) guide for setting up captions.',
                'The notice the bot posts when captions start then also says that their text goes to Google Translate, and how to keep out of it. If you turn this on while captions are running, the bot says so in the channel.',
                'Turn on **Read translated captions aloud** and choose **Language to read aloud in** to have the phrases spoken in the voice channel. Only languages that have a voice are listed (Japanese, Korean and Thai, for example, are not), and it stays quiet while music is playing.',
            ],
            command: '/voice transcribe start',
        },
        {
            title: 'Members choose their language, or opt out',
            text: [
                'Members type these as messages, and the answer comes by direct message. `/tools translate my-language` takes any of the 50 languages, typed as a name or a code (French, Deutsch, pt-BR, brazilian), or **auto** to use their Discord language. `/tools translate opt-out` stops their messages being translated, and stops translations of their speech being read aloud; `/tools translate opt-in` turns it back on. It does not change the chat reader, which has its own settings.',
            ],
            command: '/tools translate opt-out',
        },
    ],
    notes: [
        'Captions run a few seconds behind, because one speech model has to understand every language. A language the speech model cannot be told about is recognised automatically, which is a little less accurate. Members who set `/tools translate my-language` get faster and more accurate recognition.',
        'Translations come from Google Translate, so the text is sent to Google: the words only, not who wrote or said them, with links, mentions, code and spoilers taken out first. When Google does not answer, CertiFried\'s own translator takes over. Voice audio never leaves CertiFried\'s server. The [Privacy Policy](/privacy#translation) says the same in full.',
        'Members who opted out are never translated, in text or in voice, and translations of their speech are never read aloud. The chat reader is separate and is not affected.',
        'Flag translations and channel translations are separate: you can have one without the other.',
    ],
    related: ['ai-assistant', 'voice-channels', 'commands'],
};
