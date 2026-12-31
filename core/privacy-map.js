/*
 * The privacy table map (2026-11-22): every table that names a person, the columns that name them, and what
 * /privacy export and /privacy delete do with it. Pure data, no DB imports.
 *
 * core/privacy-tables.js keeps the long-standing lists (DELETE_PLAN, ANONYMISE_PLAN, SECRET_TABLES, SAFETY_TABLES)
 * and merges this map into them. Together they must classify every (table, column) in the schema that PERSON_COLUMN
 * matches; tests/privacy-map.test.js (schema snapshot) and tests/privacy-map-db.test.js (the migrated CI database)
 * fail when a new table or column is not classified. To classify one, add it here.
 *
 * Actions:
 *   delete     the member's rows are deleted (each listed column is a DELETE_PLAN step)
 *   anonymise  the row stays for other members; the listed `set` columns are nulled
 *   keep       exported, not deleted; `kept` names the KEPT_CATEGORIES entry that tells the member why
 *   safety     moderation / anti-abuse: counts only in the export, kept
 *   secret     credentials: never exported (the feature's own privacy module may export a safe view)
 *   module     keyed by something other than a Discord id; the named module exports and deletes it
 *              (platform: core/platform-account-privacy.js, by the Twitch / Kick accounts linked to the member or
 *              signed in on /privacy/viewer; streambot: core/stream-bot/privacy.js; greenhouse: services/cfx/privacy;
 *              ownvoice: core/voice-clone; follows: core/twitch-follows-archive.js; sprite: core/sprites-closed.js, by the
 *              tracker account linked to the member; until migrations/by-hand/781 has run)
 *   none       the matched columns are not people (counts, species ids, bot ids...); `why` says what they are
 *
 * `other` lists matched columns in a classified table that are not the member (with the reason in `why`).
 * Staff / actor columns (ACTOR_COLUMN: created_by, moderator_id, ...) are covered everywhere by one rule: they record
 * who did something for a server, stay with that record, and are shown as [staff member] in an export.
 */

/** Column names the coverage test treats as possibly naming a person. */
export const PERSON_COLUMN = /(^|_)(user|users|member|author|owner|creator|host|sender|recipient|receiver|inviter|invitee|signer|submitter|submitted_by|dm_user|target|chatter|viewer|requester|winner|player|buyer|seller|reporter|reported|giver|claimer|claimed|voter|participant|discord|twitch|kick|uploader|uploaded_by|created_by|added_by|from|to|user1|user2|p1|p2|player1|player2|challenger|opponent|partner|spouse|parent|child|referrer|referred|redeemer|subscriber|follower|gifter|donor|supporter|tamer|trainer|caller|host_id|leader|captain|assignee|assigned_to|mentioned|staff|moderator|mod|banned|kicked|warned|affected|platform_user|account)(_id|_user_id|_discord_id|_ids)?$|(user_id|member_id|author_id|_by|_user)$|^(user1|user2|sender|receiver)$/;

/** Who did something on a server's behalf (staff, the person who configured or ran a feature). */
export const ACTOR_COLUMN = /(^|_)(moderator|moderator_id|moderator_user_id|mod_id|executor_id)$|_by$|_by_id$|_by_discord_id$|_by_user_id$/;

/** Matched column names that never hold a person, in any table. */
export const NOT_PERSON_COLUMNS = Object.freeze(new Set([
    'max_per_user', 'max_playlists_per_user', 'active_users', 'unique_users', 'total_banned', 'quests_claimed',
    'bot_user_id', 'imported_from', 'evolution_from', 'evolution_to', 'ships_to', 'cooldown_user', 'converted_users',
    'restock_to',   // Wave G (migration 510): a store item's stock level to refill to
    'quiet_from', 'quiet_to',   // migration 662: the hours without bump reminders
    'deck_round_from',            // migration 705: the number of a posted question
    'max_open_per_user',   // migration 514: a ticket panel's open-ticket limit, a number
]));

