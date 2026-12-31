// Checked against: dashboard/routes/stream-bot.js and views/stream-bot/*.ejs (pages, Test and Dry run, tip sources, settings),
// dashboard/routes/auth-twitch-streambot.js (the grant), dashboard/routes/stream-connect.js (?for=bot), core/stream-bot/scopes.js
// (scopes and what needs none), actions.js (actions, queueSeconds default 120, limits), engine.js, conditions.js (cooldown per
// person), live.js and routes/auth-tokes-bot.js (the Kick sign-in), migrations/454_stream_bot.js (retention), commands/community/throne-handler.js.
// Song requests: routes/stream-bot-music.js, core/stream-bot/music (text.js commands, settings.js, player.js VOD gate), migration 457.
// Phase 2 (CertiFried Studio): routes/downloads.js (/downloads/studio), the Devices and Sounds pages, core/stream-bot/sounds.js
// (5 MB each, 100 MB), studio.js (OBS events, run from Studio), the Studio app in desktop/studio.
// Stream actions and timers (2026-11-19): actions.js (stream.*, chat.clear/delete, if, args.set; platforms), stream-actions.js,
// helix.js, kick-api.js (channel:write), stream-info.js (60 s), render.js ({stream.*}, {args.*}, {clip.url}), counters.js (depth 3),
// events.js (bits.used, variable.changed, studio.connected), scopes.js (REAPPROVE), timers.js and routes/stream-bot-timers.js.
// Overlays (Phase 3): routes/stream-bot-overlays.js, core/stream-bot/overlays (config.js kinds, alert types, limits; media.js 10 MB
// each, 150 MB; service.js queue, read aloud with Piper; actions.js), views/stream-bot/overlay*.ejs, Studio obs-overlays.js (0.2.5).
// Viewers (H-747): routes/stream-bot-viewers.js, core/stream-bot/viewers (settings.js periods and limits, service.js 5-minute sample,
// 10-minute active chatters, Kick has no viewer list, commands; seed.js six commands off; register.js actions, conditions, variables),
// scopes.js (moderator:read:chatters), import/apply.js importViewers (400-day cut), migrations/464_stream_bot_viewers.js (retention).
// YouTube Live (H-741): routes/stream-connect.js (?for=bot, youtube.force-ssl), core/stream-bot/youtube (config.js switch and scope,
// service.js 10-minute check and hints, streamList chat, quota.js levels, register.js chat.timeout / chat.ban), migration 470.
import { OVERLAY_TYPES, LIMITS as OVERLAY_LIMITS } from '../../../core/stream-bot/overlays/config.js';
import { LIMITS } from '../../../core/stream-bot/actions.js';

// Taken from the code, so a new overlay kind or another limit is in this guide the same day.
const overlayKinds = OVERLAY_TYPES.map((t) => `**${t.label}**`);
const overlayList = `${overlayKinds.slice(0, -1).join(', ')} and ${overlayKinds.at(-1)}`;

