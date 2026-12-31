/*
 * Which row of "Data we collect" (data-inventory.js, shown on /legal/data) covers each table that names a person.
 *
 * tests/data-list-covers-tables.test.js goes through every table with a user id (the schema snapshot and core/privacy-map.js) and
 * fails when one is in neither list below. For a new table: add it to the row that already describes it, write a row when none
 * does, or say under NOT_LISTED why it needs none.
 *
 *   LISTED      [how the row's `data` begins, 'table table ...']. With several beginnings, the first row that exists counts.
 *   NOT_LISTED  table: why no row is needed.
 *
 * Columns that only say who did something for a server (created_by, moderator_id ... ACTOR_COLUMN in core/privacy-map.js) are
 * covered everywhere by the row STAFF_ROW. The gh_ tables are the Greenhouse save.
 */
export const STAFF_ROW = 'Who set something up or decided something for a server';
export const GREENHOUSE_ROW = 'Your save: sign-ins';
const GAMES = 'Levels, economy, game progress';

export const LISTED = Object.freeze([
    // Website
    ['Discord sign-in: your user ID', 'tokes_web_sessions'],   // the session store of the whole site
    ['Browsers you have signed in with', 'dashboard_devices'],
    ['Your site preferences', 'user_preferences twitch_analytics_user_prefs'],
    ['Twitch sign-in (schedule pages', 'schedule_users twitch_oauth_accounts tokes_platform_connections'],
    ['Tokes chat bot dashboard sign-in history', 'tokes_session_logs'],
    ['Who added CertiFried to a server', 'discord_app_installs'],
    ['A custom bot you own', 'custom_bots bot_creator_permissions'],
    ['File vault (only', 'vault_files vault_uploads vault_members'],
    ['Game server panel', 'windrose_users windrose_audit'],

    // Discord bot
    ['Copies of messages', 'message_logs message_revisions'],
    ['Moderation and audit logs', 'audit_logs'],
    ['Moderation records (warnings', 'infractions'],
    ['Support tickets', 'tickets ticket_transcripts ticket_notes ticket_feedback'],
    ['Modmail conversations', 'modmail_threads modmail_messages'],
    ['Activity statistics', 'activity_logs'],
    ['Daily message statistics', 'message_stats'],
    ['XP you earned per day', 'level_xp_daily'],
    ['Voice sessions', 'voice_activity level_voice_sessions'],
    [['The voice channel you are in right now', 'Voice sessions'], 'voice_open_visits'],
    ['That the bot gave you a role because you are in a voice channel', 'voice_role_grants'],
    ['Last message and voice time', 'member_activity'],
    ['All-time totals', 'member_activity_totals'],
    ['Spam, scam and safety detections', `spam_profiles cross_channel_spam selfbot_detections phishing_detections commission_spam_decisions
        blocked_image_hits guild_join_requests join_gate_applications join_gate_events`],
    ['Link policy decisions', 'link_policy_decisions'],
    ['Cross-server safety record', 'network_member_activity'],
    ['Invite used to join', 'invite_tracker_logs'],
    ['Alt detection watch list', 'alt_watchlist'],
    ['Joins flagged as a possible alt', 'alt_flags'],
    ['Server join history', 'member_join_history join_rejoin_resets'],
    ['Commands you ran', 'command_usage'],
    [GAMES, `leveling user_levels rank_card_settings user_achievements user_daily_challenges user_birthdays
        economy user_economy economy_transactions shop_inventory community_goal_payouts gambling_history loyalty_points loyalty_redemptions
        achievement_stats game_achievements game_history game_stats board_game_stats trivia_scores music_quiz_scores music_quiz_sessions
        word_game_sessions word_game_stats counting_channels counting_stats emoji_hunts emoji_hunt_guesses emoji_hunt_leaderboard
        emoji_hunt_participants animal_image_history
        cah_decks cah_games cah_game_players cah_game_submissions card_collection card_energy
        catbot_achievements catbot_catches catbot_catnip catbot_game_profile catbot_game_stats catbot_packs catbot_prisms catbot_profiles
        catbot_quests catbot_season catbot_wallets
        critter_autohunt critter_battle_settings critter_boss_hits critter_boxes critter_cookies critter_cooldowns critter_duels
        critter_gems critter_give_limits critter_ledger critter_lottery_entries critter_lottery_rounds critter_luck critter_marriages
        critter_owned critter_points_member critter_points_user critter_prayers critter_profiles critter_proposals critter_quests
        critter_rings critter_team_active critter_team_slots critter_teams critter_tier_counts critter_wallet critter_wallpapers_owned
        critter_weapon_perks critter_weapons
        owo_cooldowns owo_marriage owo_points_member owo_points_user owo_propose owo_transaction owo_user_battle owo_user_pray owo_zoo
        user_digimon user_digimon_dex digimon_inventory digimon_market digimon_quiz_results digimon_trades
        user_pokemon user_pokedex pokemon_battles pokemon_market pokemon_trades user_pets user_inventory
        dnd_active_conditions dnd_campaign_players dnd_campaigns dnd_characters dnd_combat_participants dnd_parties dnd_party_invites
        dnd_party_members dnd_pvp_matches rpg_stat_rolls
        fishing_guild_stats fishing_inventory fishing_players fishing_records fishing_tournament_entries fishing_tournaments
        gat_contributors gat_encounters gat_players gat_stickers gat_trees
        heist_participants heist_results heist_rewards heist_stats heists`],
    [['A game you are in the middle of', GAMES], 'open_games'],
    [['Your Steam link', GAMES], 'steam_links steam_owned_games steam_library_members'],
    ['Your Bungie name', 'destiny_links destiny_accounts'],
    ['That the bot gave you a role because you are in a clan', 'destiny_role_grants'],
    [['Your area for storm warnings', GAMES], 'user_alert_zones'],
    [['Cannabis features', GAMES], `tokes toke_user_stats toke_user_achievements toke_preferences toke_sessions toke_sesh_participants
        toke_group_sesh joint_claims daily_joints smoke_circles smoke_circle_participants grow_harvest_stats grow_journals grow_reminders
        grow_timers seedbank_directory strain_database`],
    ['Values custom commands save', 'custom_commands_kv'],
    ['Voice transcripts', 'voice_transcription_segments'],
    ['Who sent an anonymous confession', 'confession_senders'],
    ['AI chat memory', 'chatgpt_memory'],
    ['Music play history in Discord', 'music_play_log music_user_metrics music_user_skip_stats'],
    ['Your Last.fm link', 'lastfm_accounts'],

    // Things a member saves for themselves
    ['Your time zone and clock', 'tz_users user_language_prefs'],
    ['Reminders and time capsules', 'reminders time_capsules afk_statuses'],
    ['Words you follow', 'word_alerts'],
    ['Self-care entries', 'habits wellness_mood_tracking wellness_pomodoro_sessions productivity_tasks'],
    ['Proxy members (/proxy', 'proxy_systems proxy_members proxy_fronters'],
    ['Each change of who is at the front', 'proxy_switches'],
    ['Which account sent each message posted as a proxy member', 'proxy_messages'],
    ['Your playlists', 'user_playlists social_profiles voice_reader_user_voices'],
    ['Accounts you linked', 'spotify_links user_linked_role_tokens bmc_user_links bmc_announce kofi_links kofi_claim_codes throne_user_links'],
    ['Which Twitch account is yours', 'community_twitch_links twitch_link_refusals'],
    ['Your privacy choices', 'user_privacy_settings user_consents privacy_actions_log voice_transcription_optouts'],
    ['The language you want translations in', 'translation_user_prefs'],

    // Things done with others
    ['Suggestions and question ideas', 'suggestions suggestion_votes user_suggestion_stats qotd_suggestions'],
    ['Polls (your vote and your bet)', `polls poll_votes poll_bets tournaments tournament_participants tournament_matches competition_entries
        grow_competitions lfg_posts lfg_participants mentors`],
    ['Your answer on the card of an event or a game night', 'steam_game_nights steam_game_night_rsvps'],
    ['Which dates you can make', 'event_date_polls event_date_votes'],
    ['Event reminders you signed up for', `event_subscriptions event_reminder_optouts event_schedule_events event_schedule_posts recurring_events
        scheduled_events_config`],
    ['Your answers to a server\'s forms', 'form_submissions form_replies form_dm_deliveries form_sessions'],
    ['Trades between members', 'trades trade_escrow trade_reviews trader_reputation'],
    ['Quotes somebody saved of you', 'quotes_enhanced tags stoned_thoughts cf_bot_thoughts tokes_thoughts showcase_items'],
    ['Highlighted messages', 'message_highlights'],
    ['Community support', 'community_support_entries community_support_shoutouts'],
    ['Stream XP', 'stream_xp_daily'],
    ['How often you used each emoji', 'emoji_usage'],
    ['What you wrote and rolled in a D&D session', 'dnd_session_messages dnd_dice_rolls'],
    ['Bug reports you sent', 'bug_reports'],
    ['Ko-fi payments to a server\'s owner', 'kofi_transactions kofi_supporters'],

    // Records kept for a server
    ['Changes made on a server\'s dashboard', 'dashboard_changes'],
    ['Members named in a server\'s settings', `guilds join_gate_config automod_link_whitelist automod_user_whitelist anti_nuke_whitelist protection_allowlist
        spammer_flag_allowlist guild_live_channel_rules voice_channel_guards ticket_panels ticket_forms steam_watchers phishing_config
        channel_purge_rules twitch_analytics_alerts_config twitch_role_sync_config`],
    ['Roles to give back or take off', `role_persistence temp_roles live_role_grants statrole_grants twitch_role_sync_members temp_voice_channels
        welcome_role_reminders`],
    ['That you boost a server which thanks its boosters', 'guild_boosters'],
    ['Trials and deadlines', 'temp_access_members'],
    ['Server activity checks', 'activity_audit_members activity_audit_action_targets'],
    ['How many people joined with each invite', 'invite_tracking channel_post_cooldowns counting_sabotage_guards'],
    ['Messages that were removed with a copy', 'takeover_archived_messages'],
    ['Erasing the messages of former members', 'member_purge_jobs'],
    ['More moderation records', 'ban_requests quarantined_users timed_moderation modmail_blocked_users'],
    ['Names a name filter flagged', 'name_filter_reviews'],
    ['AI moderation: what staff decided', 'ai_mod_labels automod_patterns'],
    ['Pictures a server blocks or protects', 'blocked_images'],

    // Safety lists shared between servers
    ['Shared ban list (global ban)', 'global_ban_entries global_ban_reports global_ban_votes global_ban_appeals'],
    ['Bans, kicks and timeouts a server contributes', 'global_ban_auto_aggregate'],
    ['What the shared ban list did in a server', 'global_ban_action_log'],
    ['Reports about scam messages and scammers', 'dm_spam_reports scam_reports'],
    ['Accounts blocked in one server or in all', 'blacklisted_users scammer_watchlist guild_streamer_blocklist global_streamer_blocklist tokes_moderation_actions'],
    ['Marks Discord puts on an account', 'user_flag_observations'],

    // Stream alerts and Twitch analytics
    ['Chat text of a connected Twitch channel', 'twitch_chat_message_samples'],
    ['Viewer-level Twitch events', `twitch_chat_notifications twitch_chatter_sightings twitch_follower_changes twitch_sub_endings twitch_resub_messages
        twitch_shoutout_events twitch_ai_mod_queue`],
    ['Channel point redemptions', 'twitch_redemption_events'],
    ['Twitch and Kick ban list (KumaBot', 'kbd_banlist kbd_unbanlist kbd_link_offenses kbd_managers kbd_enforcement_log twitch_known_bot_bans'],
    ['Moderator actions and held AutoMod messages', 'twitch_mod_actions twitch_automod_held'],
    ['Bits and raids', 'twitch_bits_usage twitch_raid_events'],
    ['Historical, no longer collected', 'twitch_user_follows'],
    ['Streamers you asked to be told about', 'go_live_pings'],
    ['Streamers a server follows', 'streamers live_announcements'],
    [['Which member a streamer is', 'Streamers a server follows'], 'subscriptions'],
    ['Requests to have your stream announced', 'stream_requests'],
    ['VIP and moderator changes, warnings', 'twitch_vip_mod_changes twitch_unban_events twitch_unban_requests twitch_suspicious_users twitch_warnings'],
    ['Facts about Twitch accounts', 'twitch_account_cache twitch_known_bot_checks'],
    ['Clips of a connected Twitch channel', 'twitch_clips_catalog twitch_channel_editors'],

    // Stream bot, for the streamer
    ['Your stream bot profile and settings', 'stream_bot_profiles stream_bot_channels'],
    ['Your Twitch channel on CertiFried\'s chat bot list', 'tokes_channels'],
    ['Twitch Stream bot grant', 'stream_bot_twitch_grants'],
    ['Twitch and Kick sign-ins from', 'stream_platform_accounts'],
    ['Event log: follows', 'stream_bot_event_people'],
    ['Values your automations store', 'stream_bot_variables'],
    ['Viewer groups you make', 'stream_bot_group_members'],
    ['Viewer records of your channels', 'stream_bot_viewers'],
    ['Point history of those viewers', 'stream_bot_viewer_history'],
    ['Quotes from your streams', 'stream_bot_quotes'],
    ['Loyalty store items', 'stream_bot_store_redemptions'],
    ['Media share requests', 'stream_bot_media_requests'],
    ['Text to speech: voices your viewers saved', 'stream_bot_tts_voices stream_bot_tts_requests'],
    ['Moderation log, including chat guard actions', 'stream_bot_mod_log'],
    ['Chat history (off until you switch it on', 'stream_bot_chat_log'],
    ['Effect board requests', 'stream_bot_effect_requests'],
    ['Your viewers\' extra currencies', `stream_bot_currency_balances stream_bot_inventory stream_bot_tier_grants stream_bot_pass_progress
        stream_bot_point_holds`],
    ['Shared ban list between streamers', 'stream_bot_shared_bans stream_bot_shared_ban_matches'],
    ['Your own bot account for chat replies', 'stream_bot_spotify_accounts'],
    ['Editors you invited', 'stream_bot_editors'],
    ['Your own stream key for sending', 'stream_keys stream_destinations'],

    // Viewers in a streamer's channel
    ['Song requests: what you typed', 'stream_bot_music_requests'],
    ['Songs you !like', 'stream_bot_music_likes'],
    ['If you win a streamer\'s giveaway', 'tokes_giveaway_prize_keys'],
    ['In channels that use CertiFried\'s ready-made chat commands', `tokes_profiles tokes_channel_stats tokes_giveaway_entries tokes_session_participants
        tokes_spark_claims`],
    ['Your choice to stop collection', 'viewer_privacy_optouts'],

    // The rest
    ['Watch Together session', 'activity_watch_sessions'],
    [['What the closed sprite tracker kept', GAMES], 'epic_sprite_accounts epic_sprite_buyback epic_sprite_events epic_sprite_discord_links epic_sprite_discord_embeds'],
    ['Cards and signatures', 'birthday_cards birthday_card_signatures birthday_card_likes birthday_card_replies'],
    ['Your trained voice model', 'voice_clone_voices'],
    ['Your consent record', 'voice_clone_consents'],
    ['Training jobs and the audit trail', 'voice_clone_events'],
    ['Daily counts of what your voice said', 'voice_clone_usage_daily'],
    ['Your invite (Discord user ID', 'voice_clone_invites'],
    ['Each device\'s push address', 'push_subscriptions'],
    ['Your notification settings', 'push_preferences'],
]);

export const NOT_LISTED = Object.freeze({
    rumble_stream_keys: 'Empty. Rumble alerts are switched off and nobody is asked for a key.',
    discord_subscriptions: 'For purchases on Discord. CertiFried sells nothing: production does not even have the table.',
});

/** { table: [row beginnings] } from LISTED. */
export function listedTables(listed = LISTED) {
    const out = new Map();
    for (const [rows, tables] of listed) {
        for (const t of tables.split(/\s+/).filter(Boolean)) out.set(t, [...(out.get(t) || []), ...[].concat(rows)]);
    }
    return out;
}

export default { LISTED, NOT_LISTED, STAFF_ROW, GREENHOUSE_ROW, listedTables };
