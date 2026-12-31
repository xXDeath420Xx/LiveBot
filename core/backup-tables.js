/*
 * Which of the bot's tables a server backup saves, and which it leaves out on purpose. Pure data, no imports.
 *
 * Every table that belongs to a server (guild_id, or rows that hang on such a table) is in exactly one of the two lists;
 * tests/backup-tables.test.js fails for a table that is in neither. A table with choices somebody made for a server goes
 * into SETTINGS, everything else into NOT_SAVED under its reason.
 *
 * core/backup-settings.js reads and writes them. What a table can say about itself, as space separated column names:
 *   live      the bot keeps these up to date itself (counters, where a post is now, errors). A row that is still there
 *             keeps its own values, so a restore never sets a count back; a row that comes back gets the backup's.
 *             Columns named last_* and *message_id are live in every table. In a guard also column.key, in JSON.
 *   never     in no backup: sign-ins and secrets, and marks of what a feed has seen (a feed that comes back starts fresh
 *             instead of posting everything since the backup)
 *   now       "only what is newer than this": a row that comes back gets the current time
 *   off       a switch that is off on a row that comes back, because on would post something at once
 *   notPast   a row whose date has passed does not come back
 *   update    true: rows are changed, never added or removed (they cannot exist without a sign-in, or hold more than settings)
 *   of, by    rows without a guild_id: `by` is the column that names the row they belong to, `of` that row's table and id
 *   where     SQL that leaves out rows that are not settings
 *   own       the members' own rows (those /privacy delete deletes), by their name in the preview. They come back only when
 *             everything kept for the server was deleted since
 *   guard     what protects the server or its staff, by its name in the preview. A restore adds to it and lifts nothing: no
 *             row is removed, also not with "also remove", and what is on stays on (enabled, is_enabled, *_enabled, and a
 *             choice that is 'off' in the backup only)
 *   entries   for own and guard: every row is one entry of a list, and these columns say what it is about. An entry that is
 *             there now stays as it is; one that is missing or switched off comes back
 *   about     for a guard with several rows of settings: the columns that say which one it is, when it was made again
 *   lists     for a guard: columns with a list in them (column.key in JSON); who or what is in it now stays in it
 *   holds     for a guard: columns with a role or channel that holds people back (muted, in quarantine, not verified yet).
 *             The one in use stays in use, and a restore does not delete it
 * The last six are carried out in core/backup-guards.js.
 *
 * An old backup may hold tables that are gone (anti_raid_config and raid_protection_config, which nothing ever enforced);
 * a restore skips them.
 */

const all = (text, extra = {}) => Object.fromEntries(text.trim().split(/\s+/).map((t) => [t, extra]));

