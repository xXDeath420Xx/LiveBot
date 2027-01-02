/*
 * The incumbent-bot registry — who we recognise, what they do, and what we offer instead.
 *
 * WHY THIS IS A CATALOG AND NOT A MAP OF IDS
 *
 * The first version of this was `{ '<snowflake>': { name, feature } }`, hand-typed from one
 * server's scan. It worked perfectly on that server and recognised almost nothing anywhere else:
 * the second server it met had Streamcord, YAGPDB, Arcane and Dank Memer, four of the most common
 * bots on Discord, and reported all four as "unrecognised — needs a look". A takeover page that
 * cannot name the bots it is looking at is not an audit, it is a list of strangers.
 *
 * So each entry carries every handle a bot can show up under:
 *   • `ids`     — its application id(s). Exact, when we have it.
 *   • `aliases` — anchored name patterns, for the two cases an id never covers: a bot that posts
 *                 through a WEBHOOK (the author id is the webhook's, not the bot's), and a bot
 *                 whose id we simply do not know. Anchored, never a substring sweep, so a member
 *                 nicknamed "carl" is not mistaken for Carl-bot.
 *
 * And `features` is a LIST. Most of the big bots do six things at once; describing YAGPDB as "the
 * autorole bot" and planning around that loses its logging, its reaction roles and its welcome
 * message the moment somebody retires it.
 *
 * COVERAGE IS AN HONEST VERDICT, NOT A SALES PITCH
 *   'full'    — we reproduce what it does. Retiring it loses the server nothing.
 *   'partial' — we reproduce the core but not all of it. `why` says exactly what does not survive.
 *   'none'    — genuinely nothing to replace. KEEP it. This is a decision, not a failure.
 *
 * Adding a bot here is the only step needed to teach the audit about it. Nothing else in the
 * takeover engine knows any bot's name.
 */
import { privateValue } from './private-values.js';

/**
 * What we actually have, keyed by the feature name the catalog uses.
 *
 * `kind` decides how a step reads in the plan and is the difference between an honest audit and a
 * checklist of lies:
 *   'config'   — we write a config row for it. The plan can apply it.
 *   'standing' — a command that exists on the bot from startup. Nothing to set up; parity is real
 *                the moment the incumbent is gone.
 *   'manual'   — real, but a human has to make a decision we must not make for them (which channel,
 *                which role, what the welcome message says).
 */