const D = (columns, extra = {}) => ({ action: 'delete', columns, ...extra });
const K = (columns, kept, extra = {}) => ({ action: 'keep', columns, kept, ...extra });
const S = (columns, extra = {}) => ({ action: 'safety', columns, ...extra });
const M = (module, columns, extra = {}) => ({ action: 'module', module, columns, ...extra });
const N = (columns, why) => ({ action: 'none', columns, why });

/**
 * Keys of the KEPT_CATEGORIES text in core/privacy-tables.js. `keep` entries name one, so the member is told why.
 */
export const KEPT_KEYS = Object.freeze(['safety', 'deleted_messages', 'staff_submissions', 'payments', 'others_content',
    'privacy_records', 'server_config', 'operational', 'services_you_run']);

export const TABLE_MAP = Object.freeze({
    // ── Discord-id tables: deleted ──────────────────────────────────────────────────────────────
    birthday_card_signatures: D(['signer_user_id'], { label: 'Your signatures on birthday cards' }),
    bmc_user_links: D(['user_id'], { label: 'Buy Me a Coffee link', other: ['account_id'], why: 'account_id is the Buy Me a Coffee account' }),
    board_game_stats: D(['user_id'], { label: 'Your board game records' }),
    open_games: D(['user_id'], { label: 'Games you are in the middle of' }),
    // Proxy members (migration 564): the member's own system. member_id / *_member_id are rows of proxy_members, not people.
    proxy_systems: D(['user_id'], { label: 'Your proxy system settings', other: ['autoproxy_member_id', 'latch_member_id'], why: 'they are ids of your own proxy members' }),
    proxy_members: D(['user_id'], { label: 'Your proxy members (names, pronouns, brackets, pictures)' }),   // the picture files: core/privacy-files.js
    proxy_fronters: D(['user_id'], { label: 'Who is fronting in your proxy system', other: ['member_id'], why: 'member_id is one of your own proxy members' }),
    proxy_switches: D(['user_id'], { label: 'Your proxy front switch history' }),
    destiny_links: D(['user_id'], { label: 'The Bungie name you say is yours, and your Destiny 2 numbers', other: ['membership_id'], why: 'membership_id is the Bungie account you named' }),   // migration 793
    destiny_accounts: D(['user_id'], { label: 'The Bungie account you signed in to', other: ['membership_id'], why: 'membership_id is that Bungie account' }),   // migration 794
    level_xp_daily: D(['user_id'], { label: 'Levels: the XP you earned each day' }),   // migration 701
    stream_requests: D(['user_id'], { label: 'Your requests to have your stream announced', other: ['platform_user_id'], why: 'platform_user_id is the public channel asked for' }),   // migration 715
    stream_xp_daily: D(['discord_user_id'], { label: 'Stream XP: your daily totals for watching, chatting in and raiding members\' streams' }),   // migration 561
    community_support_entries: D(['user_id'], { label: 'Community support points', other: ['target_twitch_id'], why: 'target_twitch_id is the public Twitch channel that was supported' }),
    community_support_shoutouts: D(['user_id'], { label: 'Community support shoutouts' }),
    competition_entries: D(['user_id']),
    activity_audit_members: D(['user_id'], { label: 'You in the activity checks of a server' }),
    activity_audit_action_targets: D(['user_id'], { label: 'What was done after an activity check' }),
    discord_app_installs: D(['user_id'], { label: 'Your installs of the CertiFried app' }),
    dnd_campaign_players: D(['user_id']),
    dnd_characters: D(['user_id'], { label: 'Your D&D characters' }),
    dnd_party_invites: D(['invited_user_id']),
    dnd_party_members: D(['user_id']),
    emoji_hunt_guesses: D(['user_id']),   // H-878: hunt-emoji guess reactions noted until the hunt ends
    rpg_stat_rolls: D(['user_id'], { label: 'Your RPG ability-score rolls' }),   // H-876
    economy: D(['user_id']),
    event_schedule_events: D(['user_id']),
    event_schedule_posts: D(['user_id']),
    event_subscriptions: D(['user_id'], { label: 'Event reminders you subscribed to' }),
    go_live_pings: D(['user_id'], { label: 'Streamers you asked to be told about' }),
    fishing_guild_stats: D(['user_id']), fishing_records: D(['user_id']), fishing_tournament_entries: D(['user_id']),
    form_sessions: D(['user_id'], { label: 'Forms you started but did not send' }),
    game_achievements: D(['user_id']),
    gat_contributors: D(['user_id']),
    grow_harvest_stats: D(['user_id']), grow_journals: D(['user_id'], { label: 'Grow journals' }), grow_reminders: D(['user_id']), grow_timers: D(['user_id']),
    habits: D(['user_id'], { label: 'Habits' }),
    heist_participants: D(['user_id']), heist_results: D(['user_id']), heist_rewards: D(['user_id']), heist_stats: D(['user_id']),
    kofi_links: D(['user_id'], { label: 'Ko-fi link to your Discord account' }),
    leveling: D(['user_id'], { label: 'Levels (older leveling table)' }),
    lfg_participants: D(['user_id']), lfg_posts: D(['creator_id'], { label: 'Your looking-for-group posts' }),
    message_highlights: D(['author_id'], { label: 'Highlight copies of your messages', other: ['pinned_by_user_id'], why: 'pinned_by_user_id is the member who highlighted it (staff-like action)' }),
    mentors: D(['user_id']),
    member_activity_totals: D(['user_id'], { label: 'All-time message and voice totals' }),
    welcome_role_reminders: D(['user_id'], { label: 'A pending reminder to pick your roles in a server' }),
    music_quiz_scores: D(['user_id']),
    owo_lottery_round: N(['last_winner'], 'retired, empty (superseded by critter_*)'),
    owo_marriage: D(['user1', 'user2']), owo_propose: D(['sender', 'receiver']), owo_transaction: D(['sender']),
    owo_user_battle: D(['user1', 'user2', 'sender'], { other: ['escrow_sender', 'escrow_receiver'], why: 'escrow amounts, not people' }),
    owo_user_pray: D(['sender', 'receiver']),
    poll_bets: D(['user_id']), poll_votes: D(['user_id'], { label: 'Your poll votes' }),
    pokemon_market: D(['seller_user_id']),
    quotes_enhanced: D(['user_id'], { label: 'Quotes of you' }),
    reminders: D(['user_id'], { label: 'Reminders' }),
    word_alerts: D(['user_id'], { label: 'Words you follow in servers' }),   // migration 730
    schedule_users: D(['discord_id'], { label: 'Schedule sign-in', other: ['twitch_id'], why: 'twitch_id: the platform module deletes it by Twitch account too' }),
    seedbank_directory: D(['user_id']),
    showcase_items: D(['creator_id'], { label: 'Your Creator Showcase uploads' }),   // the files: core/privacy-files.js
    smoke_circle_participants: D(['user_id']),
    strain_database: D(['user_id']),
    suggestion_votes: D(['user_id']),
    time_capsules: D(['creator_id'], { label: 'Time capsules you wrote' }),
    toke_preferences: D(['user_id']), toke_sesh_participants: D(['user_id']), toke_sessions: D(['user_id']), tokes: D(['user_id']),
    tournament_participants: D(['user_id']),
    trivia_scores: D(['user_id']),
    twitch_analytics_user_prefs: D(['discord_user_id']),
    twitch_role_sync_members: D(['discord_user_id'], { other: ['twitch_user_id'], why: 'twitch_user_id: the platform module deletes it by Twitch account too' }),
    twitch_link_refusals: D(['discord_user_id'], { other: ['twitch_user_id'], why: 'twitch_user_id: the platform module deletes it by Twitch account too' }),
    user_language_prefs: D(['user_id']), user_playlists: D(['user_id'], { label: 'Your playlists' }), user_suggestion_stats: D(['user_id']),
    user_linked_role_tokens: D(['discord_user_id'], { label: 'Discord linked-role connection' }),
    voice_open_visits: D(['user_id'], { label: 'The voice channel you are in right now' }),   // migration 581
    voice_reader_user_voices: D(['user_id'], { label: 'Your voice-reader voice choice' }),

    // ── anonymised: other members keep the record ──────────────────────────────────────────────
    cah_decks: { action: 'anonymise', columns: ['owner_user_id', 'imported_by_user_id'], set: ['owner_user_id', 'imported_by_user_id'], label: 'Card decks you imported (kept for other players, without your id)' },
    subscriptions: { action: 'anonymise', columns: ['linked_user_id'], set: ['linked_user_id', 'link_source'], label: 'Which streamer you are in a server that follows your stream (the server keeps following the public channel)' },   // migration 630
    dashboard_devices: D(['user_id'], { label: 'Browsers you have signed in to the dashboard with' }),   // migration 567
    dashboard_changes: { action: 'anonymise', columns: ['user_id'], set: ['user_id', 'user_name'], label: 'Settings you saved on a server\'s dashboard (the server keeps what changed, without your id or name)' },   // migration 566
    live_announcements: { action: 'anonymise', columns: ['discord_user_id'], set: ['discord_user_id'], label: 'Go-live posts linked to your Discord account (kept, unlinked)' },

    // ── kept, exported ─────────────────────────────────────────────────────────────────────────
    birthday_cards: K(['creator_user_id', 'thank_you_user_id', 'user_id'], 'others_content'),
    bmc_announce: K(['user_id'], 'payments'),
    bug_reports: K(['user_id'], 'staff_submissions'),
    cah_games: K(['current_czar_user_id', 'host_user_id'], 'others_content'),
    catbot_prisms: K(['creator_id'], 'others_content'),
    cf_bot_thoughts: K(['submitted_by_user_id'], 'others_content'),
    counting_channels: K(['last_user_id'], 'server_config'),
    custom_bots: K(['owner_user_id'], 'services_you_run'),
    dnd_active_conditions: K(['participant_id'], 'others_content'),
    dnd_campaigns: K(['dm_user_id'], 'others_content'),
    dnd_parties: K(['leader_user_id'], 'others_content'),
    dnd_pvp_matches: K(['challenger_id', 'challenger_user_id', 'defender_user_id', 'winner_id'], 'others_content'),
    emoji_hunts: K(['host_id'], 'others_content'),
    event_reminder_optouts: K(['user_id'], 'privacy_records'),
    fishing_tournaments: K(['winner_id'], 'others_content'),
    form_dm_deliveries: K(['user_id'], 'staff_submissions'),
    form_replies: K(['sender_id', 'recipient_id'], 'staff_submissions'),
    form_submissions: K(['user_id'], 'staff_submissions'),
    gat_encounters: K(['caught_by'], 'others_content'),
    gat_trees: K(['planted_by', 'last_watered_by'], 'others_content'),
    grow_competitions: K(['winner_user_id'], 'others_content'),
    guild_live_channel_rules: K(['excluded_user_ids', 'included_user_ids'], 'server_config'),
    guilds: K(['owner_id'], 'server_config'),
    heists: K(['host_id'], 'others_content'),
    guild_boosters: K(['user_id'], 'operational'),   // migration 660: the only note of the extra role to take back when the boost ends
    holiday_countdown_auto_replies: K(['posted_by_user_id'], 'operational'),
    join_gate_config: K(['inactive_exempt_users'], 'server_config'),
    automod_link_whitelist: K(['target_id'], 'server_config'),
    achievement_stats: K(['first_completed_by', 'last_completed_by'], 'others_content'),
    kofi_supporters: K(['user_id'], 'payments'),
    kofi_transactions: K(['user_id'], 'payments'),
    live_role_grants: K(['user_id'], 'operational'),
    message_revisions: K(['author_id'], 'deleted_messages'),
    modmail_messages: K(['author_id'], 'staff_submissions'),
    modmail_threads: K(['user_id'], 'staff_submissions'),
    music_quiz_sessions: K(['host_id'], 'others_content'),
    pokemon_battles: K(['challenger_id', 'opponent_id', 'winner_id'], 'others_content'),
    pokemon_trades: K(['user1_id', 'user2_id'], 'others_content'),
    polls: K(['creator_id'], 'others_content'),
    privacy_actions_log: K(['user_id'], 'privacy_records'),
    qotd_suggestions: K(['user_id'], 'staff_submissions'),
    recurring_events: K(['creator_id'], 'others_content'),
    role_persistence: K(['user_id'], 'operational'),
    scheduled_events_config: K(['creator_id'], 'server_config'),
    smoke_circles: K(['host_id'], 'others_content'),
    statrole_grants: K(['user_id'], 'operational'),
    steam_game_nights: K(['host_id'], 'others_content'),
    event_date_polls: K(['host_id'], 'others_content'),   // migration 792
    steam_watchers: K(['mention_user_ids'], 'server_config'),
    suggestions: K(['user_id'], 'staff_submissions'),
    tags: K(['creator_id'], 'others_content'),
    temp_roles: K(['user_id'], 'operational'),
    temp_voice_channels: K(['owner_id'], 'operational'),
    voice_role_grants: K(['user_id'], 'operational'),   // migration 702
    destiny_role_grants: K(['user_id'], 'operational'),   // migration 794: the bot needs it to take the role back
    role_invites: K(['created_by'], 'server_config'),   // migration 703
    ticket_feedback: K(['user_id'], 'staff_submissions'),
    ticket_forms: K(['dm_user_ids'], 'server_config'),
    ticket_notes: K(['author_id'], 'staff_submissions'),
    ticket_panels: K(['extra_viewer_id'], 'server_config'),
    ticket_transcripts: K(['user_id'], 'staff_submissions'),
    tickets: K(['user_id'], 'staff_submissions'),
    toke_group_sesh: K(['host_id'], 'others_content'),
    tournament_matches: K(['reported_winner_id', 'winner_id'], 'others_content'),
    tournaments: K(['winner_id'], 'others_content'),
    trades: K(['recipient_id'], 'others_content'),
    twitch_analytics_alerts_config: K(['weekly_digest_dm_user_id'], 'server_config', { other: ['email_digest_to'], why: 'email_digest_to: unused column, always empty (nothing writes it)' }),
    twitch_role_sync_config: K(['broadcaster_twitch_id'], 'services_you_run'),
    user_consents: K(['user_id'], 'privacy_records'),
    user_privacy_settings: K(['user_id'], 'privacy_records'),
    vault_files: K(['owner_id'], 'services_you_run'),
    vault_members: K(['user_id'], 'services_you_run'),
    vault_uploads: K(['owner_id'], 'services_you_run'),
    voice_channel_guards: K(['allowed_user_id', 'allowed_user_ids'], 'server_config'),
    translation_user_prefs: K(['user_id'], 'privacy_records'),
    voice_transcription_optouts: K(['user_id'], 'privacy_records'),
    windrose_users: K(['discord_id'], 'services_you_run'),
    word_game_sessions: K(['host_user_id'], 'others_content'),
    tokes_thoughts: K(['submitted_by'], 'others_content', { why: 'submitted_by is a chat name, not an id' }),
    gh_varieties: K(['first_bred_by'], 'others_content', { why: 'the strain stays in the shared catalogue with the game account number that bred it' }),

    // Tables only a from-scratch database has (CI); classified so the check holds there too.
    cah_game_players: K(['user_id'], 'others_content'),
    cah_game_submissions: K(['user_id'], 'others_content'),
    dnd_combat_participants: K(['participant_id'], 'others_content'),
    discord_subscriptions: K(['user_id'], 'payments'),
    spammer_flag_allowlist: S(['user_id']),
    instagram_feeds: N(['ig_user_id'], 'the public account a server follows, not a member'),

    // ── safety (counts only) ───────────────────────────────────────────────────────────────────
    ai_mod_labels: S(['user_id']),
    // Which account sent each proxied message (moderators can always see it; 90 days). member_id is a proxy_members row.
    proxy_messages: S(['user_id'], { other: ['member_id'], why: 'member_id is the sender\'s own proxy member' }),
    automod_patterns: S(['auto_user_id']),
    invite_tracking: S(['inviter_id']),
    modmail_blocked_users: S(['user_id']),
    network_member_activity: S(['user_id'], { other: ['guilds_banned_from', 'guilds_kicked_from'], why: 'counts' }),
    trade_reviews: S(['reviewed_user_id']),
    user_flag_observations: S(['user_id']),
    // Alt detection (migration 522): profiles of removed accounts, and joins flagged as their likely alts.
    alt_watchlist: S(['user_id']),
    alt_flags: S(['user_id', 'matched_user_id']),
    guild_streamer_blocklist: S(['platform_user_id', 'streamer_discord_id']),
    global_streamer_blocklist: S(['platform_user_id', 'streamer_discord_id']),

    // ── secret (never exported) ────────────────────────────────────────────────────────────────
    // CertiFried-issued ingest keys and the multicast destinations' third-party keys (stored hashed / encrypted). The stream bot's
    // privacy module exports them without keys or addresses and deletes them (platform-accounts-privacy.js, H-820; restream-privacy.js, H-824).
    stream_keys: { action: 'secret', columns: ['owner_id'] },
    stream_destinations: { action: 'secret', columns: ['account_id'] },
    // A streamer's Spotify Web API link (migration 524): encrypted tokens and their Spotify user id; core/stream-bot/music/privacy.js
    // exports the id, name, scopes and status, and deletes the row with the profile.
    stream_bot_spotify_accounts: { action: 'secret', columns: ['spotify_user_id'] },

    // ── keyed by Twitch / Kick accounts: core/platform-account-privacy.js ─────────────────────────
    twitch_chat_message_samples: M('platform', ['chatter_user_id']),
    twitch_chat_notifications: M('platform', ['chatter_user_id']),
    twitch_chatter_sightings: M('platform', ['chatter_user_id']),
    twitch_follower_changes: M('platform', ['user_id']),
    twitch_sub_endings: M('platform', ['user_id']),
    twitch_bits_usage: M('platform', ['user_id']),
    twitch_resub_messages: M('platform', ['user_id']),
    twitch_redemption_events: M('platform', ['redeemer_user_id']),
    twitch_shoutout_events: M('platform', ['counterpart_user_id']),
    twitch_vip_mod_changes: M('platform', ['target_user_id']),
    twitch_account_cache: M('platform', ['user_id']),
    twitch_channel_editors: M('platform', ['user_id']),
    twitch_ai_mod_queue: M('platform', ['chatter_user_id']),
    twitch_mod_actions: M('platform', ['target_user_id']),
    twitch_unban_events: M('platform', ['target_user_id']),
    twitch_unban_requests: M('platform', ['user_id']),
    twitch_automod_held: M('platform', ['user_id']),
    twitch_suspicious_users: M('platform', ['user_id']),
    twitch_known_bot_checks: M('platform', ['user_id']),
    twitch_clips_catalog: M('platform', ['creator_id']),
    twitch_emote_usage: N(['owner_id'], 'the channel that owns the emote, not a viewer'),
    twitch_backfill_history: N(['trigger_user_id'], 'the staff member who started a backfill (actor)'),
    kbd_banlist: M('platform', ['platform_user_id']),
    kbd_unbanlist: M('platform', ['platform_user_id']),
    kbd_link_offenses: M('platform', ['platform_user_id']),
    kbd_managers: M('platform', ['tokes_user_id']),
    tokes_profiles: M('platform', ['platform_user_id']),
    viewer_privacy_optouts: M('platform', ['platform_user_id']),   // kept: the viewer's own opt-out (core/viewer-optouts.js)
    tokes_channel_stats: M('platform', ['platform_user_id']),
    tokes_giveaway_entries: M('platform', ['platform_user_id']),
    tokes_session_participants: M('platform', ['platform_user_id']),
    tokes_spark_claims: M('platform', ['platform_user_id']),
    tokes_platform_connections: M('platform', ['user_id']),
    tokes_channels: M('platform', ['owner_id']),
    tokes_users: M('platform', []),
    twitch_user_follows: M('follows', ['follower_id']),

    // ── other modules ──────────────────────────────────────────────────────────────────────────
    stream_bot_channels: M('streambot', ['platform_user_id']),
    // Wave B (migration 505; core/stream-bot/moderation/privacy.js): chat history lines, the moderation log, the shared ban list.
    stream_bot_chat_log: M('streambot', ['user_id']),
    stream_bot_mod_log: M('streambot', ['target_id']),
    stream_bot_shared_bans: M('streambot', ['user_id']),
    stream_bot_shared_ban_matches: M('streambot', ['user_id']),
    // Wave C (migration 506; core/stream-bot/effects/privacy.js): Effect board requests, by the viewer's platform account.
    stream_bot_effect_requests: M('streambot', ['user_id', 'viewer_id']),
    // Wave F (migration 509; core/stream-bot/tts/privacy.js): saved TTS voices and TTS requests, by the viewer's platform account.
    stream_bot_tts_voices: M('streambot', ['user_id']),
    stream_bot_tts_requests: M('streambot', ['user_id', 'viewer_id']),
    // Wave G (migration 510; core/stream-bot/economy/privacy.js): held bets, inventories, tier grants and season pass XP, by viewer
    // record (FK cascade on stream_bot_viewers deletes them with the viewer's records).
    // Wave H (migration 511): an editor's access to another streamer's Studio Web, by their Discord id (deleted on /privacy delete;
    // the streamer's activity log keeps the editor's name on the changes they made, as staff records do).
    stream_bot_editors: D(['user_id'], { label: 'Studio Web editor access a streamer gave you' }),
    stream_bot_activity_log: N(['target'], 'the name of the command, setting or automation that changed; the actor columns record who changed it, like staff records'),
    // Wave H: a giveaway winner's prize key row, by the winner's platform account (core/platform-account-privacy.js; the key is never exported).
    tokes_giveaway_prize_keys: M('platform', ['winner_user_id']),
    stream_bot_point_holds: M('streambot', ['viewer_id']),
    stream_bot_inventory: M('streambot', ['viewer_id']),
    stream_bot_tier_grants: M('streambot', ['viewer_id']),
    stream_bot_pass_progress: M('streambot', ['viewer_id']),
    stream_bot_currency_balances: M('streambot', ['viewer_id']),
    stream_bot_event_people: M('streambot', ['platform_user_id']),
    stream_bot_group_members: M('streambot', ['viewer_id']),
    stream_bot_media_requests: M('streambot', ['viewer_id']),
    stream_bot_music_likes: M('streambot', ['viewer_id']),
    stream_bot_music_requests: M('streambot', ['viewer_id']),
    stream_bot_profiles: M('streambot', ['owner_discord_id']),
    stream_bot_quotes: M('streambot', ['added_by_id']),
    stream_bot_store_redemptions: M('streambot', ['platform_user_id', 'viewer_id']),
    stream_bot_variables: M('streambot', ['owner']),
    stream_bot_viewer_history: M('streambot', ['viewer_id']),
    stream_bot_viewers: M('streambot', ['platform_user_id']),
    stream_bot_dispatch_queue: N(['target'], 'a device / overlay target, not a person'),
    voice_clone_consents: M('ownvoice', ['user_id']),
    voice_clone_events: M('ownvoice', ['user_id']),
    voice_clone_invites: M('ownvoice', ['user_id']),
    voice_clone_usage_daily: M('ownvoice', ['user_id']),
    voice_clone_voices: M('ownvoice', ['owner_user_id'], { other: ['live_owner'], why: 'live_owner is a worker lease name' }),
    epic_sprite_accounts: M('sprite', ['account_id']),
    epic_sprite_buyback: M('sprite', ['account_id']),
    epic_sprite_discord_embeds: M('sprite', ['sprite_account_id']),
    epic_sprite_events: M('sprite', ['account_id']),

    // ── matched names that are not people ──────────────────────────────────────────────────────
    digimon_dna: N(['from_id', 'to_id'], 'Digimon species ids'),
    digimon_evolutions: N(['from_id', 'to_id'], 'Digimon species ids'),
    guild_scan_templates: N(['attributed_to'], 'a bot or feature name'),
    schedule_events: N(['user_id'], 'schedule_users row id (that row is deleted)'),
    gh_challenges: N(['target'], 'a quest goal number'),
    channel_access_watch: N(['converted_users'], 'a count'),
});