/** In this order: a table comes after the one its rows point at. */
export const SETTINGS = Object.freeze({
    // the server as a whole, and its log
    ...all('guild_config guild_feature_flags guild_theme guild_language_prefs'),
    guild_settings: { never: 'backup_restore_data backup_restore_expires', live: 'dm_disable_enabled' },
    // Also the record of the server itself. What it shares with other servers is only ever switched on by hand.
    guilds: {
        update: true, live: `guild_name owner_id icon_hash member_count left_at protection_paused protection_paused_until
            protection_paused_by protection_paused_at protection_pause_reason activity_tracked_since data_purged_at
            cross_pollinate_enabled`,
    },
    guild_feature_config: { where: "feature_key <> 'security_drift'" },   // that one is the result of the daily permission check
    ...all(`logging_config log_event_config log_action_colors log_action_channels log_action_disabled log_channel_routing
        log_retention_policy context_menu_config`),

    // moderation and protection
    ...all('member_purge_config ban_request_config temp_access_config marketplace_settings modmail_config'),
    welcome_settings: { live: 'boost_turn' },
    moderation_reason_aliases: { live: 'uses' },
    channel_access_watch: { live: 'converted_users' },
    // who and what is blocked, and who is let through
    modmail_blocked_users: { guard: 'people blocked from modmail', entries: 'user_id' },
    guild_streamer_blocklist: { guard: 'blocked streamers', entries: 'platform username' },
    link_policy_domains: { guard: 'link filter domains', entries: 'domain' },
    automod_patterns: { guard: 'name filters', entries: 'target pattern_type pattern' },
    protection_allowlist: { guard: 'protection allowlist', entries: 'kind target_id' },
    anti_nuke_whitelist: { guard: 'people anti-nuke trusts', entries: 'user_id' },
    automod_link_whitelist: { guard: 'who may post invite links', entries: 'target_type target_id' },
    commission_spam_exemptions: { guard: 'commission filter exceptions', entries: 'kind value' },
    voice_channel_guards: { guard: 'locked voice channels', entries: 'channel_id' },
    audit_watch_channels: { guard: 'watched channels', entries: 'channel_id' },
    audit_watch_roles: { guard: 'watched roles', entries: 'role_id' },
    // the protections themselves
    moderation_config: { guard: 'moderation', lists: 'protected_role_ids', holds: 'muted_role_id' },
    escalation_rules: { guard: 'escalation rules', about: 'infraction_count' },
    guild_command_restrictions: { guard: 'command restrictions', about: 'command_name', lists: 'denied_roles denied_channels' },
    automod_rules: {
        guard: 'AutoMod rules and filtered words', about: 'filter_type', lists: 'config.words config.allow ignored_roles ignored_channels',
        live: 'config.native_rule_id',   // Discord's own rule for the filtered words
    },
    automod_spam_config: { guard: 'AutoMod spam limits' },
    automod_heat_config: { guard: 'AutoMod heat' },
    adaptive_spam_config: { guard: 'adaptive spam check', lists: 'exempt_channels' },
    anti_nuke_config: { guard: 'anti-nuke' },
    quarantine_config: { guard: 'quarantine', holds: 'quarantine_role_id' },
    selfbot_detection_config: { guard: 'self-bot check', lists: 'exempt_roles' },
    global_ban_config: { guard: 'global ban', lists: 'exempt_roles' },
    invite_filter_config: { guard: 'invite filter' },
    invite_policy: { guard: 'invite rules', lists: 'allowed_roles' },
    self_promo_config: { guard: 'self-promo', lists: 'whitelisted_role_ids' },
    channel_post_rules: { guard: 'channel post rules', about: 'channel_id', lists: 'blocked_link_domains exempt_role_ids', live: 'thread_problem' },
    join_gate_config: {
        guard: 'join gate', lists: 'inactive_exempt_users inactive_exempt_roles prune_bypass_roles', holds: 'spammer_role_id name_flag_role_id avatar_flag_role_id',
        live: 'rejoin_backfilled_at prune_enabled_at inactive_last_sweep_at inactive_last_result alt_backfilled_at',
    },
    raid_detection_config: { guard: 'raid protection', live: 'incident_dms_owned_until incident_invites_owned_until incident_checked_at incident_error' },
    phishing_config: { guard: 'phishing protection', lists: 'whitelist_domains exempt_channels everyone_allowed_roles', live: 'breaker_tripped_at esc_installed_rule_id' },
    link_policy_config: { guard: 'link filter', lists: 'exempt_channel_ids', live: 'deleted_count review_count' },
    commission_spam_config: { guard: 'commission filter', lists: 'phrases', live: 'deleted_count soft_sell_deleted_count soft_sell_review_count' },
    verify_config: { guard: 'verification', holds: 'verified_role_id unverified_role_id gate_channel_id', live: 'wizard_snapshot wizard_at' },

    // roles
    reaction_role_panels: {},
    reaction_role_mappings: { of: 'reaction_role_panels.id', by: 'panel_id' },
    autoroles_config: {
        never: `backfill_status backfill_total backfill_scanned backfill_given backfill_skipped backfill_failed backfill_cursor
            backfill_started_by backfill_started_at backfill_finished_at backfill_note`,
    },
    ...all('auto_role_categories statrole_configs voice_roles color_roles colour_picker_config colour_picker_roles timezone_role_presets timezone_role_preset_zones'),

    // forms, tickets and what members send in
    ticket_forms: {},
    ticket_form_questions: { of: 'ticket_forms.form_id', by: 'form_id' },
    ...all('form_panels form_reply_templates ticket_config ticket_panels staff_contact_config confession_config suggestion_config suggestion_tags forum_config'),

    // levels, coins and games
    ...all(`level_config level_role_rewards xp_multiplier_events economy_config gambling_config achievement_config
        word_game_channels word_list trivia_questions music_quiz_songs catbot_settings critter_config digimon_settings digimon_quiz_questions destiny_settings
        pokemon_settings cah_guild_config giveaway_host_roles giveaway_panels`),
    shop_items: { live: 'stock' },
    loyalty_rewards: { live: 'stock' },
    counting_channels: { live: 'current_count highest_count reset_count' },
    catbot_channels: { live: 'cat_type spawned_at yet_to_spawn rain_left' },
    fourtwenty_panels: { live: 'bot_user_id' },

    // streams and feeds
    subscriptions: { live: 'paused departed_at departed_reason', now: 'feed_posted_from' },
    ...all(`guild_streamer_auto_track guild_live_channel_rules stream_render_style stream_signup_config staff_live_forward
        staff_live_forward_roles twitch_teams schedule_templates feed_caption_routes free_games_subscriptions steam_guild_settings
        community_support_config fourthwall_guild_config throne_guild_config throne_guild_settings throne_notifications kofi_tiers
        bmc_announce event_schedule_config event_schedule_categories weekly_recap_config`),
    twitch_role_sync_config: {   // which Twitch channel is connected stays as it is: its tokens are not in the backup, and moderators there get roles here
        update: true, live: 'broadcaster_twitch_id broadcaster_twitch_username', never: `broadcaster_token broadcaster_refresh_token broadcaster_token_status token_expires_at token_scopes tier_b_token
            tier_b_refresh_token tier_b_token_status tier_b_token_expires_at tier_b_scopes tier_b_granted_at`,
    },
    kofi_config: { update: true, never: 'webhook_token webhook_token_hash verification_token' },
    twitch_schedule_sync_config: { live: 'paused_reason paused_at schedule_hash change_detected_at previous_segments_json force_refresh template_bag background_cache_url events_problem events_waiting' },
    twitch_analytics_alerts_config: { live: 'ai_cloud_consent ai_peer_pool_optin ai_peer_pool_optin_at', never: 'email_digest_to streamerbot_bridge_url ai_ollama_url' },
    twitch_clip_feeds: { now: 'posted_from' },
    fortnite_feeds: { now: 'posted_from' },
    reddit_feeds: { never: 'last_post_id' },
    twitter_feeds: { never: 'last_tweet_id' },
    bluesky_feeds: { never: 'last_post_uri' },
    bump_reminders: { live: 'remind_at reminded_at problem' },
    youtube_feeds: { never: 'last_video_id seen_video_ids', live: 'failed_count suspended_until' },
    rss_feeds: { never: 'seen_ids', live: 'failed_count suspended_until' },
    game_patch_watchers: { never: 'last_seen_ids', live: 'consecutive_failures' },
    fourthwall_tracked_shops: { live: 'consecutive_failures' },
    steam_watchers: { live: 'consecutive_no_updates' },
    steam_library_config: { never: 'public_token' },
    destiny_clans: { live: 'name tag members seeded_at checked_at tried_at misses gone_since problem' },
    destiny_clan_roles: {},
    game_servers: {},

    // messages, commands and channels
    ...all(`custom_embeds prefix_command_config prefix_command_aliases sticky_messages scheduled_purges auto_delete_channels
        auto_publisher_config auto_meme_config stat_display_channels temp_channel_config showcase_channels
        orientation_config imagine_config birthday_config starboard_config weather_config translation_config tz_guild_config
        tz_guild_list chatgpt_persona holiday_countdowns holiday_countdown_auto_channels`),
    channel_settings: { never: 'webhook_url' },
    custom_commands: { live: 'use_count' },
    autoresponders: { live: 'use_count' },
    tags: { live: 'use_count' },
    ai_config: { live: 'used_today usage_date' },
    channel_purge_rules: { live: 'scan_cursor scan_complete total_deleted' },
    holiday_countdown_pins: { live: 'failures_since_success disabled_reason' },
    scheduled_announcements: { live: 'next_run run_count', off: 'enabled' },
    recurring_events: { live: 'next_scheduled failure_count' },
    qotd_decks: { live: 'card_count times_used' },
    qotd_cards: { of: 'qotd_decks.deck_id', by: 'deck_id', live: 'times_used' },
    qotd_channels: { now: 'schedule_set_at', live: 'deck_round_from' },
    user_birthdays: { own: 'birthdays', entries: 'user_id' },
    reminders: { own: 'reminders', entries: 'id', notPast: 'remind_at' },

    // voice and music
    ...all(`music_config music_panels theater_panels cinema_config record_config tts_config vc_sound_config voice_reader_config
        voice_knock_config voice_transcription_config ai_dj_config`),
    ai_dj_blacklist: { guard: 'blocked songs', entries: 'song_identifier' },
    ai_dj_favorites: { live: 'play_count' },
    ai_dj_playlists: { live: 'times_used' },
});

