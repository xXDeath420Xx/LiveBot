// Checked against: commands/music/music.js, handlers/music/*.js (player, controls, features), utils/music_helpers.js,
// commands/music/spotify.js, core/dj-manager.cjs, core/music-panel.js, index.js (extractors), dashboard/views/partials/manage/music.ejs,
// core/feature-config-spec.js ('ai-dj'), core/music-web.js and dashboard/views/music-player.ejs (the web player),
// core/music-lyrics.js and core/music-lyrics-live.js, core/music-voice-status.js (the song under the voice channel).
export default {
    slug: 'music',
    title: 'Music and the AI DJ',
    area: 'music',
    summary: 'Play music in a voice channel from YouTube, Spotify and SoundCloud links and searches, or let the AI DJ pick songs and talk between them.',
    result: {
        image: 'music-discord',
        caption: 'Starting the AI DJ from a prompt, then /music nowplaying.',
    },
    before: [
        'Music is off until an admin turns it on. Members need to be in a voice channel the bot can join.',
    ],
    steps: [
        {
            title: 'Turn on music',
            text: [
                'On the dashboard, open **Voice and music**, then **Music**, and switch **Music** on. A **DJ role** is optional: once it is set, only members with that role, admins, or someone alone in the voice channel can control playback or start the AI DJ. Anyone listening can still start a vote to skip. The same goes for the buttons of the player panel, the song request channel and `/spotify`.',
                '**Only in these channels** keeps the music commands to the channels you choose. Leave it empty to allow them everywhere.',
            ],
            image: 'music-page',
        },
        {
            title: 'Play something',
            text: [
                'Join a voice channel and use `/music play` with a song name, or a YouTube, Spotify or SoundCloud link. The bot joins at once and says that it is looking the song up; the same message then says what was added. `/music queue` shows what is next; `skip`, `pause`, `resume`, `stop`, `volume`, `loop` and `shuffle` do what they say.',
                '`/music lyrics` shows the words of the song that plays. When it is known when each line is sung, **Follow the song** opens them as a message only you see, which moves along with the song and goes on to the next one, for up to 15 minutes.',
            ],
            command: '/music play query:lanterns over the hollow',
        },
        {
            title: 'Start the AI DJ',
            text: [
                'Switch on **AI DJ** on the Music page (it is the same switch as on the **AI DJ** page, and Music has to be on too) and pick a **DJ voice**. Then start a session with a prompt, a song, an artist, a genre or a playlist link. The DJ builds a playlist, keeps it topped up, and talks between tracks in the chosen voice.',
                'The **AI DJ** page sets a default mood, genres, seed artists and how adventurous the picks are. `/music stop` ends the session.',
                'Three lists are at the bottom of that page. **Presets** are sessions set up in advance: a member picks one under `preset` in `/music dj`. **Never played** holds songs and artists the DJ does not pick. From **Favourites** it takes a few when a session is started with nothing else to go by. `/music settings djpreset`, `djblock` and `djfavorite` change the same lists; with `djblock` and `djfavorite` you can add the song that is playing.',
            ],
            command: '/music dj prompt:rainy evening lo-fi',
        },
        {
            title: 'Set playback rules',
            text: [
                'On the Music page: **Start volume** is how loud music starts. **Song request channel** turns every message in one channel into a song request; names and links work as with `/music play`, whole playlists too. **Stay in voice (24/7)** and **Autoplay** are off by default. **Vote to skip** is off; when you turn it on, **Votes needed** starts at 50 percent. **Playlists per member** and **Songs per playlist** limit saved playlists (leave them empty for no limit), and **Audio filters** chooses which filters members may use.',
                '**Show the song under the voice channel** writes what is playing below the channel\'s name in the channel list and clears it when the music ends. It needs the permission **Set Voice Channel Status**: bots added before 29 December 2026 were not given it, and the Music page says so when it is missing. A line somebody wrote there in Discord stays as it is.',
            ],
        },
        {
            title: 'Post a player panel',
            text: [
                'The panel is a message with buttons for pause, skip, stop, shuffle, loop, volume, the queue and the lyrics, plus a menu to add a song or start the DJ. Under **Player panel** on the Music page, choose a channel and post it; `/music panel create` does the same in the channel you are in and needs Manage Server.',
            ],
            command: '/music panel create',
        },
        {
            title: 'Let members use the web player',
            text: [
                'Under **Web player** on the Music page, switch on **Web player for members**. Every member can then open the page of your server in a browser: from the button on the player panel, from **Music players** on the page they see after signing in, or with the link you share. The sound stays in the voice channel.',
                'The page shows the song that plays, how far it is, and the queue. Songs can be added by name or link, moved by dragging or with the arrows, and removed; pause, skip, stop, repeat and volume are there too, and **Lyrics** shows the words beside the song. Everybody has the rights they have with the commands: the buttons work from the voice channel the music plays in, the **DJ role** counts, and without it **Skip** is a vote when **Vote to skip** is on. Several people can have the page open; they all see the same.',
                'Under **Your playlists** members make, rename and fill their own playlists, from the queue, from songs played before or from a link, and play them. They are the playlists of `/music playlist`.',
            ],
            image: 'music-player',
        },
    ],
    notes: [
        'A Spotify link plays the same songs from YouTube. To hear Spotify itself, link your own Spotify Premium account with `/spotify link`: the songs you ask for with `/music play` then come from your account, and `/spotify play` plays a track, an album or a playlist from it. Nobody else\'s requests play from your account. In a server with its own bot, Spotify itself cannot play.',
        'SoundCloud links play SoundCloud\'s own audio. A track SoundCloud only offers with DRM (most major-label releases) or as a 30-second Go+ preview plays the same song from YouTube instead, matched by title, artist and length, and the reply says so.',
        'Members save playlists with `/music playlist create name:` and play them with `/music playlist play name:`, or keep them in the web player.',
        'Lyrics come from lrclib.net, and from lyrics.ovh when it has none. Not every song is there, and only some have the times that let them follow the song.',
        'What plays in a voice channel is shown in the web player only to people who can see that channel in Discord.',
        '`/music forceskip` needs the DJ role or Administrator.',
        'What plays from your own account with `/spotify play` is not shown under the voice channel.',
    ],
    related: ['economy', 'community', 'getting-started'],
};
