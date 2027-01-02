/**
 * "What this does" help for every manage page, and the values its "Recommended settings" button
 * fills in.
 *
 * Keyed by the page key core/manage-nav.js uses (?page=<key>). The manage route passes
 * pageHelp(page) to the template, which renders partials/kit/_help.ejs at the top of the page;
 * dashboard/public/js/cf-settings.js does the filling. tests/pages-kit.test.js keeps this file in
 * step with the pages: every nav page has a help sentence, and every recommended value names a
 * field that is on its page and is a value that field accepts.
 *
 * help         one or two plain sentences: what the page is for, in the admin's words. No
 *              emoji, no exclamation marks, no marketing.
 * recommended  optional. { note, values } where values maps a field to what to fill in:
 *                key    the control's id, or its name when it has no id (checkbox groups,
 *                       radio groups). Generated pages (feature-config) use fc-f-<spec key>.
 *                value  true/false for a switch or checkbox; a string or number for inputs and
 *                       selects; an array for a checkbox group or multi-select (those values are
 *                       turned ON, nothing is turned off);
 *                       { pick: ['mod-log', 'logs'] } for a channel/role select: the first
 *                       option whose name contains one of these, tried in order, else left alone;
 *                       { value, ifEmpty: true } only fills a text box that is empty, so a
 *                       message someone already wrote is never replaced.
 *              Filling never saves: the page's own Save button does, and the sticky "Unsaved
 *              changes" bar shows which section changed. Only fields that are saved by a Save
 *              button are listed (never a control that acts the moment it changes). A
 *              recommendation may say what happens to someone who fails a check, but it never
 *              switches on a feature that removes people (verification itself, auto-prune, the
 *              inactivity rules): that stays the admin's decision.
 */
import { PAGE_ALIASES } from './manage-nav.js';
import { ADULT_ONLY_FROM_DAY } from './adult-channels.js';

const pick = (...names) => ({ pick: names });