export const FEATURES = Object.freeze({
  // `page` is the dashboard page that sets the feature up (/manage/<guild>/<page>). Every feature has
  // to be usable from the dashboard, so the audit links there instead of only naming a command.
  // tests/takeover-catalog.test.js checks each page exists and each command path is a real one.
  counting:        { label: 'Counting',              replacement: '/arcade counting setup',  kind: 'config',   page: 'counting' },
  streams:         { label: 'Stream announcements',   replacement: '/socials',                kind: 'config',   page: 'streamers' },
  logging:         { label: 'Server logging',         replacement: '/manage logs-setup',      kind: 'config',   page: 'logging' },
  reaction_roles:  { label: 'Self-assign roles',      replacement: '/manage roles',           kind: 'manual',   page: 'reaction-roles' },
  timezone:        { label: 'Timezones',              replacement: '/timezone',               kind: 'config',   page: 'minigames' },
  catbot:          { label: 'Cat Bot',                replacement: '/cat',                    kind: 'config',   page: 'minigames' },
  growtree:        { label: 'Grow a Tree',            replacement: '/tree',                   kind: 'config',   page: 'minigames' },
  owo:             { label: 'OwO',                    replacement: '/owo (and the owo prefix)', kind: 'config', page: 'owo' },
  cannabis:        { label: 'Cannabis commands',      replacement: '/puff /pass /cheers … (switched on for this server)', kind: 'config', page: 'cannabis' },
  emoji:           { label: 'Emoji tools',            replacement: '/emoji steal|add|remove|list', kind: 'standing', page: 'emoji-manager' },
  custom_commands: { label: 'Custom chat replies',    replacement: 'the Command Center',      kind: 'manual',   page: 'custom-commands' },
  throne:          { label: 'Throne wishlist',        replacement: '/creator throne',         kind: 'config',   page: 'throne' },
  free_games:      { label: 'Free games feed',        replacement: '/alerts freegames',       kind: 'config',   page: 'free-games' },
  birthday:        { label: 'Birthdays',              replacement: '/engage birthday',        kind: 'config',   page: 'birthday' },
  lastfm:          { label: 'Last.fm',                replacement: 'nothing here, keep that bot (Last.fm asks CertiFried for a paid plan)', kind: 'manual', page: 'music' },
  moderation:      { label: 'Moderation & protection', replacement: '/warn, /timeout, /kick, /admin mod, /protection', kind: 'config',  page: 'moderation' },
  kofi:            { label: 'Ko-fi supporter roles',  replacement: '/creator kofi',           kind: 'config',   page: 'kofi' },
  soundboard:      { label: 'Soundboard',             replacement: '/soundboard',             kind: 'manual',   page: 'soundboard' },

  // Everything below here is what the first audit could not see. These are the features the most
  // common bots on Discord actually get hired for.
  leveling:        { label: 'Levels & ranks',         replacement: '/level, /rankcard',       kind: 'config',   page: 'leveling' },
  welcome:         { label: 'Welcome messages',       replacement: '/manage welcome',         kind: 'manual',   page: 'welcome' },
  autorole:        { label: 'Auto-role on join',      replacement: '/manage welcome set-autorole', kind: 'manual', page: 'utilities' },
  tickets:         { label: 'Support tickets',        replacement: '/support ticket panel',   kind: 'manual',   page: 'tickets' },
  starboard:       { label: 'Starboard',              replacement: '/community starboard setup', kind: 'manual', page: 'starboard' },
  suggestions:     { label: 'Suggestions',            replacement: '/engage suggest',         kind: 'manual',   page: 'suggestions' },
  giveaways:       { label: 'Giveaways',              replacement: '/manage giveaway',        kind: 'standing', page: 'giveaways' },
  polls:           { label: 'Polls',                  replacement: '/manage poll',            kind: 'standing', page: 'polls' },
  music:           { label: 'Music',                  replacement: '/music (24/7 with /music settings 247)', kind: 'standing', page: 'music' },
  economy:         { label: 'Economy & games',        replacement: '/economy, /fish, /rpg',   kind: 'standing', page: 'economy' },
  qotd:            { label: 'Question of the day',    replacement: '/qotd',                   kind: 'config',   page: 'qotd' },
  events:          { label: 'Events & sign-ups',      replacement: '/schedule signup',        kind: 'manual',   page: 'event-reminders' },
  forms:           { label: 'Applications & forms',   replacement: '/support forms',          kind: 'manual',   page: 'forms' },
  temp_voice:      { label: 'Temporary voice rooms',  replacement: '/admin temp-channel setup', kind: 'manual', page: 'utilities' },
  auto_publish:    { label: 'Auto-publish announcements', replacement: '/alerts autopublish', kind: 'config',   page: 'utilities' },
  role_lists:      { label: 'Role member lists',      replacement: '/server role members',    kind: 'standing', page: 'role-manager' },

  // Added 2026-12-28 from what real scans found bots doing that the catalog had no word for. Each of
  // these was already a CertiFried feature; the audit simply could not say so, and a bot it could
  // not name read as one we could not replace.
  proxy:           { label: 'Proxy members (plural systems, characters)', replacement: '/proxy member add, /proxy front switch', kind: 'manual', page: 'proxy' },
  tts:             { label: 'Text to speech in voice', replacement: '/voice reader enable (and /tools tts speak)', kind: 'manual', page: 'voice-reader' },
  reminders:       { label: 'Reminders',              replacement: '/notes remind me', kind: 'manual', page: 'reminders' },
  sticky:          { label: 'Sticky messages',        replacement: '/notes sticky set',       kind: 'manual',   page: 'sticky' },
  stat_channels:   { label: 'Stat counter channels',  replacement: 'Stat display channels',   kind: 'manual',   page: 'stat-displays' },
  auto_purge:      { label: 'Scheduled channel clears', replacement: 'Auto purge',            kind: 'manual',   page: 'auto-purge' },
  game_news:       { label: 'Game patch notes',       replacement: '/alerts gamenews add',    kind: 'manual',   page: 'game-news' },
  social_feeds:    { label: 'YouTube, X, Bluesky & RSS feeds', replacement: '/socials feed',  kind: 'manual',   page: 'feeds' },
  tiktok:          { label: 'TikTok alerts',          replacement: 'TikTok live alerts and new videos', kind: 'manual', page: 'tiktok' },
  clips:           { label: 'Twitch clips feed',      replacement: '/alerts clips add',       kind: 'manual',   page: 'twitch-clips' },
  shoutouts:       { label: 'Stream shoutouts',       replacement: '/alerts shoutout',        kind: 'manual',   page: 'shoutout' },
  verification:    { label: 'Verification gate (CAPTCHA or rules)', replacement: '/systems verification setup', kind: 'manual', page: 'verification' },
  alt_detection:   { label: 'Alt-account detection',  replacement: 'Alt detection',           kind: 'config',   page: 'alt-detection' },
  multistream:     { label: 'Restream (one stream sent to several platforms)', replacement: '/stream: one stream from OBS, sent on to Twitch, YouTube, Kick, TikTok, X, Instagram, Facebook or any RTMP server', kind: 'manual', page: null, href: '/stream' },
  chat_relay:      { label: 'Stream chat relay to Discord', replacement: 'CertiFried Studio → Chat relay (Twitch, Kick, YouTube)', kind: 'manual', page: null, href: '/stream/bot' },
  backups:         { label: 'Server backups & restore', replacement: '/admin backup create',  kind: 'standing', page: 'backups' },
  stats:           { label: 'Server stats & activity graphs', replacement: '/server stats, /stats chart', kind: 'standing', page: 'analytics' },
  ai_chat:         { label: 'AI chat',                replacement: '/manage ai enable',       kind: 'config',   page: 'ai-assistant' },
  pokemon:         { label: 'Pokémon catching',       replacement: '/pokemon',                kind: 'config',   page: 'pokemon' },
  destiny:         { label: 'Destiny 2 careers and clans', replacement: '/destiny',           kind: 'manual',   page: 'destiny' },
  fun:             { label: 'Fun & social commands',  replacement: '/fun',                    kind: 'standing', page: 'fun' },
});

