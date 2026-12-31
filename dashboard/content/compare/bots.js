// CertiFried compared with other Discord bots: the data behind /compare
// (dashboard/views/feature-matrix-tailwind.ejs).
//
// Cells: y = free, l = free with limits (paid raises them), p = paid tier only,
// n = not offered, ? = could not confirm. CertiFried cells: y or partial.
// Other bots: checked 30 Nov 2026 from their websites, docs and (where we could sign in) dashboards.
// `checked` on a bot: the day its public pages were last read again (cells that need a sign-in stay
// from 30 Nov). `certifried.checked`: the day our own marks were last compared with this repo.
// Every note is shown to visitors, ours too (tests/compare-page.test.js).
// To update a bot, edit its entry; keep every row id in `cells`
// (tests/compare-page.test.js checks this).
// The table of tools for streamers is in stream-tools.js.
import { STREAM_TOOLS } from './stream-tools.js';

export const COMPARE = {
  "streamTools": STREAM_TOOLS,
  "checked": "2026-11-30",
  "checkedText": "30 November 2026",
  "defaultCompare": [
    "mee6",
    "dyno",
    "carl-bot",
    "probot",
    "arcane",
    "yagpdb"
  ],
  "categories": [
    {
      "id": "mod",
      "title": "Moderation and automod",
      "rows": [
        [
          "mod-cmds",
          "Moderation commands: ban, kick, timeout, warn"
        ],
        [
          "mod-warn-escalate",
          "Warnings that trigger automatic punishments"
        ],
        [
          "mod-temp",
          "Temporary bans and mutes that lift themselves"
        ],
        [
          "mod-cases",
          "Case history per member"
        ],
        [
          "mod-automod-spam",
          "Automod for spam, caps, mentions and emoji floods"
        ],
        [
          "mod-words",
          "Custom bad-word filter"
        ],
        [
          "mod-links",
          "Link and invite filter"
        ],
        [
          "mod-native",
          "Sets up Discord's own AutoMod rules"
        ],
        [
          "mod-ai",
          "AI or machine-learning message moderation"
        ]
      ]
    },
    {
      "id": "sec",
      "title": "Security and anti-raid",
      "rows": [
        [
          "sec-raid",
          "Raid detection and join lockdown"
        ],
        [
          "sec-nuke",
          "Anti-nuke: stops mass channel/role deletion and rogue admins"
        ],
        [
          "sec-captcha",
          "CAPTCHA or web verification for new members"
        ],
        [
          "sec-age",
          "Account-age and alt-account checks"
        ],
        [
          "sec-phish",
          "Scam and phishing link database"
        ],
        [
          "sec-impersonation",
          "Impersonation and scam-avatar detection"
        ],
        [
          "sec-globalban",
          "Shared ban list across servers"
        ],
        [
          "sec-quarantine",
          "Quarantine role for suspicious members"
        ],
        [
          "sec-backup",
          "Server backups and restore"
        ]
      ]
    },
    {
      "id": "log",
      "title": "Logging",
      "rows": [
        [
          "log-msg",
          "Edited and deleted message logs"
        ],
        [
          "log-members",
          "Join, leave and member update logs"
        ],
        [
          "log-server",
          "Role, channel and server setting change logs"
        ],
        [
          "log-voice",
          "Voice channel logs"
        ],
        [
          "log-split",
          "A separate channel per log type"
        ]
      ]
    },
    {
      "id": "lvl",
      "title": "Leveling",
      "rows": [
        [
          "lvl-text",
          "Text XP and level-up messages"
        ],
        [
          "lvl-voice",
          "Voice XP"
        ],
        [
          "lvl-rewards",
          "Role rewards for levels"
        ],
        [
          "lvl-board",
          "Web leaderboard"
        ],
        [
          "lvl-tuning",
          "XP multipliers and no-XP roles or channels"
        ],
        [
          "lvl-card",
          "Customisable rank card"
        ]
      ]
    },
    {
      "id": "eco",
      "title": "Economy and games",
      "rows": [
        [
          "eco-currency",
          "Server currency and item shop"
        ],
        [
          "eco-gamble",
          "Casino and gambling games"
        ],
        [
          "eco-minigames",
          "Mini-games and trivia"
        ],
        [
          "eco-rpg",
          "RPG, pets or collecting game"
        ]
      ]
    },
    {
      "id": "roles",
      "title": "Welcome and roles",
      "rows": [
        [
          "roles-welcome",
          "Welcome and goodbye messages"
        ],
        [
          "roles-card",
          "Welcome image cards"
        ],
        [
          "roles-autorole",
          "Auto-role on join"
        ],
        [
          "roles-reaction",
          "Reaction roles"
        ],
        [
          "roles-buttons",
          "Button and dropdown role menus"
        ],
        [
          "roles-temp",
          "Timed (temporary) roles"
        ]
      ]
    },
    {
      "id": "cc",
      "title": "Custom commands and automation",
      "rows": [
        [
          "cc-basic",
          "Custom commands or tags"
        ],
        [
          "cc-script",
          "Template or scripting language with variables"
        ],
        [
          "cc-storage",
          "Saved per-user or per-server data in custom commands"
        ],
        [
          "cc-autoresp",
          "Auto-responders and keyword triggers"
        ],
        [
          "cc-scheduled",
          "Scheduled and repeating messages"
        ],
        [
          "cc-embed",
          "Embed builder"
        ],
        [
          "cc-sticky",
          "Sticky messages"
        ]
      ]
    },
    {
      "id": "social",
      "title": "Streams and social feeds",
      "rows": [
        [
          "soc-twitch",
          "Twitch go-live alerts"
        ],
        [
          "soc-youtube",
          "YouTube upload and live alerts"
        ],
        [
          "soc-kick",
          "Kick go-live alerts"
        ],
        [
          "soc-tiktok",
          "TikTok alerts"
        ],
        [
          "soc-reddit-rss",
          "Reddit or RSS feeds"
        ],
        [
          "soc-x",
          "X (Twitter) feeds"
        ],
        [
          "soc-liverole",
          "Live role while a member streams"
        ],
        [
          "soc-linkedroles",
          "Twitch Linked Roles"
        ],
        [
          "soc-analytics",
          "Twitch stream analytics"
        ]
      ]
    },
    {
      "id": "music",
      "title": "Music and voice",
      "rows": [
        [
          "mus-play",
          "Music playback from YouTube and other sources"
        ],
        [
          "mus-spotify",
          "Spotify and SoundCloud links"
        ],
        [
          "mus-filters",
          "Audio filters and effects"
        ],
        [
          "mus-247",
          "24/7 mode"
        ],
        [
          "mus-playlists",
          "Saved playlists"
        ],
        [
          "voice-temp",
          "Join-to-create temporary voice channels"
        ],
        [
          "voice-sounds",
          "Soundboard or join sounds"
        ]
      ]
    },
    {
      "id": "support",
      "title": "Tickets and support",
      "rows": [
        [
          "tix-panels",
          "Ticket panels"
        ],
        [
          "tix-forms",
          "Questions or forms when a ticket opens"
        ],
        [
          "tix-transcripts",
          "Ticket transcripts"
        ],
        [
          "tix-modmail",
          "Modmail through DMs"
        ],
        [
          "tix-dashboard",
          "Reply to tickets from the web dashboard"
        ]
      ]
    },
    {
      "id": "community",
      "title": "Community and events",
      "rows": [
        [
          "com-giveaways",
          "Giveaways"
        ],
        [
          "com-polls",
          "Polls"
        ],
        [
          "com-suggestions",
          "Suggestions"
        ],
        [
          "com-events",
          "Events with RSVP or a calendar"
        ],
        [
          "com-reminders",
          "Reminders"
        ],
        [
          "com-birthdays",
          "Birthdays"
        ],
        [
          "com-starboard",
          "Starboard"
        ],
        [
          "com-counting",
          "Counting game"
        ],
        [
          "com-confessions",
          "Anonymous confessions"
        ]
      ]
    },
    {
      "id": "stats",
      "title": "Stats and analytics",
      "rows": [
        [
          "stat-counters",
          "Member and stat counter channels"
        ],
        [
          "stat-charts",
          "Server activity charts"
        ],
        [
          "stat-member",
          "Per-member message and voice stats"
        ],
        [
          "stat-export",
          "Data export (CSV)"
        ]
      ]
    },
    {
      "id": "platform",
      "title": "Platform",
      "rows": [
        [
          "plat-dashboard",
          "Web dashboard"
        ],
        [
          "plat-branded",
          "Your own branded bot (name and avatar)"
        ],
        [
          "plat-search",
          "Search across every dashboard setting"
        ],
        [
          "plat-msgedit",
          "Edit the bot's posted messages from the dashboard"
        ],
        [
          "plat-free",
          "Every feature free, no paid tier"
        ]
      ]
    }
  ],
  "certifried": {
    "checked": "2026-12-29",
    "cells": {
      "mod-cmds": {
        "v": "y",
        "note": "Ban, kick, timeout, warn, unban and more as commands. The dashboard can ban, kick or change roles for a list of members."
      },
      "mod-warn-escalate": {
        "v": "y",
        "note": "Set rules such as a timeout after three infractions in a day; they run automatically."
      },
      "mod-temp": {
        "v": "y",
        "note": "Timed bans, timeouts and roles lift themselves, also after a restart."
      },
      "mod-cases": {
        "v": "y",
        "note": "Every action gets a per-server case number and a searchable member history."
      },
      "mod-automod-spam": {
        "v": "y",
        "note": "Spam rate, caps, mass mentions, emoji floods and repeated characters, with adjustable limits and actions."
      },
      "mod-words": {
        "v": "y",
        "note": "Custom word list that also catches lookalike letters; it deletes the message and gives mods Warn/Mute/Kick/Ban buttons."
      },
      "mod-links": {
        "v": "y",
        "note": "Invite filter with allowlists, plus an opt-in default-deny link policy per server."
      },
      "mod-native": {
        "v": "y",
        "note": "Creates and manages Discord's own AutoMod rules (keyword and spam) from the dashboard."
      },
      "mod-ai": {
        "v": "y",
        "note": "Scores messages for scams and abuse, mostly with local models, and posts review cards for staff."
      },
      "sec-raid": {
        "v": "y",
        "note": "Detects join floods and same-name groups, and can lock down so every new join is kicked, banned, timed out or quarantined."
      },
      "sec-nuke": {
        "v": "y",
        "note": "Watches mass channel/role deletions, kicks and webhook creation by any member or bot, and strips or punishes the actor."
      },
      "sec-captcha": {
        "v": "y",
        "note": "Button or image-code CAPTCHA (keypad) inside Discord, with attempt limits and a fail action. There is no external web CAPTCHA page."
      },
      "sec-age": {
        "v": "y",
        "note": "Account-age gate, Discord's spammer flag, a rejoin limit, and alt detection that matches new accounts against banned ones by avatar, name and timing."
      },
      "sec-phish": {
        "v": "y",
        "note": "Known-phishing domain list that updates itself, plus scam text, QR and image detection."
      },
      "sec-impersonation": {
        "v": "y",
        "note": "Catches members copying staff avatars, the server icon or known scam avatars on join and on change."
      },
      "sec-globalban": {
        "v": "y",
        "note": "Opt-in cross-server ban network with confidence scoring, appeals and a per-server enforcement mode."
      },
      "sec-quarantine": {
        "v": "y",
        "note": "Quarantine role with reason and one-click release; raid lockdown and detectors use it too."
      },
      "sec-backup": {
        "v": "y",
        "note": "Manual and weekly backups of roles, channels, settings and more, with a previewed restore."
      },
      "log-msg": {
        "v": "y",
        "note": "Edited and deleted message logs, including who deleted and preserved attachments."
      },
      "log-members": {
        "v": "y",
        "note": "Join, leave and member update logs, with a join risk note."
      },
      "log-server": {
        "v": "y",
        "note": "Role, channel, emoji, sticker, invite and server setting changes are logged."
      },
      "log-voice": {
        "v": "y",
        "note": "Voice join/leave/move, mutes, deafens, streams and camera logs."
      },
      "log-split": {
        "v": "y",
        "note": "Pick a separate channel per event or category."
      },
      "lvl-text": {
        "v": "y",
        "note": "Message XP with custom level-up messages, channels and announce rules."
      },
      "lvl-voice": {
        "v": "y",
        "note": "Voice XP that survives restarts and respects no-XP channels."
      },
      "lvl-rewards": {
        "v": "y",
        "note": "Role rewards per level, stack or replace mode, optional removal on loss."
      },
      "lvl-board": {
        "v": "y",
        "note": "Public web leaderboard page for each server, no login needed."
      },
      "lvl-tuning": {
        "v": "y",
        "note": "Role and channel XP multipliers, weekend boost, and ignored channels and roles."
      },
      "lvl-card": {
        "v": "y",
        "note": "Rank card with presets, colours and uploaded backgrounds; servers can restrict customising."
      },
      "eco-currency": {
        "v": "y",
        "note": "Coins, daily/work earnings, bank, transfers, item shop and trading."
      },
      "eco-gamble": {
        "v": "y",
        "note": "Coinflip, dice, slots, blackjack, roulette and heists."
      },
      "eco-minigames": {
        "v": "y",
        "note": "Trivia, hangman, word games, emoji hunt, Cards Against Humanity and more. Also Destiny 2 careers, clans with roles, and leaderboards."
      },
      "eco-rpg": {
        "v": "y",
        "note": "Full tabletop-style RPG (characters, combat, dungeons, parties) plus critter collecting and pets."
      },
      "roles-welcome": {
        "v": "y",
        "note": "Welcome, goodbye, ban and DM messages as text or embeds with variables."
      },
      "roles-card": {
        "v": "y",
        "note": "Generated welcome image cards with custom title, subtitle and background."
      },
      "roles-autorole": {
        "v": "y",
        "note": "Join roles for people and bots, with delay and require/ignore roles."
      },
      "roles-reaction": {
        "v": "y",
        "note": "Emoji reaction role panels."
      },
      "roles-buttons": {
        "v": "y",
        "note": "Button and dropdown role panels, with a remove option."
      },
      "roles-temp": {
        "v": "y",
        "note": "Give a role that removes itself after a set time."
      },
      "cc-basic": {
        "v": "y",
        "note": "Custom commands with role and channel limits and use counts."
      },
      "cc-script": {
        "v": "y",
        "note": "Variable template language with maths, random picks and web API calls; imports StreamElements and Nightbot commands."
      },
      "cc-storage": {
        "v": "y",
        "note": "Commands can read, set and count values saved for the server or for each member."
      },
      "cc-autoresp": {
        "v": "y",
        "note": "Keyword/regex auto-responders with embeds, reactions, cooldowns and restrictions."
      },
      "cc-scheduled": {
        "v": "y",
        "note": "Recurring channel messages on a schedule in the server timezone."
      },
      "cc-embed": {
        "v": "y",
        "note": "Visual embed builder that can post to a channel."
      },
      "cc-sticky": {
        "v": "y",
        "note": "Sticky message reposted at the bottom of a channel."
      },
      "soc-twitch": {
        "v": "y",
        "note": "Twitch go-live alerts with your own message, a live role and whole Twitch teams."
      },
      "soc-youtube": {
        "v": "y",
        "note": "YouTube uploads and live alerts."
      },
      "soc-kick": {
        "v": "y",
        "note": "Kick go-live alerts with your own message."
      },
      "soc-tiktok": {
        "v": "y",
        "note": "TikTok new-video feed and live alerts."
      },
      "soc-reddit-rss": {
        "v": "y",
        "note": "RSS and Atom feeds such as blogs, news sites and podcasts. Subreddit feeds are paused: Reddit closed its API to bots."
      },
      "soc-x": {
        "v": "y",
        "note": "New posts of X accounts, read without the paid X API. When that source has trouble, posts arrive late."
      },
      "soc-liverole": {
        "v": "y",
        "note": "Live role while streaming, with a sweep that removes leftover roles."
      },
      "soc-linkedroles": {
        "v": "y",
        "note": "Discord can ask for a Twitch fact on a role: partner, or VIP or moderator on a channel. Members connect once."
      },
      "soc-analytics": {
        "v": "y",
        "note": "Per-session viewer and chat charts, compare, audit and moderation queue for Twitch streams."
      },
      "mus-play": {
        "v": "y",
        "note": "YouTube and other sources, with queue, loop, seek, lyrics, vote skip and an AI DJ."
      },
      "mus-spotify": {
        "v": "y",
        "note": "Spotify tracks, albums and playlists, and SoundCloud links."
      },
      "mus-filters": {
        "v": "y",
        "note": "Audio filters and equalizer presets, with a per-server allow-list."
      },
      "mus-247": {
        "v": "y",
        "note": "24/7 mode and a camp channel the bot always stays in."
      },
      "mus-playlists": {
        "v": "y",
        "note": "Personal saved playlists."
      },
      "voice-temp": {
        "v": "y",
        "note": "Join-to-create temporary voice channels."
      },
      "voice-sounds": {
        "v": "y",
        "note": "On-demand soundboard and random voice-channel sound drops."
      },
      "tix-panels": {
        "v": "y",
        "note": "Multiple ticket panels with staff roles, naming and close paths."
      },
      "tix-forms": {
        "v": "y",
        "note": "Intake form modal opens before the ticket is created."
      },
      "tix-transcripts": {
        "v": "y",
        "note": "Transcripts are stored encrypted and open on the dashboard."
      },
      "tix-modmail": {
        "v": "y",
        "note": "Members DM the bot; staff answer from a private channel; supports picking between servers."
      },
      "tix-dashboard": {
        "v": "y",
        "note": "Reply to tickets and modmail from the dashboard."
      },
      "com-giveaways": {
        "v": "y",
        "note": "Giveaways with reroll."
      },
      "com-polls": {
        "v": "y",
        "note": "Button polls and native Discord polls, with optional coin betting, and polls that find a date for an event."
      },
      "com-suggestions": {
        "v": "y",
        "note": "Suggestions with voting, tags and review."
      },
      "com-events": {
        "v": "y",
        "note": "Sign-up cards with seats, a waiting list, reminders and repeats, Discord scheduled events with Interested tracking and reminder DMs, a weekly schedule poster, and a one-way calendar link for Google Calendar, Apple Calendar and Outlook."
      },
      "com-reminders": {
        "v": "y",
        "note": "Personal reminders."
      },
      "com-birthdays": {
        "v": "y",
        "note": "Birthday announcements, roles and upcoming-birthday cards."
      },
      "com-starboard": {
        "v": "y",
        "note": "Starboard."
      },
      "com-counting": {
        "v": "y",
        "note": "Counting game with stats and leaderboard."
      },
      "com-confessions": {
        "v": "y",
        "note": "Anonymous confessions with an optional approval queue; admins can reveal the sender for 30 days."
      },
      "stat-counters": {
        "v": "y",
        "note": "Voice channels renamed to show live counts, time or date."
      },
      "stat-charts": {
        "v": "y",
        "note": "Member growth and message/voice activity charts on the dashboard and as a /stats image."
      },
      "stat-member": {
        "v": "y",
        "note": "Sortable per-member table of messages and voice time, plus /level rank."
      },
      "stat-export": {
        "v": "y",
        "note": "CSV export of daily activity; streamer list CSV import/export."
      },
      "plat-dashboard": {
        "v": "y",
        "note": "Full web dashboard with per-server pages for nearly every feature."
      },
      "plat-branded": {
        "v": "y",
        "note": "Any server can give the bot its own name, avatar, banner and bio from Bot appearance, and separate custom bots are available too."
      },
      "plat-search": {
        "v": "y",
        "note": "Ctrl+K finder searches individual settings inside every dashboard page."
      },
      "plat-msgedit": {
        "v": "y",
        "note": "Any message the bot posted, found by channel or link, with its text and embeds; messages the bot keeps updating itself stay read-only."
      },
      "plat-free": {
        "v": "y",
        "note": "There is no paid tier. Donations are voluntary and unlock nothing."
      }
    },
    "extras": [
      {
        "text": "A stream bot for Twitch, Kick and YouTube with chat commands, timers, overlays, text to speech, song requests and an OBS dock (see Stream tools)",
        "icon": "fa-solid fa-tower-broadcast",
        "hue": "streams"
      },
      {
        "text": "AI moderation that runs mostly on our own models, learns from staff decisions and spots scam waves across channels",
        "icon": "fa-solid fa-brain",
        "hue": "moderation"
      },
      {
        "text": "Scam image detection that reads text and QR codes in pictures and matches known scam images",
        "icon": "fa-solid fa-image",
        "hue": "protection"
      },
      {
        "text": "NSFW image checks for uploads and avatars",
        "icon": "fa-solid fa-eye-slash",
        "hue": "protection"
      },
      {
        "text": "Leaked-secret scanner that deletes posted bot tokens, webhooks and API keys",
        "icon": "fa-solid fa-key",
        "hue": "protection"
      },
      {
        "text": "Tabletop RPG with an AI dungeon master, parties, PvP and dungeons",
        "icon": "fa-solid fa-dice-d20",
        "hue": "economy"
      },
      {
        "text": "AI DJ, plus voice-channel recording and transcription",
        "icon": "fa-solid fa-microphone-lines",
        "hue": "media"
      },
      {
        "text": "Twitch integrity tools: view-bot detection, known-bot bans, a follower archive and a Kick defender",
        "icon": "fa-solid fa-user-shield",
        "hue": "streams"
      },
      {
        "text": "Supporter shoutouts and Ko-fi, Buy Me a Coffee, Fourthwall and Throne alerts",
        "icon": "fa-solid fa-heart",
        "hue": "events"
      },
      {
        "text": "Steam library sharing, workshop watchers, free-game alerts and game patch news",
        "icon": "fa-brands fa-steam",
        "hue": "stats"
      },
      {
        "text": "Tools to move a community over from another bot, including its settings",
        "icon": "fa-solid fa-truck-ramp-box",
        "hue": "setup"
      },
      {
        "text": "Members can export or delete their own data, while safety records are kept",
        "icon": "fa-solid fa-user-lock",
        "hue": "logging"
      },
      {
        "text": "Time capsules, a weekly recap, daily challenges and achievements",
        "icon": "fa-solid fa-hourglass-half",
        "hue": "engagement"
      },
      {
        "text": "Alerts when a role change quietly widens who can do what",
        "icon": "fa-solid fa-triangle-exclamation",
        "hue": "roles"
      },
      {
        "text": "Alt text on generated images and screen-reader friendly log messages",
        "icon": "fa-solid fa-universal-access",
        "hue": "replies"
      }
    ]
  },
  "bots": [
    {
      "id": "mee6",
      "name": "MEE6",
      "url": "https://mee6.xyz",
      "checked": "2026-12-29",
      "kind": "All-in-one",
      "reach": "21 million servers (its claim)",
      "summary": "A plugin-based all-in-one bot where most plugins now come with Premium, suited to communities that want leveling, alerts and an AI bot builder.",
      "pricing": {
        "free": true,
        "tiers": [
          {
            "name": "Monthly",
            "note": "first month $5.99",
            "price": "$11.99",
            "period": "month"
          },
          {
            "name": "Yearly",
            "note": "first year $24.99; includes Bot Personalizer",
            "price": "$49.99",
            "period": "year"
          },
          {
            "name": "Lifetime",
            "note": "shown at 50% off the $89.99 list price (Christmas sale); includes Bot Personalizer",
            "price": "$44.99",
            "period": "one-time"
          }
        ],
        "note": "per server; prices seen 29 Dec 2026 (Christmas sale); 7-day refund; Bot Maker and MEE6 AI are separate plans"
      },
      "cells": {
        "mod-cmds": "p",
        "mod-warn-escalate": "p",
        "mod-temp": "p",
        "mod-cases": "p",
        "mod-automod-spam": "p",
        "mod-words": "p",
        "mod-links": "p",
        "mod-native": "n",
        "mod-ai": "n",
        "sec-raid": "n",
        "sec-nuke": "n",
        "sec-captcha": "p",
        "sec-age": "n",
        "sec-phish": "n",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "n",
        "sec-backup": "n",
        "log-msg": "p",
        "log-members": "p",
        "log-server": "p",
        "log-voice": "p",
        "log-split": "n",
        "lvl-text": "p",
        "lvl-voice": "n",
        "lvl-rewards": "p",
        "lvl-board": "p",
        "lvl-tuning": "p",
        "lvl-card": "p",
        "eco-currency": "p",
        "eco-gamble": "p",
        "eco-minigames": "p",
        "eco-rpg": "n",
        "roles-welcome": "p",
        "roles-card": "p",
        "roles-autorole": "p",
        "roles-reaction": "p",
        "roles-buttons": "p",
        "roles-temp": "n",
        "cc-basic": "p",
        "cc-script": "n",
        "cc-storage": "n",
        "cc-autoresp": "p",
        "cc-scheduled": "l",
        "cc-embed": "p",
        "cc-sticky": "n",
        "soc-twitch": "p",
        "soc-youtube": "p",
        "soc-kick": "p",
        "soc-tiktok": "p",
        "soc-reddit-rss": "l",
        "soc-x": "p",
        "soc-liverole": "p",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "n",
        "mus-spotify": "n",
        "mus-filters": "n",
        "mus-247": "n",
        "mus-playlists": "n",
        "voice-temp": "p",
        "voice-sounds": "n",
        "tix-panels": "p",
        "tix-forms": "n",
        "tix-transcripts": "p",
        "tix-modmail": "n",
        "tix-dashboard": "n",
        "com-giveaways": "p",
        "com-polls": "p",
        "com-suggestions": "p",
        "com-events": "n",
        "com-reminders": "l",
        "com-birthdays": "p",
        "com-starboard": "y",
        "com-counting": "p",
        "com-confessions": "n",
        "stat-counters": "p",
        "stat-charts": "n",
        "stat-member": "n",
        "stat-export": "n",
        "plat-dashboard": "y",
        "plat-branded": "p",
        "plat-search": "y",
        "plat-msgedit": "p",
        "plat-free": "n"
      },
      "notes": {
        "lvl-board": "part of Levels, which comes with Premium",
        "roles-card": "part of Welcome & Goodbye, which comes with Premium",
        "roles-reaction": "emoji, buttons or a dropdown; 40 on Premium",
        "cc-basic": "up to 500 on Premium",
        "cc-autoresp": "Automations: up to 50 on Premium",
        "cc-scheduled": "timed messages: 1 free, 100 on Premium",
        "cc-embed": "Embed Messages: up to 500 on Premium",
        "voice-temp": "up to 100 on Premium",
        "tix-panels": "Ticketing comes with Premium, with up to 10 panels",
        "tix-transcripts": "come with Premium",
        "eco-currency": "Economy plugin: premium only on the pricing table (store up to 300 items)",
        "eco-gamble": "roulette sits in the premium Economy plugin",
        "eco-minigames": "Bot Maker modules; adding one to a server needs a Bot Maker plan, which Premium does not include",
        "com-giveaways": "up to 100 on Premium",
        "com-birthdays": "Birthdays comes with Premium",
        "com-starboard": "up to 10 starboards, free on every server",
        "com-suggestions": "a Bot Maker module; adding one to a server needs a Bot Maker plan",
        "com-counting": "a Bot Maker module; adding one to a server needs a Bot Maker plan",
        "com-reminders": "timed messages in a channel: 1 free, 100 on Premium",
        "plat-branded": "Bot Personalizer (name, avatar, banner, bio) is premium; yearly and lifetime include it",
        "soc-twitch": "up to 300 channels on Premium",
        "mod-cmds": "15 commands, part of Moderator, which comes with Premium",
        "mod-warn-escalate": "automated actions after a number of warnings, part of Moderator, which comes with Premium",
        "mod-links": "invites and links to other sites, part of Moderator, which comes with Premium",
        "log-msg": "part of Moderator, which comes with Premium",
        "lvl-rewards": "part of Levels, which comes with Premium",
        "lvl-tuning": "XP rate, no-XP channels and roles, part of Levels, which comes with Premium",
        "roles-welcome": "Welcome & Goodbye comes with Premium",
        "roles-autorole": "part of Welcome & Goodbye, which comes with Premium",
        "soc-youtube": "up to 100 channels on Premium",
        "soc-kick": "up to 300 channels on Premium",
        "soc-tiktok": "up to 10 accounts on Premium",
        "soc-reddit-rss": "RSS: 1 feed free, 100 on Premium",
        "soc-x": "up to 75 accounts on Premium",
        "com-polls": "come with Premium",
        "stat-counters": "8 basic, 8 role and 8 social counters on Premium",
        "plat-msgedit": "Embed Messages module can edit sent embeds; the module is premium",
        "mod-temp": "/tempban and /tempmute, part of Moderator, which comes with Premium",
        "mod-cases": "/infractions, part of Moderator, which comes with Premium",
        "sec-captcha": "a picture to type back, part of Welcome & Goodbye (Premium); for servers under 500 members",
        "plat-search": "Ctrl K search of plugins, settings and modules",
        "mod-native": "its filters are its own; its page says Discord's AutoMod works separately",
        "log-split": "single logging channel for all events",
        "mod-automod-spam": "repeated text, caps, emojis, mentions, spoilers and fast posting, part of Moderator, which comes with Premium",
        "mod-words": "part of Moderator, which comes with Premium",
        "log-members": "part of Moderator, which comes with Premium",
        "log-server": "part of Moderator, which comes with Premium",
        "log-voice": "part of Moderator, which comes with Premium",
        "lvl-text": "Levels comes with Premium",
        "lvl-card": "the server's colours and background, part of Levels, which comes with Premium",
        "roles-buttons": "emoji, buttons or a dropdown; 40 on Premium",
        "soc-liverole": "part of Twitch Alerts, which comes with Premium"
      },
      "strengths": [
        "Very wide plugin list including Bluesky, Kick, TikTok, Instagram and podcast alerts",
        "Free on every server: starboards, achievements, updates for 3 games, 1 RSS feed",
        "AI Bot Maker with simulator and a module library"
      ],
      "limits": [
        "Moderation, levels, welcome messages, reaction roles, tickets, giveaways, polls and all social alerts except one RSS feed need Premium",
        "Bot Maker needs a plan of its own; Premium does not include it",
        "Verification works on servers under 500 members",
        "No music, anti-raid or anti-nuke; one log channel for all events"
      ],
      "vsCertifried": [
        "Bot Maker builds commands and mini-games from a plain-language prompt, which CertiFried does not do",
        "You can set up channels, roles and messages by asking ChatGPT or Claude",
        "Alerts for new Instagram posts"
      ],
      "dashboard": "Plugin-marketplace layout with tabbed categories, Active/Enable states and premium badges on cards; Ctrl K search; leveling page has live rank card preview and welcome editor has text and embed modes.",
      "sources": [
        "https://mee6.xyz/en",
        "https://mee6.xyz/en/premium",
        "https://mee6.xyz/en/plugins/moderation",
        "https://mee6.xyz/en/plugins/levels",
        "https://mee6.xyz/en/bot-maker",
        "https://mee6.xyz/en/ai-assistants",
        "https://mee6.xyz/en/dashboard (signed-in capture)"
      ]
    },
    {
      "id": "dyno",
      "name": "Dyno",
      "url": "https://dyno.gg",
      "kind": "All-in-one",
      "reach": "over 11.7 million servers (its claim)",
      "summary": "A moderation-first bot with a generous free tier and numeric caps, aimed at servers that want automod, tickets and custom commands before paying.",
      "pricing": {
        "free": true,
        "tiers": [
          {
            "name": "Standard",
            "note": "shown as $4.17/mo billed yearly; one server",
            "price": "$49.99",
            "period": "year"
          },
          {
            "name": "Premium",
            "note": "shown as $5.00/mo billed yearly; adds social alerts",
            "price": "$59.99",
            "period": "year"
          },
          {
            "name": "Custom",
            "note": "shown as $8.33/mo billed yearly; own branded bot",
            "price": "$99.99",
            "period": "year"
          }
        ],
        "note": "annual prices seen 30 Nov 2026 (Black Friday banner); monthly prices not captured"
      },
      "cells": {
        "mod-cmds": "y",
        "mod-warn-escalate": "l",
        "mod-temp": "y",
        "mod-cases": "y",
        "mod-automod-spam": "y",
        "mod-words": "y",
        "mod-links": "y",
        "mod-native": "n",
        "mod-ai": "n",
        "sec-raid": "n",
        "sec-nuke": "n",
        "sec-captcha": "n",
        "sec-age": "l",
        "sec-phish": "y",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "n",
        "sec-backup": "n",
        "log-msg": "l",
        "log-members": "y",
        "log-server": "y",
        "log-voice": "y",
        "log-split": "y",
        "lvl-text": "p",
        "lvl-voice": "n",
        "lvl-rewards": "p",
        "lvl-board": "p",
        "lvl-tuning": "p",
        "lvl-card": "p",
        "eco-currency": "n",
        "eco-gamble": "n",
        "eco-minigames": "n",
        "eco-rpg": "y",
        "roles-welcome": "y",
        "roles-card": "p",
        "roles-autorole": "l",
        "roles-reaction": "l",
        "roles-buttons": "l",
        "roles-temp": "y",
        "cc-basic": "l",
        "cc-script": "y",
        "cc-storage": "n",
        "cc-autoresp": "l",
        "cc-scheduled": "l",
        "cc-embed": "l",
        "cc-sticky": "n",
        "soc-twitch": "p",
        "soc-youtube": "p",
        "soc-kick": "p",
        "soc-tiktok": "p",
        "soc-reddit-rss": "p",
        "soc-x": "n",
        "soc-liverole": "n",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "n",
        "mus-spotify": "n",
        "mus-filters": "n",
        "mus-247": "n",
        "mus-playlists": "n",
        "voice-temp": "n",
        "voice-sounds": "n",
        "tix-panels": "l",
        "tix-forms": "l",
        "tix-transcripts": "y",
        "tix-modmail": "n",
        "tix-dashboard": "n",
        "com-giveaways": "l",
        "com-polls": "n",
        "com-suggestions": "n",
        "com-events": "n",
        "com-reminders": "y",
        "com-birthdays": "n",
        "com-starboard": "l",
        "com-counting": "n",
        "com-confessions": "n",
        "stat-counters": "n",
        "stat-charts": "y",
        "stat-member": "n",
        "stat-export": "n",
        "plat-dashboard": "y",
        "plat-branded": "p",
        "plat-search": "n",
        "plat-msgedit": "l",
        "plat-free": "n"
      },
      "notes": {
        "lvl-text": "Levels is paid (Standard Premium and up)",
        "lvl-rewards": "Points module with role rewards needs the Premium+ tier",
        "roles-card": "custom welcome images are premium",
        "roles-autorole": "3 free; more on paid",
        "roles-reaction": "3 menus free; more on paid",
        "cc-basic": "25 free; unlimited on paid",
        "cc-autoresp": "10 free autoresponders",
        "cc-scheduled": "1 auto message free",
        "cc-embed": "3 embeds free",
        "soc-twitch": "social alerts need the Premium plan, not Standard",
        "soc-youtube": "Premium plan",
        "soc-kick": "Premium plan",
        "soc-tiktok": "Premium plan",
        "soc-reddit-rss": "Reddit module on the Premium plan; RSS not seen",
        "tix-panels": "free; premium adds linked panels, per-user ticket limits and in-ticket messages",
        "tix-forms": "3 forms free; Premium+ adds more form fields and custom ticket buttons",
        "com-giveaways": "3 active giveaways free",
        "com-starboard": "free; advanced customisation is premium",
        "plat-branded": "Custom plan: own bot app, username, avatar, banner",
        "mod-temp": "timed punishments with /duration; /temprole for timed roles",
        "sec-captcha": "no verification module in the docs module list",
        "mod-warn-escalate": "Autopunish: 3 rules free, unlimited on paid servers",
        "sec-age": "Autoban account-age rule: 1 per rule type free, unlimited paid; max threshold 14 days",
        "sec-raid": "manual /lockdown command only; no raid detection",
        "log-msg": "message edit/delete logged; cache holds 10 messages per channel free, 100 on premium",
        "log-split": "a log channel can be set per log event",
        "lvl-board": "Levels is a paid module; public leaderboard page at dyno.gg/leaderboard",
        "lvl-tuning": "Levels is paid: server rate, boosted channels and roles, ignored channels and roles",
        "lvl-card": "Levels is paid; profile background changes come via the Battle Pass",
        "eco-rpg": "Dyno Battles card game with /battle and /deck",
        "roles-buttons": "reaction roles support buttons and dropdowns; 3 menus free, unlimited paid",
        "roles-temp": "/temprole assigns a role for a limited time",
        "cc-script": "custom commands with advanced variables; 25 free, unlimited paid; no loops or conditions documented",
        "tix-transcripts": "transcripts listed as a core Tickets feature",
        "stat-charts": "Stats dashboard with charts and top lists over any time range",
        "plat-msgedit": "Message Embedder embeds are saved in the dashboard and can be edited; 3 free"
      },
      "strengths": [
        "Free tier lists exact caps (25 custom commands, 3 reaction-role menus, 10 autoresponders)",
        "Granular automod with several rules per filter, plus free logging, tickets with transcripts, temp roles and stats charts",
        "Server listing with voting and a card game"
      ],
      "limits": [
        "Leveling, leaderboard and rank cards are premium only",
        "Social alerts need the mid tier and cover five platforms",
        "No music, captcha, anti-nuke, polls, suggestions, birthdays or counters",
        "Prefix commands removed; slash only"
      ],
      "vsCertifried": [
        "Per-filter automod with several rules per filter is more granular in its setup",
        "Public server listing with voting is a discovery tool CertiFried does not offer"
      ],
      "dashboard": "Not seen (login/Cloudflare check). The docs list modules in groups and the account page links to Arcade, Battle Pass, Premium and Custom Bots.",
      "sources": [
        "https://dyno.gg",
        "https://dyno.gg/premium",
        "https://docs.dyno.gg/commands",
        "https://docs.dyno.gg/modules/automod"
      ]
    },
    {
      "id": "carl-bot",
      "name": "Carl-bot",
      "url": "https://carl.gg",
      "kind": "All-in-one",
      "reach": null,
      "summary": "A modular bot known for reaction roles, logging and automod, run through a dashboard, suited to servers that want mod tools and role menus on a Patreon premium.",
      "pricing": {
        "free": true,
        "tiers": [
          {
            "name": "Premium",
            "note": "sold through Patreon or the Discord store; price not seen",
            "price": "",
            "period": ""
          }
        ],
        "note": "tier prices not visible without login; prices not seen 30 Nov 2026"
      },
      "cells": {
        "mod-cmds": "y",
        "mod-warn-escalate": "y",
        "mod-temp": "y",
        "mod-cases": "y",
        "mod-automod-spam": "y",
        "mod-words": "y",
        "mod-links": "y",
        "mod-native": "n",
        "mod-ai": "n",
        "sec-raid": "n",
        "sec-nuke": "n",
        "sec-captcha": "n",
        "sec-age": "n",
        "sec-phish": "n",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "n",
        "sec-backup": "n",
        "log-msg": "y",
        "log-members": "y",
        "log-server": "y",
        "log-voice": "y",
        "log-split": "y",
        "lvl-text": "p",
        "lvl-voice": "p",
        "lvl-rewards": "p",
        "lvl-board": "n",
        "lvl-tuning": "p",
        "lvl-card": "p",
        "eco-currency": "n",
        "eco-gamble": "n",
        "eco-minigames": "y",
        "eco-rpg": "n",
        "roles-welcome": "y",
        "roles-card": "n",
        "roles-autorole": "y",
        "roles-reaction": "y",
        "roles-buttons": "n",
        "roles-temp": "y",
        "cc-basic": "y",
        "cc-script": "l",
        "cc-storage": "n",
        "cc-autoresp": "y",
        "cc-scheduled": "y",
        "cc-embed": "y",
        "cc-sticky": "p",
        "soc-twitch": "l",
        "soc-youtube": "l",
        "soc-kick": "n",
        "soc-tiktok": "n",
        "soc-reddit-rss": "n",
        "soc-x": "n",
        "soc-liverole": "n",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "n",
        "mus-spotify": "n",
        "mus-filters": "n",
        "mus-247": "n",
        "mus-playlists": "n",
        "voice-temp": "n",
        "voice-sounds": "n",
        "tix-panels": "n",
        "tix-forms": "n",
        "tix-transcripts": "n",
        "tix-modmail": "n",
        "tix-dashboard": "n",
        "com-giveaways": "n",
        "com-polls": "y",
        "com-suggestions": "y",
        "com-events": "n",
        "com-reminders": "y",
        "com-birthdays": "p",
        "com-starboard": "y",
        "com-counting": "n",
        "com-confessions": "n",
        "stat-counters": "n",
        "stat-charts": "n",
        "stat-member": "n",
        "stat-export": "n",
        "plat-dashboard": "y",
        "plat-branded": "p",
        "plat-search": "n",
        "plat-msgedit": "n",
        "plat-free": "n"
      },
      "notes": {
        "lvl-text": "Levels page is Patron-only",
        "lvl-card": "level card options are inside the premium Levels page",
        "lvl-tuning": "blacklists are part of premium Levels",
        "cc-script": "tags support partial tagscript variables; depth not confirmed",
        "cc-sticky": "Sticky Messages sits in the premium group",
        "com-birthdays": "birthday message, time and role are premium",
        "soc-twitch": "1 channel free, 5 with premium",
        "plat-branded": "Personalize (custom avatar and banner) is premium",
        "mod-automod-spam": "spam rate for messages, attachments, mentions, caps; drama-channel voting is premium",
        "mod-temp": "tempmute and tempban punishments",
        "roles-temp": "timed roles and sticky roles listed",
        "mod-warn-escalate": "warn threshold with automatic punishment",
        "roles-welcome": "farewell channel is premium",
        "lvl-voice": "part of the premium-only levels module; voice XP toggle",
        "lvl-rewards": "part of the premium-only levels module",
        "soc-youtube": "free: 5 channels; premium: 20",
        "sec-raid": "manual /lockdown server only; no automatic raid detection",
        "lvl-board": "leaderboard is an in-Discord command, no web page seen",
        "mod-cases": "warn list with case ids, user notes and a modlog channel",
        "eco-minigames": "TopRoll dice game and 8ball; no trivia",
        "cc-scheduled": "autofeeds and repeating reminders"
      },
      "strengths": [
        "Detailed logging with per-category channels and per-event toggles",
        "Reaction roles, autoroles, sticky and timed roles",
        "Open-source docs with published XP formulas"
      ],
      "limits": [
        "Levels, voice link, sticky messages and personalisation are premium",
        "No anti-raid, anti-nuke, phishing or verification tools; only manual lockdown",
        "No tickets, music, economy or counters",
        "Alerts cover only Twitch, YouTube and free-game deals; Premium bought through Patreon"
      ],
      "vsCertifried": [
        "Specialist depth in reaction-role and logging setup, built over many years",
        "Defer punishment sends cases to a drama channel for moderator votes"
      ],
      "dashboard": "Bootstrap-style panel with collapsible sidebar groups; each setting card saves separately; embed builder with live preview and JSON import; premium items tagged in the sidebar.",
      "sources": [
        "https://docs.carl.gg",
        "https://carl.gg/premium",
        "https://carl.gg/servers (signed-in capture)"
      ]
    },
    {
      "id": "probot",
      "name": "ProBot",
      "url": "https://probot.io",
      "kind": "All-in-one",
      "reach": "over 10.2 million servers (its claim)",
      "summary": "A multipurpose bot known for welcome images, logs and a cross-server credits and profile layer, suited to mid-size servers.",
      "pricing": {
        "free": true,
        "tiers": [
          {
            "name": "Premium Tier 1",
            "note": "$5/mo or $3.33/mo billed yearly",
            "price": "$40",
            "period": "year"
          },
          {
            "name": "Premium Tier 2",
            "note": "$10/mo or $6.67/mo billed yearly; adds Custom Bot and anti-raid focus",
            "price": "$80",
            "period": "year"
          },
          {
            "name": "Membership (per user)",
            "note": "Silver $30, Gold $60, Diamond $180; profile and credit perks, not server features",
            "price": "$30-$180",
            "period": "year"
          }
        ],
        "note": "prices seen 30 Nov 2026 (Black Friday banner); premium bot is transferable between servers"
      },
      "cells": {
        "mod-cmds": "y",
        "mod-warn-escalate": "n",
        "mod-temp": "y",
        "mod-cases": "y",
        "mod-automod-spam": "y",
        "mod-words": "y",
        "mod-links": "y",
        "mod-native": "l",
        "mod-ai": "n",
        "sec-raid": "p",
        "sec-nuke": "p",
        "sec-captcha": "n",
        "sec-age": "p",
        "sec-phish": "n",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "n",
        "sec-backup": "n",
        "log-msg": "y",
        "log-members": "y",
        "log-server": "y",
        "log-voice": "l",
        "log-split": "y",
        "lvl-text": "p",
        "lvl-voice": "p",
        "lvl-rewards": "p",
        "lvl-board": "p",
        "lvl-tuning": "p",
        "lvl-card": "p",
        "eco-currency": "n",
        "eco-gamble": "n",
        "eco-minigames": "n",
        "eco-rpg": "n",
        "roles-welcome": "y",
        "roles-card": "y",
        "roles-autorole": "y",
        "roles-reaction": "l",
        "roles-buttons": "y",
        "roles-temp": "n",
        "cc-basic": "n",
        "cc-script": "n",
        "cc-storage": "n",
        "cc-autoresp": "y",
        "cc-scheduled": "n",
        "cc-embed": "y",
        "cc-sticky": "n",
        "soc-twitch": "p",
        "soc-youtube": "p",
        "soc-kick": "y",
        "soc-tiktok": "n",
        "soc-reddit-rss": "y",
        "soc-x": "n",
        "soc-liverole": "n",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "n",
        "mus-spotify": "n",
        "mus-filters": "n",
        "mus-247": "n",
        "mus-playlists": "n",
        "voice-temp": "y",
        "voice-sounds": "n",
        "tix-panels": "p",
        "tix-forms": "p",
        "tix-transcripts": "p",
        "tix-modmail": "n",
        "tix-dashboard": "p",
        "com-giveaways": "n",
        "com-polls": "n",
        "com-suggestions": "n",
        "com-events": "n",
        "com-reminders": "n",
        "com-birthdays": "n",
        "com-starboard": "l",
        "com-counting": "n",
        "com-confessions": "n",
        "stat-counters": "p",
        "stat-charts": "n",
        "stat-member": "p",
        "stat-export": "n",
        "plat-dashboard": "y",
        "plat-branded": "p",
        "plat-search": "n",
        "plat-msgedit": "y",
        "plat-free": "n"
      },
      "notes": {
        "mod-native": "some detection delegated to Discord AutoMod rules; repeated-messages detection is Tier 2",
        "sec-raid": "Anti-Raid needs Tier 1 or Tier 2; detects joins by account age within a time window, then mutes or bans",
        "sec-nuke": "VIP Protection module is premium",
        "sec-age": "anti-raid works on account-age thresholds; premium",
        "log-voice": "voice moved and disconnected logs need Tier 2",
        "lvl-text": "Leveling System tagged premium in the dashboard",
        "roles-reaction": "reaction, button and dropdown menus; multiple roles per menu is premium",
        "com-starboard": "free; custom emoji is premium",
        "tix-panels": "Tickets tagged premium",
        "soc-twitch": "Twitch tagged premium",
        "soc-youtube": "YouTube tagged premium",
        "stat-counters": "Statistics tagged premium",
        "plat-branded": "Custom Bot is Tier 2",
        "mod-automod-spam": "spam, duplicates, caps, emoji, mentions free; repeated messages Tier 2",
        "log-members": "executioner shown in logs is Tier 1",
        "lvl-board": "public top-100 leaderboards exist; per-server web board tier not confirmed",
        "soc-kick": "Kick page in the dashboard carries no premium tag; free limit not shown",
        "soc-reddit-rss": "Reddit alerts page carries no premium tag; no RSS module",
        "mod-temp": "/timeout lifts itself; anti-raid mute or ban takes a duration",
        "mod-cases": "/warnings lists a member's warnings and the dashboard has a Mod Actions page; no case numbers",
        "mod-warn-escalate": "warn command has no automatic punishment ladder",
        "stat-member": "/rank and /top show text and voice XP, but they belong to the premium Leveling System",
        "plat-msgedit": "Embed Messages tool has an Edit a Sent Message button",
        "sec-quarantine": "anti-raid actions are none, mute or ban only",
        "lvl-voice": "Leveling System tagged premium",
        "lvl-rewards": "Leveling System tagged premium (level roles)",
        "lvl-tuning": "Leveling System tagged premium (multipliers, no-XP lists)",
        "lvl-card": "Leveling System tagged premium (rank card)",
        "tix-forms": "Tickets tagged premium; form settings in the Tickets docs",
        "tix-transcripts": "Tickets tagged premium",
        "tix-dashboard": "Tickets tagged premium; staff manage, claim and close from the dashboard"
      },
      "strengths": [
        "Wide log list (about 27 events) with a colour per event",
        "Welcome image cards and self-assignable roles with buttons and menus",
        "Cross-server credits, reputation and profile layer"
      ],
      "limits": [
        "Anti-raid, tickets, leveling, stats and Twitch/YouTube alerts are premium",
        "No server-level economy, giveaways, polls, reminders or music",
        "No custom commands or warning escalation",
        "Pricing page repeats bullets so tier differences are unclear"
      ],
      "vsCertifried": [
        "Account-wide credits, reputation and profile cards work across every server, which CertiFried does not offer"
      ],
      "dashboard": "Discord-style dark panel with a server icon rail, green status dots and premium tags per module; one unsaved-changes bar; account side has credits store and leaderboards.",
      "sources": [
        "https://probot.io",
        "https://probot.io/premium",
        "https://docs.probot.io",
        "https://probot.io/dashboard (signed-in capture)"
      ]
    },
    {
      "id": "arcane",
      "name": "Arcane",
      "url": "https://arcane.bot",
      "kind": "Leveling",
      "reach": "3.1 million servers (its claim)",
      "summary": "A leveling-first bot with strong voice XP, role rewards and a custom-bot add-on, aimed at servers that want XP systems with tight free limits.",
      "pricing": {
        "free": true,
        "tiers": [
          {
            "name": "Premium monthly",
            "note": "Black Friday: $3.50 for the first 2 months",
            "price": "$7",
            "period": "month"
          },
          {
            "name": "Premium yearly",
            "note": "Black Friday: $65 for the first year",
            "price": "$75",
            "period": "year"
          }
        ],
        "note": "per server, transferable once; prices seen 30 Nov 2026; sale purchases non-refundable; Voice XP needs the separate premium bot"
      },
      "cells": {
        "mod-cmds": "y",
        "mod-warn-escalate": "n",
        "mod-temp": "y",
        "mod-cases": "y",
        "mod-automod-spam": "y",
        "mod-words": "y",
        "mod-links": "y",
        "mod-native": "y",
        "mod-ai": "n",
        "sec-raid": "n",
        "sec-nuke": "n",
        "sec-captcha": "n",
        "sec-age": "n",
        "sec-phish": "n",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "n",
        "sec-backup": "n",
        "log-msg": "l",
        "log-members": "y",
        "log-server": "y",
        "log-voice": "l",
        "log-split": "y",
        "lvl-text": "y",
        "lvl-voice": "p",
        "lvl-rewards": "l",
        "lvl-board": "y",
        "lvl-tuning": "l",
        "lvl-card": "l",
        "eco-currency": "n",
        "eco-gamble": "n",
        "eco-minigames": "n",
        "eco-rpg": "n",
        "roles-welcome": "y",
        "roles-card": "p",
        "roles-autorole": "l",
        "roles-reaction": "l",
        "roles-buttons": "n",
        "roles-temp": "n",
        "cc-basic": "l",
        "cc-script": "l",
        "cc-storage": "n",
        "cc-autoresp": "l",
        "cc-scheduled": "n",
        "cc-embed": "l",
        "cc-sticky": "n",
        "soc-twitch": "n",
        "soc-youtube": "l",
        "soc-kick": "n",
        "soc-tiktok": "n",
        "soc-reddit-rss": "n",
        "soc-x": "n",
        "soc-liverole": "n",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "n",
        "mus-spotify": "n",
        "mus-filters": "n",
        "mus-247": "n",
        "mus-playlists": "n",
        "voice-temp": "n",
        "voice-sounds": "n",
        "tix-panels": "n",
        "tix-forms": "n",
        "tix-transcripts": "n",
        "tix-modmail": "n",
        "tix-dashboard": "n",
        "com-giveaways": "n",
        "com-polls": "n",
        "com-suggestions": "n",
        "com-events": "n",
        "com-reminders": "n",
        "com-birthdays": "n",
        "com-starboard": "n",
        "com-counting": "n",
        "com-confessions": "n",
        "stat-counters": "l",
        "stat-charts": "n",
        "stat-member": "n",
        "stat-export": "n",
        "plat-dashboard": "y",
        "plat-branded": "p",
        "plat-search": "n",
        "plat-msgedit": "n",
        "plat-free": "n"
      },
      "notes": {
        "log-msg": "message logs kept 1 hour free, 12 hours premium; fast delivery is premium",
        "log-voice": "advanced voice logs are premium",
        "lvl-voice": "Voice XP needs the premium bot app on the server",
        "lvl-rewards": "15 role rewards free, unlimited premium; 1 role per level free, 3 premium",
        "lvl-tuning": "1 role booster and 1 channel booster free; unlimited premium",
        "lvl-card": "server default card is free; rank card backgrounds are premium",
        "roles-card": "custom welcome background and colours are premium",
        "roles-autorole": "1 auto role free, 10 premium (features page says up to 5)",
        "roles-reaction": "10 free, 100 premium",
        "cc-basic": "5 free, 100 premium",
        "cc-script": "advanced tag system with logic statements; same command limit",
        "cc-autoresp": "auto responders sit inside the custom command limit",
        "soc-youtube": "YouTube only; site table says 24 free and 54 premium, dashboard showed a cap of 2 on the server seen",
        "stat-counters": "3 free, unlimited premium",
        "plat-branded": "Bot Customizer: name, avatar, banner, about me",
        "lvl-board": "web leaderboard with vanity link; weekly and monthly boards",
        "mod-temp": "default ban and mute times are set in the moderation page",
        "sec-captcha": "verification is handled by partner bot Captcha.bot, not Arcane",
        "mod-native": "auto moderation is built on Discord AutoMod",
        "mod-cases": "/case view, modify, delete and view_user",
        "cc-embed": "embed tags in custom commands and level-up messages, no visual builder seen; some advanced tags need premium",
        "cc-storage": "docs say tag storage lives only for one execution; persistent storage not offered yet",
        "mod-warn-escalate": "/warn exists; no automatic escalation documented"
      },
      "strengths": [
        "Voice XP with AFK, mute, deaf and idle filtering, plus reaction XP",
        "Free-vs-premium table with exact numbers",
        "Web leaderboard with vanity link and weekly or monthly recaps"
      ],
      "limits": [
        "Free limits are tight (5 custom commands, 3 counters, 1-hour message logs)",
        "Voice XP needs a separate premium bot",
        "No tickets, giveaways, economy, music or anti-raid",
        "Only YouTube among stream alerts"
      ],
      "vsCertifried": [
        "Weekly and monthly leaderboards next to the all-time one"
      ],
      "dashboard": "One-page plugin grid with Manage buttons and X/Y used counters showing free limits; New and Beta badges; test button on level-up message; no search or setup wizard.",
      "sources": [
        "https://arcane.bot",
        "https://arcane.bot/premium",
        "https://docs.arcane.bot",
        "https://arcane.bot/dashboard (signed-in capture)"
      ]
    },
    {
      "id": "sapphire",
      "name": "Sapphire",
      "url": "https://sapph.xyz",
      "kind": "All-in-one",
      "reach": "1,909,700 servers (its claim)",
      "summary": "A free multipurpose bot centered on moderation, logging and a message editor, with optional paid limit and branding add-ons, suited to servers that need moderation and logs without leveling.",
      "pricing": {
        "free": true,
        "tiers": [
          {
            "name": "Limit Increase",
            "note": "per server; $35.88/yr shown; sets feature limits to unlimited",
            "price": "$2.99",
            "period": "month"
          },
          {
            "name": "Custom Branding",
            "note": "tiered by server size; name, avatar, status, about me, webhook-free logs",
            "price": "€5+",
            "period": "month"
          }
        ],
        "note": "every feature is free; paid items are add-ons; prices seen 30 Nov 2026; single-limit raises can be requested free in the support server"
      },
      "cells": {
        "mod-cmds": "y",
        "mod-warn-escalate": "y",
        "mod-temp": "y",
        "mod-cases": "y",
        "mod-automod-spam": "y",
        "mod-words": "y",
        "mod-links": "y",
        "mod-native": "y",
        "mod-ai": "l",
        "sec-raid": "n",
        "sec-nuke": "n",
        "sec-captcha": "n",
        "sec-age": "y",
        "sec-phish": "n",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "n",
        "sec-backup": "n",
        "log-msg": "y",
        "log-members": "y",
        "log-server": "y",
        "log-voice": "y",
        "log-split": "y",
        "lvl-text": "n",
        "lvl-voice": "n",
        "lvl-rewards": "n",
        "lvl-board": "n",
        "lvl-tuning": "n",
        "lvl-card": "n",
        "eco-currency": "n",
        "eco-gamble": "n",
        "eco-minigames": "n",
        "eco-rpg": "n",
        "roles-welcome": "y",
        "roles-card": "n",
        "roles-autorole": "y",
        "roles-reaction": "y",
        "roles-buttons": "y",
        "roles-temp": "n",
        "cc-basic": "y",
        "cc-script": "n",
        "cc-storage": "n",
        "cc-autoresp": "y",
        "cc-scheduled": "y",
        "cc-embed": "y",
        "cc-sticky": "y",
        "soc-twitch": "y",
        "soc-youtube": "y",
        "soc-kick": "n",
        "soc-tiktok": "y",
        "soc-reddit-rss": "n",
        "soc-x": "n",
        "soc-liverole": "n",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "n",
        "mus-spotify": "n",
        "mus-filters": "n",
        "mus-247": "n",
        "mus-playlists": "n",
        "voice-temp": "n",
        "voice-sounds": "n",
        "tix-panels": "n",
        "tix-forms": "n",
        "tix-transcripts": "n",
        "tix-modmail": "n",
        "tix-dashboard": "n",
        "com-giveaways": "n",
        "com-polls": "n",
        "com-suggestions": "n",
        "com-events": "n",
        "com-reminders": "n",
        "com-birthdays": "n",
        "com-starboard": "n",
        "com-counting": "n",
        "com-confessions": "n",
        "stat-counters": "n",
        "stat-charts": "n",
        "stat-member": "n",
        "stat-export": "n",
        "plat-dashboard": "y",
        "plat-branded": "p",
        "plat-search": "y",
        "plat-msgedit": "y",
        "plat-free": "n"
      },
      "notes": {
        "mod-ai": "AI AutoMod scans 10 messages per server per minute on free; Limit Increase raises it",
        "plat-branded": "Custom Branding from EUR 5/month, tiered by server size",
        "log-split": "webhook-free logs need Custom Branding",
        "log-members": "80+ log types in total; global user update logs need Custom Branding",
        "mod-native": "adds actions on top of Discord AutoMod",
        "sec-age": "Join Guard checks account age, creation date, default avatar and generated names",
        "cc-embed": "message editor with embeds, buttons and select menus is used for every bot message",
        "cc-scheduled": "schedule templates at an interval or date",
        "sec-raid": "Join Guard screens new accounts by age, avatar and name; no join-rate detection",
        "mod-automod-spam": "Advanced AutoMod has 10+ modules; the spam, caps and mention modules were not itemised",
        "mod-warn-escalate": "automod Warns rule acts when a user is warned too often",
        "soc-linkedroles": "Role Connections only chains roles; not Twitch Linked Roles",
        "plat-msgedit": "Messages module: templates can be edited and sent; dashboard search bar finds any page",
        "cc-sticky": "sticky messages exist (logging has a sticky ignore toggle)"
      },
      "strengths": [
        "Whole bot is free; limits can be lifted for $2.99/month",
        "80+ log types with every log message editable",
        "AI AutoMod with per-category sensitivity and a send-to-moderator action",
        "One message editor for templates, components and kits"
      ],
      "limits": [
        "No leveling, economy, tickets, music, giveaways or counters",
        "Stream alerts limited to Twitch, YouTube and TikTok",
        "AI AutoMod throttled on free; logs without webhooks need Custom Branding"
      ],
      "vsCertifried": [
        "Message Kits and a single editor for every default bot message give uniform branding",
        "Join Guard combines several conditions with graded actions"
      ],
      "dashboard": "Not seen (login); the bot was not installed on any server available to the grader. Docs say every feature can be managed from the dashboard.",
      "sources": [
        "https://sapph.xyz",
        "https://sapph.xyz/limit-increase",
        "https://sapph.xyz/custom-branding",
        "https://docs.sapph.xyz"
      ]
    },
    {
      "id": "flavibot",
      "name": "FlaviBot",
      "url": "https://flavibot.xyz",
      "kind": "All-in-one",
      "reach": "2,156,304 servers (its claim)",
      "summary": "A wide modular bot with music, leveling, economy, tickets and an AI module builder, where nearly every module is free with numeric caps that rise by tier.",
      "pricing": {
        "free": true,
        "tiers": [
          {
            "name": "Silver",
            "note": "2 premium servers",
            "price": "€3.99",
            "period": "month"
          },
          {
            "name": "Gold",
            "note": "4 premium servers; per-server bot profile",
            "price": "€5.99",
            "period": "month"
          },
          {
            "name": "Platinum",
            "note": "6 premium servers and 1 fully custom bot",
            "price": "€9.99",
            "period": "month"
          }
        ],
        "note": "prices seen 30 Nov 2026; yearly (-17%) and lifetime options exist but their prices were not captured; 14-day refund"
      },
      "cells": {
        "mod-cmds": "y",
        "mod-warn-escalate": "y",
        "mod-temp": "y",
        "mod-cases": "y",
        "mod-automod-spam": "y",
        "mod-words": "y",
        "mod-links": "n",
        "mod-native": "y",
        "mod-ai": "n",
        "sec-raid": "y",
        "sec-nuke": "n",
        "sec-captcha": "n",
        "sec-age": "n",
        "sec-phish": "n",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "n",
        "sec-backup": "l",
        "log-msg": "l",
        "log-members": "l",
        "log-server": "l",
        "log-voice": "l",
        "log-split": "l",
        "lvl-text": "y",
        "lvl-voice": "y",
        "lvl-rewards": "l",
        "lvl-board": "y",
        "lvl-tuning": "l",
        "lvl-card": "y",
        "eco-currency": "y",
        "eco-gamble": "y",
        "eco-minigames": "y",
        "eco-rpg": "n",
        "roles-welcome": "y",
        "roles-card": "y",
        "roles-autorole": "y",
        "roles-reaction": "l",
        "roles-buttons": "l",
        "roles-temp": "n",
        "cc-basic": "l",
        "cc-script": "l",
        "cc-storage": "l",
        "cc-autoresp": "l",
        "cc-scheduled": "l",
        "cc-embed": "l",
        "cc-sticky": "y",
        "soc-twitch": "y",
        "soc-youtube": "y",
        "soc-kick": "y",
        "soc-tiktok": "n",
        "soc-reddit-rss": "y",
        "soc-x": "n",
        "soc-liverole": "n",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "y",
        "mus-spotify": "y",
        "mus-filters": "p",
        "mus-247": "p",
        "mus-playlists": "l",
        "voice-temp": "y",
        "voice-sounds": "n",
        "tix-panels": "l",
        "tix-forms": "n",
        "tix-transcripts": "y",
        "tix-modmail": "n",
        "tix-dashboard": "y",
        "com-giveaways": "l",
        "com-polls": "n",
        "com-suggestions": "y",
        "com-events": "y",
        "com-reminders": "y",
        "com-birthdays": "y",
        "com-starboard": "y",
        "com-counting": "y",
        "com-confessions": "n",
        "stat-counters": "y",
        "stat-charts": "l",
        "stat-member": "l",
        "stat-export": "p",
        "plat-dashboard": "y",
        "plat-branded": "p",
        "plat-search": "y",
        "plat-msgedit": "l",
        "plat-free": "n"
      },
      "notes": {
        "sec-backup": "backups of channels, roles, permissions and settings; weekly automatic backup is premium",
        "sec-raid": "Raid Protection pauses DMs and invites via Discord incident actions; no join-rate detection",
        "log-msg": "1 log channel free; 5, 10 and 15 on the tiers",
        "log-members": "1 log channel free; more on tiers",
        "log-server": "1 log channel free; more on tiers",
        "log-voice": "1 log channel free; more on tiers",
        "log-split": "one log channel free, 5/10/15 on tiers",
        "lvl-rewards": "3 role rewards free, then 10, 25, 50 by tier",
        "lvl-tuning": "per-role multipliers listed; custom XP rate is premium",
        "roles-reaction": "role menus: 3 free, then 10, 25, unlimited by tier",
        "cc-basic": "10 free, then 30, 60, 150 by tier",
        "cc-script": "Studio and AI builder for custom modules; AI builder from Silver",
        "cc-autoresp": "5 free, then 30, 60, 150",
        "cc-scheduled": "minimum interval 1 hour free, 1 minute on Platinum",
        "cc-embed": "3 saved embeds free in the dashboard",
        "mus-filters": "audio filters are premium",
        "mus-247": "24/7 mode is premium",
        "mus-playlists": "3 saved playlists free, unlimited on paid",
        "tix-panels": "1 panel free, then 3, 5, 20 by tier",
        "com-giveaways": "5 concurrent giveaways free, then 25, 50, unlimited; templates, bonus entries and analytics are premium",
        "stat-charts": "advanced server stats need Silver or above",
        "plat-branded": "Gold: per-server bot profile; Platinum: own bot application",
        "soc-twitch": "dashboard showed 25 feeds per platform on the server seen; tier raise not captured",
        "soc-youtube": "same 25 feed cap per platform",
        "soc-kick": "same 25 feed cap per platform",
        "soc-reddit-rss": "Reddit posts feed; generic RSS not confirmed",
        "mod-automod-spam": "through managed Discord AutoMod rules and a spam blocker template",
        "mod-native": "manages Discord AutoMod rules; rules can issue warns that feed escalation",
        "tix-dashboard": "staff can reply through a shareable dashboard link",
        "mod-temp": "tempban and timeouts lift themselves; mutes are Discord timeouts",
        "mod-links": "no dedicated link or invite filter; only via a custom regex rule in the Discord AutoMod manager",
        "roles-buttons": "role menus (up to 25 roles each): 3 free, 10, 25, unlimited by tier",
        "cc-storage": "Data Store variables: 50 free, 300, 800, 2000 by tier",
        "stat-member": "server stats by messages, voice and members; per-member data through /rank and profile stats; advanced stats from Silver",
        "stat-export": "CSV export seen only for giveaway analytics (premium); settings export is not stats",
        "plat-msgedit": "Embed Messages and Automated Messages are edited in the dashboard; 3 embed messages free",
        "tix-forms": "ticket opening has no question form; standalone Forms exist (3 free)"
      },
      "strengths": [
        "Very wide module list with a clear numeric compare table per tier",
        "Music with web player, radio mode and many sources",
        "AI builder and Studio for custom modules, plus an MCP server for AI apps",
        "Backups, permissions audit and metric watches"
      ],
      "limits": [
        "Free caps are low (1 ticket panel, 3 role rewards, 10 custom commands)",
        "24/7 mode, filters, custom bot and extra giveaway tools are paid",
        "No anti-nuke, captcha or TikTok and X alerts seen",
        "51 modules can overwhelm setup"
      ],
      "vsCertifried": [
        "Full music stack: web player, radio mode, smart routing between its bots and a Discord Activity",
        "An AI builder, and a link that lets AI assistants manage the server"
      ],
      "dashboard": "Single-page dashboard with Ctrl K search, grouped sidebar, per-module usage counters, Related commands footers, New and Beta badges and an Ask AI assistant; AutoMod template marketplace.",
      "sources": [
        "https://flavibot.xyz",
        "https://flavibot.xyz/premium",
        "https://flavibot.xyz/features",
        "https://flavibot.xyz/dashboard (signed-in capture)"
      ]
    },
    {
      "id": "yagpdb",
      "name": "YAGPDB",
      "url": "https://yagpdb.xyz",
      "checked": "2026-12-29",
      "kind": "Scripting",
      "reach": "3,580,523 servers (counter on its homepage)",
      "summary": "An open-source general-purpose bot with a Go-template scripting language for custom commands and high free limits, suited to technical admins.",
      "pricing": {
        "free": true,
        "tiers": [
          {
            "name": "Premium",
            "note": "billed through Discord or Patreon; dollar amounts not shown on the pages read",
            "price": "",
            "period": ""
          }
        ],
        "note": "price not shown on its site (looked again 29 Dec 2026); docs call premium a support perk; limits table lists free versus premium"
      },
      "cells": {
        "mod-cmds": "y",
        "mod-warn-escalate": "y",
        "mod-temp": "y",
        "mod-cases": "y",
        "mod-automod-spam": "l",
        "mod-words": "l",
        "mod-links": "l",
        "mod-native": "n",
        "mod-ai": "n",
        "sec-raid": "n",
        "sec-nuke": "n",
        "sec-captcha": "y",
        "sec-age": "y",
        "sec-phish": "n",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "n",
        "sec-backup": "n",
        "log-msg": "l",
        "log-members": "n",
        "log-server": "n",
        "log-voice": "n",
        "log-split": "n",
        "lvl-text": "n",
        "lvl-voice": "n",
        "lvl-rewards": "n",
        "lvl-board": "n",
        "lvl-tuning": "n",
        "lvl-card": "n",
        "eco-currency": "n",
        "eco-gamble": "n",
        "eco-minigames": "y",
        "eco-rpg": "n",
        "roles-welcome": "y",
        "roles-card": "n",
        "roles-autorole": "l",
        "roles-reaction": "y",
        "roles-buttons": "y",
        "roles-temp": "n",
        "cc-basic": "l",
        "cc-script": "l",
        "cc-storage": "l",
        "cc-autoresp": "l",
        "cc-scheduled": "l",
        "cc-embed": "y",
        "cc-sticky": "n",
        "soc-twitch": "l",
        "soc-youtube": "l",
        "soc-kick": "n",
        "soc-tiktok": "n",
        "soc-reddit-rss": "l",
        "soc-x": "n",
        "soc-liverole": "y",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "n",
        "mus-spotify": "n",
        "mus-filters": "n",
        "mus-247": "n",
        "mus-playlists": "n",
        "voice-temp": "n",
        "voice-sounds": "l",
        "tix-panels": "y",
        "tix-forms": "n",
        "tix-transcripts": "y",
        "tix-modmail": "n",
        "tix-dashboard": "n",
        "com-giveaways": "n",
        "com-polls": "y",
        "com-suggestions": "n",
        "com-events": "y",
        "com-reminders": "y",
        "com-birthdays": "n",
        "com-starboard": "n",
        "com-counting": "n",
        "com-confessions": "n",
        "stat-counters": "n",
        "stat-charts": "n",
        "stat-member": "n",
        "stat-export": "n",
        "plat-dashboard": "y",
        "plat-branded": "p",
        "plat-search": "n",
        "plat-msgedit": "y",
        "plat-free": "n"
      },
      "notes": {
        "mod-automod-spam": "25 automod rules free, 150 on premium",
        "mod-words": "25 automod rules free, 150 on premium",
        "mod-links": "25 automod rules free, 150 on premium",
        "log-msg": "message log cache 1 hour free, 12 hours premium",
        "cc-basic": "100 free, 500 premium",
        "cc-script": "Go templates: 1M operations free, 2.5M premium; 10k character commands free, 20k premium",
        "cc-storage": "built-in database: 50 rows per member free, 500 premium",
        "cc-autoresp": "several trigger types free; edit triggers premium; counts inside the 100 command limit",
        "cc-scheduled": "interval triggers and reminders; inside the command limit",
        "soc-twitch": "5 feeds free, 25 premium; custom announcements premium",
        "soc-youtube": "10 free, 250 premium",
        "soc-reddit-rss": "Reddit 20 free, 1000 premium; RSS 5 free, 25 premium; Reddit filters are premium",
        "voice-sounds": "soundboard 50 sounds free, 250 premium",
        "plat-branded": "custom avatar and banner per server is premium",
        "roles-autorole": "1 autorole free, 5 on premium; giving it to existing members is premium",
        "log-members": "logging is message-log centric; no per-event audit categories seen",
        "tix-panels": "tickets as private threads are premium",
        "tix-transcripts": "transcript channel in ticket settings",
        "roles-buttons": "role menus; button menus not confirmed",
        "plat-msgedit": "Message Creator can load and edit an existing bot message",
        "eco-minigames": "trivia, Cards Against Humanity (10 custom packs premium) and fun commands",
        "sec-captcha": "verification page with link; kick after N unverified minutes",
        "mod-cases": "warnings list/edit/delete per user plus a mod log channel",
        "sec-age": "advanced automod has an account-age-above condition; verification flags alt accounts",
        "tix-forms": "opening message only, no question form"
      },
      "strengths": [
        "Go-template scripting with a per-member database and many trigger types",
        "Published free-versus-premium limit table",
        "Open source and self-hostable",
        "Quick Setup wizard"
      ],
      "limits": [
        "No leveling or XP, economy, music or per-event logging",
        "Premium price not shown publicly; Discord and Patreon slots do not transfer",
        "Docs are marked work in progress; text commands for built-ins discontinued"
      ],
      "vsCertifried": [
        "Its Go template language (loops, scheduled runs, built-in database functions) goes further than CertiFried's custom-command variables",
        "Open source with a long public history"
      ],
      "dashboard": "Plain server-rendered forms with collapsible sidebar groups, per-page Save and module chips on the server list; Quick Setup wizard, Message Creator with preview and code tabs, control panel logs.",
      "sources": [
        "https://yagpdb.xyz",
        "https://yagpdb.xyz/premium-perks",
        "https://help.yagpdb.xyz",
        "https://yagpdb.xyz/manage (signed-in capture)"
      ]
    },
    {
      "id": "maki",
      "name": "Maki",
      "url": "https://maki.gg",
      "checked": "2026-12-29",
      "kind": "All-in-one",
      "reach": "1,600,000+ servers (its claim)",
      "summary": "All-in-one bot covering moderation, leveling, economy, music, tickets and automation, with paid tiers for higher limits and white-labelling.",
      "pricing": {
        "free": true,
        "tiers": [
          {
            "name": "Premium",
            "note": "monthly/yearly toggle, up to 40% off yearly",
            "price": "$7.00",
            "period": "month"
          },
          {
            "name": "Premium Pro",
            "note": "adds AI moderation and white-label bot",
            "price": "$10.00",
            "period": "month"
          }
        ],
        "note": "prices seen 30 Nov 2026 (the page showed no number on 29 Dec); whether billing is per server or per user was not stated."
      },
      "cells": {
        "mod-cmds": "y",
        "mod-warn-escalate": "l",
        "mod-temp": "y",
        "mod-cases": "p",
        "mod-automod-spam": "y",
        "mod-words": "y",
        "mod-links": "y",
        "mod-native": "n",
        "mod-ai": "p",
        "sec-raid": "y",
        "sec-nuke": "n",
        "sec-captcha": "n",
        "sec-age": "n",
        "sec-phish": "n",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "n",
        "sec-backup": "n",
        "log-msg": "y",
        "log-members": "y",
        "log-server": "y",
        "log-voice": "p",
        "log-split": "y",
        "lvl-text": "y",
        "lvl-voice": "p",
        "lvl-rewards": "l",
        "lvl-board": "y",
        "lvl-tuning": "l",
        "lvl-card": "l",
        "eco-currency": "l",
        "eco-gamble": "l",
        "eco-minigames": "y",
        "eco-rpg": "n",
        "roles-welcome": "y",
        "roles-card": "l",
        "roles-autorole": "y",
        "roles-reaction": "l",
        "roles-buttons": "l",
        "roles-temp": "n",
        "cc-basic": "l",
        "cc-script": "y",
        "cc-storage": "n",
        "cc-autoresp": "l",
        "cc-scheduled": "l",
        "cc-embed": "l",
        "cc-sticky": "l",
        "soc-twitch": "p",
        "soc-youtube": "p",
        "soc-kick": "n",
        "soc-tiktok": "n",
        "soc-reddit-rss": "l",
        "soc-x": "n",
        "soc-liverole": "n",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "l",
        "mus-spotify": "l",
        "mus-filters": "p",
        "mus-247": "p",
        "mus-playlists": "y",
        "voice-temp": "y",
        "voice-sounds": "n",
        "tix-panels": "l",
        "tix-forms": "y",
        "tix-transcripts": "y",
        "tix-modmail": "n",
        "tix-dashboard": "n",
        "com-giveaways": "l",
        "com-polls": "n",
        "com-suggestions": "y",
        "com-events": "n",
        "com-reminders": "y",
        "com-birthdays": "l",
        "com-starboard": "y",
        "com-counting": "n",
        "com-confessions": "n",
        "stat-counters": "p",
        "stat-charts": "p",
        "stat-member": "p",
        "stat-export": "n",
        "plat-dashboard": "y",
        "plat-branded": "p",
        "plat-search": "n",
        "plat-msgedit": "y",
        "plat-free": "n"
      },
      "notes": {
        "mod-cases": "moderation history is Premium",
        "mod-ai": "AI moderation and scam detection are Premium Pro",
        "sec-raid": "Join-spike detection and a 10-minute join gate; free/premium tick not shown",
        "eco-gamble": "blackjack, coinflip and cups are free; /slots is Premium",
        "cc-basic": "10 free, 100 on Premium",
        "mus-filters": "43 effects, all Premium",
        "tix-panels": "1 ticket category and 1 open ticket per member free; 10 and unlimited on Premium",
        "com-giveaways": "1 running giveaway free, 100 on Premium; ending early and rerolling are Premium",
        "stat-counters": "statistics channels are Premium",
        "stat-charts": "analytics are Premium",
        "plat-branded": "Premium Pro: your own name, avatar, banner and status",
        "lvl-rewards": "25 level milestones free, 100 on Premium",
        "mod-cmds": "warn, mute, kick, ban, mass ban and lockdown",
        "roles-reaction": "10 role messages free, 100 on Premium; buttons, menus or reactions",
        "mus-247": "24/7 playback is Premium",
        "soc-kick": "alerts cover YouTube, Twitch, Reddit and RSS",
        "mod-warn-escalate": "automatic punishment thresholds: 1 free, 10 on Premium",
        "mod-temp": "/mute takes a time; a timed ban is not listed",
        "log-msg": "keeping deleted attachments is Premium",
        "log-voice": "voice, invite, emoji, sticker and soundboard logs are Premium",
        "lvl-voice": "voice XP and voice time are Premium",
        "lvl-tuning": "boosted roles and channels and a custom XP formula are Premium",
        "lvl-card": "custom card backgrounds are Premium Pro",
        "eco-currency": "10 shop items free, 100 on Premium; a custom currency name is Premium",
        "roles-card": "changing the card colours is Premium",
        "roles-buttons": "10 role messages free, 100 on Premium",
        "cc-autoresp": "automations: 3 free, 100 on Premium",
        "cc-scheduled": "3 free, 100 on Premium",
        "cc-embed": "message builder; 1 saved template free, 10 on Premium",
        "cc-sticky": "3 free, 100 on Premium",
        "soc-twitch": "Twitch alerts are Premium",
        "soc-youtube": "YouTube alerts are Premium",
        "soc-reddit-rss": "1 RSS feed free, 10 on Premium; Reddit alerts are Premium",
        "mus-play": "Spotify, Apple Music, Deezer and radio; pause, shuffle and volume are Premium",
        "mus-spotify": "Spotify is listed, SoundCloud is not",
        "tix-forms": "ticket categories with intake questions",
        "com-birthdays": "the birthday role is Premium",
        "stat-member": "most active members and voice time are part of Premium",
        "plat-msgedit": "messages made in the message builder can be edited later"
      },
      "strengths": [
        "Wide module coverage in one bot",
        "Automations with triggers, conditions and actions",
        "Ticket categories with intake questions, transcripts and auto-close in the free plan"
      ],
      "limits": [
        "Free limits are low (10 custom commands, 3 automations, 1 running giveaway, 1 ticket category)",
        "Twitch, YouTube and Reddit alerts, voice XP, voice logs and 24/7 music are Premium",
        "AI moderation and your own bot name are Premium Pro",
        "No Kick, TikTok or X alerts, polls or forms"
      ],
      "vsCertifried": [],
      "dashboard": "Dashboard described as configuring all modules in one place, including ticket transcripts and playlists; not seen (login needed).",
      "sources": [
        "https://maki.gg/",
        "https://maki.gg/features",
        "https://maki.gg/premium",
        "https://maki.gg/commands"
      ]
    },
    {
      "id": "wick",
      "name": "Wick",
      "url": "https://wickbot.com",
      "checked": "2026-12-29",
      "kind": "Security",
      "reach": "1.1 million servers (its claim)",
      "summary": "A security-first bot built around anti-nuke, anti-raid and heat-based automod, suited to larger servers that fear raids and rogue admins.",
      "pricing": {
        "free": true,
        "tiers": [
          {
            "name": "Premium",
            "note": "advanced anti-raid, anti-nuke, automod, quarantine, smart backups, lockdown, customizable verification",
            "price": "$5",
            "period": "month"
          },
          {
            "name": "VIP",
            "note": "everything in Premium plus custom branding, dedicated resources, 12 premium servers",
            "price": "$20",
            "period": "month"
          }
        ],
        "note": "prices seen 30 Nov 2026; free tier implied but not itemised on the site"
      },
      "cells": {
        "mod-cmds": "y",
        "mod-warn-escalate": "n",
        "mod-temp": "y",
        "mod-cases": "y",
        "mod-automod-spam": "l",
        "mod-words": "l",
        "mod-links": "l",
        "mod-native": "y",
        "mod-ai": "n",
        "sec-raid": "l",
        "sec-nuke": "l",
        "sec-captcha": "l",
        "sec-age": "l",
        "sec-phish": "y",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "l",
        "sec-backup": "p",
        "log-msg": "y",
        "log-members": "y",
        "log-server": "y",
        "log-voice": "n",
        "log-split": "y",
        "lvl-text": "n",
        "lvl-voice": "n",
        "lvl-rewards": "n",
        "lvl-board": "n",
        "lvl-tuning": "n",
        "lvl-card": "n",
        "eco-currency": "n",
        "eco-gamble": "n",
        "eco-minigames": "n",
        "eco-rpg": "n",
        "roles-welcome": "n",
        "roles-card": "n",
        "roles-autorole": "n",
        "roles-reaction": "n",
        "roles-buttons": "n",
        "roles-temp": "n",
        "cc-basic": "n",
        "cc-script": "n",
        "cc-storage": "n",
        "cc-autoresp": "n",
        "cc-scheduled": "n",
        "cc-embed": "n",
        "cc-sticky": "n",
        "soc-twitch": "n",
        "soc-youtube": "n",
        "soc-kick": "n",
        "soc-tiktok": "n",
        "soc-reddit-rss": "n",
        "soc-x": "n",
        "soc-liverole": "n",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "n",
        "mus-spotify": "n",
        "mus-filters": "n",
        "mus-247": "n",
        "mus-playlists": "n",
        "voice-temp": "n",
        "voice-sounds": "n",
        "tix-panels": "n",
        "tix-forms": "n",
        "tix-transcripts": "n",
        "tix-modmail": "n",
        "tix-dashboard": "n",
        "com-giveaways": "n",
        "com-polls": "n",
        "com-suggestions": "n",
        "com-events": "n",
        "com-reminders": "n",
        "com-birthdays": "n",
        "com-starboard": "n",
        "com-counting": "n",
        "com-confessions": "n",
        "stat-counters": "n",
        "stat-charts": "n",
        "stat-member": "n",
        "stat-export": "n",
        "plat-dashboard": "y",
        "plat-branded": "p",
        "plat-search": "n",
        "plat-msgedit": "n",
        "plat-free": "n"
      },
      "notes": {
        "mod-automod-spam": "heat-score automod has a free base; Advanced Automod is premium",
        "mod-words": "word blacklist is one heat factor; Advanced Automod premium",
        "mod-links": "link blacklist is one heat factor",
        "sec-raid": "base raid detection and Join Gate; Advanced Anti Raid is premium",
        "sec-nuke": "base anti-nuke; Advanced Anti Nuke is premium",
        "sec-captcha": "captcha or web verification exists; customizable verification is premium",
        "sec-age": "Join Gate flags new accounts and no-avatar accounts",
        "sec-quarantine": "Advanced Quarantine is premium",
        "sec-backup": "Smart Backups are premium",
        "plat-branded": "Custom Branding is VIP only ($20/month)",
        "mod-cases": "case system with cases, notes and warns commands",
        "log-msg": "logs message updates, deletions, purges and pins",
        "mod-warn-escalate": "warn is a basic command; escalation exists only as the heat automod timeout multiplier",
        "mod-temp": "ban and timeout accept a duration",
        "mod-native": "5.3.0 dashboard panel manages Discord AutoMod rules with Wick punishments on top",
        "sec-phish": "malicious and NSFW websites count as maximum heat in the automod; no separate link database described",
        "log-members": "logs member update, role update, kick, ban and prune; join and leave events not in the supported list",
        "log-server": "channel, role, emoji, sticker, webhook, thread, invite and scheduled-event changes",
        "log-split": "each log event can be toggled and sent to its own channel"
      },
      "strengths": [
        "Anti-nuke that quarantines the offender plus restore from backup",
        "Heat-based automod with escalating timeouts",
        "Captcha and web verification options",
        "Public stats of raids and nukes stopped"
      ],
      "limits": [
        "Advanced raid, nuke, automod, backup and verification tiers are paid",
        "No leveling, roles, welcome, tickets, alerts or music",
        "Only the server owner or trusted admins can manage it",
        "Docs say restore without backups can be unreliable"
      ],
      "vsCertifried": [
        "After a nuke it puts deleted channels and roles back by itself"
      ],
      "dashboard": "Not seen (login); only the server owner, an extra owner or a trusted admin can open a server, and none were available. Marketing shows cards for Auto Mod, Anti Nuke, Join Gate, Join Raid and Verification.",
      "sources": [
        "https://wickbot.com",
        "https://wickbot.com/premium",
        "https://docs.wickbot.com"
      ]
    },
    {
      "id": "hashbot",
      "name": "Hashbot",
      "url": "https://hashbot.com",
      "checked": "2026-12-29",
      "kind": "Security",
      "reach": "over 30 million users protected daily; 10,000+ servers (its claims)",
      "summary": "An impersonator and scam-defence bot aimed at crypto and Web3 communities and brands, not a general server manager.",
      "pricing": {
        "free": true,
        "tiers": [
          {
            "name": "Essential",
            "note": "up to 3 servers; 2 free brand-protection reports a month",
            "price": "$24.99",
            "period": "month"
          },
          {
            "name": "Advanced",
            "note": "adds install help, 2 hours of consultation, automod tuning, 5 reports a month",
            "price": "$199.99",
            "period": "month"
          },
          {
            "name": "Enterprise",
            "note": "custom quote; dedicated team and 24/7 support",
            "price": "",
            "period": ""
          }
        ],
        "note": "prices seen 30 Nov 2026; yearly toggle gives one month free; free use is a capped demo (3 phrase filters and 1 regex per the site); Vision add-on from $5/month and DM Disabler are separate"
      },
      "cells": {
        "mod-cmds": "n",
        "mod-warn-escalate": "n",
        "mod-temp": "n",
        "mod-cases": "n",
        "mod-automod-spam": "n",
        "mod-words": "l",
        "mod-links": "p",
        "mod-native": "l",
        "mod-ai": "l",
        "sec-raid": "y",
        "sec-nuke": "n",
        "sec-captcha": "y",
        "sec-age": "n",
        "sec-phish": "p",
        "sec-impersonation": "p",
        "sec-globalban": "p",
        "sec-quarantine": "y",
        "sec-backup": "n",
        "log-msg": "n",
        "log-members": "n",
        "log-server": "n",
        "log-voice": "n",
        "log-split": "n",
        "lvl-text": "n",
        "lvl-voice": "n",
        "lvl-rewards": "n",
        "lvl-board": "n",
        "lvl-tuning": "n",
        "lvl-card": "n",
        "eco-currency": "n",
        "eco-gamble": "n",
        "eco-minigames": "n",
        "eco-rpg": "n",
        "roles-welcome": "n",
        "roles-card": "n",
        "roles-autorole": "n",
        "roles-reaction": "n",
        "roles-buttons": "n",
        "roles-temp": "n",
        "cc-basic": "n",
        "cc-script": "n",
        "cc-storage": "n",
        "cc-autoresp": "n",
        "cc-scheduled": "n",
        "cc-embed": "n",
        "cc-sticky": "n",
        "soc-twitch": "n",
        "soc-youtube": "n",
        "soc-kick": "n",
        "soc-tiktok": "n",
        "soc-reddit-rss": "n",
        "soc-x": "n",
        "soc-liverole": "n",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "n",
        "mus-spotify": "n",
        "mus-filters": "n",
        "mus-247": "n",
        "mus-playlists": "n",
        "voice-temp": "n",
        "voice-sounds": "n",
        "tix-panels": "n",
        "tix-forms": "n",
        "tix-transcripts": "n",
        "tix-modmail": "n",
        "tix-dashboard": "n",
        "com-giveaways": "n",
        "com-polls": "n",
        "com-suggestions": "n",
        "com-events": "n",
        "com-reminders": "n",
        "com-birthdays": "n",
        "com-starboard": "n",
        "com-counting": "n",
        "com-confessions": "n",
        "stat-counters": "n",
        "stat-charts": "n",
        "stat-member": "n",
        "stat-export": "n",
        "plat-dashboard": "y",
        "plat-branded": "n",
        "plat-search": "n",
        "plat-msgedit": "n",
        "plat-free": "n"
      },
      "notes": {
        "mod-words": "filters apply to usernames; dashboard shows a free cap of 3 phrases and 1 regex, more on a subscription",
        "mod-links": "malicious link detection is for subscribers",
        "mod-ai": "Vision add-on does AI and OCR scanning; free trial of 500 image scans a month, paid from $5/month",
        "sec-phish": "link detection for subscribers; shared threat database",
        "sec-impersonation": "avatar image matching and 300+ filter templates need a subscription",
        "sec-raid": "Anti-Raid mode (beta): emergency join lockdown with kick or ban, 15 minutes to 24 hours, optional auto-trigger",
        "sec-captcha": "verification with a random 6-digit code and keypad image; failures punished; Auto Prune kicks unverified members",
        "sec-quarantine": "spammer detection can assign a flag role instead of kicking",
        "sec-globalban": "cross-server threat intelligence sits in the Vision add-on and a global threat database feeds Brand Protection",
        "mod-native": "AutoMod Rules page reads Discord AutoMod; AutoMod Escalation turns scam-pattern hits into bans or flags; needs Manage Server",
        "sec-age": "no account-age rule in the Safety Suite list; Multi-Join detection is subscriber-only"
      },
      "strengths": [
        "Avatar and name matching against staff and brand impersonators",
        "Verification with a code image, lockdown and auto-prune",
        "Brand protection beyond Discord (takedowns, fake domains)"
      ],
      "limits": [
        "Very narrow scope: no logging, roles, leveling or custom commands",
        "High price: $24.99 a month for 3 servers",
        "Free use is a small demo"
      ],
      "vsCertifried": [
        "Brand protection and takedowns outside Discord, with paid human support"
      ],
      "dashboard": "Separate web dashboard with a sidebar of protections, a filter tester and optimizer, import and export, a setup tour and an overview of bans and active protections; add-ons shown locked until purchased.",
      "sources": [
        "https://hashbot.com",
        "https://hashbot.com/docs",
        "https://dashboard.hashbot.com (signed-in capture)"
      ]
    },
    {
      "id": "streamcord",
      "name": "Streamcord",
      "url": "https://streamcord.io",
      "checked": "2026-12-29",
      "kind": "Stream alerts",
      "reach": "Over a million servers (its claim)",
      "summary": "Single-purpose bot for Twitch, YouTube, Kick and X alerts and a live role, suited to streamers who want it configured entirely from a dashboard.",
      "pricing": {
        "free": true,
        "tiers": [
          {
            "name": "Pro",
            "note": "raises limits; adds filters, cleanup, crosspost, schedules, custom webhook name/avatar",
            "price": "$2.99",
            "period": "month"
          }
        ],
        "note": "Prices seen 29 Dec 2026. Docs say the bot will always have a free tier."
      },
      "cells": {
        "mod-cmds": "n",
        "mod-warn-escalate": "n",
        "mod-temp": "n",
        "mod-cases": "n",
        "mod-automod-spam": "n",
        "mod-words": "n",
        "mod-links": "n",
        "mod-native": "n",
        "mod-ai": "n",
        "sec-raid": "n",
        "sec-nuke": "n",
        "sec-captcha": "n",
        "sec-age": "n",
        "sec-phish": "n",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "n",
        "sec-backup": "n",
        "log-msg": "n",
        "log-members": "n",
        "log-server": "n",
        "log-voice": "n",
        "log-split": "n",
        "lvl-text": "n",
        "lvl-voice": "n",
        "lvl-rewards": "n",
        "lvl-board": "n",
        "lvl-tuning": "n",
        "lvl-card": "n",
        "eco-currency": "n",
        "eco-gamble": "n",
        "eco-minigames": "n",
        "eco-rpg": "n",
        "roles-welcome": "n",
        "roles-card": "n",
        "roles-autorole": "n",
        "roles-reaction": "n",
        "roles-buttons": "n",
        "roles-temp": "n",
        "cc-basic": "n",
        "cc-script": "n",
        "cc-storage": "n",
        "cc-autoresp": "n",
        "cc-scheduled": "n",
        "cc-embed": "n",
        "cc-sticky": "n",
        "soc-twitch": "l",
        "soc-youtube": "l",
        "soc-kick": "l",
        "soc-tiktok": "n",
        "soc-reddit-rss": "n",
        "soc-x": "l",
        "soc-liverole": "l",
        "soc-linkedroles": "y",
        "soc-analytics": "n",
        "mus-play": "n",
        "mus-spotify": "n",
        "mus-filters": "n",
        "mus-247": "n",
        "mus-playlists": "n",
        "voice-temp": "n",
        "voice-sounds": "n",
        "tix-panels": "n",
        "tix-forms": "n",
        "tix-transcripts": "n",
        "tix-modmail": "n",
        "tix-dashboard": "n",
        "com-giveaways": "n",
        "com-polls": "n",
        "com-suggestions": "n",
        "com-events": "p",
        "com-reminders": "n",
        "com-birthdays": "n",
        "com-starboard": "n",
        "com-counting": "n",
        "com-confessions": "n",
        "stat-counters": "n",
        "stat-charts": "n",
        "stat-member": "n",
        "stat-export": "n",
        "plat-dashboard": "y",
        "plat-branded": "p",
        "plat-search": "n",
        "plat-msgedit": "n",
        "plat-free": "n"
      },
      "notes": {
        "soc-twitch": "free: 5 streamers per server; Pro: 250. Game/title filters, crosspost and cleanup are Pro",
        "soc-youtube": "free: 5 channels per server; Pro: 10; filter for shorts, videos and livestreams",
        "soc-kick": "free: 5 channels per server; Pro: 10",
        "soc-liverole": "free: 1 live-role config; Pro: up to 5, blacklist mode, game/title filter",
        "soc-linkedroles": "roles for Twitch affiliates and partners",
        "com-events": "Pro only: syncs the Twitch stream schedule into Discord scheduled events (Twitch only)",
        "plat-branded": "Pro: custom name and avatar for notification messages via webhook; not a separate bot account",
        "plat-dashboard": "Free dashboard shows ads; Pro removes them",
        "soc-x": "free: 5 accounts per server; Pro: 10"
      },
      "strengths": [
        "Clear Free vs Pro table with numeric limits",
        "Live role with filter rules and a force-update command",
        "Twitch Teams alerts and stream-end cleanup with VOD link"
      ],
      "limits": [
        "Only stream alerts and a live role; nothing else",
        "Free limits are low (live role 1, notifications capped)",
        "Game/title filters, cleanup and custom name are Pro"
      ],
      "vsCertifried": [
        "Puts your Twitch schedule into the server's event list (Pro)",
        "Manager roles for its dashboard (Pro)"
      ],
      "dashboard": "Dark single-page dashboard with four tabs per server (Overview, Notifications, Live Role, Schedules), usage meters and 'Available with Pro' badges; free tier shows ad cards.",
      "sources": [
        "https://streamcord.io/",
        "https://streamcord.io/pro",
        "https://docs.streamcord.io/",
        "https://dash.streamcord.io (signed-in view)"
      ]
    },
    {
      "id": "notifyme",
      "name": "NotifyMe",
      "url": "https://notifyme.bot",
      "checked": "2026-12-29",
      "kind": "Stream alerts",
      "reach": "426,000+ servers (its claim)",
      "summary": "Single-purpose notification bot for YouTube, TikTok, Instagram, X, Twitch and Kick posts, configured from a web dashboard.",
      "pricing": {
        "free": true,
        "tiers": [
          {
            "name": "Basic",
            "note": "$47.88/yr; 2 premium servers",
            "price": "$4.99",
            "period": "month"
          },
          {
            "name": "Plus",
            "note": "$95.88/yr; 4 premium servers",
            "price": "$9.99",
            "period": "month"
          },
          {
            "name": "Advanced",
            "note": "$191.88/yr; 10 premium servers",
            "price": "$19.99",
            "period": "month"
          }
        ],
        "note": "Premium is sold as server slots you assign; free trial on paid plans; Black Friday 25% off banner seen 30 Nov 2026. The /premium page needed a Discord login and was not opened; prices come from the docs."
      },
      "cells": {
        "mod-cmds": "n",
        "mod-warn-escalate": "n",
        "mod-temp": "n",
        "mod-cases": "n",
        "mod-automod-spam": "n",
        "mod-words": "n",
        "mod-links": "n",
        "mod-native": "n",
        "mod-ai": "n",
        "sec-raid": "n",
        "sec-nuke": "n",
        "sec-captcha": "n",
        "sec-age": "n",
        "sec-phish": "n",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "n",
        "sec-backup": "n",
        "log-msg": "n",
        "log-members": "n",
        "log-server": "n",
        "log-voice": "n",
        "log-split": "n",
        "lvl-text": "n",
        "lvl-voice": "n",
        "lvl-rewards": "n",
        "lvl-board": "n",
        "lvl-tuning": "n",
        "lvl-card": "n",
        "eco-currency": "n",
        "eco-gamble": "n",
        "eco-minigames": "n",
        "eco-rpg": "n",
        "roles-welcome": "n",
        "roles-card": "n",
        "roles-autorole": "n",
        "roles-reaction": "n",
        "roles-buttons": "n",
        "roles-temp": "n",
        "cc-basic": "n",
        "cc-script": "n",
        "cc-storage": "n",
        "cc-autoresp": "n",
        "cc-scheduled": "n",
        "cc-embed": "p",
        "cc-sticky": "n",
        "soc-twitch": "l",
        "soc-youtube": "l",
        "soc-kick": "l",
        "soc-tiktok": "l",
        "soc-reddit-rss": "n",
        "soc-x": "l",
        "soc-liverole": "n",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "n",
        "mus-spotify": "n",
        "mus-filters": "n",
        "mus-247": "n",
        "mus-playlists": "n",
        "voice-temp": "n",
        "voice-sounds": "n",
        "tix-panels": "n",
        "tix-forms": "n",
        "tix-transcripts": "n",
        "tix-modmail": "n",
        "tix-dashboard": "n",
        "com-giveaways": "n",
        "com-polls": "n",
        "com-suggestions": "n",
        "com-events": "n",
        "com-reminders": "n",
        "com-birthdays": "n",
        "com-starboard": "n",
        "com-counting": "n",
        "com-confessions": "n",
        "stat-counters": "n",
        "stat-charts": "n",
        "stat-member": "n",
        "stat-export": "n",
        "plat-dashboard": "y",
        "plat-branded": "p",
        "plat-search": "n",
        "plat-msgedit": "n",
        "plat-free": "n"
      },
      "notes": {
        "soc-twitch": "free: 10 accounts; Basic 150, Plus 800, Advanced unlimited (per platform)",
        "soc-youtube": "free: 10 accounts; paid tiers raise it; videos, livestreams and shorts",
        "soc-kick": "free: 10 accounts; paid tiers raise it",
        "soc-tiktok": "free: 5 accounts; paid tiers raise it; Advanced checks about every 30s",
        "soc-x": "free: 5 accounts; paid tiers raise it; tweets, retweets, quotes",
        "cc-embed": "Custom embeds with live preview editor are premium",
        "plat-branded": "Premium: custom bot styles (name and picture URL) per account; branding removal"
      },
      "strengths": [
        "Covers six platforms in one bot",
        "Publishes average detection time per platform",
        "Test and Force Notification tools"
      ],
      "limits": [
        "Alerts only; no moderation or roles",
        "Embeds, custom name and branding removal are premium",
        "Disabling premium can silently stop alerts above free limits"
      ],
      "vsCertifried": [
        "Alerts for new Instagram posts"
      ],
      "dashboard": "Dashboard-first setup with Accounts, Customize Notifications (embed editor with live preview) and Customize Bot pages; login not entered, described from the site and docs.",
      "sources": [
        "https://notifyme.bot/",
        "https://docs.notifyme.bot/"
      ]
    },
    {
      "id": "botrix",
      "name": "Botrix",
      "url": "https://botrix.live",
      "kind": "Stream chat bot",
      "reach": null,
      "summary": "A cloud-hosted chat bot for Twitch, Kick and YouTube streamers, with commands, points and giveaways in stream chat and live alerts in Discord; still in beta.",
      "pricing": {
        "free": true,
        "tiers": [],
        "note": "pricing not visible (premium page needs login); docs mention free access and optional memberships; prices not seen 30 Nov 2026"
      },
      "cells": {
        "mod-cmds": "n",
        "mod-warn-escalate": "n",
        "mod-temp": "n",
        "mod-cases": "n",
        "mod-automod-spam": "n",
        "mod-words": "n",
        "mod-links": "n",
        "mod-native": "n",
        "mod-ai": "n",
        "sec-raid": "n",
        "sec-nuke": "n",
        "sec-captcha": "n",
        "sec-age": "n",
        "sec-phish": "n",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "n",
        "sec-backup": "n",
        "log-msg": "n",
        "log-members": "n",
        "log-server": "n",
        "log-voice": "n",
        "log-split": "n",
        "lvl-text": "n",
        "lvl-voice": "n",
        "lvl-rewards": "n",
        "lvl-board": "n",
        "lvl-tuning": "n",
        "lvl-card": "n",
        "eco-currency": "n",
        "eco-gamble": "n",
        "eco-minigames": "n",
        "eco-rpg": "n",
        "roles-welcome": "n",
        "roles-card": "n",
        "roles-autorole": "n",
        "roles-reaction": "n",
        "roles-buttons": "n",
        "roles-temp": "n",
        "cc-basic": "n",
        "cc-script": "n",
        "cc-storage": "n",
        "cc-autoresp": "n",
        "cc-scheduled": "n",
        "cc-embed": "n",
        "cc-sticky": "n",
        "soc-twitch": "y",
        "soc-youtube": "y",
        "soc-kick": "y",
        "soc-tiktok": "n",
        "soc-reddit-rss": "n",
        "soc-x": "n",
        "soc-liverole": "n",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "n",
        "mus-spotify": "n",
        "mus-filters": "n",
        "mus-247": "n",
        "mus-playlists": "n",
        "voice-temp": "n",
        "voice-sounds": "n",
        "tix-panels": "n",
        "tix-forms": "n",
        "tix-transcripts": "n",
        "tix-modmail": "n",
        "tix-dashboard": "n",
        "com-giveaways": "n",
        "com-polls": "n",
        "com-suggestions": "n",
        "com-events": "n",
        "com-reminders": "n",
        "com-birthdays": "n",
        "com-starboard": "n",
        "com-counting": "n",
        "com-confessions": "n",
        "stat-counters": "n",
        "stat-charts": "n",
        "stat-member": "n",
        "stat-export": "n",
        "plat-dashboard": "y",
        "plat-branded": "n",
        "plat-search": "n",
        "plat-msgedit": "n",
        "plat-free": "n"
      },
      "notes": {
        "mod-automod-spam": "Botrix does this in Twitch/Kick/YouTube stream chat, not in Discord",
        "lvl-text": "Botrix does this in Twitch/Kick/YouTube stream chat, not in Discord",
        "cc-script": "Botrix does this in Twitch/Kick/YouTube stream chat, not in Discord",
        "cc-storage": "Botrix does this in Twitch/Kick/YouTube stream chat, not in Discord",
        "cc-scheduled": "Botrix does this in Twitch/Kick/YouTube stream chat, not in Discord",
        "soc-twitch": "homepage: alerts to a Discord server when you go live",
        "soc-youtube": "alerts to Discord when you upload a video",
        "mus-play": "Botrix does this in Twitch/Kick/YouTube stream chat, not in Discord",
        "com-giveaways": "Botrix does this in Twitch/Kick/YouTube stream chat, not in Discord",
        "eco-currency": "Botrix does this in Twitch/Kick/YouTube stream chat, not in Discord",
        "eco-gamble": "predictions (!bet) with points only; no casino games",
        "plat-dashboard": "panel exists but needs sign-in; not seen",
        "mod-links": "Botrix does this in Twitch/Kick/YouTube stream chat, not in Discord",
        "lvl-board": "!top shows top supporters in chat; no web leaderboard seen",
        "soc-kick": "go-live alerts to Discord; Kick wording not itemised on the homepage",
        "cc-basic": "Botrix does this in Twitch/Kick/YouTube stream chat, not in Discord"
      },
      "strengths": [
        "Large custom-command variable system with persistent storage and URL fetch",
        "One account links Kick, Twitch, YouTube and Discord",
        "Widgets and alerts for stream overlays"
      ],
      "limits": [
        "Beta; pricing hidden behind login",
        "Discord server tools beyond alerts are not shown",
        "API access needs a support ticket",
        "On Discord it only posts go-live and upload alerts; its other features live in stream chat"
      ],
      "vsCertifried": [],
      "dashboard": "Not seen (login). Sign-in with Kick, Twitch, YouTube or Discord; docs are one long searchable page.",
      "sources": [
        "https://botrix.live",
        "https://botrix.live/docs/"
      ]
    },
    {
      "id": "munix",
      "name": "Munix",
      "url": "https://munix.one",
      "kind": "Music",
      "reach": "About 130K servers (top.gg listing)",
      "summary": "Free music bot with filters, playlists and DJ roles, sold with a no-paywall message and optional Prime tiers.",
      "pricing": {
        "free": true,
        "tiers": [
          {
            "name": "Server",
            "note": "Prime for your account plus one server",
            "price": "€3.5",
            "period": null
          },
          {
            "name": "All You Own",
            "note": "all servers you own, includes custom bot",
            "price": "€10",
            "period": null
          },
          {
            "name": "Custom Bot",
            "note": "custom bot on up to 5 servers",
            "price": "€5",
            "period": null
          }
        ],
        "note": "Billing period not stated on the page. Prime removes vote-locks on some features. Seen 30 Nov 2026."
      },
      "cells": {
        "mod-cmds": "n",
        "mod-warn-escalate": "n",
        "mod-temp": "n",
        "mod-cases": "n",
        "mod-automod-spam": "n",
        "mod-words": "n",
        "mod-links": "n",
        "mod-native": "n",
        "mod-ai": "n",
        "sec-raid": "n",
        "sec-nuke": "n",
        "sec-captcha": "n",
        "sec-age": "n",
        "sec-phish": "n",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "n",
        "sec-backup": "n",
        "log-msg": "n",
        "log-members": "n",
        "log-server": "n",
        "log-voice": "n",
        "log-split": "n",
        "lvl-text": "n",
        "lvl-voice": "n",
        "lvl-rewards": "n",
        "lvl-board": "n",
        "lvl-tuning": "n",
        "lvl-card": "n",
        "eco-currency": "n",
        "eco-gamble": "n",
        "eco-minigames": "n",
        "eco-rpg": "n",
        "roles-welcome": "n",
        "roles-card": "n",
        "roles-autorole": "n",
        "roles-reaction": "n",
        "roles-buttons": "n",
        "roles-temp": "n",
        "cc-basic": "n",
        "cc-script": "n",
        "cc-storage": "n",
        "cc-autoresp": "n",
        "cc-scheduled": "n",
        "cc-embed": "n",
        "cc-sticky": "n",
        "soc-twitch": "n",
        "soc-youtube": "n",
        "soc-kick": "n",
        "soc-tiktok": "n",
        "soc-reddit-rss": "n",
        "soc-x": "n",
        "soc-liverole": "n",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "y",
        "mus-spotify": "y",
        "mus-filters": "y",
        "mus-247": "y",
        "mus-playlists": "y",
        "voice-temp": "n",
        "voice-sounds": "n",
        "tix-panels": "n",
        "tix-forms": "n",
        "tix-transcripts": "n",
        "tix-modmail": "n",
        "tix-dashboard": "n",
        "com-giveaways": "n",
        "com-polls": "n",
        "com-suggestions": "n",
        "com-events": "n",
        "com-reminders": "n",
        "com-birthdays": "n",
        "com-starboard": "n",
        "com-counting": "n",
        "com-confessions": "n",
        "stat-counters": "n",
        "stat-charts": "n",
        "stat-member": "n",
        "stat-export": "n",
        "plat-dashboard": "n",
        "plat-branded": "p",
        "plat-search": "n",
        "plat-msgedit": "n",
        "plat-free": "n"
      },
      "notes": {
        "mus-play": "11+ sources including YouTube",
        "mus-spotify": "Spotify and Apple Music listed; users report errors on large Spotify links",
        "mus-247": "Some advanced features are vote-locked per top.gg; which ones was not stated",
        "plat-branded": "Custom Bot tier or All You Own: name, avatar, status, embed colour"
      },
      "strengths": [
        "Custom bot sold cheaply as its own tier",
        "Simple account / server / all-servers tiers",
        "12 audio filters"
      ],
      "limits": [
        "No dashboard or on-site command docs",
        "Some features vote-locked despite 'no paywall'",
        "Mixed top.gg reviews"
      ],
      "vsCertifried": [],
      "dashboard": "No web dashboard; the site is a landing page and a premium page.",
      "sources": [
        "https://munix.one/",
        "https://munix.one/premium",
        "https://top.gg/bot/1130157682435821678"
      ]
    },
    {
      "id": "jockie-music",
      "name": "Jockie Music",
      "url": "https://www.jockiemusic.com",
      "kind": "Music",
      "reach": null,
      "summary": "Music bot with a very large command set and multiple bot clones per server, suited to servers that need several voice channels playing at once.",
      "pricing": {
        "free": true,
        "tiers": [],
        "note": "Premium bots and boosts are sold through Patreon (1 boost per $1 pledged); that page was blocked, so tier prices were not seen."
      },
      "cells": {
        "mod-cmds": "n",
        "mod-warn-escalate": "n",
        "mod-temp": "n",
        "mod-cases": "n",
        "mod-automod-spam": "n",
        "mod-words": "n",
        "mod-links": "n",
        "mod-native": "n",
        "mod-ai": "n",
        "sec-raid": "n",
        "sec-nuke": "n",
        "sec-captcha": "n",
        "sec-age": "n",
        "sec-phish": "n",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "n",
        "sec-backup": "n",
        "log-msg": "n",
        "log-members": "n",
        "log-server": "n",
        "log-voice": "n",
        "log-split": "n",
        "lvl-text": "n",
        "lvl-voice": "n",
        "lvl-rewards": "n",
        "lvl-board": "n",
        "lvl-tuning": "n",
        "lvl-card": "y",
        "eco-currency": "n",
        "eco-gamble": "n",
        "eco-minigames": "y",
        "eco-rpg": "n",
        "roles-welcome": "n",
        "roles-card": "n",
        "roles-autorole": "n",
        "roles-reaction": "n",
        "roles-buttons": "n",
        "roles-temp": "n",
        "cc-basic": "n",
        "cc-script": "n",
        "cc-storage": "n",
        "cc-autoresp": "n",
        "cc-scheduled": "n",
        "cc-embed": "n",
        "cc-sticky": "n",
        "soc-twitch": "n",
        "soc-youtube": "n",
        "soc-kick": "n",
        "soc-tiktok": "n",
        "soc-reddit-rss": "n",
        "soc-x": "n",
        "soc-liverole": "n",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "y",
        "mus-spotify": "y",
        "mus-filters": "y",
        "mus-247": "p",
        "mus-playlists": "y",
        "voice-temp": "n",
        "voice-sounds": "n",
        "tix-panels": "n",
        "tix-forms": "n",
        "tix-transcripts": "n",
        "tix-modmail": "n",
        "tix-dashboard": "n",
        "com-giveaways": "n",
        "com-polls": "n",
        "com-suggestions": "n",
        "com-events": "n",
        "com-reminders": "n",
        "com-birthdays": "n",
        "com-starboard": "n",
        "com-counting": "n",
        "com-confessions": "n",
        "stat-counters": "n",
        "stat-charts": "l",
        "stat-member": "n",
        "stat-export": "n",
        "plat-dashboard": "y",
        "plat-branded": "n",
        "plat-search": "n",
        "plat-msgedit": "n",
        "plat-free": "n"
      },
      "notes": {
        "mus-filters": "8d, bass boost, echo, karaoke, pitch, speed and more; no premium tag on the commands page",
        "mus-247": "FAQ: premium feature needing 5 Jockie Music boosts on the server",
        "mus-spotify": "Spotify, Apple Music, Deezer and Tidal links load via the FAQ source list; SoundCloud not listed",
        "lvl-board": "server, global, votes and games leaderboards are in-Discord commands; the dashboard is stats-only",
        "lvl-card": "Profile cards, not XP rank cards",
        "eco-minigames": "Guess-the-song game with a leaderboard",
        "cc-basic": "custom command aliases and mappings rename commands; no custom responses",
        "stat-charts": "Stats dashboard is read-only; free: 7 days of history, longer needs a server boost",
        "plat-dashboard": "Read-only statistics dashboard; no bot settings"
      },
      "strengths": [
        "Multiple bot clones per server",
        "Per-channel command and thread policy",
        "Playlist share codes and Groovy CSV import"
      ],
      "limits": [
        "Pricing hidden behind Patreon",
        "250 commands is a lot to learn",
        "Dashboard shows statistics only"
      ],
      "vsCertifried": [
        "Multi-bot sessions and a much larger music command set"
      ],
      "dashboard": "Read-only statistics dashboard with time-range charts and top commands; no settings.",
      "sources": [
        "https://www.jockiemusic.com/",
        "https://www.jockiemusic.com/commands",
        "https://www.jockiemusic.com/faq",
        "https://dashboard.jockiemusic.com (signed-in view)"
      ]
    },
    {
      "id": "ticketsbot",
      "name": "TicketsBot",
      "url": "https://tickets.bot",
      "kind": "Tickets",
      "reach": "731,432 servers (its claim)",
      "summary": "Dedicated ticket bot configured from a web dashboard, suited to support-heavy servers that want panels, forms and transcripts.",
      "pricing": {
        "free": true,
        "tiers": [
          {
            "name": "Premium",
            "note": "per server; multi-server discounts",
            "price": "$2.99",
            "period": "month"
          },
          {
            "name": "Whitelabel",
            "note": "custom bot name, avatar and status",
            "price": "$6.99",
            "period": "month"
          }
        ],
        "note": "A free 'vote' tier also exists (adds statistics and removes footer branding). Seen 30 Nov 2026."
      },
      "cells": {
        "mod-cmds": "n",
        "mod-warn-escalate": "n",
        "mod-temp": "n",
        "mod-cases": "n",
        "mod-automod-spam": "n",
        "mod-words": "n",
        "mod-links": "n",
        "mod-native": "n",
        "mod-ai": "n",
        "sec-raid": "n",
        "sec-nuke": "n",
        "sec-captcha": "n",
        "sec-age": "n",
        "sec-phish": "n",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "n",
        "sec-backup": "n",
        "log-msg": "n",
        "log-members": "n",
        "log-server": "?",
        "log-voice": "n",
        "log-split": "n",
        "lvl-text": "n",
        "lvl-voice": "n",
        "lvl-rewards": "n",
        "lvl-board": "n",
        "lvl-tuning": "n",
        "lvl-card": "n",
        "eco-currency": "n",
        "eco-gamble": "n",
        "eco-minigames": "n",
        "eco-rpg": "n",
        "roles-welcome": "n",
        "roles-card": "n",
        "roles-autorole": "n",
        "roles-reaction": "n",
        "roles-buttons": "n",
        "roles-temp": "n",
        "cc-basic": "p",
        "cc-script": "?",
        "cc-storage": "n",
        "cc-autoresp": "n",
        "cc-scheduled": "n",
        "cc-embed": "n",
        "cc-sticky": "n",
        "soc-twitch": "n",
        "soc-youtube": "n",
        "soc-kick": "n",
        "soc-tiktok": "n",
        "soc-reddit-rss": "n",
        "soc-x": "n",
        "soc-liverole": "n",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "n",
        "mus-spotify": "n",
        "mus-filters": "n",
        "mus-247": "n",
        "mus-playlists": "n",
        "voice-temp": "n",
        "voice-sounds": "n",
        "tix-panels": "l",
        "tix-forms": "y",
        "tix-transcripts": "y",
        "tix-modmail": "n",
        "tix-dashboard": "p",
        "com-giveaways": "n",
        "com-polls": "n",
        "com-suggestions": "n",
        "com-events": "n",
        "com-reminders": "n",
        "com-birthdays": "n",
        "com-starboard": "n",
        "com-counting": "n",
        "com-confessions": "n",
        "stat-counters": "n",
        "stat-charts": "p",
        "stat-member": "n",
        "stat-export": "n",
        "plat-dashboard": "y",
        "plat-branded": "p",
        "plat-search": "n",
        "plat-msgedit": "n",
        "plat-free": "n"
      },
      "notes": {
        "tix-panels": "free: 3 panels; premium: more, plus support hours on unlimited panels",
        "cc-basic": "Custom commands from tags are premium",
        "cc-script": "Placeholders exist; no scripting language described",
        "log-server": "Dashboard audit log added Feb 2026; scope not detailed",
        "tix-dashboard": "Premium: live message updates and sending messages from the dashboard",
        "stat-charts": "Analytics dashboard is premium; basic statistics from the vote tier",
        "plat-branded": "Whitelabel $6.99: custom name, avatar, status, no branding"
      },
      "strengths": [
        "Template gallery and knowledge base",
        "Low-cost white-label add-on",
        "GDPR data handling and regular changelog"
      ],
      "limits": [
        "Tickets only",
        "Auto-close, exit surveys, analytics are premium",
        "Free tier limited to 3 panels"
      ],
      "vsCertifried": [
        "Ticket specialist: template gallery, knowledge base, exit surveys, staff teams and support hours"
      ],
      "dashboard": "Web dashboard is the main config surface (panels, forms, transcripts, analytics); not seen because no server had the bot.",
      "sources": [
        "https://tickets.bot/",
        "https://tickets.bot/premium",
        "https://docs.tickets.bot/"
      ]
    },
    {
      "id": "giveaway-boat",
      "name": "Giveaway Boat",
      "url": "https://giveaway.boats",
      "kind": "Giveaways",
      "reach": "600,000+ servers (its claim)",
      "summary": "Giveaway bot with requirements, templates and scheduling, plus leveling trackers and application forms, suited to servers running frequent prize draws.",
      "pricing": {
        "free": true,
        "tiers": [
          {
            "name": "Premium Tier I",
            "note": "$49.99 billed annually",
            "price": "$4.99",
            "period": "month"
          },
          {
            "name": "Premium Tier II",
            "note": "$99.99 billed annually; custom bot profile, API and webhooks",
            "price": "$9.99",
            "period": "month"
          }
        ],
        "note": "Per server; 7-day refund. Seen 30 Nov 2026."
      },
      "cells": {
        "mod-cmds": "n",
        "mod-warn-escalate": "n",
        "mod-temp": "n",
        "mod-cases": "n",
        "mod-automod-spam": "n",
        "mod-words": "n",
        "mod-links": "n",
        "mod-native": "n",
        "mod-ai": "n",
        "sec-raid": "n",
        "sec-nuke": "n",
        "sec-captcha": "n",
        "sec-age": "p",
        "sec-phish": "n",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "n",
        "sec-backup": "n",
        "log-msg": "n",
        "log-members": "n",
        "log-server": "n",
        "log-voice": "n",
        "log-split": "n",
        "lvl-text": "l",
        "lvl-voice": "?",
        "lvl-rewards": "l",
        "lvl-board": "?",
        "lvl-tuning": "l",
        "lvl-card": "n",
        "eco-currency": "n",
        "eco-gamble": "n",
        "eco-minigames": "n",
        "eco-rpg": "n",
        "roles-welcome": "n",
        "roles-card": "n",
        "roles-autorole": "n",
        "roles-reaction": "n",
        "roles-buttons": "n",
        "roles-temp": "p",
        "cc-basic": "n",
        "cc-script": "n",
        "cc-storage": "n",
        "cc-autoresp": "n",
        "cc-scheduled": "n",
        "cc-embed": "n",
        "cc-sticky": "n",
        "soc-twitch": "n",
        "soc-youtube": "n",
        "soc-kick": "n",
        "soc-tiktok": "n",
        "soc-reddit-rss": "n",
        "soc-x": "n",
        "soc-liverole": "n",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "n",
        "mus-spotify": "n",
        "mus-filters": "n",
        "mus-247": "n",
        "mus-playlists": "n",
        "voice-temp": "n",
        "voice-sounds": "n",
        "tix-panels": "n",
        "tix-forms": "n",
        "tix-transcripts": "n",
        "tix-modmail": "n",
        "tix-dashboard": "n",
        "com-giveaways": "l",
        "com-polls": "n",
        "com-suggestions": "n",
        "com-events": "n",
        "com-reminders": "n",
        "com-birthdays": "n",
        "com-starboard": "n",
        "com-counting": "n",
        "com-confessions": "n",
        "stat-counters": "n",
        "stat-charts": "n",
        "stat-member": "l",
        "stat-export": "n",
        "plat-dashboard": "y",
        "plat-branded": "p",
        "plat-search": "n",
        "plat-msgedit": "n",
        "plat-free": "n"
      },
      "notes": {
        "com-giveaways": "free: up to 25 winners, 31 days, 1 template; premium: 100 winners, recurring, claim button, forms, 100 templates",
        "sec-age": "Account age and time-in-server are giveaway entry requirements, premium only",
        "lvl-text": "Basic leveling free with limits; more roles and options paid",
        "lvl-voice": "Voice time tracker with roles; no voice XP described",
        "lvl-rewards": "Free: 1 role per level; paid: more",
        "lvl-board": "Message and voice leaderboards listed; web version unconfirmed",
        "lvl-tuning": "XP multipliers for roles and channels; limits by tier not detailed",
        "roles-temp": "Timed winner roles are premium",
        "stat-member": "Message counter and voice tracker with leaderboards, limited free",
        "plat-branded": "Tier II: custom bot name, avatar, banner and bio per server"
      },
      "strengths": [
        "Deep giveaway requirements and extra entries",
        "Templates, scheduling and recurring draws",
        "Forms and trackers bundled in"
      ],
      "limits": [
        "Many requirements are premium",
        "Free tier: 1 template, few role slots",
        "Branding only on the $9.99 tier"
      ],
      "vsCertifried": [
        "Giveaway specialist: entry requirements, recurring draws, claim buttons, forms and API/webhooks"
      ],
      "dashboard": "Dashboard handles giveaways, templates, scheduling and logging; not seen (login), described from the site.",
      "sources": [
        "https://giveaway.boats/",
        "https://giveaway.boats/premium",
        "https://top.gg/bot/530082442967646230"
      ]
    },
    {
      "id": "sesh",
      "name": "sesh",
      "url": "https://sesh.fyi",
      "kind": "Events",
      "reach": "318,000 servers (its claim)",
      "summary": "Calendar bot for scheduling events, RSVPs, polls and time-finding, suited to communities that organise sessions across time zones.",
      "pricing": {
        "free": true,
        "tiers": [
          {
            "name": "Premium",
            "note": "1 server",
            "price": "$6.99",
            "period": "month"
          },
          {
            "name": "Premium Bundle",
            "note": "3 servers",
            "price": "$12.99",
            "period": "month"
          },
          {
            "name": "sesh Pro",
            "note": "1 server; custom branding and API",
            "price": "$24.99",
            "period": "month"
          }
        ],
        "note": "Monthly/yearly (30% off)/one-time toggle; yearly and one-time prices not read. Free trial on paid tiers; custom white-label instance by quote. Seen 30 Nov 2026."
      },
      "cells": {
        "mod-cmds": "n",
        "mod-warn-escalate": "n",
        "mod-temp": "n",
        "mod-cases": "n",
        "mod-automod-spam": "n",
        "mod-words": "n",
        "mod-links": "n",
        "mod-native": "n",
        "mod-ai": "n",
        "sec-raid": "n",
        "sec-nuke": "n",
        "sec-captcha": "n",
        "sec-age": "n",
        "sec-phish": "n",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "n",
        "sec-backup": "n",
        "log-msg": "n",
        "log-members": "n",
        "log-server": "n",
        "log-voice": "n",
        "log-split": "n",
        "lvl-text": "n",
        "lvl-voice": "n",
        "lvl-rewards": "n",
        "lvl-board": "n",
        "lvl-tuning": "n",
        "lvl-card": "n",
        "eco-currency": "n",
        "eco-gamble": "n",
        "eco-minigames": "n",
        "eco-rpg": "n",
        "roles-welcome": "n",
        "roles-card": "n",
        "roles-autorole": "n",
        "roles-reaction": "n",
        "roles-buttons": "n",
        "roles-temp": "n",
        "cc-basic": "n",
        "cc-script": "n",
        "cc-storage": "n",
        "cc-autoresp": "n",
        "cc-scheduled": "n",
        "cc-embed": "n",
        "cc-sticky": "n",
        "soc-twitch": "n",
        "soc-youtube": "n",
        "soc-kick": "n",
        "soc-tiktok": "n",
        "soc-reddit-rss": "n",
        "soc-x": "n",
        "soc-liverole": "n",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "n",
        "mus-spotify": "n",
        "mus-filters": "n",
        "mus-247": "n",
        "mus-playlists": "n",
        "voice-temp": "n",
        "voice-sounds": "n",
        "tix-panels": "n",
        "tix-forms": "n",
        "tix-transcripts": "n",
        "tix-modmail": "n",
        "tix-dashboard": "n",
        "com-giveaways": "n",
        "com-polls": "l",
        "com-suggestions": "n",
        "com-events": "l",
        "com-reminders": "y",
        "com-birthdays": "n",
        "com-starboard": "n",
        "com-counting": "n",
        "com-confessions": "n",
        "stat-counters": "n",
        "stat-charts": "n",
        "stat-member": "n",
        "stat-export": "?",
        "plat-dashboard": "y",
        "plat-branded": "p",
        "plat-search": "n",
        "plat-msgedit": "?",
        "plat-free": "n"
      },
      "notes": {
        "com-events": "free: events, RSVP, reminders; premium: repeating events, custom RSVP options, waitlists, attendee roles, two-way calendar sync",
        "com-polls": "free polls; premium: time finder/availability polls and role-restricted polls",
        "stat-export": "Notes mention exportable event/attendee data but not confirmed",
        "plat-branded": "Pro only; the name still shows in DMs, command menu and status",
        "plat-msgedit": "Web event pages let admins edit events; not confirmed that it edits the posted message"
      },
      "strengths": [
        "Natural-language time entry with automatic time zones",
        "Google Calendar sync",
        "API and webhooks on Pro"
      ],
      "limits": [
        "Events and polls only",
        "Free tier: 24-hour logs, 3 template favourites, no recurring events",
        "White-labelling is incomplete"
      ],
      "vsCertifried": [
        "Calendar-specialist depth: natural-language times and two-way Google Calendar sync; CertiFried's calendar link goes one way"
      ],
      "dashboard": "Optional web dashboard with event creation, listings, polls, templates, logs and settings; not seen (login needed), described from the manual.",
      "sources": [
        "https://sesh.fyi/",
        "https://sesh.fyi/premium",
        "https://sesh.fyi/manual/"
      ]
    },
    {
      "id": "apollo",
      "name": "Apollo",
      "url": "https://apollo.fyi",
      "kind": "Events",
      "reach": "300,000+ servers (its claim)",
      "summary": "Event and RSVP bot with a web dashboard for organisers, suited to raid rosters, leagues and recurring community events.",
      "pricing": {
        "free": true,
        "tiers": [
          {
            "name": "Premium",
            "note": "$72 billed annually",
            "price": "$6",
            "period": "month"
          },
          {
            "name": "Premium Pro",
            "note": "$240 billed annually",
            "price": "$20",
            "period": "month"
          }
        ],
        "note": "Monthly price on the monthly toggle not read; memberships are transferable between servers; 7-day refund, no free trial. Seen 30 Nov 2026."
      },
      "cells": {
        "mod-cmds": "n",
        "mod-warn-escalate": "n",
        "mod-temp": "n",
        "mod-cases": "n",
        "mod-automod-spam": "n",
        "mod-words": "n",
        "mod-links": "n",
        "mod-native": "n",
        "mod-ai": "n",
        "sec-raid": "n",
        "sec-nuke": "n",
        "sec-captcha": "n",
        "sec-age": "n",
        "sec-phish": "n",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "n",
        "sec-backup": "n",
        "log-msg": "n",
        "log-members": "n",
        "log-server": "n",
        "log-voice": "n",
        "log-split": "n",
        "lvl-text": "n",
        "lvl-voice": "n",
        "lvl-rewards": "n",
        "lvl-board": "n",
        "lvl-tuning": "n",
        "lvl-card": "n",
        "eco-currency": "n",
        "eco-gamble": "n",
        "eco-minigames": "n",
        "eco-rpg": "n",
        "roles-welcome": "n",
        "roles-card": "n",
        "roles-autorole": "n",
        "roles-reaction": "n",
        "roles-buttons": "n",
        "roles-temp": "n",
        "cc-basic": "n",
        "cc-script": "n",
        "cc-storage": "n",
        "cc-autoresp": "n",
        "cc-scheduled": "?",
        "cc-embed": "n",
        "cc-sticky": "n",
        "soc-twitch": "n",
        "soc-youtube": "n",
        "soc-kick": "n",
        "soc-tiktok": "n",
        "soc-reddit-rss": "n",
        "soc-x": "n",
        "soc-liverole": "n",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "n",
        "mus-spotify": "n",
        "mus-filters": "n",
        "mus-247": "n",
        "mus-playlists": "n",
        "voice-temp": "n",
        "voice-sounds": "n",
        "tix-panels": "n",
        "tix-forms": "n",
        "tix-transcripts": "n",
        "tix-modmail": "n",
        "tix-dashboard": "n",
        "com-giveaways": "n",
        "com-polls": "n",
        "com-suggestions": "n",
        "com-events": "l",
        "com-reminders": "l",
        "com-birthdays": "n",
        "com-starboard": "n",
        "com-counting": "n",
        "com-confessions": "n",
        "stat-counters": "n",
        "stat-charts": "n",
        "stat-member": "n",
        "stat-export": "n",
        "plat-dashboard": "y",
        "plat-branded": "p",
        "plat-search": "n",
        "plat-msgedit": "y",
        "plat-free": "n"
      },
      "notes": {
        "com-events": "free: 1 active recurring event, signup presets; premium: unlimited recurring, per-option capacity and role limits, Google Calendar auto-sync; Pro: cross-posting",
        "com-reminders": "free: 1 reminder per event; premium: up to 5 with custom text",
        "cc-scheduled": "Scheduled posts and digests are listed; tier not captured, and they post events, not general messages",
        "plat-branded": "Premium Pro only: bot name, bio, avatar and banner",
        "plat-msgedit": "Dashboard edits sync back to the Discord event post"
      },
      "strengths": [
        "Per-option capacity, waitlists and role limits",
        "Drafts, schedule view and archive in the dashboard",
        "Clear cancellation and refund terms"
      ],
      "limits": [
        "Events only",
        "Free tier: 1 recurring event, 1 reminder, 2 months history",
        "Branding only on the $20 tier; no trial"
      ],
      "vsCertifried": [
        "Event-specialist features such as waitlists, per-option capacity and cross-server posting"
      ],
      "dashboard": "Dashboard ('Event Horizon') with drafts, a schedule overview, archive and edits that sync to Discord; login needed, so described from the marketing page.",
      "sources": [
        "https://apollo.fyi/",
        "https://apollo.fyi/premium"
      ]
    },
    {
      "id": "statbot",
      "name": "Statbot",
      "url": "https://statbot.net",
      "checked": "2026-12-29",
      "kind": "Stats",
      "reach": "937,852 servers (its claim)",
      "summary": "Analytics bot with activity charts, channel counters (Statdocks) and activity-based roles (Statroles), suited to community managers who want data.",
      "pricing": {
        "free": true,
        "tiers": [
          {
            "name": "Top Picks bundle",
            "note": "History + Data+ + Drilldowns; sale price from $8.97",
            "price": "$8.52",
            "period": "month"
          },
          {
            "name": "Stat Essentials bundle",
            "note": "adds Statdocks+; sale price from $11.96",
            "price": "$10.76",
            "period": "month"
          },
          {
            "name": "All For Less bundle",
            "note": "all five upgrades plus API; sale price from $14.95",
            "price": "$8.97",
            "period": "month"
          }
        ],
        "note": "Premium is five separate per-server upgrades (History, Data+, Drilldowns, Statdocks+, Statroles+); individual prices were not shown. Prices seen during a Black Friday sale on 30 Nov 2026."
      },
      "cells": {
        "mod-cmds": "n",
        "mod-warn-escalate": "n",
        "mod-temp": "n",
        "mod-cases": "n",
        "mod-automod-spam": "n",
        "mod-words": "n",
        "mod-links": "n",
        "mod-native": "n",
        "mod-ai": "n",
        "sec-raid": "n",
        "sec-nuke": "n",
        "sec-captcha": "n",
        "sec-age": "n",
        "sec-phish": "n",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "n",
        "sec-backup": "n",
        "log-msg": "n",
        "log-members": "n",
        "log-server": "n",
        "log-voice": "n",
        "log-split": "n",
        "lvl-text": "n",
        "lvl-voice": "n",
        "lvl-rewards": "l",
        "lvl-board": "l",
        "lvl-tuning": "n",
        "lvl-card": "n",
        "eco-currency": "n",
        "eco-gamble": "n",
        "eco-minigames": "n",
        "eco-rpg": "n",
        "roles-welcome": "n",
        "roles-card": "n",
        "roles-autorole": "n",
        "roles-reaction": "n",
        "roles-buttons": "n",
        "roles-temp": "n",
        "cc-basic": "n",
        "cc-script": "n",
        "cc-storage": "n",
        "cc-autoresp": "n",
        "cc-scheduled": "n",
        "cc-embed": "n",
        "cc-sticky": "n",
        "soc-twitch": "n",
        "soc-youtube": "n",
        "soc-kick": "n",
        "soc-tiktok": "n",
        "soc-reddit-rss": "n",
        "soc-x": "n",
        "soc-liverole": "n",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "n",
        "mus-spotify": "n",
        "mus-filters": "n",
        "mus-247": "n",
        "mus-playlists": "n",
        "voice-temp": "n",
        "voice-sounds": "n",
        "tix-panels": "n",
        "tix-forms": "n",
        "tix-transcripts": "n",
        "tix-modmail": "n",
        "tix-dashboard": "n",
        "com-giveaways": "n",
        "com-polls": "n",
        "com-suggestions": "n",
        "com-events": "n",
        "com-reminders": "n",
        "com-birthdays": "n",
        "com-starboard": "n",
        "com-counting": "n",
        "com-confessions": "n",
        "stat-counters": "l",
        "stat-charts": "l",
        "stat-member": "l",
        "stat-export": "p",
        "plat-dashboard": "y",
        "plat-branded": "n",
        "plat-search": "n",
        "plat-msgedit": "n",
        "plat-free": "n"
      },
      "notes": {
        "lvl-rewards": "Statroles give and remove roles from activity; free: one condition, checked every 3 hours; Statroles+: combined conditions on your own schedule",
        "lvl-board": "/top lists are free but capped; unlimited members needs Drilldowns",
        "stat-counters": "Statdocks free with limits; Statdocks+ adds more counter types and faster updates",
        "stat-charts": "free: 30-day lookback; History adds older data; heatmaps and emoji stats are Data+",
        "stat-member": "free: any member or channel, 30 days back; older data and side-by-side pages are upgrades",
        "stat-export": "Docs list CSV export under Drilldowns; the export button was visible on the dashboard"
      },
      "strengths": [
        "Statroles add and remove roles from time-window activity",
        "Counters, clocks and goals in one channel",
        "Saveable filter presets and drilldowns"
      ],
      "limits": [
        "Stats only; no moderation, welcome or logging",
        "Data from before the bot joined cannot be recovered",
        "Depth is paywalled; individual prices not shown"
      ],
      "vsCertifried": [
        "A developer API for your server's statistics",
        "Charts that put several members or channels side by side (paid)"
      ],
      "dashboard": "Full dashboard with overview charts, CSV and chart export, filters and presets, drilldown pages and role-based access; a public demo server is viewable logged out.",
      "sources": [
        "https://statbot.net/",
        "https://statbot.net/upgrade",
        "https://docs.statbot.net/",
        "https://statbot.net/dashboard (signed-in view)"
      ]
    },
    {
      "id": "serverstats",
      "name": "ServerStats",
      "url": "https://serverstats.bot",
      "kind": "Stats",
      "reach": "3,500,000+ servers (its claim)",
      "summary": "Counter bot that shows member and server numbers as auto-updating channel names, set up with one slash command.",
      "pricing": {
        "free": true,
        "tiers": [],
        "note": "A premium option exists through Patreon (a /premium command is listed), but tiers and prices were not seen."
      },
      "cells": {
        "mod-cmds": "n",
        "mod-warn-escalate": "n",
        "mod-temp": "n",
        "mod-cases": "n",
        "mod-automod-spam": "n",
        "mod-words": "n",
        "mod-links": "n",
        "mod-native": "n",
        "mod-ai": "n",
        "sec-raid": "n",
        "sec-nuke": "n",
        "sec-captcha": "n",
        "sec-age": "n",
        "sec-phish": "n",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "n",
        "sec-backup": "n",
        "log-msg": "n",
        "log-members": "n",
        "log-server": "n",
        "log-voice": "n",
        "log-split": "n",
        "lvl-text": "n",
        "lvl-voice": "n",
        "lvl-rewards": "n",
        "lvl-board": "n",
        "lvl-tuning": "n",
        "lvl-card": "n",
        "eco-currency": "n",
        "eco-gamble": "n",
        "eco-minigames": "n",
        "eco-rpg": "n",
        "roles-welcome": "?",
        "roles-card": "n",
        "roles-autorole": "n",
        "roles-reaction": "n",
        "roles-buttons": "n",
        "roles-temp": "n",
        "cc-basic": "n",
        "cc-script": "n",
        "cc-storage": "n",
        "cc-autoresp": "n",
        "cc-scheduled": "n",
        "cc-embed": "n",
        "cc-sticky": "n",
        "soc-twitch": "n",
        "soc-youtube": "n",
        "soc-kick": "n",
        "soc-tiktok": "n",
        "soc-reddit-rss": "n",
        "soc-x": "n",
        "soc-liverole": "n",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "n",
        "mus-spotify": "n",
        "mus-filters": "n",
        "mus-247": "n",
        "mus-playlists": "n",
        "voice-temp": "n",
        "voice-sounds": "n",
        "tix-panels": "n",
        "tix-forms": "n",
        "tix-transcripts": "n",
        "tix-modmail": "n",
        "tix-dashboard": "n",
        "com-giveaways": "n",
        "com-polls": "n",
        "com-suggestions": "n",
        "com-events": "n",
        "com-reminders": "n",
        "com-birthdays": "n",
        "com-starboard": "n",
        "com-counting": "n",
        "com-confessions": "n",
        "stat-counters": "y",
        "stat-charts": "n",
        "stat-member": "n",
        "stat-export": "?",
        "plat-dashboard": "n",
        "plat-branded": "n",
        "plat-search": "n",
        "plat-msgedit": "n",
        "plat-free": "n"
      },
      "notes": {
        "stat-counters": "Counters, goal and game counters, categories and number formats via /setup and /counter; premium perks unseen",
        "stat-export": "/data and /members export stored data as files; CSV format not confirmed",
        "roles-welcome": "A /welcome command exists; tier and features not described"
      },
      "strengths": [
        "One-command setup",
        "/check audits counters and permissions",
        "Data export commands"
      ],
      "limits": [
        "No web dashboard",
        "Premium perks not described on the site",
        "Counters only"
      ],
      "vsCertifried": [],
      "dashboard": "No web dashboard; everything is slash commands and renaming channels.",
      "sources": [
        "https://serverstats.bot/",
        "https://serverstats.bot/setup",
        "https://serverstats.bot/commands"
      ]
    },
    {
      "id": "zira",
      "name": "Zira",
      "url": "https://zira.bot",
      "checked": "2026-12-29",
      "kind": "Reaction roles",
      "reach": "1.9 million servers (its claim)",
      "summary": "A role-menu specialist with button roles, reaction roles, giveaways and polls, suited to servers that mainly need self-serve roles.",
      "pricing": {
        "free": true,
        "tiers": [
          {
            "name": "Premium",
            "note": "per server; free 7-day trial",
            "price": "$2",
            "period": "30 days"
          },
          {
            "name": "Lifetime",
            "note": "per server",
            "price": "$50",
            "period": "one-time"
          },
          {
            "name": "Zira Pro",
            "note": "your own bot in up to 25 servers, premium included",
            "price": "$9.99",
            "period": "month"
          }
        ],
        "note": "prices seen 29 Dec 2026; premium can also be earned by voting or boosting"
      },
      "cells": {
        "mod-cmds": "n",
        "mod-warn-escalate": "n",
        "mod-temp": "n",
        "mod-cases": "n",
        "mod-automod-spam": "n",
        "mod-words": "n",
        "mod-links": "n",
        "mod-native": "n",
        "mod-ai": "n",
        "sec-raid": "n",
        "sec-nuke": "n",
        "sec-captcha": "y",
        "sec-age": "y",
        "sec-phish": "n",
        "sec-impersonation": "n",
        "sec-globalban": "n",
        "sec-quarantine": "n",
        "sec-backup": "n",
        "log-msg": "n",
        "log-members": "n",
        "log-server": "n",
        "log-voice": "n",
        "log-split": "n",
        "lvl-text": "n",
        "lvl-voice": "n",
        "lvl-rewards": "n",
        "lvl-board": "n",
        "lvl-tuning": "n",
        "lvl-card": "n",
        "eco-currency": "n",
        "eco-gamble": "n",
        "eco-minigames": "n",
        "eco-rpg": "n",
        "roles-welcome": "y",
        "roles-card": "n",
        "roles-autorole": "l",
        "roles-reaction": "l",
        "roles-buttons": "l",
        "roles-temp": "l",
        "cc-basic": "n",
        "cc-script": "n",
        "cc-storage": "n",
        "cc-autoresp": "n",
        "cc-scheduled": "n",
        "cc-embed": "y",
        "cc-sticky": "n",
        "soc-twitch": "n",
        "soc-youtube": "n",
        "soc-kick": "n",
        "soc-tiktok": "n",
        "soc-reddit-rss": "n",
        "soc-x": "n",
        "soc-liverole": "n",
        "soc-linkedroles": "n",
        "soc-analytics": "n",
        "mus-play": "l",
        "mus-spotify": "l",
        "mus-filters": "l",
        "mus-247": "p",
        "mus-playlists": "y",
        "voice-temp": "y",
        "voice-sounds": "n",
        "tix-panels": "n",
        "tix-forms": "n",
        "tix-transcripts": "n",
        "tix-modmail": "n",
        "tix-dashboard": "n",
        "com-giveaways": "l",
        "com-polls": "l",
        "com-suggestions": "l",
        "com-events": "n",
        "com-reminders": "n",
        "com-birthdays": "n",
        "com-starboard": "n",
        "com-counting": "n",
        "com-confessions": "n",
        "stat-counters": "n",
        "stat-charts": "n",
        "stat-member": "n",
        "stat-export": "n",
        "plat-dashboard": "y",
        "plat-branded": "p",
        "plat-search": "y",
        "plat-msgedit": "y",
        "plat-free": "n"
      },
      "notes": {
        "roles-buttons": "10 messages with 15 buttons free; unlimited messages with 25 on premium",
        "com-suggestions": "free with voting; a cooldown and anonymous ideas are premium",
        "mus-play": "Zira Music plays from its own song library, not arbitrary sites; free volume capped at 100, premium 200; YouTube and Spotify song links resolve only if the song is in the library",
        "mus-spotify": "single Spotify song links work if in the library; playlists via Spotify import; SoundCloud links not supported",
        "mus-247": "/nonstop 24/7 playback needs Premium",
        "mus-playlists": "personal playlists, Liked Songs, sharing links, Spotify import",
        "mus-filters": "bass boost free, all 5 on premium",
        "voice-temp": "private voice rooms; user limit and bitrate are premium",
        "com-giveaways": "10 at once with 10 winners free; unlimited with 50 on premium",
        "roles-autorole": "5 for people and 5 for bots free, unlimited on premium",
        "roles-reaction": "100 free, unlimited on premium; one-click move to button roles",
        "roles-temp": "up to 14 days free, up to 365 days on premium",
        "plat-msgedit": "messages Zira sent can be edited in its embed builder",
        "sec-captcha": "Member Verification: a short check in the browser, or a phone code (100 texts a month free)",
        "sec-age": "tells staff when accounts verify from the same connection; no account-age rule seen",
        "com-polls": "5 open polls with 5 options free; unlimited with 25 on premium",
        "plat-branded": "Zira Pro: a bot of your own, $9.99 a month",
        "plat-search": "a search field on the dashboard opens the right page"
      },
      "strengths": [
        "Drag-and-drop button role builder with action chains",
        "Reaction-role migration to buttons",
        "Verification with a browser or phone check in the free plan",
        "Low-cost premium with a lifetime option"
      ],
      "limits": [
        "No moderation, leveling, tickets or custom commands",
        "Timed roles end after 14 days on the free plan",
        "Music is a separate bot"
      ],
      "vsCertifried": [
        "Role menus are its specialty: one button can add, remove and swap several roles, with groups and required roles",
        "An AI assistant such as Claude can set it up for you"
      ],
      "dashboard": "Newly launched dashboard with a drag-and-drop role menu builder, embed preview, giveaways, polls and suggestion review; about 30 languages; not opened because no accessible server.",
      "sources": [
        "https://zira.bot",
        "https://zira.bot/pro",
        "https://docs.zira.bot",
        "https://docs.zira.bot/premium",
        "https://docs.zira.bot/guides/verification"
      ]
    }
  ]
};