export const PAGE_HELP = Object.freeze({
    // ---------------------------------------------------------------- setup
    initialize: { help: 'Checks the bot\'s permissions, then walks a new server through logging, moderation and raid protection, then welcome messages and other recommended features. Each step links to its page, and a few can be switched on here.' },
    catalog: { help: 'Every feature the bot has, grouped the same way as the menu, with the ones already switched on marked. Use it to find a feature when you do not know its name.' },
    takeover: { help: 'Scans the other bots in your server and lists which of their jobs this bot can do. You can move their settings over and retire them one at a time.' },
    'tune-up': { help: 'Suggests changes to channels, roles and server settings, each with the evidence behind it, or builds a layout from a few answers. A backup is taken first and every run can be undone.' },
    core: { help: 'The server\'s timezone, which scheduled posts, clocks and countdowns use, and the chat-command prefix with its clean-up options.' },
    appearance: { help: 'How the bot looks in this server: its nickname, its own avatar, banner and bio on its profile card, the avatar on its go-live alerts and the layout of moderation logs. You can also run your own branded copy of the bot here.' },
    theme: { help: 'The colours most of the bot\'s embeds use in this server, named by meaning. The footer goes under the bot\'s replies to commands; posts it makes by itself, such as welcomes and alerts, do not get it.' },
    language: { help: 'The language of the bot\'s general messages on this server. Most other texts are in English for now; the page says what is translated.' },
    commands: { help: 'Turn individual commands on or off, and limit where or by whom they can be used.' },
    'command-center': { help: 'Chat-command prefixes, shortcuts that run any command from a short word, a list of every command members can type, and your own custom commands.' },
    permissions: { help: 'Allow or block single commands for particular roles and channels. The same rules are edited per command on the Commands page.' },
    'emoji-manager': { help: 'Upload, rename and delete this server\'s emoji and stickers, and make new emoji: drawn from a description, cut from an emote sheet or animated from a still one.' },
    backups: { help: 'Snapshots of your roles, channels and settings that you can restore if something is deleted or a raid wrecks the server.' },
    csv: { help: 'Adds the streamers in a spreadsheet to this server\'s live alerts, and downloads the ones it already follows as a file you can edit and import again.' },
    webhooks: { help: 'The webhooks this bot has created or looks after in your server, and whether it may create new ones.' },

    // ---------------------------------------------------------------- protection
    'protection-settings': { help: 'Who the automatic protections never act on, which roles may configure the bot, and a single switch that pauses every protection at once.' },
    security: { help: 'Anti-nuke stops one person or bot wrecking the server in bulk, leaked tokens are removed from chat and risky changes get priority alerts. The age gate, Discord\'s spammer flag and network intel screen accounts as they join.' },
    'advanced-protection': { help: 'Spots raids from waves of new accounts joining and can lock the server down until they pass. Also catches self-bots, spam that slips past fixed filters, and Discord invite links.' },
    quarantine: { help: 'Takes a suspicious member\'s roles away and holds them in a restricted role until a moderator reviews them.' },
    'global-ban': { help: 'A ban list shared between servers that use this bot, so that known scammers and raiders can be banned before they cause trouble here. Moderators can report somebody to it, vote on reports, and accept an appeal for this server.' },
    'name-filters': { help: 'Catches members whose names copy your staff or match known scam patterns, and renames, kicks or queues them for review.' },
    'alt-detection': { help: 'Flags new accounts that look like an account this server banned: the same avatar, a near-identical name, made or joined soon after the ban.' },
    'avatar-protection': { help: 'Catches members using a copy of a staff member\'s avatar or a known scam profile picture.' },
    'nsfw-protection': { help: 'Checks avatars and posted images for adult content and either removes them or holds them for a moderator to review. It can also act on pictures Discord itself marked as sexual, violent or showing self-harm.' },
    'message-threats': { help: 'Looks inside messages for disguised scam links, mass mentions, QR codes and text hidden in images.' },
    'mod-accuracy': { help: 'What each detector caught here, what the bot did by itself, and how often your staff undid it or marked a flag as fine, week by week.' },
    'ai-moderation': { help: 'Has an AI look again at messages the other filters were unsure about, and learns from what your moderators confirm or mark as fine.' },
    phishing: { help: 'Deletes messages that link to known phishing and scam sites, using a list that updates on its own. It can tell the member why, and moderators can dispute a wrong block from the alert.' },
    'link-filter': { help: 'Controls which links members may post: allow the sites you trust, block the rest, and approve new ones from a queue.' },
    'domain-reports': { help: 'Report a phishing site the filters missed, or dispute a block on a site that is safe. Reviewed reports update the shared list.' },

    // ---------------------------------------------------------------- moderation
    moderation: {
        help: 'Where moderation actions are logged, the role used to mute people, and what happens automatically to repeat offenders. Also lists recent warnings, timeouts, kicks and bans, and erases the messages of people who have left.',
        recommended: {
            note: 'Picks a log channel and mute role by name when it finds them, and fills in a common escalation rule: three infractions in a day means a one-hour timeout. Press Add rule to keep the rule.',
            values: {
                'f-moderation-mod_log_channel_id': pick('mod-log', 'modlog', 'mod-logs', 'moderation', 'staff-log', 'logs'),
                'f-moderation-muted_role_id': pick('muted', 'mute'),
                'f-moderation-infraction_count': 3,
                'f-moderation-time_period_hours': 24,
                'f-moderation-action': 'timeout',
                'f-moderation-action_duration_minutes': 60,
            },
        },
    },
    automod: {
        help: 'Rules that delete or punish messages automatically: banned words, mass mentions, shouting in capitals and message spam.',
        recommended: {
            note: 'Fills in a message spam rule: the same message five times in ten seconds mutes the sender for ten minutes. Press Add rule to create it.',
            values: {
                'filter-type-select': 'antiSpam',
                'action-select': 'mute',
                'f-automod-action_duration_minutes': 10,
                'f-automod-config_antispam_message_limit': 5,
                'f-automod-config_antispam_time_period': 10,
            },
        },
    },
    'invite-policy': { help: 'Makes new invite links single-use with an expiry. Other invites are deleted, and staff or chosen roles get a replacement link by DM.' },
    'commission-filter': { help: 'Removes "commissions open" and self-promotion adverts from channels where they are not wanted, with a log and an undo for anything it removes by mistake.' },
    mass: { help: 'Act on a list of members at once by user ID: give or take away a role, kick or ban. Also downloads this server\'s streamer alerts as a CSV file.' },
    'automod-heat': { help: 'Gives each rule break a score that cools down over time, and acts once someone\'s score gets too high. Repeated small offences add up; a one-off does not.' },
    'automod-spam': {
        help: 'Limits on how fast members can post and how many mentions, emoji or repeated characters one message may contain.',
        recommended: {
            note: 'The usual limits, with a mute rather than a kick for anyone who goes over them.',
            values: {
                'fc-f-enabled': true,
                'fc-f-max_messages': 5,
                'fc-f-time_window': 10,
                'fc-f-max_mentions': 5,
                'fc-f-max_emojis': 15,
                'fc-f-max_repeated_chars': 10,
                'fc-f-action': 'mute',
            },
        },
    },

    // ---------------------------------------------------------------- joining
    verification: {
        help: 'New members prove they are real before they can see the server, either with an "I agree" button or a CAPTCHA. Auto-prune and the inactivity prune clear out accounts that never take part.',
        recommended: {
            note: 'A CAPTCHA with three tries and an hour to finish, and a kick (with a DM saying why) for anyone who fails. For the inactivity prune it fills in only the safety limits; it does not switch either rule on.',
            values: {
                vfMode: 'captcha',
                vfAttempts: 3,
                vfWindow: 60,
                vfFail: 'kick',
                vfTimeout: 60,
                vfDm: true,
                inWarn: 3,
                inMinDays: 14,
                inPerSweep: 10,
                inPerDay: 50,
                inStaff: true,
                inBoosters: true,
            },
        },
    },
    welcome: {
        help: 'Posts a message or embed, with an optional banner image, when someone joins, leaves, boosts the server or is banned, and can send new members a DM.',
        recommended: {
            note: 'Picks a welcome channel by name when it finds one, writes a short greeting if you have none, and turns the banner on.',
            values: {
                'f-welcome-channel_id': pick('welcome', 'arrivals', 'introductions', 'general'),
                'f-welcome-message': { value: 'Welcome to {server}, {user}. You are member number {memberCount}.', ifEmpty: true },
                banner_enabled: true,
            },
        },
    },
    'discord-native': { help: "Changes Discord's own server features from here: the welcome screen, onboarding, the soundboard and scheduled events. The welcome screen and onboarding need a Community server." },
    'messages': { help: "Find a message the bot posted by channel, by link or in the recorded list, then edit its text and embeds with a preview. Messages the bot keeps updating itself are read-only." },
    'channel-post-rules': { help: "Limits what can be posted in a channel and by whom: images only, blocked link sites, a minimum level or time in the server, and a cooldown between posts. It can also open a thread under each post." },
    'network-intel': { help: "Scam DMs your members report, and the blacklist shared between every server the bot is in, so a known scammer is spotted everywhere." },
    'role-sync': { help: "Gives Discord roles to the VIPs and moderators of a linked Twitch channel, and takes them away when that ends. Subscriber roles come from Discord's own Twitch integration, not from here." },
    'schedule-calendar': { help: "Fill in a month of streams yourself, or sync it from Twitch, and post it as a calendar image." },
    'holidays': { help: "Keeps a \"days until\" countdown message up to date for holidays you choose, and gives each one a link you can share." },
    'scheduled-messages': { help: 'Posts a message to a channel on a schedule you set: every few hours, on chosen days at a set time, once a month, or once. Each message can include an embed and ping a role, and can stop on a date or after a number of posts.' },
    'join-requests': { help: 'Applications from people asking to join, and a record of which moderator approved or rejected each one.' },
    rejoin: { help: 'Acts on members who keep leaving and rejoining, a common way to dodge timeouts or spam the join log.' },
    orientation: { help: 'A guide message that lists the bot features this server has set up and how to set up the rest. Pick the channel it lives in; refresh it with /systems orientation update after you change features.' },

    // ---------------------------------------------------------------- roles
    'role-manager': { help: 'Edit, reorder and assign roles, see who has each one, and give a member back the roles they had before they left. Under Members you can also warn, time out, kick or ban one person, write a note about them and change their cases.' },
    'reaction-roles': { help: 'Panels where members pick their own roles with buttons, menus or reactions.' },
    'bulk-roles': { help: 'Create many roles at once from a list, with the same colour and permissions.' },
    'stat-roles': { help: 'Gives roles automatically based on a member\'s stats, such as level, messages sent or time in the server, or for wearing the server\'s tag.' },
    'channel-access': { help: 'Lets guests in for a while and removes the ones who never show up, and turns a channel\'s one-person-at-a-time permission overrides into a single role, which is easier to manage.' },
    colorroles: { help: 'Lets members pick a name colour for themselves, and set an AFK status that others see when they mention them.' },
    'sticky-roles': {
        help: 'Remembers a member\'s roles when they leave and gives them back if they rejoin, so leaving cannot be used to shed a mute.',
        recommended: {
            note: 'Turns it on and remembers roles for 30 days.',
            values: { 'fc-f-sticky_roles_enabled': true, 'fc-f-sticky_roles_retention_days': 30 },
        },
    },

    // ---------------------------------------------------------------- engagement
    leveling: {
        help: 'Members earn XP for chatting and level up over time. Levels can unlock roles, and channels or roles can be left out.',
        recommended: {
            note: 'The standard pace of 15 XP a message (plus a small random bonus) at most once a minute, with bot and command channels left out when it finds them.',
            values: {
                leveling_enabled: true,
                'f-leveling-leveling_xp_rate': 15,
                'f-leveling-leveling_xp_cooldown': 60,
                'f-leveling-leveling_ignored_channels': pick('bot-commands', 'bot-spam', 'commands', 'bots', 'spam'),
            },
        },
    },
    achievements: { help: 'Badges members unlock for milestones such as messages sent, time in voice, casino wins and RPG quests. Some pay coins or XP where the economy or leveling is on.' },
    starboard: { help: 'Reposts messages that get enough of a chosen reaction to a highlights channel. You can run several boards, each with its own channel, emoji, threshold and channel rules.' },
    birthday: { help: 'Members save their birthday and the bot announces it on the day, with an optional card and role.' },
    confessions: { help: 'Members send a confession to the bot and it posts it without their name; staff can approve one with a content warning, which hides its text until clicked. Server admins can reveal the sender here for 30 days, and every reveal is written to the audit log.' },
    cannabis: { help: `Off until you switch it on: smoke circles, a strain database, trivia and stats for cannabis servers. From ${ADULT_ONLY_FROM_DAY} the commands and what the bot posts by itself keep to channels marked 18+ in Discord; a role can limit them to adults as well.` },
    communitygoals: { help: 'Server-wide goals, such as a message or member count, with live progress, an announcement at each milestone and a reward for everybody who helped. Add, change and stop them here.' },
    grow: { help: `Off until you switch it on: calculators, a strain database, grow journals, timers and competitions for growers. From ${ADULT_ONLY_FROM_DAY} the commands and what the bot posts by itself keep to channels marked 18+ in Discord; a role can limit them to adults as well.` },
    qotd: { help: 'Asks a question in a channel every day or on chosen days, from our library or from decks of your own, as a message or a poll. The page shows what comes next, and can post one now.' },
    rankcard: { help: 'Defaults and limits for the rank card members see with the rank command, including whether they may upload their own background.' },
    selfcare: { help: 'Tools for habits, mood tracking, breathing exercises, tasks and daily challenges. Mood tracking is always private; with private replies on, the typed commands such as /habit answer by DM.' },

    // ---------------------------------------------------------------- events
    giveaways: { help: 'Start a giveaway in a channel, end one early or draw new winners, post the Create giveaway panel and choose which roles may start one from it.' },
    polls: { help: 'Create polls with a button for each answer, see the results, and edit or end the ones still open.' },
    suggestions: { help: 'Members post suggestions that others vote on, or that wait for staff approval first if you require it. Staff approve, reject, tag or mark them implemented, and the author is told by DM.' },
    'event-reminders': {
        help: 'Post an event people sign up for, with seats, a waiting list and a reminder, or a poll that finds its date, and link it all to calendar apps. For events made in Discord itself, it can remind who clicked Interested and announce the start.',
        recommended: {
            note: 'DM reminders 30 minutes before the start. Members can opt out from the DM itself.',
            values: { 'fc-f-dm_reminders_enabled': true, 'fc-f-reminder_minutes': 30 },
        },
    },
    tournaments: { help: 'Run brackets with sign-ups: single or double elimination, or round robin. Open sign-ups, start, change and cancel a tournament here; players report their results in Discord.' },

    // ---------------------------------------------------------------- games
    games: { help: 'Your own trivia questions and hangman words, mixed in with the built-in ones when members play.' },
    counting: { help: 'Channels where members count up one number at a time, and what happens when someone gets it wrong.' },
    minigames: { help: 'Small games that run in the background: Cat Bot, the server\'s tree, which you plant here, and timezone conversion.' },
    owo: { help: 'Critters, the /owo game: catch critters, build teams, forge weapons and battle, for acorns that stay apart from the server economy.' },
    rpg: { help: 'A text adventure with characters, quests and battles that members play in chat. Campaigns can be made ready, changed and ended here.' },
    cah: { help: 'Rules and defaults for Cards Against Humanity games started with /cah start: points to win, rounds, the turn timer, blank cards, and whether NSFW decks are allowed.' },
    proxy: { help: 'For plural systems: a member posts as each person who shares their account, with their own name and picture, and can show who is fronting. Off until you switch it on.' },
    'word-alerts': { help: 'Members follow words and get a private message when somebody writes one in a channel they can read. It is off until you switch it on, and each member\'s list is their own: you do not see it.' },
    boardgames: { help: 'Four in a Row, Tic-tac-toe, Memory and Go Fish in chat: members challenge each other or play the bot, with records and a leaderboard.' },
    emojihunt: { help: 'The bot hides an emoji on recent messages and the first member to react finds it, for points, coins or XP. Start and stop a hunt here, or let them run by themselves.' },
    fishing: { help: 'A fishing game with gear to buy, an aquarium to fill and timed contests, which you start and stop here.' },
    fun: { help: 'Jokes, memes, facts, tarot, icebreakers and random generators, and the channels they may be used in.' },
    arcade: { help: 'Looking-for-group posts that expire on their own, a music quiz with songs played in voice or guessed from written hints, and an optional blanks hint on trivia questions.' },
    pokemon: { help: 'Pokemon that appear in chat as people talk, to catch, battle and trade.' },
    digimon: { help: 'A partner Digimon members raise from an egg, wild Digimon to tame in chat, battles, and a daily quiz. Off until you turn it on.' },
    greenhouse: { help: 'Greenhouse Tycoon, the plant-breeding game on the website, the Twitch panel and Discord: which members of this server play, the running 30-day season and its weekly challenge, and the link to share. One world for everyone, so standings are not per server.' },
    windrose: { help: 'Status, join details and admin controls for the CertiFried Windrose game server.' },
    wordgames: { help: 'Word games played in chat: Last Letter, One Word Story, Coordle and WordSeek. Give each a channel of its own here.' },

    // ---------------------------------------------------------------- economy
    economy: { help: 'The server currency: how members earn it, the shop where they spend it, and balances and transactions.' },
    gambling: { help: 'Casino games that use the server currency, with limits on how much can be bet and a switch for each game.' },
    trading: { help: 'Trades members make with /economy trade offer and card swaps from the card game: the offers still open, which you can cancel, and the last 50 that finished. Below them, what members reported about scammers and sellers, and your watchlist.' },
    loyalty: { help: 'Points for being active every day, with a bonus for streaks, that members spend on the roles and rewards you list here.' },
    marketplace: {
        help: 'Deletes posts from brand-new accounts in marketplace and trading channels, a common route for scams.',
        recommended: {
            note: 'Accounts must be at least 30 days old to post in marketplace channels; members with a trader or trusted role skip the check.',
            values: { 'fc-f-account_age_filter': true, 'fc-f-min_account_age_days': 30, 'fc-f-trader_role_bypass': true },
        },
    },

    // ---------------------------------------------------------------- game news
    'free-games': { help: 'Posts free game offers from Epic, Steam, GOG and Prime Gaming in a channel you choose.' },
    'game-news': { help: 'Patch notes and update posts for the games your community plays: pick from a catalogue of 75 games, or add any RSS feed, Steam app or X account.' },
    'steam-library': { help: 'Members link their Steam accounts so you can see who owns which games when planning a game night.' },
    destiny: { help: 'Members look up Destiny 2 careers, raids and clans, and can be compared on leaderboards. Off until you turn it on; it can also post about your clans, the week and Xûr, and give clan members a role.' },
    deals: { help: 'Look up game prices, historical lows and current giveaways, in your region\'s currency.' },
    'steam-watch': { help: 'Follows Steam games and posts their news, price changes and new Workshop items in the channels you choose.' },

    // ---------------------------------------------------------------- streams
    streamers: { help: 'The streamers this server follows and the go-live alerts posted when they start, on Twitch, Kick, YouTube and TikTok. The monthly round-up sums up what they streamed.' },
    teams: { help: 'Follow a whole Twitch team so every member\'s stream is announced without adding them one by one.' },
    announcements: { help: 'The server-wide defaults for go-live posts: the channel, the live role, the message, roles that are never announced, the style each post is drawn in, the button with which members ask to be mentioned next time, and one live channel for several of your servers.' },
    'stream-ended': { help: 'What happens to a go-live post when the stream ends: edit it to show the stream is over, delete it, or leave it as it was.' },
    'auto-track': { help: 'Adds a member as a streamer the first time Discord shows them streaming on Twitch, if they have the role you pick (or any member), skipping anyone already tracked. Also sends alerts to other channels by role.' },
    'twitch-schedules': { help: 'Posts a streamer\'s Twitch schedule in a channel as an image and keeps it up to date, with a choice of layouts and backdrops. It can also add the next streams to the server\'s Discord events.' },
    'twitch-clips': { help: 'Posts new Twitch clips from the channels you choose.' },
    tiktok: { help: 'Alerts when TikTok creators go live or post a new video. Videos with certain words in the caption can go to another channel.' },
    'event-schedule': { help: 'Events members add with /engage events add, or bring in from their Twitch schedule with /engage events twitch-sync, posted in one channel as a weekly timetable image.' },
    'self-promo': { help: 'Notices streamers posting their links in self-promo channels and can add them to the tracked list. Links that staff post of their own followed streams can be removed, so each stream is announced once.' },
    'stream-signup': { help: 'Two ways onto the streamer list: members post their stream link in a sign-up channel and are added at the level you set, or press a button, paste a link and staff approve. A leveling reset can pause those from the channel until they are back at that level.' },

    // ---------------------------------------------------------------- creators
    feeds: { help: 'Posts new YouTube uploads, posts from X and Bluesky accounts, Fortnite news and the item shop, and new items from RSS feeds such as blogs and podcasts, into channels you pick. Reddit feeds are paused because Reddit no longer lets bots read subreddits.' },
    'community-support': { help: 'Raids, shoutouts and a leaderboard of the members who support other streamers most.' },
    'streamer-blocklist': { help: 'Streamers listed here are never announced in this server: no go-live posts, no auto-track, no monthly shoutout, no points or replies in the support channels, and no showcase reposts. A post that is already up comes down within about ten minutes.' },
    throne: { help: 'Announces gifts, contributions and wishlist changes for the Throne creators you track.' },
    kofi: { help: 'Gives roles to people who tip or subscribe on Ko-fi, and announces their support if you want.' },
    shoutout: { help: 'Announces the streams of your top community supporters each month, and of streamers you add for 30 days.' },
    buymeacoffee: { help: 'Announces new Buy Me a Coffee supporters for creators who link their account.' },
    showcase: { help: 'Members share music and video that others can play but not download.' },
    fourthwall: { help: 'Watches Fourthwall shops and posts new products, price changes and stock changes. Connect your own shop to post its orders, donations and memberships too.' },

    // ---------------------------------------------------------------- media
    music: { help: 'The music player: who controls it, the DJ role, the web player for members, the song shown under the voice channel, and the voices used for spoken announcements.' },
    'voice-stay': { help: 'Keeps the bot in a voice channel so the chat reader, live captions and translated captions are there whenever people are, with or without music.' },
    soundboard: { help: 'Upload short sound clips and play them in a voice channel.' },
    'ai-dj': { help: 'Plays music picked by AI to a mood, genre or prompt you set, with a voice DJ between songs. Presets, songs it never plays and favourites are lists on this page.' },
    cinema: { help: 'Watch films together in a voice channel, from the library you choose. Set who may start one, who may control it, and a channel for people who are not in one.' },
    tts: { help: 'Reads messages aloud in voice for members who cannot or would rather not speak.' },
    'vc-sounds': { help: 'Plays a random sound clip in busy voice channels now and then, on an interval or schedule you set.' },
    'voice-reader': { help: 'Reads a text channel aloud in a voice channel, for members who are listening rather than reading.' },
    'voice-recording': { help: 'Lets staff record the voice channel they are in. Everyone in the channel is told, and the bot shows that it is recording.' },
    translation: { help: 'Translates messages between the languages your members speak, with a right-click, a flag reaction, or automatically in channels you choose. Voice captions can be translated too.' },
    'voice-transcription': { help: 'Live captions of what is said in voice, and a written transcript afterwards, which you can open, download and delete here. A short summary by our own language model can be switched on.' },

    // ---------------------------------------------------------------- replies
    'custom-commands': { help: 'Commands you write yourself: a name and the reply the bot sends when someone uses it.' },
    autoresponders: { help: 'Replies sent automatically when a message contains a word or phrase you choose.' },
    tags: { help: 'Saved snippets of text that members can post by name, for answers you give often.' },
    'ai-assistant': { help: 'Answers questions when someone mentions the bot, in the channels you allow, with a daily limit.' },
    imagine: { help: 'Members generate an image from a text description with /imagine generate. You can limit it to one channel and set how long each member waits between requests.' },
    'context-menus': { help: 'Actions in Discord\'s right-click menu on members and messages, such as User Info, Report Message and Forward Message. Turn each one off or limit it to some roles, turn them all off in this server, and choose the channel for the messages staff highlight.' },
    knowledge: { help: 'Lookup commands: facts, a dictionary, NASA pictures, crypto prices, GitHub, recipes and jokes.' },

    // ---------------------------------------------------------------- automation
    announce: { help: 'Write and post an announcement, with an image, to any channel.' },
    'custom-embeds': { help: 'Build embed messages such as rules or information posts, preview them, and post or edit them later.' },
    schedule: { help: 'Plans events such as marathons: each event has a schedule for every day or block, and each schedule a list of runs you start and mark done as they happen.' },
    reminders: { help: 'Reminders posted in a channel, once or on repeat, and one for when the server can be bumped on DISBOARD again. Reminders members get by direct message stay private and are not listed.' },
    timecapsules: { help: 'Messages that are sealed now and posted in a channel on a day in the future, by you here or by members in Discord.' },
    weather: { help: 'Sends members a direct message when the US National Weather Service issues a severe weather alert for the ZIP code they saved.' },
    sticky: { help: 'Keeps a message at the bottom of a channel by reposting it after new messages arrive.' },
    'auto-purge': { help: 'Clears a channel on a schedule, such as every night at midnight.' },
    'smart-purge': { help: 'Deletes messages once they reach a certain age, or only certain kinds of message such as links or uploads.' },
    utilities: { help: 'Roles given to everyone who joins, invite links that give a role, temporary voice channels with buttons for their owner, voice channels only some people may be in, a role for as long as somebody is in voice, and automatic publishing of announcement posts.' },
    forums: { help: 'Rules for new posts in your forums: a required tag, slowmode, when a quiet post is archived and locked, and a reaction the bot adds. Each forum has its own; one switch turns them all off.' },

    // ---------------------------------------------------------------- logging
    logging: {
        help: 'Records what happens in the server, such as deleted messages, joins, bans and role changes, in the channels you choose, and who did it (this needs View Audit Log). It can also tell a channel who pinged somebody there in a message that is gone.',
        recommended: {
            note: 'Picks a log channel by name when it finds one and switches on the events most servers want: deleted and edited messages, joins and leaves, moderation, roles, channels, invites and integrations. Nothing already on is switched off.',
            values: {
                'log-channel-id': pick('server-log', 'server-logs', 'audit-log', 'logs', 'log', 'mod-log'),
                enabled_logs: [
                    'messageDelete', 'messageUpdate', 'memberJoin', 'memberLeave', 'memberUpdate', 'memberKick', 'memberPrune', 'memberTimeout',
                    'ban', 'unban', 'channelCreate', 'channelDelete', 'roleCreate', 'roleDelete', 'roleUpdate',
                    'inviteCreate', 'webhookUpdate', 'integrationUpdate', 'automod', 'automodAction', 'moderation', 'join-gate',
                ],
                joinInsightOn: true,
                joinInsightDays: 7,
            },
        },
    },
    'action-log': { help: 'Who did what in this server: channels, roles, members, settings, moderation, voice, invites and used commands, and for whom when the bot did it (it needs View Audit Log to know). Kept for 365 days, or less if you set it on Log retention.' },
    analytics: { help: 'Charts of members joining and leaving, and message activity over time.' },
    'message-lookup': { help: 'Paste a message ID or link from this server to see what CertiFried stored: who sent it, the text and embeds, attachments, every edit, and who deleted it. Members who opted out of message logging show as withheld.' },
    'activity-audit': { help: 'Who is active and who is not, by messages sent and time in voice, to find members who have gone quiet.' },
    'weekly-recap': { help: 'Posts a summary of the past seven days in a channel you pick: messages, active and new members, the busiest channels and members, moderation actions and streams. A week with nothing to report is skipped.' },
    insights: { help: 'When your server is busy in its own timezone, which channels carry it and which have gone silent, how many new members are still here after 7 and 30 days, and who invited them. It also makes a picture of your year that you can post.' },
    serverstats: { help: 'Messages, joins and leaves, voice time and command use for the last 7, 30 or 90 days, with the most active members, channels and hours.' },
    'stat-displays': { help: 'Voice channels whose names show member counts, Twitch followers, YouTube subscribers, the time or the date, updated automatically.' },
    emojistats: { help: 'Which of your server\'s emoji are used most, and which are never used.' },
    'message-evidence': { help: 'Keeps copies of images from deleted messages so moderators still have the evidence after Discord removes the originals.' },
    'log-retention': { help: 'Deletes this server\'s stored message and moderation logs sooner than the default, for servers that want to keep less.' },

    // ---------------------------------------------------------------- support
    tickets: { help: 'Support tickets: the panels members open them from, who can see them, when they can be opened, and the open queue. Closed tickets and their transcripts are kept for a year.' },
    forms: { help: 'Applications and surveys members fill in from Discord, with the answers collected here for review. Questions can ask for text, a choice, a member, or pictures and files.' },
    todo: { help: 'Task lists posted as embeds that update as items are added and ticked off.' },
    bugs: { help: 'Bug reports sent by members, where to post them and who triages them.' },
    modmail: { help: 'Members message the bot privately to open a thread that only staff can see, and staff reply from Discord.' },
    'staff-contact': { help: 'A pinned panel where members can contact staff or file a report without knowing who to ask.' },
});

/** The help entry for a page (aliases resolved), or null. Returned as plain data for the template. */
export function pageHelp(page) {
    const key = PAGE_ALIASES[page] || page;
    const entry = PAGE_HELP[key];
    if (!entry) return null;
    const rec = entry.recommended && entry.recommended.values && Object.keys(entry.recommended.values).length
        ? { note: entry.recommended.note || '', values: entry.recommended.values }
        : null;
    return { page: key, help: entry.help, recommended: rec };
}

/** Pages in `nav` (buildManageNav()) with no help entry. */
export function missingHelp(nav) {
    const out = [];
    for (const sec of nav || []) for (const it of sec.items || []) if (!PAGE_HELP[it.page]) out.push(it.page);
    return out;
}

export default { PAGE_HELP, pageHelp, missingHelp };