/** Other matched columns in tables the older lists (DELETE_PLAN / ANONYMISE_PLAN) already handle by another column. */
export const PLAN_TABLE_NOTES = Object.freeze({
    catbot_quests: { columns: ['target'], why: 'a quest goal number' },
    catbot_season: { columns: ['claimed'], why: 'a claimed flag' },
    critter_quests: { columns: ['target'], why: 'a quest goal number' },
    critter_duels: { columns: ['sender', 'escrow_sender', 'escrow_receiver'], why: 'the row is found by user1/user2; escrow columns are amounts' },
    community_twitch_links: { columns: ['twitch_user_id'], why: 'the linked Twitch account, deleted with the row' },
    epic_sprite_discord_links: { columns: ['sprite_account_id'], why: 'the linked sprite account, deleted with the row' },
    spotify_links: { columns: ['spotify_user'], why: 'the linked Spotify account, deleted with the row' },
    economy_transactions: { columns: ['related_user_id'], why: 'the other side of a transfer: their own history keeps the row' },
    game_history: { columns: ['opponent_id'], why: 'the other player: their own history keeps the row' },
    music_play_log: { columns: ['author', 'spotify_account'], why: 'the track artist, and whether the bot owner\'s or a linked Spotify account played it' },
    streamers: { columns: ['platform_user_id'], why: 'the tracked public channel; the Discord link is anonymised' },
    user_digimon: { columns: ['dna_partner_id'], why: 'a Digimon id' },
    voice_transcription_sessions: { columns: ['starter_user_id'], why: 'who started the transcription (actor)' },
});