/** Reason -> tables. */
export const NOT_SAVED = Object.freeze(Object.fromEntries(Object.entries({
    'What people did, own and wrote. It goes on after the backup, and a restore must not set it back.': `
        achievement_stats activity_watch_sessions afk_statuses birthday_cards board_game_stats card_collection card_energy
        catbot_achievements catbot_catches catbot_catnip catbot_game_profile catbot_game_stats catbot_packs catbot_prisms catbot_profiles
        catbot_quests catbot_season catbot_wallets chatgpt_memory community_goal_payouts community_goals community_support_entries
        community_support_shoutouts community_twitch_links confession_senders confessions counting_sabotage_guards counting_stats
        critter_autohunt critter_battle_settings critter_boss critter_boss_hits critter_boxes critter_catch_hours critter_cookies
        critter_cooldowns critter_duels critter_floors critter_gems critter_give_limits critter_ledger critter_lottery_entries
        critter_lottery_rounds critter_luck critter_marriages critter_owned critter_points_guild critter_points_member critter_prayers
        critter_profiles critter_proposals critter_quests critter_rings critter_team_active critter_team_slots critter_teams
        critter_tier_counts critter_wallet critter_wallpapers_owned critter_weapon_perks critter_weapons custom_commands_kv daily_joints destiny_links digimon_inventory
        digimon_market digimon_quiz_results digimon_trades dnd_campaigns dnd_characters dnd_dice_rolls dnd_dungeon_runs dnd_parties
        dnd_pvp_matches dnd_pvp_stats economy_transactions emoji_hunt_leaderboard emoji_hunts event_date_polls event_date_votes event_reminder_optouts event_schedule_events
        event_schedule_posts event_subscriptions fishing_guild_stats fishing_tournaments gambling_history game_achievements game_history
        go_live_pings
        game_stats gat_contributors gat_encounters gat_trees giveaways grow_competitions grow_harvest_stats grow_journals grow_reminders
        grow_timers habits heist_results heist_stats heists joint_claims level_voice_sessions level_xp_daily lfg_posts loyalty_points loyalty_redemptions
        mentors message_highlights pokemon_battles pokemon_market pokemon_trades poll_bets poll_betting_stats poll_votes polls
        productivity_tasks qotd_suggestions quotes_enhanced rank_card_settings rpg_stat_rolls schedule_events schedule_items schedule_linked_channels
        schedule_schedules seedbank_directory shop_inventory showcase_items social_profiles steam_game_nights steam_library_members
        stoned_thoughts strain_database stream_xp_daily suggestion_tag_assignments suggestions time_capsules todo_items todo_lists
        toke_group_sesh toke_sessions toke_user_achievements toke_user_stats tokes tournaments trade_escrow trader_reputation trades
        trivia_scores user_achievements user_alert_zones user_daily_challenges user_digimon user_digimon_dex user_economy user_inventory
        user_levels user_pets user_playlists user_pokedex user_pokemon user_suggestion_stats wellness_mood_tracking
        wellness_pomodoro_sessions word_alerts word_game_sessions word_game_stats`,
    'Counts and history of what happened in the server.': `
        activity_logs activity_stats colour_role_usage command_usage command_usage_daily emoji_usage guild_activity_hourly guild_channel_daily
        guild_member_flow_daily guild_retention_weekly guild_write_volume_daily invite_tracker_logs invite_tracking member_activity
        member_activity_totals member_join_history message_stats music_play_log music_song_metrics music_user_metrics
        music_user_skip_stats peak_activity_hours qotd_history server_stats server_stats_snapshots vc_sound_log voice_activity`,
    'Records of moderators, protection and submissions, with their own keeping times.': `
        activity_audit_actions activity_audits ai_mod_labels ai_mod_signal_stats alt_flags alt_watchlist audit_logs ban_requests
        blacklisted_users blocked_image_hits blocked_images bug_reports commission_spam_decisions cross_channel_spam dashboard_changes
        dm_spam_reports form_dm_deliveries form_replies form_submissions global_ban_action_log global_ban_auto_aggregate guild_join_requests
        infractions join_gate_applications join_gate_events join_rejoin_resets link_policy_decisions message_logs message_revisions
        moderation_case_counters modmail_threads name_filter_reviews phishing_detections quarantined_users raid_incidents raid_waves
        scam_reports scammer_watchlist selfbot_detections spam_patterns_stats spam_profiles stream_requests suggestion_counters ticket_counters
        ticket_notes ticket_transcripts tickets voice_recordings voice_transcription_sessions`,
    'What is running, waiting or posted at this moment.': `
        active_trivia animal_image_history announcement_posts auto_meme_history bot_messages cah_games cf_update_posts channel_post_cooldowns
        cinema_state destiny_clan_members destiny_role_grants digimon_spawns epic_sprite_discord_embeds feed_latency_ledger form_sessions fortnite_feed_seen free_games_notifications
        free_games_seen guild_boosters guild_join_request_sync holiday_countdown_auto_replies live_announcements live_role_grants lockdowns long_jobs
        member_purge_jobs music_queues music_quiz_sessions open_games onboarding_panel_prompts onboarding_sync_state pokemon_spawns proxy_messages
        raid_lockdowns role_permission_notices role_persistence scheduled_events_config smoke_circles starboard_messages statrole_grants
        steam_notifications stream_bot_lineup_panels stream_request_panels stream_roundup_posts temp_access_invites temp_access_members temp_roles
        temp_voice_channels throne_notification_log timed_moderation twitch_clip_seen twitch_integrity_snapshots_sent twitch_link_refusals twitch_role_sync_members
        twitch_schedule_events voice_channel_status voice_open_visits voice_pins voice_role_grants
        welcome_card_bag welcome_role_reminders`,
    'Sign-ins, secret addresses and payments. They are connected again, not copied.': `
        event_calendar_links fourthwall_connections fourthwall_event_routing fourthwall_orphan_webhooks fourthwall_seen_events fourthwall_undelivered_events kofi_claim_codes kofi_links kofi_supporters
        kofi_transactions rumble_stream_keys throne_webhook_events throne_webhook_subscriptions twitch_action_audit_log
        twitch_ai_provider_log twitch_analytics_share_tokens webhook_config`,
    'Kept by CertiFried about the server, or set at Discord; a copied row would say something that is not so.': `
        bot_server_profile command_deploy_hashes cross_network_messages discord_app_installs guild_bot_mapping guild_retire_state guild_scans
        guild_scoped_commands guild_shortcut_deploys role_invites server_backups server_transfers server_tuneup_runs streamers takeover_archived_messages
        takeover_profiles takeover_questionnaire takeover_questionnaire_links`,
    'Belongs to a streamer\'s channel, not to a server.': 'tokes_channels',
    'Files and card texts shared with other servers. The files themselves are not in a backup.': `
        cah_black_cards cah_game_decks cah_white_cards vc_sound_files`,
    'Nothing reads these any more.': `
        automod_user_whitelist economy level_rewards leveling role_rewards
        owo_animal owo_animal_count owo_autohunt owo_battle_settings owo_boss_damage owo_config owo_cooldowns owo_cowoncy owo_cowoncy_limit
        owo_cowoncydrop owo_crate owo_guild_boss owo_lootbox owo_lottery owo_lottery_round owo_luck owo_marriage owo_pet_team
        owo_pet_team_active owo_pet_team_animal owo_points_guild owo_points_member owo_propose owo_quest owo_rep owo_shards owo_transaction
        owo_user_backgrounds owo_user_battle owo_user_gem owo_user_pray owo_user_profile owo_user_ring owo_user_weapon
        owo_user_weapon_kills owo_user_weapon_passive owo_zoo`,
}).map(([why, tables]) => [why, Object.freeze(tables.trim().split(/\s+/))])));

const has = (list, column) => !!list && list.split(/\s+/).includes(column);

/** Does the bot keep this column up to date itself, so that a row that is still there keeps its own value? */
export function isLive(table, column) {
    const s = SETTINGS[table] || {};
    return /^last_|message_id$/.test(column) || [s.live, s.now, s.off, s.notPast].some((list) => has(list, column));
}

/** Is this column in no backup, and ignored in an old one that has it? */
export const isNever = (table, column) => has(SETTINGS[table]?.never, column);