/** The single source of truth. Order is irrelevant; lookup is by index built below. */
const CATALOG = [
  // ── The all-rounders. These are the bots a takeover usually meets. ────────────
  {
    name: 'Dyno', ids: ['155149108183695360'], aliases: [/^dyno\b/i],
    // `reaction_roles` belongs here: Dyno's role panels are one of the most-used things it does, and
    // leaving it off meant its "select :purple_circle: for Affiliate" panel could not even be
    // classified — reaction_roles was not in the running for a bot that plainly runs one.
    features: ['logging', 'moderation', 'reaction_roles', 'autorole', 'custom_commands', 'welcome',
      'starboard', 'suggestions'],
    coverage: 'full',
  },
  {
    name: 'YAGPDB.xyz', ids: ['204255221017214977'], aliases: [/^yagpdb/i],
    // `streams` is in here because servers really do use YAGPDB's feed module for live alerts — the
    // scan that prompted this found 175 of its stream announcements. A feature list written from the
    // bot's marketing page instead of from what it actually posted would have missed every one.
    features: ['moderation', 'autorole', 'reaction_roles', 'custom_commands', 'welcome', 'logging',
      'starboard', 'streams'],
    coverage: 'partial',
    why: "we cover its moderation, roles, welcome and logging. What does NOT come across is YAGPDB's "
      + 'custom-command scripting language — templated commands with variables and conditionals have '
      + 'to be rewritten as plain replies on the Custom commands page.',
  },
  {
    name: 'MEE6', ids: ['159985870458322944'], aliases: [/^mee6/i],
    features: ['leveling', 'welcome', 'autorole', 'moderation', 'custom_commands', 'streams'],
    coverage: 'full',
    // Not a coverage caveat — an ORDER-OF-OPERATIONS one. See feedback_mee6_migration_order.
    why: 'bring its levels over before it leaves (Leveling, "Levels from another bot"): MEE6 takes its board with it, and '
      + 'there is no way to get it back afterwards.',
  },
  {
    name: 'Carl-bot', ids: ['235148962103951360'], aliases: [/^carl-?bot/i],
    // `polls`: Carl-bot's "**<member>** asks: <question>" with number reactions is a poll, and it was
    // read as a role panel with ten dead buttons until it had a feature to belong to.
    features: ['reaction_roles', 'logging', 'moderation', 'custom_commands', 'welcome', 'starboard', 'suggestions',
      'autorole', 'polls'],
    coverage: 'full',
  },
  {
    name: 'ProBot', ids: ['282859044593598464'], aliases: [/^probot/i],
    features: ['leveling', 'welcome', 'moderation', 'autorole', 'logging'],
    coverage: 'partial',
    why: "ProBot's image-based welcome cards are its own renderer — the welcome message comes across, "
      + 'the generated banner does not.',
  },

  // ── Levels ───────────────────────────────────────────────────────────────────
  {
    name: 'Arcane', ids: ['437808476106784770'], aliases: [/^arcane\b/i],
    features: ['leveling', 'moderation', 'autorole', 'welcome'],
    coverage: 'full',
    why: 'level roles come across. Arcane has no export for its levels: write them down as a list, one member per line, and '
      + 'bring it over on Leveling ("Levels from another bot"), or members keep their ROLE and start counting from zero.',
  },
  {
    name: 'Tatsu', ids: ['172002275412279296'], aliases: [/^tatsu/i],
    features: ['leveling', 'economy'],
    coverage: 'partial',
    why: "levels come across. Tatsu's own currency, inventory and pets do not — they live in its "
      + 'global economy, which is shared across every server it is in.',
  },
  { name: 'Amari', aliases: [/^amari/i], features: ['leveling'], coverage: 'full' },
  { name: 'Polaris', aliases: [/^polaris/i], features: ['leveling'], coverage: 'full' },

  // ── Streams ──────────────────────────────────────────────────────────────────
  {
    name: 'Streamcord', ids: ['375805687529209857'], aliases: [/^streamcord/i],
    features: ['streams'], coverage: 'full',
    why: 'Twitch, YouTube and Kick live alerts, with the same ping role and channel. We add TikTok, '
      + 'which Streamcord does not do.',
  },
  { name: 'Pingcord', ids: ['282286160494067712'], aliases: [/^pingcord/i], features: ['streams'], coverage: 'full' },
  { name: 'Nova', aliases: [/^nova\b/i], features: ['streams'], coverage: 'full' },
  {
    name: 'Lurker.tv', ids: ['377796671113003008'], aliases: [/^lurker\b/i],
    features: ['streams'], coverage: 'partial',
    why: 'the live role and the go-live announcements come across through auto-track. Lurker\'s lurk '
      + 'points and levels do not, on purpose: they are its own reward system and are not carried over.',
  },
  {
    name: 'StreamElements', aliases: [/^streamelements/i], features: ['streams'], coverage: 'partial',
    why: 'the Discord live alert comes across. Everything StreamElements does on the TWITCH side — '
      + 'overlays, alerts, loyalty points — is not a Discord feature and stays where it is.',
  },

  // ── Tickets, forms, events ───────────────────────────────────────────────────
  {
    name: 'Ticket Tool', ids: ['557628352828014614'], aliases: [/^ticket ?tool/i],
    features: ['tickets'], coverage: 'full',
    why: 'panels, numbering, several staff roles, claiming, a per-member open-ticket limit and '
      + 'transcripts (also sent to the opener by DM) all come across, and a closed ticket can be renamed and '
      + 'moved to a closed category with Transcript, Reopen and Delete buttons. Existing OPEN tickets do '
      + 'not migrate — close them, or leave the old bot until they are closed.',
  },
  { name: 'Tickety', aliases: [/^tickety/i], features: ['tickets'], coverage: 'full' },
  {
    name: 'Tickets', ids: ['508391840525975553'], aliases: [/^tickets$/i], features: ['tickets'], coverage: 'full',
    why: 'Tickets shut down in March 2025, so it has not opened a ticket since. /support panel does what it did.',
  },
  { name: 'Sesh', ids: ['616754792965865495'], aliases: [/^sesh\b/i], features: ['events'], coverage: 'partial',
    why: 'sign-ups, seats, a waiting list, reminders, repeating events and polls for finding a date are all here, and a link shows the events in Google Calendar, Apple Calendar or Outlook. '
      + 'That link goes one way: what is changed in the calendar does not come back to Discord, as it does with sesh\'s two-way sync.' },

  // ── Single-purpose ───────────────────────────────────────────────────────────
  { name: 'counting', ids: ['510016054391734273'], features: ['counting'], coverage: 'full' },
  { name: 'Counting Bot', ids: ['696797815782768650'], aliases: [/^counting ?bot/i], features: ['counting'], coverage: 'full' },
  { name: 'Friend Time', ids: ['471091072546766849'], aliases: [/^friend ?time/i], features: ['timezone'], coverage: 'full' },
  { name: 'Cat Bot', ids: ['966695034340663367'], aliases: [/^cat ?bot/i], features: ['catbot'], coverage: 'full' },
  { name: 'Grow a Tree', ids: ['972637072991068220'], aliases: [/^grow ?a ?tree/i], features: ['growtree'], coverage: 'full' },
  { name: 'OwO', ids: ['408785106942164992'], aliases: [/^owo$/i], features: ['owo'], coverage: 'full' },
  { name: 'CannaFriend', ids: ['1071983600729346208'], aliases: [/^cannafriend/i], features: ['cannabis'], coverage: 'full' },
  { name: 'Sx Bot', ids: ['696870234262339614'], aliases: [/^sx ?bot/i], features: ['emoji'], coverage: 'full' },
  { name: 'Auto Publisher', ids: ['739823232651100180'], aliases: [/^auto ?publisher/i], features: ['auto_publish'], coverage: 'full',
    why: '/alerts autopublish publishes new posts in every announcement channel, or only the ones you pick.' },
  { name: 'MemberList', ids: ['674885857458651161'], aliases: [/^member ?list/i], features: ['role_lists'], coverage: 'full',
    why: '/server role info shows a role, and /server role members lists everyone with any of up to five roles, '
      + 'paged with buttons.' },
  { name: 'Nightbot', ids: ['83010416610906112'], aliases: [/^nightbot/i], features: ['custom_commands'], coverage: 'full' },
  { name: 'Throne Integration', ids: ['1437489496680828968'], aliases: [/^throne/i], features: ['throne'], coverage: 'full' },
  { name: 'FreeStuff', ids: ['672822334641537041'], aliases: [/^freestuff/i], features: ['free_games'], coverage: 'full' },
  { name: 'Birthday Bot', ids: ['656621136808902656'], aliases: [/^birthday ?bot/i], features: ['birthday'], coverage: 'full' },
  { name: '.fmbot', ids: ['356268235697553409'], aliases: [/^\.?fmbot/i], features: ['lastfm'], coverage: 'none',
    why: 'Last.fm lookups: Last.fm asks CertiFried for a paid plan, so there is nothing to replace it with. Keep it.' },
  { name: 'FlaviBot', ids: ['684773505157431347'], aliases: [/^flavibot/i], features: ['moderation'], coverage: 'full' },
  { name: 'Ko-fi Bot', ids: ['836232765942923305'], aliases: [/^ko-?fi/i], features: ['kofi'], coverage: 'full' },
  { name: 'Zira', ids: ['275813801792634880'], aliases: [/^zira/i], features: ['reaction_roles'], coverage: 'full' },
  { name: 'GiveawayBot', ids: ['294882584201461760'], aliases: [/^giveaway ?bot/i], features: ['giveaways'], coverage: 'full' },
  { name: 'Simple Poll', ids: ['324631108731928587'], aliases: [/^simple ?poll/i], features: ['polls'], coverage: 'full' },
  { name: 'QOTD Bot', aliases: [/^qotd/i], features: ['qotd'], coverage: 'full' },
  { name: 'Statbot', ids: ['491769129318088714'], aliases: [/^statbot/i], features: ['stats', 'stat_channels'], coverage: 'partial',
    why: 'activity graphs, top members and channels, busiest hours and stat counter channels all come across. '
      + 'Statbot\'s history from before we joined does not, and it has public stats pages we do not.' },

  // ── Moderation specialists ───────────────────────────────────────────────────
  {
    name: 'Wick', ids: ['536991182035746816'], aliases: [/^wick\b/i],
    features: ['moderation', 'verification', 'logging'], coverage: 'full',
    // Was 'partial' because verification used to be a role gate only. It has a CAPTCHA mode now
    // (Verification page, mode "CAPTCHA"), which was the one thing Wick did that we did not.
    why: 'anti-nuke, raid lockdown, join gate, phishing links, automod and a CAPTCHA verification gate '
      + 'all come across. Wick\'s own punishment history stays with Wick.',
  },
  { name: 'Beemo', aliases: [/^beemo/i], features: ['moderation'], coverage: 'partial',
    why: 'raid lockdown, self-bot detection and the shared network blacklist do the same job. What does '
      + 'not come across is Beemo\'s own list of raid accounts, which is bigger than ours.' },

  // ── Music ────────────────────────────────────────────────────────────────────
  {
    name: 'Hydra', ids: ['647369836523503616'], aliases: [/^hydra/i], features: ['music'], coverage: 'partial',
    why: '/music plays from Spotify, YouTube and SoundCloud with a control panel. Saved PLAYLISTS on the '
      + 'old bot do not come across.',
  },
  { name: 'Jockie Music', aliases: [/^jockie/i], features: ['music'], coverage: 'partial',
    why: 'playback comes across; saved playlists do not.' },
  { name: 'FredBoat', ids: ['184405311681986560'], aliases: [/^fredboat/i], features: ['music'], coverage: 'full' },
  { name: 'Rythm', ids: ['235088799074484224'], aliases: [/^rythm/i], features: ['music'], coverage: 'full',
    why: 'Rythm has been shut down since 2021 — if it is still in the member list it has not worked in years.' },
  { name: 'Groovy', ids: ['234395307759108106'], aliases: [/^groovy/i], features: ['music'], coverage: 'full',
    why: 'Groovy has been shut down since 2021 — if it is still in the member list it has not worked in years.' },

  // ── Economy / games. Ours is real but it is not THEIR economy. ───────────────
  {
    name: 'Dank Memer', ids: ['270904126974590976'], aliases: [/^dank ?memer/i],
    features: ['economy'], coverage: 'partial',
    why: 'we have /economy, /fish, /rpg and the OwO-style games. What we cannot do is move anyone\'s Dank '
      + 'Memer balance or inventory — it is global to that bot and there is no export. Retiring it wipes '
      + 'nothing (their balance survives wherever else Dank Memer is), but it does not come here either.',
  },
  {
    name: 'UnbelievaBoat', ids: ['292953664492929025'], aliases: [/^unbelievaboat/i],
    features: ['economy'], coverage: 'partial',
    why: 'UnbelievaBoat\'s economy is PER-SERVER and it has a balance export. Ours is per-user and global, '
      + 'so balances cannot be carried across one-for-one — export before removing it.',
  },
  { name: 'Mudae', ids: ['432610292342587392'], aliases: [/^mudae/i], features: [], coverage: 'none',
    why: 'character-collection game with its own card database — no equivalent.' },
  { name: 'Pokétwo', ids: ['716390085896962058'], aliases: [/^pok[eé]two/i], features: ['pokemon'], coverage: 'partial',
    why: '/pokemon spawns, catches, battles and trades. Nobody\'s Pokétwo collection can come across — '
      + 'it belongs to that bot — so members start a new dex here.' },
  { name: 'Karuta', aliases: [/^karuta/i], features: [], coverage: 'none',
    why: 'card-collection game — no equivalent.' },
  { name: 'TacoShack', ids: ['490707751832649738'], aliases: [/^tacoshack/i], features: [], coverage: 'none',
    why: 'idle taco game — no equivalent.' },

  // ── Keep. Not a gap in us; just not a thing we do. ───────────────────────────
  { name: 'DISBOARD', ids: ['302050872383242240'], aliases: [/^disboard/i], features: [], coverage: 'none',
    why: 'server-listing bump service: keep it. "Bump reminder" on the Reminders page tells a role when the server can be bumped again.' },
  { name: 'BetterTTV', ids: ['351227880153546754'], aliases: [/^betterttv/i], features: [], coverage: 'none',
    why: 'Twitch emote service, not a Discord feature.' },
  { name: 'Xenon', ids: ['416358583220043796'], aliases: [/^xenon/i], features: ['backups'], coverage: 'full',
    // Was 'none' while /admin backup only saved config. The restore engine rebuilds roles, channels,
    // order, emoji, stickers, member roles and bans now (core/backup-restore.js).
    why: 'take a backup here before removing it — Xenon\'s own backups stay with Xenon.' },
  {
    name: 'Blerp', ids: ['964278831085125722'], aliases: [/^blerp/i],
    features: ['soundboard'], coverage: 'partial',
    why: '/soundboard plays clips into voice from a button panel — but you upload the clips. '
      + "Blerp's hosted library and Twitch integration do not come across.",
  },

  // ── Found by real scans and missing from the catalog until 2026-12-28 ─────────
  //
  // Every id below came off a guild_scan_bots row, not from memory. A bot we could not name was shown
  // as "unrecognised", which owners read as "cannot be replaced" — for TTS Bot, EasyPoll and Lofi
  // Radio that was simply wrong.

  // Voice
  {
    name: 'TTS Bot', ids: ['513423712582762502'], aliases: [/^tts ?bot/i], features: ['tts'], coverage: 'full',
    why: 'the voice chat reader reads a text channel aloud to whoever is in voice, with a voice and a '
      + 'spoken name per member (/voice reader my-voice, my-name). Members pick their voice again here.',
  },
  {
    name: 'Lofi Radio', ids: ['830530156048285716'], aliases: [/^lofi ?radio/i], features: ['music'], coverage: 'full',
    why: '/music plays a lofi live stream and /music settings 247 keeps the bot in the voice channel.',
  },
  { name: 'Nero', ids: ['945683386100514827'], aliases: [/^nero\b/i], features: ['music'], coverage: 'full' },
  { name: 'Green-Bot', ids: ['1470151477610938509'], aliases: [/^green-?bot/i], features: ['music'], coverage: 'full' },
  { name: 'MusicMan', ids: ['1307641538502725643'], aliases: [/^music ?man\b/i], features: ['music'], coverage: 'full' },
  {
    name: 'Spoticord', ids: ['778719049143025664'], aliases: [/^spoticord/i], features: ['music'], coverage: 'full',
    why: '/spotify link plays a member\'s own Spotify into voice, the same way Spoticord does. Each member '
      + 'links their account again here.',
  },

  // Polls, reminders, small utilities
  { name: 'EasyPoll', ids: ['437618149505105920'], aliases: [/^easy ?poll/i], features: ['polls'], coverage: 'full' },
  { name: 'StickyBot', ids: ['628400349979344919'], aliases: [/^sticky ?bot/i], features: ['sticky'], coverage: 'full' },
  { name: 'ServerStats', ids: ['458276816071950337'], aliases: [/^server ?stats\b/i], features: ['stat_channels'], coverage: 'full' },
  { name: 'ChannelBot', ids: ['443545183997657120'], aliases: [/^channel ?bot\b/i], features: ['auto_purge'], coverage: 'full' },
  { name: 'Pronoun Picker', ids: ['832258414603534380'], aliases: [/^pronoun ?picker/i], features: ['reaction_roles'], coverage: 'full' },
  {
    name: 'Chat Reviver', ids: ['887293151998529576'], aliases: [/^chat ?reviver/i], features: ['qotd'], coverage: 'partial',
    why: 'Question of the Day posts a conversation starter on a schedule. Chat Reviver\'s "post only once '
      + 'the chat has gone quiet" trigger has no equivalent.',
  },

  // Logging. Circle in one scanned server was 30,000 voice join/leave entries and nothing else.
  { name: 'Circle', ids: ['497196352866877441'], aliases: [/^circle$/i], features: ['logging'], coverage: 'full' },
  { name: 'Logger', aliases: [/^logger$/i], features: ['logging'], coverage: 'full' },

  // Welcome
  { name: 'Welcomer', ids: ['330416853971107840'], aliases: [/^welcomer/i], features: ['welcome', 'autorole'], coverage: 'full' },

  // Streams and social feeds
  { name: 'Kick Alerts', ids: ['1074725940325793902'], aliases: [/^kick ?alerts/i], features: ['streams'], coverage: 'full' },
  { name: 'Live Bot', ids: ['334870738257444865'], aliases: [/^live ?bot\b/i], features: ['streams'], coverage: 'full' },
  { name: 'NotifyMe', ids: ['1044050359586394192'], aliases: [/^notify ?me\b/i], features: ['streams'], coverage: 'full' },
  { name: 'FreshTok', ids: ['890842672133201950'], aliases: [/^freshtok/i], features: ['tiktok'], coverage: 'full' },
  { name: 'YouTube', ids: ['456633518882160642'], aliases: [/^youtube$/i], features: ['social_feeds'], coverage: 'full' },
  { name: 'PatchBot', aliases: [/^patch ?bot/i], features: ['game_news'], coverage: 'full' },
  { name: 'Lumia Stream', aliases: [/^stream clips - lumia/i, /^lumia/i], features: ['clips'], coverage: 'full' },
  {
    name: 'IFTTT', ids: ['832731781231804447'], aliases: [/^ifttt$/i], features: ['social_feeds'], coverage: 'partial',
    why: 'YouTube, X, Bluesky, RSS, TikTok and Twitch clip feeds come across. An IFTTT applet can post from '
      + 'any service at all — check what each applet watched before removing it.',
  },
  {
    name: 'Restream', ids: ['489034866206310410'], aliases: [/^restream/i], features: ['multistream', 'chat_relay', 'streams'], coverage: 'full',
    why: '/stream takes one stream from OBS and sends the video on to Twitch, YouTube, Kick, TikTok, X, '
      + 'Instagram, Facebook or any RTMP server; the stream bot relays chat between Twitch, Kick, YouTube and '
      + 'a Discord channel, and go-live alerts come across.',
  },
  {
    name: 'Mix It Up', ids: ['422657136510631936'], aliases: [/^mix ?it ?up/i], features: ['reminders', 'streams'], coverage: 'partial',
    why: 'its Discord posts (reminders, go-live) come across. Mix It Up\'s Twitch-side commands are replaced '
      + 'by the stream bot, but they are not imported automatically — re-create them there.',
  },

  // All-rounders
  {
    name: 'Atlas', ids: ['338222603829510164'], aliases: [/^atlas$/i],
    features: ['moderation', 'logging', 'welcome', 'autorole', 'reaction_roles', 'custom_commands'], coverage: 'full',
  },
  {
    name: 'Mewdeko', ids: ['752236274261426212'], aliases: [/^mewdeko/i],
    features: ['moderation', 'counting', 'giveaways', 'music', 'leveling', 'welcome'], coverage: 'full',
  },
  {
    name: 'Lawliet', ids: ['368521195940741122'], aliases: [/^lawliet/i],
    features: ['fun', 'moderation', 'welcome', 'autorole', 'reaction_roles', 'temp_voice', 'economy'], coverage: 'partial',
    why: 'the fun, moderation, welcome, role and voice-room jobs come across. Its Fishery economy and '
      + 'balances do not — members start again on /fish and /economy.',
  },
  { name: 'Eevee', ids: ['985878374553632778'], aliases: [/^eevee$/i], features: ['leveling', 'ai_chat'], coverage: 'full' },
  {
    name: 'Security', ids: ['651095740390834176'], aliases: [/^security$/i],
    features: ['moderation', 'verification'], coverage: 'full',
  },
  {
    name: 'AltDentifier', ids: ['372022813839851520'], aliases: [/^altdentifier/i], features: ['alt_detection'], coverage: 'full',
    why: 'AltDentifier is no longer running (its listing now sends people to another bot). Alt detection '
      + 'flags new accounts that look like ones you banned.',
  },

  // Keep. Not a gap in us; just not a thing we do.
  { name: 'Tupperbox', ids: ['431544605209788416'], aliases: [/^tupperbox/i], features: ['proxy'], coverage: 'full',
    why: 'proxying (members post as their characters or system members): CertiFried proxy members do the same, with fronting. Members re-add their members with /proxy member add or on /proxy.' },
  { name: 'PluralKit', aliases: [/^pluralkit/i], features: ['proxy'], coverage: 'full',
    why: 'plural system proxying and switch tracking: CertiFried proxy members and /proxy front do the same.' },
  { name: 'Wormhole', ids: ['1271068917644660756'], aliases: [/^wormhole/i], features: [], coverage: 'none',
    why: 'links channels across different servers into one shared chat — no equivalent, keep it.' },
  { name: 'Charlemagne', ids: ['296023718839451649'], aliases: [/^charlemagne/i], features: ['destiny', 'game_news', 'events'], coverage: 'partial',
    why: 'members see careers, titles, PvE and Crucible numbers, raid and dungeon clears, most used weapons, equipment, clan members and who is online with /destiny, and there are server '
      + 'leaderboards, roles for clan members, joins and leaves of the clan, a post after the weekly reset and one when Xûr arrives. Events with sign-ups, looking for group and Bungie\'s news '
      + 'are here too. Not here: what the other vendors sell, and leaderboards beyond this server. Members link their Bungie account again; for a clan role they sign in with Bungie once.' },
  { name: 'Keqing', ids: ['772642704257187840'], aliases: [/^keqing/i], features: [], coverage: 'none',
    why: 'a helper for the Karuta card game — keep it for as long as Karuta stays.' },
  { name: 'DRPG', ids: ['170915625722576896'], aliases: [/^drpg$/i], features: [], coverage: 'none',
    why: 'its own RPG with characters and progress that live in that bot. /rpg is a different game, so '
      + 'nobody\'s DRPG character comes across — keep it while people play it.' },
];

