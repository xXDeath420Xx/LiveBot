// Checked against: dashboard/routes/stream-bot.js (sign-in), dashboard/views/stream-bot/connections.ejs (Connect Twitch),
// core/stream-bot/import/public-lists.js (the three public lists, statuses), moobot.js (built-ins dropped, no cooldown or roles),
// dedupe.js (one command per name, newest wins), variables.js (Nightbot, StreamElements and Moobot variables), typed-list.js (Paste a
// list of commands: signs, timers, tables), mapper.js
// (built-in names skipped, channel command or automation, switched off), index.js (fromPublic, 30-minute preview, channelBuiltins),
// apply.js (created switched off, nothing twice), dashboard/routes/stream-bot-import.js (?from=bots), views/stream-bot/import.ejs and
// public/js/stream-bot-import.js (labels and status lines), core/stream-bot/switchover.js, routes/stream-bot-switchover.js and
// views/stream-bot/switchover.ejs (Switch over, Undo, OBS part needs Studio; turns on imported channel commands and the Chat
// commands switch), views/stream-bot/automations.ejs and studio-web-commands.ejs (switches, Answer chat commands, Your own commands),
// core/stream-bot/channel-basics/defaults.js, migrations/503 and 529 (the ready-made
// commands, !redeems), routes/studio-web-basics.js, views/studio-web-commands.ejs and public/js/studio-web/commands.js (ready-made
// commands, Add the starter set, Your own bot account), services/certifried-bot/chat-channels.js, routes/auth-twitch-streambot.js
// (connecting Twitch adds the chat bot, everything off), core/stream-bot/channel-basics/bot-accounts.js, own-bot-send.js,
// services/certifried-bot/command-handler.js and core/stream-bot/timer-job.js (own bot posts, CertiFried's bot as fallback),
// core/stream-bot/scopes.js and channel-grant.js (channel:bot, the bot badge), core/twitch-redemption-counts.js,
// views/stream-bot/viewers.ejs and public/js/redemptions-by-viewer.js (Redemptions by viewer), commands/community/redeems.js
// (/redeems, private, staff, owner fallback), migrations/527_redemption_retention_365.js, core/stream-bot/community/games.js,
// lineup.js (notes, 80 characters, no links, YouTube 30 days), lineup-privacy.js, seed.js and settings.js,
// views/stream-bot/community-games.ejs, views/stream-bot/_community-commands.ejs and public/js/stream-bot-community.js (the
// line-up, its buttons and the Discord panel), core/stream-bot/community/lineup-panel.js (PANEL_TEXT, the panel, its buttons),
// core/stream-bot/community/lineup-discord.js (!join, !leave and !pos in the panel's channel, the Join form),
// routes/stream-bot-community.js and dashboard/services/stream-bot-view.js (servers and channels for the panel),
// routes/privacy-viewer.js, core/stream-bot/import/privacy.js and migrations/455_stream_bot_imports.js (what is kept).
export default {
    slug: 'switch-chat-bots',
    title: 'Move from Nightbot, StreamElements or Moobot',
    area: 'streams',
    summary: 'Bring your Twitch chat commands over from Nightbot, StreamElements and Moobot, switch on CertiFried\'s ready-made commands, post as your own bot, count channel point redemptions, run a viewer line-up with a Discord panel, and retire the old bots without chat getting two answers.',
    result: {
        image: 'stream-bot-overview',
        caption: 'The Stream bot overview: your linked channel, today\'s events and the live feed.',
    },
    before: [
        'Everything here happens in your browser: there is nothing to download or install, so it works on any computer. You need a Discord account to sign in and the Twitch channel your old bots are in.',
    ],
    steps: [
        {
            title: 'Sign in',
            text: [
                'Open [/stream/bot](/stream/bot) and sign in with Discord. The stream bot belongs to you, not to a Discord server, so you do not need a server of your own.',
            ],
        },
        {
            title: 'Connect Twitch',
            text: [
                'On **Connections**, choose **Connect Twitch** and approve the Stream bot grant on Twitch. It lets CertiFried see your channel\'s events and chat, such as follows, subs, Bits, raids and channel point redemptions, and manage things like your title, category, polls and shoutouts; the page lists each one. No Twitch permission shows your payouts.',
                'Connecting Twitch also adds your channel to CertiFried\'s chat bot, the one that answers ready-made commands such as `!uptime` (step 5). That changes nothing in your chat yet: a channel added this way starts with chat commands and every ready-made command switched off, and nothing answers until you switch it on.',
            ],
            image: 'stream-bot-connections',
        },
        {
            title: 'Bring your commands over',
            text: [
                'Open [Import](/stream/bot/import?from=bots). The **From your other bots** card looks up the commands on your public Nightbot, StreamElements and Moobot pages for your connected Twitch channel. You do not download anything or sign in to the other bots. If the lookup does not start by itself, press **Look up my commands**.',
                'Each bot gets a line: **Found** and how many commands, **Not found on** the bot when it has no page for your channel, or **could not be reached** when its site did not answer (try again in a minute). Then check the **Preview** below.',
                'A command that is in more than one bot is imported once. When the replies differ, the preview says which one it used, usually the one changed most recently, and a button such as **Use StreamElements\'s instead** lets you pick the other one.',
                'Variables are changed to CertiFried\'s own: Nightbot\'s `$(user)`, StreamElements\' `${user}` and Moobot\'s `<user>` all become `{user.name}`, and `$(uptime)` becomes `{stream.uptime}`. A variable CertiFried has no match for is kept as written, and the preview says so.',
                'Some commands are not copied, and **Not imported** says why: Moobot\'s built-in commands, which have no reply text of their own, and commands with the same name as one of CertiFried\'s ready-made commands, such as `!uptime`, `!followage`, `!lurk` or `!commands`. CertiFried\'s own version replaces those, so switch it on in step 5 instead.',
                'Any other bot, such as Streamlabs Cloudbot: copy your commands into **Paste a list of commands**, one per line, as `!discord = Join us at discord.gg/example`, and press **Read the list**. A line such as `every 20 minutes = Drink some water` becomes a timer. A table you copied from a page or a sheet works too, when its first line names the columns. The preview names every line it could not read; correct it in the box and read the list again.',
                'Nothing is saved until you press **Import, switched off**.',
            ],
        },
        {
            title: 'Check them and switch them on',
            text: [
                'Everything you import arrives switched off. Until you switch it on, only your old bots answer, so chat never gets two replies. The **Imported** list shows what was created, with a button to open each one.',
                'Most commands that are just one reply go to **Your own commands** on [Commands](/studio/web/commands#swo) in Studio Web, because CertiFried\'s chat bot is now in your channel. The rest, such as a command with several steps or one for subscribers only, become automations.',
                'The quickest way to switch them all on is [Switch over](/stream/bot/import/switchover): it lists what it will turn on, and **Switch over** does it, including **Answer chat commands**. The page is written for Firebot and Streamer.bot, but it turns on commands imported from any bot. Its OBS part needs CertiFried Studio and does nothing without it. **Undo the last switchover** turns off exactly what it turned on.',
                'Or switch them on one by one. On **Commands**, switch on **Answer chat commands** and then each command under **Your own commands**. On **Automations**, each imported command has its own switch, and its name starts with the bot it came from, such as `Nightbot: !discord`.',
            ],
        },
        {
            title: 'Turn on CertiFried\'s ready-made commands',
            text: [
                'CertiFried\'s chat bot has ready-made commands: `!uptime`, `!followage`, `!accountage`, `!title`, `!game`, `!lurk`, `!commands`, `!redeems` (step 8) and a few fun ones such as `!8ball`. They are on [Commands](/studio/web/commands) in Studio Web, under **Ready-made commands**. Each one is off until you switch it on, so it never answers next to your old bot\'s version.',
                '**Add the starter set** switches them all on, and chat commands for your channel with them. Or switch on only the ones you want; then **Answer chat commands** must be on too, and the page tells you when it is not. That switch is under **How this channel answers**, with the command sign, how long viewers wait between commands and a greeting for a first message. Each command can be renamed, given a different reply or a cooldown, and you choose who can use it: everyone, moderators and you, or only you. `!winner` starts as one for moderators and you.',
            ],
        },
        {
            title: 'Retire the old bots',
            text: [
                'Once CertiFried answers your commands, have each old bot leave (part) your channel from that bot\'s own dashboard: Nightbot\'s, StreamElements\' or Moobot\'s. You can also take away its moderator status in your Twitch channel.',
                'Do this straight after you switch CertiFried\'s commands on: while both are in your channel, a command they both know gets two answers.',
            ],
        },
        {
            title: 'Post as your own bot, or as yourself (optional)',
            text: [
                'CertiFried\'s replies come from CertiFried\'s chat bot. To have them come from a name of your own instead, such as `yourname_bot`, make a second Twitch account for it. Then open [Commands](/studio/web/commands) in Studio Web and find **Your own bot account**.',
                'Before you press **Link a bot account**, sign out of Twitch in this browser and sign in as the bot account, or use the "Not you?" link on Twitch\'s sign-in page.',
                'You can also link your channel\'s own Twitch account: stay signed in as yourself when you press **Link a bot account**. The replies then come from you, with your name and badge and no bot badge, and your own commands in chat still work. On Kick, choose **Reply as me** in the same section; it uses the Kick sign-in you already have.',
                'The bot account does not need to be a moderator: the Twitch grant you approved in step 2 lets it post in your channel with the bot badge. If your grant lacks that permission, the section says so, and then the bot must be a moderator to post reliably.',
                'Your bot then posts the ready-made commands, your imported commands and automations, and timers. If it is not linked or stops working, CertiFried\'s bot posts instead and the section says why; **Link again** fixes it, and **Remove** goes back to CertiFried\'s bot.',
            ],
        },
        {
            title: 'Channel point counts',
            text: [
                'CertiFried counts how many times each viewer redeemed each of your channel point rewards. Counting started when your channel was connected, and refunded redemptions are not counted.',
                'On the stream bot\'s [Viewers](/stream/bot/viewers) page, the **Redemptions by viewer** card lists your rewards: pick one, then **30 days**, **90 days** or **365 days**, to see how many times each viewer redeemed it.',
                'In chat, `!redeems` on its own shows a viewer their top rewards, and `!redeems` with a reward name, such as `!redeems hydrate`, shows how many times they redeemed that one in the last year. It is one of the ready-made commands, so switch it on with the others in step 5.',
                'In your Discord server, [/redeems](/commands#redeems) answers privately. Viewers see only their own counts, after linking their Twitch account (the command gives them the link); you and members with Manage Server see the top viewers for a reward and can look up anyone. It works in a server you own once your Twitch channel is connected here, and in any server that has Twitch analytics connected.',
            ],
            image: 'stream-bot-viewers',
        },
        {
            title: 'Play with viewers: the line-up',
            text: [
                'The line-up is a queue of viewers who want to play with you. Open **Community**, then [Chat games](/stream/bot/community/games), and choose **Add the chat commands** at the bottom. They are added switched off, as automations named like `Games: !join`. On [Automations](/stream/bot/automations), switch on `!join`, `!leave`, `!pos` and `!lineup`, and for moderators `!rotate`, `!move` and `!add`. The points games such as `!slots` are added too; leave them off if you do not want them.',
                'Under **Raffles and the line-up**, set **Most people waiting**, **Subscribers go ahead of everyone else**, **Players per group** (how many play together each time you take the next group) and **Ask for a note when joining**, then press **Save**.',
                'Viewers type `!join` to get in, with a note such as their in-game name: `!join MapleFan88`. A note is up to 80 characters with no links, and typing `!join` again with a new note changes it. `!pos` shows their spot, `!leave` drops out, and `!lineup` shows who is playing and who is next.',
                'The line-up is closed until you or a moderator types `!lineup open`. Then `!lineup next` ends the group that was playing and takes the next one, `!rotate` sends the playing group to the back of the line and takes the next one, `!move @name 3` moves someone, `!add name note` adds someone who is not in chat, `!lineup remove @name` takes one person out, and `!lineup close` and `!lineup clear` close and empty it.',
                'On the same page, **Running now** shows the line-up as chat sees it, with **Open**, **Take the next group**, **Send the group to the back** and **Empty it**. Each person waiting has **Up**, **Down**, **Play now** and **Take out**; someone playing has **Back to the front of the line** and **Take out**. **Add someone** puts a viewer at the back by name, with an optional note.',
            ],
        },
        {
            title: 'Show the line-up in Discord',
            text: [
                'Under **Discord panel** on the same page, you can post one message in your Discord server that updates itself: what you are playing when you are live, who is playing now, who is up next, and whether the line-up is open.',
                'Open **Post or move the panel**, pick a **Server** and a **Channel**, and press **Post the panel**. Only servers you manage that CertiFried is in are listed, with the channels CertiFried can post in, and you must be able to post in that channel yourself. Posting again moves the panel.',
                'Members of your server can join from Discord too: they type `!join` (with a note, such as their in-game name), `!leave` or `!pos` in the panel\'s channel, or press **Join**, **Leave** or **My spot** on the panel. When **Ask for a note when joining** is on, **Join** asks for the note first. They follow the same rules as chat, and show in the line-up with (Discord) after their name; moderators move or remove them by name like anyone else. A Discord member\'s place stays until they leave, a moderator takes them out or you empty the line-up, like a Twitch or Kick place.',
                'The line under **Panel** says how it is doing: **The panel is posted and updates itself.** when all is well, **The panel message was deleted in Discord.** (post it again), or **CertiFried cannot see or post in that channel.** (fix the channel\'s permissions; it tries again on the next change). **Open the message in Discord** jumps to it, and **Remove the panel** takes it down and deletes the message.',
            ],
        },
    ],
    notes: [
        'The lookup reads only the public command pages of Nightbot, StreamElements and Moobot. What it finds is kept for 30 minutes as a preview and is saved only if you press **Import, switched off**.',
        'The lookup brings commands only. Nightbot timers and regulars, and StreamElements timers, quotes, points and watch time, can come over as files: see **Which file to upload** on the Import page.',
        'Moobot\'s public list has no cooldowns or permissions, so a Moobot command arrives open to everyone with no cooldown. Add those to the imported command if you need them.',
        'You can look up and import again later, for example after adding a command to Nightbot; nothing is created twice.',
        'What you imported, and each import\'s report, is kept with your stream bot until you delete it. Channel point redemptions are kept for 365 days. A YouTube viewer\'s place in the line-up goes 30 days after they joined, and any viewer can export or delete their own places on the [viewer privacy page](/privacy/viewer).',
        'The stream bot is part of [your data](/privacy): exporting includes it, and deleting removes it and takes the Discord panel down.',
    ],
    related: ['stream-bot', 'go-live-alerts', 'twitch-tools'],
};