export default {
    slug: 'stream-bot',
    title: 'Stream bot: automations for your Twitch, Kick and YouTube channels',
    area: 'streams',
    summary: 'Link your own channels and let follows, subs, cheers, raids, chat commands and tips run actions: chat replies, Discord posts, counters and webhooks.',
    result: {
        image: 'stream-bot-overview',
        caption: 'The Stream bot overview: your linked channels, today\'s events and the live feed.',
    },
    before: [
        'The stream bot belongs to you, not to a Discord server. Log in with Discord and choose **Your channels** at the top of the page, or go to [/stream/bot](/stream/bot). Its menu has everything for your channels: live tools, the chat bot, alerts and overlays, viewers, moderation and Restream.',
        'You need a Twitch, Kick or YouTube channel you can sign in to. A channel can be linked to one CertiFried account only.',
    ],
    steps: [
        {
            title: 'Connect Twitch',
            text: [
                'On **Connections**, choose **Connect Twitch** and approve the Stream bot grant. It covers follows, subs, bits, channel points, hype trains, polls, predictions, ad breaks and chat for your channel, plus stream management (title and category, raids, ads, clips, polls, predictions, announcements, shoutouts and clearing chat); the page lists each one. It also covers the channels you follow, read only when you open the following list or follow-back check and never stored. No Twitch permission shows your payouts.',
                'When Twitch sends you back, your channel is linked. Going live, going offline and raids need no extra permission.',
                'If you connected Twitch before clearing chat, deleting messages and shoutouts were added, Connections says **Re-approve to enable** with what is missing. Choose **Re-approve on Twitch** once; Twitch shows the same screen with them included.',
            ],
            image: 'stream-bot-connections',
        },
        {
            title: 'Link Kick (optional)',
            text: [
                'Choose **Sign in with Kick** and approve what Kick lists. Your Kick channel is linked, its events reach your automations, and the bot can post in your chat. Nothing answers or posts there until you switch it on.',
                '**Link only** links the channel without letting the bot do anything on Kick. You can choose **Sign in to Kick** on the linked channel later.',
            ],
        },
        {
            title: 'Link YouTube (optional)',
            text: [
                'Under **Add a channel**, choose **Link YouTube** and sign in with the Google account that owns the channel. CertiFried asks Google for one permission, to manage your YouTube chat, and uses it to find your live broadcast, read its chat, and send, delete, time out or ban when an automation says so. If the button says **Not available yet**, YouTube is not switched on for CertiFried yet; **In review with Google** means linking is paused while Google reviews CertiFried and will open after approval.',
                'YouTube viewers do not earn or spend points. YouTube\'s API rules do not allow rewards for subscribing, joining or chatting, so points, the loyalty store, raffles, points games and media share are for Twitch and Kick. Alerts, thank-you messages and the viewer record still work on YouTube, and data that came from YouTube is deleted after 30 days.',
                'A YouTube chat exists only while you are live. CertiFried looks for a live broadcast every 10 minutes, and at once when you go live on Twitch or Kick or start streaming from CertiFried Studio; **Look for a live broadcast now** on your YouTube channel checks straight away.',
                'YouTube events use the same triggers as Twitch and Kick: **Chat message** (with the YouTube viewer\'s first line of a broadcast marked, so `firstWords` in a Metadata condition gives you first-time greetings), **Tip or Super Chat** for Super Chats, Super Stickers and Jewels (tracked, never processed), **Membership** for new members, milestones and gifted memberships, **Gift subs** for someone gifting memberships, and **Stream went live** and **Stream ended**. Add YouTube to a trigger\'s platforms to use them.',
                'Google gives CertiFried a daily allowance for YouTube that all streamers share. Reading chat comes first. Of what is left for sending, deleting and time-outs, one channel may use a quarter a day, usually 1,000 units: a line or a deleted message takes 20, a time-out or ban 200. Once you have used more than half, **Connections** and the live page show the number. When your share is used up, you can write and moderate again from midnight Pacific time; YouTube\'s own page still works, and time-outs and deletes by chat protection go on as long as anything is left.',
            ],
        },
        {
            title: 'Add tip services (optional)',
            text: [
                'Under **Tip services**, add StreamElements or Streamlabs with your own token, Ko-fi or Fourthwall through a Discord server you manage where it is set up, Throne with your Throne name (you get an address of your own and the steps for Throne\'s webhook settings), or Buy Me a Coffee after linking it on the [Buy Me a Coffee page](/buymeacoffee). Tips, memberships and orders then arrive as events. CertiFried only reads the notifications; it never handles money.',
                'StreamElements ends its own payment service, SE.Pay, on 31 December 2026. To keep getting tips through StreamElements, connect Stripe or PayPal in your StreamElements tipping settings, and withdraw what is left in SE.Pay.',
            ],
        },
        {
            title: 'Make an automation: thank followers in chat',
            text: [
                'On **Automations**, choose **New automation**. Name it, set **When** to **Follow**, and under **Then** add **Send a chat message** with `Thanks for the follow, {user.name}!`.',
                'Add a **Cooldown** condition counted for each person, for example 3600 seconds, so someone who unfollows and follows again within the hour is thanked once. Choose **Save**.',
                'For a channel point reward, set **When** to **Channel points redemption** and pick the reward under **Which reward**; other rewards then never start the automation.',
                'Other actions post in a channel of a Discord server you manage, wait, set or add to a counter, send a webhook to a host on your allow-list, run another automation, or pick one of several choices at random. The variable list below the editor shows every `{...}` you can use in a message.',
                'A counter name can include a value from an earlier step, so one step keeps a separate count for each value. For example, **Set an argument** `digimon` to `{choice:Agumon|Gabumon|Patamon}`, then **Add to a counter** named `digimon_{args.digimon}` and fill in **Save the new number as** `total`; a later message can say `Chat has gotten {args.digimon} {args.total} {plural:{args.total}|time|times}` (`{plural:}` writes \"time\" for 1 and \"times\" otherwise). Use **For: user** for a count per viewer.',
            ],
            image: 'stream-bot-editor',
        },
        {
            title: 'Test it',
            text: [
                'Under **Test**, leave **Dry run** on and choose **Test**: a made-up follow runs through the saved automation and each action shows what it would do, without sending anything. Turn **Dry run** off to send for real. The fields there try a certain case: an amount, a message, a reward or a viewer\'s role.',
                'Every run, tests included, is in **Run history** with each condition it checked and what each action did.',
                'On **Automations**, search by name or command and filter by trigger, group or state. The part of a name before a colon is its group, as in "Games: !slots". **Copy** makes the same automation again, switched off, and **Run now** carries out its actions at once, whatever its trigger and conditions.',
            ],
        },
        {
            title: 'Start from a ready-made set',
            text: [
                'While you have no automations, the **Automations** page offers sets made by CertiFried; later you find them on **Packs** in Studio Web. **Thank-yous** thanks in chat for follows, subs, gifts, Bits, Kicks, tips and members and brings an alert box, **Raid welcome** greets the people a raid brings, **Be right back** has the commands `!brb` and `!back` and a screen for OBS, and **End of stream post** thanks your community in Discord with the numbers of the stream.',
                '**Look inside** shows every message before you add anything. **Add, switched off** puts the set among your own automations and overlays: change what you like, then switch on what you want.',
            ],
        },
        {
            title: 'Run your stream from an automation',
            text: [
                'Under **Then**, the **Stream**, **Polls and predictions** and **Chat** groups change the title or the category (found by name, such as `Just Chatting`), create a clip, run an ad, start a raid, start or end a poll or a prediction, send a chat announcement in a colour, shout out a channel, clear chat, or delete the message that started the run.',
                'Actions marked **Twitch only** work on your Twitch channel through the Stream bot grant; Kick has no way to do them. On Kick, changing the title or category and deleting a message need the permissions of your Kick sign-in; Connections shows which are missing. A shoutout on Kick posts the same line as the bot\'s `!so` command.',
                'The link of a new clip is there for later actions in the same run as `{clip.url}`, for example in a chat message. **Download upright**, on [Clips](/studio/web/clips) and on [Highlights](/stream/bot/highlights), opens the tall video that Twitch makes of a clip for phones.',
            ],
            image: 'stream-bot-editor-flow',
        },
        {
            title: 'Branch, and pass values between actions',
            text: [
                '**If ... then ... otherwise** checks one thing, such as the viewer\'s role, the amount, the message, a stored value, whether you are live or whether they follow, and runs one of two lists of actions. For an event detail, **is one of** takes several values separated by `|`, such as the OBS scenes `START|BRB|Stream Ending`.',
                '**Set an argument for later steps** keeps a value for the rest of the run. Call it `topic` and later actions can use `{args.topic}`; an If can check it as the detail `args.topic`. An automation started with **Run another automation** gets the arguments too.',
                'Messages can show your stream as it is now: `{stream.title}`, `{stream.category}`, `{stream.uptime}` and `{stream.viewers}`, read from Twitch or Kick and at most a minute old. On YouTube they are up to 10 minutes old, and there is no category.',
                'On a Twitch channel point redemption, `{reward.count}` is how many times that viewer has redeemed the reward in the last year, this time included and refunds left out, and `{reward.count_ordinal}` is the same as 1st, 2nd, 3rd: for a **First** reward, `{user.name} got first! They have been first {reward.count} times.`',
            ],
        },
        {
            title: 'Power-ups, counters and Studio as triggers',
            text: [
                '**Power-up or Bits used** starts on any use of Bits on Twitch, cheers included, or only on one kind: a message effect, a celebration or a giant emote. Add an **Amount range** condition to react only to bigger ones. `{powerup}` says which one was used.',
                '**Counter or variable changed** starts when one of your stored values changes, for example a deaths counter that `{sdb:incr:deaths}` adds to. `{counter.name}`, `{counter.value}` and `{counter.old}` say what changed. If an automation like this changes the value again, it runs at most three times in a row.',
                '**CertiFried Studio connected** starts when Studio connects to your account, for example to set up your scenes before you go live.',
            ],
        },
        {
            title: 'Show on Bluesky that you are live',
            text: [
                'On Bluesky, open **Settings**, **Privacy and security**, **App passwords** and make one for CertiFried. Then enter your Bluesky name and that app password under **Bluesky** on **Connections**. Never use your normal password; an app password cannot change your account, and you can withdraw it at any time.',
                'Add the ready-made set **Live on Bluesky** on **Packs** and switch it on, or use its two steps in an automation of your own. **Set my Bluesky live badge** marks your profile picture with a badge that leads to your stream and takes it off when the stream ends. Bluesky shows it for Twitch and YouTube, not for Kick.',
                '**Post on Bluesky with title and picture** posts your words with a card that leads to your stream, on Twitch, YouTube or Kick. A new stream has no picture for the first minutes, so the post waits up to five minutes for one. It goes out once for each stream, also when your connection drops and comes back.',
            ],
        },
        {
            title: 'Timers',
            text: [
                'On **Timers**, choose **Add a timer** for a message the bot posts every so many minutes in your Twitch, Kick or YouTube chat, or in several of them. On Twitch and Kick it comes from your own bot account if you linked one, otherwise from the CertiFried bot account (on Kick your Kick sign-in on Connections lets it post). On YouTube it comes from your own channel.',
                'Put several messages on separate lines and they take turns, or come in random order. **Only while live** and **Only after this many chat lines** hold a timer back until they are met, so it does not post into an empty chat. A timer can run one of your automations instead of posting a message; the automation must be switched on. **Post now** sends a timer once without waiting.',
                'Timers you made on the Kick channel page are listed too and can use the same options. The chat line count starts again when CertiFried restarts.',
            ],
            image: 'stream-bot-timers',
        },
        {
            title: 'This stream\'s numbers in your messages',
            text: [
                'YouTube does not allow adding its numbers to others, so they have values of their own, such as `{session.youtube.followers}`. Any text of an automation, a timer or an alert can use the numbers of this stream: `{session.followers}`, `{session.subs}`, `{session.gifted}`, `{session.bits}`, `{session.tips}`, `{session.kicks}`, `{session.raids}`, `{session.newchatters}`, `{session.viewers.max}`, `{session.viewers.avg}` and `{session.length}`. `{session.summary}` puts what happened in one line and leaves out the zeros: 12 new followers, 3 subs and 2 raids. In the reply of a chat command write `{{session:followers}}`.',
                'They count all your linked channels together, from the first one that goes live to the last one that ends. A connection lost for less than ten minutes does not start them again, and neither does a restart of CertiFried. While you are offline they are those of your last stream.',
                'The trigger **Stream is over** runs once, ten minutes after your last channel ended. With **Post in Discord** and `{session.summary}` it thanks your community by itself.',
            ],
        },
        {
            title: 'Viewers and points',
            text: [
                'The **Viewers** tab lists everyone who watched or chatted on your linked channels: how long they watched, how many messages they sent, their points and their rank. Search by name, show one platform or a time range, sort by any column, open a viewer, or download everything with **Export CSV**.',
                'Watch time is counted every 5 minutes while you are live. On Twitch it counts everyone in your chat, lurkers too, once the Stream bot grant includes the chatters list: if you connected Twitch before, Connections says **Re-approve to enable** and lists **Watch time for viewers who do not chat**. Until then, and on Kick and YouTube, which have no list of viewers, it counts people who chatted in the last 10 minutes. YouTube viewers get watch time and messages but no points.',
                'On a viewer\'s page you can add, remove or set their points with a note, see their subs, gift subs, Bits and tips, and read the history of bonuses, gifts, gambles and rank-ups. If the same person watches on Twitch and Kick, link the two accounts there: their points are added together. With `!link` switched on under [Points games and economy](/studio/web/economy), viewers can do it themselves by typing it in both chats, so nobody can link someone else. A YouTube account can be linked too, but it holds no points.',
            ],
            image: 'stream-bot-viewers',
        },
        {
            title: 'Points, ranks and the chat commands',
            text: [
                'Open **Viewers**, **Settings** to name your points (a one-word name such as coins also answers to `!coins`), choose how many viewers earn for watching and how often, give subscribers more, and set bonuses for follows, subs, each gifted sub, every 100 Bits, every 100 Kicks (0 until you set it) and raids. Points are a tally for fun: nobody can buy them and CertiFried never handles money.',
                'Add ranks by hours watched or by points. When a viewer reaches a new rank, the **Viewer reached a new rank** trigger starts, with `{rank.name}` and `{rank.previous}`, so an automation can congratulate them.',
                'Choose **Add the chat commands** to create `!points`, `!top`, `!give`, `!gamble`, `!addpoints` and `!removepoints` as automations, switched off. Turn on the ones you want on **Automations**. `!addpoints` and `!removepoints` are for moderators and you; gambling also has to be turned on in the settings.',
                'Any automation can use `{user.points}`, `{user.watchtime}`, `{user.messages}`, `{user.rank}` and `{points.name}`, the conditions **Has at least N points**, **Watch time at least** and **Message count at least**, and the actions **Give points to a viewer**, **Take points from a viewer** and **Set a viewer\'s points**, for example to make a channel point reward or a command cost points. Give and Set are skipped for YouTube viewers, and an import leaves them out of automations that only YouTube starts.',
                'Coming from Firebot or Streamer.bot? On **Import**, tick **Viewer stats**: Firebot brings watch time, messages, points and its currency and rank settings; Streamer.bot brings names and when it last saw each viewer. Importing again does not count anything twice. Viewers neither program has seen for over 400 days are left out, because records that old are deleted.',
            ],
            image: 'stream-bot-viewers-settings',
        },
        {
            title: 'Install CertiFried Studio',
            text: [
                'OBS, sound and hotkey actions are carried out by CertiFried Studio, a free Windows app for your streaming PC. Download it from [Download CertiFried Studio](/downloads/studio): the installer updates itself; the portable app runs from any folder.',
                'Studio is not code-signed, so the first time you open it Windows SmartScreen shows **Windows protected your PC**. Click **More info**, then click **Run anyway**. The download page lists the SHA-256 of each file if you want to check it.',
            ],
        },
        {
            title: 'Pair Studio with your account',
            text: [
                'In Studio, choose **Sign in with CertiFried**. Your browser opens on certifriedmultitool.com; sign in if asked, check that the page shows the same four-character code as Studio, and choose **Approve**. Studio connects a moment later. The request works once and for 10 minutes.',
                'Or use a pairing code: on **Devices**, choose **Make a pairing code**, then type it into Studio under **Use a pairing code instead**, or choose **Open in CertiFried Studio** next to the code on the same PC.',
                'Studio then shows **Connected** and stays signed in. It reconnects by itself after a restart or a dropped connection. To remove it, choose **Revoke** on **Devices**.',
            ],
            image: 'studio-status',
        },
        {
            title: 'Connect OBS',
            text: [
                'In Studio, open **Settings** and choose **Use my OBS settings** under **OBS**. Studio reads the port and password from OBS on the same PC and connects; it only reads them when you click. If OBS asks Studio for a password, Studio offers the same button on its **Status** page.',
                'If Studio says the WebSocket server is off: in OBS open **Tools**, then **WebSocket Server Settings**, tick **Enable WebSocket server** and choose **Apply**. To enter things by hand instead, choose **Show Connect Info** there, type the port and password into Studio (it starts with `127.0.0.1` and port `4455`) and choose **Save and connect**. Studio keeps the password encrypted on your PC. If the Windows password protection is not working (it can stop after some Windows updates until a restart), Studio uses a key kept in your Windows profile instead and switches back by itself later; that key protects against other programs on the PC, but less well against someone who copies the whole disk.',
                'Once connected, the automation editor offers your OBS scenes, sources, audio sources and filters as suggestions. Actions can switch scenes, show or hide sources, mute audio, set volume, turn filters on or off, start or stop streaming, recording, the replay buffer and the virtual camera, take a screenshot, change text and browser sources, and trigger an OBS hotkey by name. OBS events such as **OBS: scene changed** or **OBS: stream started** can also start automations.',
            ],
        },
        {
            title: 'Sounds',
            text: [
                'Upload sounds on the **Sounds** tab (MP3, WAV, OGG, M4A or WebM, up to 5 MB each). Studio copies them to your PC. In a **Play a sound** action, type the sound\'s name.',
                'Studio also plays files you put in its own sounds folder (**Sounds**, **Open folder** in Studio), and https links. Pick the output device in Studio, for example a virtual cable that OBS captures. Choose **Play at the same time** or **Play after it** on the action, and use **Stop all sounds** to cut them off.',
            ],
        },
        {
            title: 'Hotkeys',
            text: [
                'In Studio, open **Hotkeys** and press a key combination, then pick what it does: run one of your automations now, or a local action such as stopping all sounds. A hotkey run skips the automation\'s trigger and conditions and shows in **Run history** as started by CertiFried Studio.',
                'The **Press a hotkey** action does the reverse: the dashboard tells Studio to press keys on your PC, for example to drive another app.',
            ],
            image: 'studio-hotkeys',
        },
        {
            title: 'Set up OBS with Studio',
            text: [
                'In Studio, open **Set up OBS**. Each step says what it changes and runs only when you click it.',
                '**Add CertiFried docks** puts three panels into OBS: Activity (your live events), Controls (run automations, see counters) and Chat (Twitch and Kick chat, and YouTube when it is linked). OBS must be closed for this step, because OBS rewrites its settings when it exits; Studio backs up the settings file first and keeps your other docks. If you prefer, copy the three addresses and add them yourself under **Docks**, **Custom Browser Docks** in OBS. Each dock address carries a key that can show your feed and run your automations; replace it from Studio or revoke it on **Devices**. There you can also let the Chat dock send messages as you and delete, time out and ban, and let the Controls dock change your title and category. Both are off until you switch them on.',
                '**Install the CertiFried theme** copies the theme into OBS. Choose it yourself in OBS under **Settings**, **Appearance**. **Add starter scenes** creates Starting Soon, Be Right Back and Ending scenes if you do not have them.',
            ],
        },
        {
            title: 'Overlays: alerts, chat, goals and counters',
            text: [
                `Open the **Overlays** tab and add an overlay. There are ${OVERLAY_TYPES.length} kinds, and the page says what each one shows: ${overlayList}. You can have several of each, up to ${OVERLAY_LIMITS.overlays} in all.`,
                'Three that do more than their name says: **Now playing** shows the song request playing, as the music player shows it; **Text and media** is an empty layer for your automations; and a **Scene screen** is a full-screen starting soon, be right back, chatting or ending screen with your artwork, a title, a scrolling line, a countdown, glows, embers, rain and fog.',
                'Each overlay has its own private address. Anyone with it can see the overlay, so keep it to OBS; **New address** on the overlay\'s page stops the old one at once. Overlays are 1920 × 1080 with a transparent background and load nothing from other sites, so they work the same on every PC.',
                'Chat shows badges, emotes and Twitch cheers as pictures and drops a message as soon as a moderator deletes it, times the viewer out or bans them (on Kick: when they are banned). GIFs people send in Twitch chat show as a description until you switch on **GIFs from Twitch chat** on the overlay\'s page. Goals count follows, subs, YouTube members, Bits, Kicks or tips from your events as they arrive, or you set them by hand. A goal can also show your real number: under **Counts** choose all your Twitch followers, all your subs on Twitch and Kick, your YouTube subscribers, or the follower, sub or Bits goal you set on Twitch itself. **Progress** on the goal\'s page says what each platform gave and when it was read. A counter shows a stream bot value, such as the `deaths` counter an imported Firebot `!death` command adds to, the moment it changes.',
            ],
            image: 'stream-bot-overlays',
        },
        {
            title: 'Style your alerts',
            text: [
                'On the alert box\'s page, each kind of alert has its own settings: Twitch follows, subs (by tier), resubs (by months), gift subs (by count), Bits, raids (by viewers), channel points, power-ups, tips from your tip services, hype trains, and Kick follows, subs and gifts. Pick the wording (variables such as `{user.name}` and `{amount}` work), a second line, whether to show the viewer\'s message, the layout, an image or video from **Images and videos**, a sound from the **Sounds** tab, and how long it stays.',
                '**Variations** show something else for bigger moments, for example a different image and sound from 1,000 Bits. The highest one reached wins. Alerts wait their turn and never overlap.',
                'For Bits and tips, **Read the message aloud** speaks the viewer\'s message with one of CertiFried\'s voices after the alert sound, from the amount you choose. Links are read as "a link".',
                'The **Test** buttons show an invented alert wherever the overlay is open, in OBS and in the preview on the page; type an amount first to try a variation.',
            ],
            image: 'stream-bot-overlay-alerts',
        },
        {
            title: 'Put overlays in OBS',
            text: [
                'In CertiFried Studio open **Set up OBS**, then **CertiFried overlays**, and choose **Show my overlays**. Each overlay says what its button will do, then **Add to scene** adds it to the scene on air as a browser source named after its kind (**CertiFried Alerts**, **CertiFried Chat** and so on). If you made a new address on the dashboard, the button updates the source instead.',
                'To add one by hand, add a **Browser** source in OBS with the overlay\'s address, width 1920 and height 1080.',
                'Alert sounds, videos and read-aloud messages play inside the browser source, so OBS decides where they go. Studio turns on **Control audio via OBS** for you; in **Advanced Audio Properties** you choose the source\'s tracks, for example to keep alert sounds off your Twitch VOD track. Studio\'s VOD check lists CertiFried Alerts with a **Keep out of VOD** button.',
            ],
            image: 'stream-bot-overlay-live',
        },
        {
            title: 'Show text and images from automations',
            text: [
                'Two actions put things on screen from any automation: **Show text on stream** (with variables, such as `Deaths: {sdb:get:deaths}`) and **Show an image or video on stream** (a file from Images and videos). Choose the overlay, where on screen, the size, how long and the animation. Without a chosen overlay they go to your Text and media overlay, or the alert box if you have none.',
                '**Change a goal** adds to or sets a goal bar, for example from a channel points reward. While no overlay is open in OBS these actions are marked **Needs an overlay** and wait like Studio actions do.',
            ],
        },
        {
            title: 'Switching over from Firebot or Streamer.bot',
            text: [
                'Everything you import arrives switched off, so your old bot and CertiFried never both answer chat. When the import looks right, open **Import** and choose **Review the switchover**, or go straight to [Switch over](/stream/bot/import/switchover). The page reads your setup fresh and lists what one click will do before anything changes.',
                'It turns on your imported automations, chat commands and timers, and your song request commands. Anything you changed after the import, and anything already on, is left as it is. Items that need a look stay off unless you tick them, with the reason: for example an automation that stops your stream, an image that is not in your overlay media yet, an OBS source that no longer exists, or a voice phrase that had to be guessed.',
                'In OBS, through CertiFried Studio, each CertiFried overlay source is shown where the source it replaces is showing, and the old one is hidden. Sound Alerts and Blerp are never touched. To get CertiFried sources next to your old ones, Studio 0.2.7 adds them hidden, in the same scenes and with the same position, size and crop, so switching is only show and hide. Tick **Close Firebot and Streamer.bot** to have Studio ask them to close (it never closes OBS), or quit them yourself from the Windows tray.',
                '**Undo the last switchover** turns off exactly what it turned on and puts every OBS source back as it was. Apps it closed are not reopened. Switch over before you go live; Studio refuses to add sources while OBS is streaming or recording.',
                'Moving from Nightbot, StreamElements or Moobot? See [Move from Nightbot, StreamElements or Moobot](/docs/guides/switch-chat-bots).',
            ],
        },
        {
            title: 'Lights',
            text: [
                'In CertiFried Studio open **Lights** and choose **Find lights**. Studio looks on your network for Govee lights (switch on **LAN Control** for each one in the Govee Home app first), Philips Hue bridges, LIFX, Nanoleaf panels and Elgato Key Light and Light Strip, and on USB for Logitech Litra Glow, Beam and Beam LX. It only searches after you choose Find lights, then each time it starts.',
                'A Hue bridge needs pairing once: choose **Pair** and press the round button on the bridge within 30 seconds. A Nanoleaf: choose **Pair**, then hold its power button for 5 to 7 seconds until the lights flash. **Test** flashes a light in CertiFried green. A light Studio did not find can be added by its address.',
                'Smart Life and Tuya lights, such as Lightinginside bulbs, need CertiFried Studio 0.2.38 or later and each light\'s **Device ID** and **Local Key** once. On the Lights page, under **Smart Life and Tuya lights**, either type them in, or open **Get the Local Keys from your Smart Life account** and follow the three steps: a free project at iot.tuya.com, **Link App Account** with the Smart Life app, then **Import**. After that the lights are controlled on your network with no cloud. A light that only shows up as **Needs pairing** was found but has no key yet: choose **Add key**.',
                'Govee and LIFX can also work through their cloud, without Studio: on **Devices**, under **Lights**, paste your Govee API key (Govee Home app, Profile, Settings, Apply for API key) or a LIFX personal access token (cloud.lifx.com). CertiFried stores it encrypted and shows only its last 4 characters. Govee allows 10 changes a minute per light, so use LAN control for fast flashing.',
            ],
            image: 'stream-bot-devices',
        },
        {
            title: 'Light actions and presets',
            text: [
                'In an automation, the **Lights** actions set a colour and brightness, set a white (warm 2700 K to daylight 5600 K), change brightness, turn lights on or off, start a scene or effect the light has (Hue scenes, Nanoleaf effects, Govee and LIFX cloud scenes), and **Flash a light, then put it back**. Leave **Light** on **All lights**, or pick one. Give any of them a **For (ms)** to change the light for a while and then put it back as it was.',
                '**Set a light to a colour from text** takes the colour from a variable, so `!color` can work for viewers: use `{arg1}` and it accepts `#ff8800`, colour names such as `tomato`, or a white such as `3200K`; anything else fails the step instead of guessing.',
                'Under **Light presets** on **Devices**, save how several lights should look, such as **Live** or **Be right back**, and use **Apply a light preset** in automations or on a Stream Deck key.',
            ],
        },
        {
            title: 'Voicemeeter',
            text: [
                'In Studio open **Audio** and turn on **Control Voicemeeter from CertiFried**. Studio finds Voicemeeter, Banana or Potato and shows its strips and buses with their names. It never starts Voicemeeter for you.',
                'The **Voicemeeter** actions mute or unmute a strip or bus, set or raise and lower its gain (with an optional fade), load a settings file you saved in Voicemeeter into `Documents\\Voicemeeter`, and press a Macro Buttons button.',
            ],
        },
        {
            title: 'Stream Deck',
            text: [
                'In Studio open **Settings**, turn on **Stream Deck**, and choose **Install the Stream Deck plugin** (the Elgato Stream Deck app must be installed). The plugin is also on the [download page](/downloads/studio#stream-deck).',
                'Drag a **CertiFried** key onto your Stream Deck, choose **Copy token** in Studio and paste it into the key once. Keys can run an automation, switch scene, show or hide a source, mute an input, change a counter (the key shows its value), play a sound and apply a light preset. Scene, mute and source keys light up to show what is on. The plugin talks only to Studio on the same PC; **New token** in Studio disconnects every key until it gets the new one.',
            ],
        },
        {
            title: 'Voice commands',
            text: [
                'On **Automations**, pick the **Voice command** trigger and list the phrases that start it, one per line.',
                'In Studio, open **Voice**, turn the microphone on, pick the input device, and choose always listening or push-to-talk. Studio recognises your phrases on your PC: a voice detector finds the speech and Whisper writes down what you said (Windows\' own recogniser takes over if Whisper cannot run). No audio is stored or leaves your PC, only the phrase it heard. Raise the confidence setting if it starts on the wrong words.',
            ],
        },
        {
            title: 'Song requests',
            text: [
                'Open the **Music** tab. Viewers request songs in Twitch or Kick chat with `!sr` and a song name or a Spotify, YouTube, YouTube Music or SoundCloud link; CertiFried finds the song through its own music service, so no Spotify app or Premium account is needed. Choose **Add commands** to create `!sr`, `!skip`, `!queue`, `!voteskip` and the rest as automations you can switch on, rename or give a cooldown on **Automations**.',
                'The music plays only in OBS, in the **CertiFried Music** browser source that CertiFried Studio adds for you once a song request command is switched on, and only while Studio has kept it off your Twitch VOD track. Until then chat is told requests are paused. The Music page shows the player link if you prefer to add the source yourself.',
                'Under **Settings** on the Music page choose which requests need a moderator (`!pending`, `!approve`, `!deny`), how many songs each viewer may have waiting, the longest song, the votes `!voteskip` needs, and where requests may come from: only your own playlists or only SoundCloud, for example. Import a Spotify, YouTube or SoundCloud playlist to play when nobody has requested anything. Ban songs or artists there or with `!banSong`. Playing copyrighted music on stream can still lead to takedowns.',
                'If your Spotify is linked (Premium), turn on **Play Spotify requests with my Spotify** to play real Spotify audio instead of the YouTube Music match. Your Spotify plays in one place at a time: while requests play from it, your own Spotify app stops, and if the CertiFried music bot is using it in Discord that song plays from YouTube Music. Spotify\'s terms do not allow broadcasting its audio, so the choice is yours.',
                'The **Song changed** trigger and `{music.track}`, `{music.artist}`, `{music.url}` and `{music.requester}` let other automations react to the music, for example to update a text source in OBS.',
            ],
        },
        {
            title: 'Keep song requests out of your VODs',
            text: [
                'Studio plays song requests only through a CertiFried Music source in OBS and keeps that source off your Twitch VOD track, so viewers hear the music live but it is not saved in the VOD. It does this while a song request command is switched on: it turns on the Twitch VOD track in your OBS profile if it is off (only while you are not live, after saving a copy of the profile), and pauses music if you are live without it. If you do not use song requests, Studio changes nothing in OBS for music. Switch them off later and the source stays until you choose **Remove the CertiFried Music source** in Studio.',
                'The **Status** page in Studio lists other sources on the VOD track that look like music or sound effects, with a **Keep out of VOD** button for each; Studio never changes them unless you click. Desktop Audio on the VOD track means anything playing on your PC is saved.',
                'Some things it cannot cover: Twitch clips are cut from the live stream, so they contain the music. Kick has no VOD track, so music Kick receives live is in its VODs; with the obs-multi-rtmp plugin, give the Kick target its own audio encoder on the VOD track to keep music off Kick. Local recordings include the music unless you turn on **Record without music** in Studio.',
            ],
        },
    ],
    notes: [
        'Actions for OBS, sounds, hotkeys, lights on your network and Voicemeeter are carried out by CertiFried Studio, Govee and LIFX cloud lights by CertiFried, and the overlay actions by an overlay open in OBS. While no device of the right kind is connected, these actions are marked **Needs CertiFried Studio** or **Needs an overlay** and wait for one for 2 minutes (or the time you set on the action) before they expire. Each action Studio carries out is reported back to **Run history**.',
        'Chat messages run automations and show in the live feed, but are only kept in the event log if you turn on **Keep chat in the event log** in the Connections settings.',
        'Events are kept for 90 days and runs for 30 days. An automation can have up to ' + LIMITS.steps + ' actions.',
        'A viewer\'s record is deleted 400 days after they were last seen, and point history after 400 days. Viewers can download or delete their own records on [Your viewer data](/privacy/viewer).',
        'Song requests are kept for a year and viewers\' likes for 400 days; `!topSongs` and `!myTopSongs` count from them. Deleting your data removes the songs you requested from other streamers\' lists by name.',
        'The stream bot is part of [your data](/privacy): exporting includes it and deleting removes it.',
        'What CertiFried Studio keeps on your PC and sends to CertiFried is listed on [Studio privacy](/studio/privacy); it has no analytics or telemetry, and microphone audio never leaves your PC. [How Studio works](/studio/how-it-works) explains what runs where and what Studio changes in OBS, and the [Studio questions](/studio/faq) cover SmartScreen and antivirus warnings.',
    ],
    related: ['go-live-alerts', 'restream', 'kick-defender', 'schedules'],
};