/**
 * Bots that post ONLY through webhooks have no guild member to detect and no id to match. They can
 * be recognised by name and nothing else.
 */
export const WEBHOOK_ONLY = Object.freeze({
  TANGIA: 'Twitch-side TTS overlay, not a Discord feature',
  // Repository webhooks a developer pointed at a channel. Integrations, not bots, and nothing we run.
  GitHub: 'a GitHub repository webhook — commit and issue posts from a code project. Keep it.',
  GitLab: 'a GitLab repository webhook — commit and pipeline posts from a code project. Keep it.',
});

/** Our own bots. They appear in a scan like anything else, but are never retirement targets. */
export const OURS = new Set(['certifriedutility', ...privateValue('ownBotNames', [])]);

/** Discord's own personas. Not bots — nothing to attribute, nothing to remove. */
export const SYSTEM_PERSONAS = new Set(['communityupdates', 'automod', 'serverboost', 'discord']);

export const nameKey = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Normalise a catalog row into the shape the rest of the engine expects.
 *
 * `feature` (singular) is kept as the PRIMARY feature because a great deal of the engine — the
 * plan's `byFeature` index, the removal ordering, the enable-after-removal map — was written
 * around one feature per bot. `features` is the full truth and is what the audit reports.
 */
function normalise(entry) {
  const features = entry.features ?? (entry.feature ? [entry.feature] : []);
  return Object.freeze({
    name: entry.name,
    feature: features[0] ?? null,
    features: Object.freeze([...features]),
    coverage: entry.coverage ?? (features.length ? 'full' : 'none'),
    why: entry.why ?? null,
    ids: Object.freeze([...(entry.ids ?? [])]),
    aliases: entry.aliases ?? [],
  });
}

