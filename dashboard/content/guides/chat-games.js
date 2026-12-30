// Checked against: core/counting-manager.js, commands/games/arcade.js, commands/games/arcade-counting-handler.js,
// dashboard/views/partials/manage/counting.ejs, dashboard/routes/api/features/counting.js, migrations/150_counting_modes.js,
// commands/games/wordgame.js, core/word-game-manager.js, core/word-game-results.js, core/games/last-letter.js,
// core/games/coordle.js, core/feature-config-spec.js (wordgames, COMMAND_FEATURE_MAP), events/messageCreate.js,
// dashboard/views/partials/manage/games.ejs, core/trivia-manager.js, core/hangman-manager.js, core/manage-nav.js,
// commands/games/arcade-musicquiz-handler.js, core/music-quiz-songs.js, core/music-quiz-voice.js,
// core/universal-commands.js (describePath), docs/command-split-2026-11-18.md.
export default {
    slug: 'chat-games',
    title: 'Counting, word games and trivia',
    area: 'games',
    summary: 'Games members play by typing in chat: counting up together, word chains, a shared Wordle, word searches, trivia, hangman and a music quiz.',
    result: {
        image: 'chat-games-discord',
        caption: 'A counting channel. Correct numbers get a check mark; the same member posting twice in a row resets the count.',
    },
    before: [
        'You need **Manage Server** for the dashboard. The pages are under **Community**: **Counting**, **Word Games** and **Trivia and hangman**.',
        'Where a game is switched on, its commands are in Discord\'s `/` menu: `/counting`, `/wordgame`, `/trivia` and `/hangman`. Anywhere else, type them as an ordinary message, for example `/arcade counting stats`. Options go after the command as `name:value`; a value may have several words.',
    ],
    steps: [
        {
            title: 'Start a counting channel',
            text: [
                'Open **Community**, then **Counting**. Choose the **Channel**, leave **First number** at 1, and select **Enable counting**. Taking over from another bot, set the first number to the one it expected next.',
                'Members post 1, 2, 3 and so on, one number per message. Nobody may count twice in a row: someone else has to post the next number. Each correct number gets a check mark.',
            ],
            command: '/arcade counting setup channel:#counting',
            image: 'chat-games-counting-page',
        },
        {
            title: 'Choose what a wrong number does',
            text: [
                'Under **When someone posts the wrong number**, **Reset to 0** is the classic game: the bot reacts with a cross, posts what went wrong, and the count starts again from 1. A second number in a row from the same member counts as wrong as well.',
                '**Delete it** removes the wrong number and keeps the count, so anyone can post the right one next. The bot needs Manage Messages in the channel for this. Then **Delete messages that are not numbers** keeps the channel to numbers only.',
                '**Count sums** lets members post a sum instead of a number: `1+1` counts as 2, `2*2` as 4, and `(1+2)*3` as 9, with brackets, `+ - * /` and `^` worked out in the usual order. Only a whole number of 0 or more counts, and a message that is not a sum (or works out to a fraction or a negative) is treated as ordinary chat. It is off until you turn it on, and `/arcade counting mode math-expressions:True` does the same. **Announce milestones** posts at 25, 50, 100, 200, 500, 1,000 and so on. **Set count** moves the count to a number you choose without touching the stats or the record. Changes on this page save as soon as you make them.',
            ],
        },
        {
            title: 'Add word games',
            text: [
                'There are four. **Last Letter**: each word starts with the last letter of the one before, real words only and no repeats. **One Word Story**: one word per message, never twice in a row. **Coordle**: the channel guesses a 5-letter word together in 6 guesses. **WordSeek**: find the words hidden in a letter grid.',
                'On the **Word Games** page, **Add a channel** gives a game a channel of its own, until you **Remove** it there. `/wordgame <game> setup channel:` and `/wordgame <game> disable channel:` do the same; all of it needs Manage Server. Anyone can play a single round in the channel they are in with `/wordgame <game> start`, and stop it with `/wordgame <game> end`. A channel runs one word game at a time. In a One Word Story channel, **Finish the story** on the page or `/wordgame story finish` posts the whole story and starts a new one.',
                '**Announce results in** posts each finished game to a channel, and **Award role to the leader** gives a role to whoever is first on a game\'s leaderboard.',
            ],
            command: '/wordgame coordle setup channel:#coordle',
        },
        {
            title: 'Play trivia and hangman',
            text: [
                '`/arcade trivia start` asks 5 questions (up to 10 with `questions:`), answered with buttons. `/arcade hangman start` picks a word to guess with `/arcade hangman guess guess:e`: 6 lives, and a wrong guess at the whole word costs 2. Each game belongs to the member who started it; others start their own.',
                'On **Trivia and hangman**, **Add question** and **Add word** add your own. Your questions are asked alongside the built-in ones.',
                'To give a little help, turn on **Trivia: show the answer as blanks** on the **LFG & Music Quiz** page. Each question then has a hint line with the right answer as underscores, one per letter, with spaces and punctuation left in place. It is off by default.',
            ],
            command: '/arcade trivia start category:geography',
        },
        {
            title: 'Play the music quiz',
            text: [
                'Join a voice channel and type `/arcade musicquiz start`. The bot plays the first 15 seconds of each song there, and whoever types the title in chat first gets the points. A quiz has 5 songs, up to 10 with `rounds:`.',
                'That takes music switched on in the server (the **Music** page) and nothing else playing. Otherwise it is a song title quiz: written hints for each song and no music. If somebody starts music during a quiz, the quiz goes on with hints.',
                'On the **LFG & Music Quiz** page, **Add songs** takes your own, one per line as `Artist - Title`. They come before the built-in ones. **Music quiz: play the songs in voice** switches the sound off.',
            ],
            command: '/arcade musicquiz start rounds:5',
        },
        {
            title: 'Hide emoji for members to find',
            text: [
                'On the **Emoji Hunts** page, **Start a hunt** asks where to hide the emoji, which one, how many and for how long. The bot puts it as a reaction on recent messages of members, and whoever adds the same reaction first has found it. When the time is up or all are found, the results are posted. **Stop** ends a hunt early.',
                'The settings above it are what a hunt starts with, and **Run hunts automatically** starts one every so many hours. In Discord it is `/arcade emojihunt start` and `/arcade emojihunt stop`, for Manage Server or Manage Events.',
            ],
            command: '/arcade emojihunt start count:5 minutes:30',
        },
    ],
    notes: [
        'Counting commands from Discord (`setup`, `disable`, `reset`, `setcount` and `mode` under `/arcade counting`) need Manage Channels. `/arcade counting stats` and `/arcade counting leaderboard` are for everyone.',
        'Once the **Economy** page has been saved with the economy on, a counting milestone pays the member who reached it that many coins, and trivia and hangman pay coins for the score, also to members who have never used the economy.',
        'Turning **Enabled** off on the Word Games page stops the `/wordgame` commands, and games already running stop taking words.',
        'Hangman difficulties: easy is 4 to 5 letters, medium 6 to 8 and hard 9 or more. A trivia game ends 5 minutes after the last answer and shows the score; a hangman game ends 10 minutes after the last guess.',
    ],
    related: ['collecting-games', 'critters', 'economy', 'levels'],
};