/** Greenhouse Tycoon tables (gh_*) are keyed by the game account: services/cfx/privacy exports and deletes them. */
export const GREENHOUSE_TABLE = /^gh_/;

/**
 * Coverage of one (table, column) the schema scan found. `lists` are core/privacy-tables.js's sets and plans.
 * @returns {string|null} how it is covered, or null when nothing classifies it
 */
export function coverageOf(table, column, lists) {
    const t = String(table).toLowerCase();
    const c = String(column).toLowerCase();
    if (NOT_PERSON_COLUMNS.has(c)) return 'not-a-person column';
    if (ACTOR_COLUMN.test(c)) return 'staff/actor column';
    const entry = TABLE_MAP[t];
    if (entry && (entry.columns.includes(c) || (entry.other || []).includes(c))) return `map:${entry.action}`;
    if ((PLAN_TABLE_NOTES[t]?.columns || []).includes(c)) return 'plan note';
    if (lists.secretTables.has(t)) return 'secret table';
    if (lists.safetyTables.has(t) || lists.safetyName.test(t)) return 'safety table';
    if (lists.plan.some((p) => p.table === t && (p.column === c || (p.set || []).includes(c)))) return 'delete/anonymise plan';
    if (lists.extra.some((e) => e.table === t && e.columns.includes(c))) return 'export extra';
    if (GREENHOUSE_TABLE.test(t)) return 'module:greenhouse';
    return null;
}

/** Tables a module handles: the Discord-id discovery in privacy-manager skips them (their ids are not Discord ids). */
export function moduleTables(module = null) {
    return Object.entries(TABLE_MAP).filter(([, e]) => e.action === 'module' && (!module || e.module === module)).map(([t]) => t);
}

export default { PERSON_COLUMN, ACTOR_COLUMN, NOT_PERSON_COLUMNS, TABLE_MAP, PLAN_TABLE_NOTES, KEPT_KEYS, coverageOf, moduleTables, GREENHOUSE_TABLE };