const ENTRIES = CATALOG.map(normalise);

/**
 * id → meta, for every entry that has an id.
 *
 * Exported under its historical name because the API, the retirement engine and the takeover
 * command all read it. It is now DERIVED — the catalog above is where a bot gets added.
 */
export const KNOWN_BOTS = Object.freeze(Object.fromEntries(
  ENTRIES.flatMap(e => e.ids.map(id => [id, e]))));

/** Every catalog entry, id or not. This is what a name-based match searches. */
export const BOT_CATALOG = Object.freeze(ENTRIES);

/**
 * Resolve a scanned or live speaker to what we know about it.
 *
 * Four passes, most-certain first:
 *   1. It is us. Never a retirement target.
 *   2. Exact application id.
 *   3. Our own bots and Discord's system personas, by name.
 *   4. Name — the catalog's anchored aliases, then a prefix match on the catalog name.
 *
 * Pass 4 is what makes the audit portable. The analyzer keys a webhook persona as `wh:<name>`, not
 * as a snowflake, so an id lookup misses every webhook — and Dyno, FreeStuff and half the big bots
 * post most of their output through one. It also catches bots whose id we never wrote down.
 *
 * @param {string} botId    snowflake, or `wh:<name>` for a webhook persona
 * @param {string} [name]   display name, used for the name passes
 * @param {string} [selfId] the id of the bot doing the takeover — never a retirement target
 */
export function resolveBotMeta(botId, name, selfId = null) {
  if (selfId && botId === selfId) {
    return { name: name ?? 'this bot', feature: null, features: [], coverage: 'self', why: 'this is the bot doing the takeover' };
  }

  const direct = KNOWN_BOTS[botId];
  if (direct) return direct;

  const nk = nameKey(name);
  if (OURS.has(nk)) {
    return { name, feature: null, features: [], coverage: 'self', why: 'one of our own bots' };
  }
  if (SYSTEM_PERSONAS.has(nk)) {
    return { name, feature: null, features: [], coverage: 'system', why: "Discord's own system messages — not a bot" };
  }

  // `wh:Dyno™ #dyno-updates` → the persona name is everything after the prefix.
  const raw = String(botId ?? '').startsWith('wh:') ? String(botId).slice(3) : (name ?? '');
  if (!raw) return null;

  // A FOLLOWED announcement channel, not a bot doing a job here.
  //
  // When a server follows another server's announcements, Discord creates a webhook named
  // `<Server> #<channel>` and every post arrives under it. It looks exactly like a bot in a scan —
  // and one real server had 13 of a vendor's product announcements gating the retirement of that
  // vendor's actual bot, as if patch notes were a feature somebody had to replace.
  //
  // Matched BEFORE the catalog, because the name starts with the bot's own name and would otherwise
  // resolve to it. There is nothing to replace and nothing to remove: unfollowing the channel is a
  // thing a person does in channel settings.
  if (/\s#[a-z0-9_-]+$/i.test(raw)) {
    return {
      name: raw,
      feature: null,
      features: [],
      coverage: 'system',
      why: 'a followed announcement channel — someone hit Follow on another server\'s announcements. '
        + 'Not a bot doing a job in this server; unfollow the channel if you no longer want it.',
    };
  }

  for (const [whName, why] of Object.entries(WEBHOOK_ONLY)) {
    if (nameKey(whName) === nameKey(raw)) {
      return { name: whName, feature: null, features: [], coverage: 'none', why };
    }
  }

  // Anchored alias patterns first — they are written to be exact about where the name starts.
  for (const e of ENTRIES) {
    if (e.aliases.some(re => re.test(raw))) return e;
  }
  // Then the catalog name at the start of the name, which catches decorated webhook personas
  // (`Dyno™ #changelogs` → `dyno`). The name has to END there: a bare "starts with" took every bot whose
  // name begins with a known one for that bot ("Dynomite" for Dyno), with its features and its removal plan.
  const needle = nameKey(raw);
  for (const e of ENTRIES) {
    const known = nameKey(e.name);
    if (known.length >= 3 && (needle === known || startsWithName(raw, e.name))) return e;
  }
  return null;
}

/** Does `raw` begin with the whole name `known`, and not with a longer word that begins the same way? */
export function startsWithName(raw, known) {
  const words = (v) => String(v ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const [have, want] = [words(raw), words(known)];
  if (!want.length || have.length <= want.length) return false;
  return want.every((w, i) => have[i] === w);
}

/** Every feature key we offer. What an unrecognised bot's messages are read against. */
export const ALL_FEATURE_KEYS = Object.freeze(Object.keys(FEATURES));

/**
 * The features a bot's messages should be classified against.
 *
 * A KNOWN bot is read against its own catalog features, so a stray `/play` cannot invent a music
 * module for a logging bot. An UNKNOWN one (no meta) is read against all of them: what it posted is
 * then the only evidence of what it does, and reading it against an empty list found nothing.
 */
export const candidatesFor = (meta) => (meta ? featuresOf(meta) : ALL_FEATURE_KEYS);

/** Every feature a resolved bot covers, as a flat list. Safe on unknown/null metas. */
export function featuresOf(meta) {
  if (!meta) return [];
  if (meta.features?.length) return meta.features;
  return meta.feature ? [meta.feature] : [];
}

/**
 * The set of bots actually still in the guild, by normalised name. Built from the scan rows so a
 * webhook can be tied back to whether its owning bot is still here.
 *
 * Records BOTH the scanned name and the name we know it by — they differ ("Throne Integration Bot"
 * in the guild vs "Throne Integration" in the catalog), and a plain equality check silently treated
 * a present, replaceable bot as absent and stopped gating it.
 */
export function presentBotNames(scanBots) {
  const set = new Set();
  for (const b of scanBots ?? []) {
    if (b.kind !== 'bot' || !(b.present === 1 || b.present === true)) continue;
    set.add(nameKey(b.name));
    const meta = resolveBotMeta(b.bot_id, b.name);
    if (meta?.name) set.add(nameKey(meta.name));
  }
  return set;
}

/**
 * Does this speaker's message shapes have to be explained before anything can happen?
 *
 * Only a bot we are actually going to REMOVE gates on evidence. Three things are therefore NOT
 * gated, and demanding checkboxes for them was pure noise that made a finished takeover look
 * unfinished:
 *   • a bot we keep (TacoShack, TANGIA — hundreds of shapes we will never retire)
 *   • one of ours, or a Discord system persona
 *   • a bot that has ALREADY LEFT — you cannot retire what is not there
 *
 * A webhook is judged by its owning bot: FreeStuff posts through a webhook, so that evidence still
 * counts while FreeStuff is in the guild. A departed bot's webhook does not.
 */
export function needsEvidence(meta, presentNames = null) {
  if (!meta) return true; // unrecognised — a human genuinely must look
  if (meta.coverage !== 'full' && meta.coverage !== 'partial') return false;
  if (!presentNames) return true; // caller has no presence info — stay strict
  return presentNames.has(nameKey(meta.name));
}

export default {
  FEATURES, KNOWN_BOTS, BOT_CATALOG, WEBHOOK_ONLY, OURS, SYSTEM_PERSONAS,
  resolveBotMeta, featuresOf, presentBotNames, needsEvidence, nameKey, ALL_FEATURE_KEYS, candidatesFor,
};
