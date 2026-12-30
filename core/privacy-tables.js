/*
 * What /privacy export and /privacy delete touch — the documented list.
 * Pure data and helpers (no DB/Discord imports) so the rules are unit-tested.
 *
 * EXPORT is discovered at run time: every table with a Discord-id column named in
 * USER_ID_COLUMNS (string typed), so a table added next month is exported without anyone
 * remembering to list it. Two kinds of table are held back:
 *   - SECRET: credentials (stream keys, OAuth tokens, claim codes). Never exported.
 *   - SAFETY: moderation and anti-abuse records. Not exported (exporting who reported or
 *     flagged someone, and why, undermines the servers' safety tools); the export lists how many
 *     such rows exist so the member knows, and can ask the server's staff.
 * Remaining rows have credential-like and moderator-identifying columns redacted.
 *
 * DELETE is an explicit allow-list (DELETE_PLAN / ANONYMISE_PLAN): only the member's own
 * activity, progress, content and linked accounts. Never another member's rows, and never the
 * KEPT categories below. Tables missing from the live schema are skipped at run time.
 *
 * The critters game (the /owo commands) lists its own per-member tables in core/critters/privacy.js (pure data);
 * they are merged in below. Its two-party tables name members in PAIR_ID_COLUMNS; EXPORT_EXTRA lists those
 * tables for an export, which USER_ID_COLUMNS discovery would otherwise miss.
 */
import {
    PRIVACY_DELETE_PLAN as CRITTERS_DELETE_PLAN, PRIVACY_ANONYMISE_PLAN as CRITTERS_ANONYMISE_PLAN, EXPORT_EXTRA as CRITTERS_EXPORT_EXTRA,
} from './critters/privacy.js';
import { TABLE_MAP, moduleTables, PERSON_COLUMN, coverageOf } from './privacy-map.js';

// The table map (core/privacy-map.js, 2026-11-22) adds every other personal table; merged into the lists below.
const MAPPED = Object.entries(TABLE_MAP);
const mapped = (action) => MAPPED.filter(([, e]) => e.action === action);

/** Columns that hold the member's Discord id, in tables keyed by member. */
export const USER_ID_COLUMNS = Object.freeze(['user_id', 'author_id', 'discord_user_id', 'discord_id', 'member_id', 'requester_id']);

/** Member-id columns of two-party rows (a duel, a marriage, a proposal, a prayer): either side is a member. */
export const PAIR_ID_COLUMNS = Object.freeze(['user1', 'user2', 'sender', 'receiver']);

/** Tables whose member columns USER_ID_COLUMNS discovery misses: [{ table, columns }]. */
export const EXPORT_EXTRA = Object.freeze([
    ...CRITTERS_EXPORT_EXTRA,
    // Map entries whose member columns have other names (signer_user_id, inviter_id, creator_id, ...).
    ...MAPPED.filter(([, e]) => ['delete', 'anonymise', 'keep', 'safety'].includes(e.action) && e.columns.length)
        .map(([table, e]) => ({ table, columns: [...e.columns] })),
]);

/** Tables keyed by something other than a Discord id (Twitch / Kick ids, game accounts...): their modules handle them. */
export const MODULE_TABLES = Object.freeze(new Set(moduleTables()));

/** Credentials and secrets — never exported, not even as counts. */
export const SECRET_TABLES = new Set([
    'rumble_stream_keys', 'twitch_oauth_accounts', 'kofi_claim_codes', 'tokes_web_sessions',
    'tokes_session_logs', 'tokes_login_attempts', 'bot_creator_permissions',
    // Stream bot credentials: grant tokens, tip-feed tokens, device token hashes, pairing code hashes.
    // (These tables are keyed by profile, not a member-id column; core/stream-bot/privacy.js exports them without secrets.)
    'stream_bot_twitch_grants', 'stream_bot_tip_sources', 'stream_bot_devices', 'stream_bot_pairing_codes',
    // Overlay URLs carry a key (hash and encrypted copy); core/stream-bot/overlays/privacy.js exports the rest (migration 459).
    'stream_bot_overlays',
    // Govee / LIFX cloud keys (encrypted); core/stream-bot/devices/privacy.js exports provider, hint and status (migration 461).
    'stream_bot_light_accounts',
    // The streamer's Spotify Web API tokens (encrypted); core/stream-bot/music/privacy.js exports user id, name, scopes, status (migration 524).
    'stream_bot_spotify_accounts',
    // Twitch, Kick and YouTube sign-ins (encrypted tokens), keyed by owner_discord_id: core/stream-bot/platform-accounts-privacy.js
    // and youtube/privacy.js export them without tokens and delete them (tokens revoked first), with the multicast
    // destinations made from them (H-820).
    'stream_platform_accounts',
    ...mapped('secret').map(([t]) => t),
]);

/** Moderation / anti-abuse records — withheld from export (counts only), never deleted. */
export const SAFETY_TABLES = new Set([
    'audit_logs', 'infractions', 'warnings', 'mod_actions', 'mod_action_appeals', 'timed_moderation',
    'global_ban_entries', 'global_ban_action_log', 'global_ban_auto_aggregate', 'global_ban_appeals',
    'spam_profiles', 'cross_channel_spam', 'selfbot_detections', 'phishing_detections',
    'link_policy_decisions', 'commission_spam_decisions', 'blocked_image_hits', 'blocked_images',
    'guild_join_requests', 'join_gate_applications', 'join_gate_events', 'invite_tracker_logs',
    'member_join_history', 'join_rejoin_resets', 'alt_watchlist', 'alt_flags',
    'protection_allowlist', 'name_filter_reviews', 'raid_lockdowns', 'raid_incidents',
    'member_purge_jobs',
    'confession_senders',
    'quarantined_users', 'scammer_watchlist', 'scam_reports', 'anti_nuke_whitelist',
    'automod_user_whitelist', 'blacklisted_users', 'takeover_archived_messages', 'windrose_audit',
    'temp_access_members', 'channel_post_cooldowns', 'counting_sabotage_guards', 'trade_escrow',
    'trader_reputation', 'kbd_enforcement_log',
    ...mapped('safety').map(([t]) => t),
]);

// Name shapes that mean "moderation record" even for tables not listed above.
export const SAFETY_NAME = /(^|_)(ban|bans|infraction|infractions|warning|warnings|moderation|modlog|spam|raid|phishing|selfbot|quarantine|blacklist|scam|scammer|nuke|appeal|appeals|purge|detections?|enforcement)(_|$)/;

/** @returns {'secret'|'safety'|'export'} */
export function classifyTable(table) {
    const t = String(table).toLowerCase();
    if (SECRET_TABLES.has(t)) return 'secret';
    if (SAFETY_TABLES.has(t) || SAFETY_NAME.test(t)) return 'safety';
    return 'export';
}

const SECRET_COLUMN = /(token|secret|password|passwd|cookie|session|api_?key|stream_?key|webhook|ip_address|refresh|private|claim_code|encrypted|credential|auth_?code|salt|hash)/i;
const STAFF_COLUMN = /^(moderator_id|moderator|moderator_tag|moderator_name|mod_id|performed_by|issued_by|reviewed_by|resolved_by|blacklisted_by|added_by|approved_by|decided_by|actioned_by|executor_id|reporter_id|reported_by|handled_by|closed_by|claimed_by)$/i;

/** Copy of a row with secrets and staff identities replaced, and binary blobs summarised. */
export function redactRow(row) {
    const out = {};
    for (const [key, value] of Object.entries(row)) {
        if (SECRET_COLUMN.test(key)) { out[key] = value == null ? null : '[redacted]'; continue; }
        if (STAFF_COLUMN.test(key)) { out[key] = value == null ? null : '[staff member]'; continue; }
        if (value && typeof value === 'object' && typeof value.length === 'number' && typeof value.readUInt8 === 'function') {
            out[key] = `[binary, ${value.length} bytes]`;
            continue;
        }
        out[key] = typeof value === 'bigint' ? value.toString() : value;
    }
    return out;
}

/**
 * Rows the member may delete. `where` (optional) is a fixed SQL condition from this file —
 * never user input. message_logs is handled by the caller (batched, evidence cache purged).
 */
export const DELETE_PLAN = Object.freeze([
    // Message cache and activity
    { table: 'message_logs', column: 'author_id', where: 'event_type IS NULL', label: 'Cached copies of your messages' },
    { table: 'activity_logs', column: 'user_id', label: 'Daily activity counters' },
    { table: 'message_stats', column: 'user_id', label: 'Message statistics' },
    { table: 'voice_activity', column: 'user_id', label: 'Voice activity sessions' },
    { table: 'member_activity', column: 'user_id', label: 'Last message / voice times per server' },
    { table: 'emoji_usage', column: 'user_id', label: 'Emoji usage statistics' },
    { table: 'voice_transcription_segments', column: 'user_id', label: 'Voice transcripts of your speech' },
    { table: 'dnd_session_messages', column: 'user_id', label: 'Your D&D session messages' },
    { table: 'dnd_dice_rolls', column: 'user_id', label: 'Your dice rolls' },
    { table: 'music_user_metrics', column: 'user_id', label: 'Music listening statistics' },
    { table: 'music_user_skip_stats', column: 'user_id', label: 'Music skip statistics' },
    { table: 'activity_watch_sessions', column: 'user_id', label: 'Watch Together sessions you hosted' },
    { table: 'command_usage', column: 'user_id', label: 'Bot commands you used' },
    // Levels, economy, achievements
    { table: 'user_levels', column: 'user_id', label: 'Levels and XP' },
    { table: 'level_voice_sessions', column: 'user_id', label: 'Your open voice-XP session' },
    { table: 'user_achievements', column: 'user_id', label: 'Achievements' },
    { table: 'user_daily_challenges', column: 'user_id', label: 'Daily challenges' },
    { table: 'rank_card_settings', column: 'user_id', label: 'Rank card settings' },
    { table: 'economy_transactions', column: 'user_id', label: 'Your economy transaction history' },
    { table: 'shop_inventory', column: 'user_id', label: 'Shop inventory' },
    { table: 'user_economy', column: 'user_id', label: 'Economy balances' },
    // Games
    { table: 'catbot_quests', column: 'user_id' }, { table: 'catbot_catches', column: 'user_id' },
    { table: 'catbot_achievements', column: 'user_id' }, { table: 'catbot_packs', column: 'user_id' },
    { table: 'catbot_game_stats', column: 'user_id' }, { table: 'catbot_season', column: 'user_id' },
    { table: 'catbot_game_profile', column: 'user_id' }, { table: 'catbot_catnip', column: 'user_id' },
    { table: 'catbot_wallets', column: 'user_id' }, { table: 'catbot_profiles', column: 'user_id' },
    { table: 'user_pokemon', column: 'user_id' }, { table: 'user_pokedex', column: 'user_id' },
    { table: 'user_digimon', column: 'user_id' }, { table: 'user_digimon_dex', column: 'user_id' },
    { table: 'digimon_inventory', column: 'user_id' }, { table: 'digimon_quiz_results', column: 'user_id' },
    { table: 'user_inventory', column: 'user_id' }, { table: 'user_pets', column: 'user_id' },
    { table: 'counting_stats', column: 'user_id' }, { table: 'word_game_stats', column: 'user_id' },
    { table: 'game_stats', column: 'user_id' }, { table: 'game_history', column: 'user_id' },
    { table: 'gambling_history', column: 'user_id' }, { table: 'gat_players', column: 'user_id' },
    { table: 'gat_stickers', column: 'user_id' }, { table: 'fishing_inventory', column: 'user_id' },
    { table: 'fishing_players', column: 'user_id' },
    // The retired owo_* tables stay until the owner drops them (superseded by critter_*, migration 463).
    { table: 'owo_cooldowns', column: 'user_id' },
    { table: 'owo_points_member', column: 'user_id' }, { table: 'owo_points_user', column: 'user_id' },
    { table: 'owo_zoo', column: 'user_id' }, { table: 'toke_user_stats', column: 'user_id' },
    { table: 'toke_user_achievements', column: 'user_id' }, { table: 'joint_claims', column: 'user_id' },
    { table: 'daily_joints', column: 'user_id' }, { table: 'card_collection', column: 'user_id' },
    { table: 'card_energy', column: 'user_id' },
    { table: 'loyalty_points', column: 'user_id' }, { table: 'loyalty_redemptions', column: 'user_id' },
    { table: 'emoji_hunt_leaderboard', column: 'user_id' }, { table: 'emoji_hunt_participants', column: 'user_id' },
    { table: 'community_goal_payouts', column: 'user_id' },
    // Critters (/owo game): every per-member table (core/critters/privacy.js).
    ...CRITTERS_DELETE_PLAN,
    // Personal content and preferences
    { table: 'stoned_thoughts', column: 'user_id', label: 'Thoughts you submitted' },
    { table: 'user_birthdays', column: 'user_id', label: 'Your birthday' },
    { table: 'birthday_card_likes', column: 'user_id', label: 'Your likes on birthday cards' },
    { table: 'birthday_card_replies', column: 'user_id', label: 'Your replies on birthday cards' },
    { table: 'afk_statuses', column: 'user_id' }, { table: 'chatgpt_memory', column: 'user_id', label: 'AI assistant memory of you' },
    { table: 'wellness_mood_tracking', column: 'user_id', label: 'Mood tracking' },
    { table: 'wellness_pomodoro_sessions', column: 'user_id' }, { table: 'productivity_tasks', column: 'user_id' },
    { table: 'social_profiles', column: 'user_id' }, { table: 'user_alert_zones', column: 'user_id' },
    { table: 'tz_users', column: 'user_id', label: 'Your timezone' }, { table: 'animal_image_history', column: 'user_id' },
    { table: 'user_preferences', column: 'discord_user_id' },
    // Web Push (migration 485): this person's devices and notification settings.
    { table: 'push_subscriptions', column: 'discord_user_id', label: 'Devices that get your CertiFried notifications' },
    { table: 'push_preferences', column: 'discord_user_id', label: 'Your notification settings' },
    // {db:…} values custom commands saved for the member. Server-wide {sdb:…} rows use user_id 'server', never a member id.
    { table: 'custom_commands_kv', column: 'user_id', label: 'Values custom commands saved for you' },
    // Linked accounts
    { table: 'steam_owned_games', column: 'discord_user_id' }, { table: 'steam_library_members', column: 'discord_user_id' },
    { table: 'steam_game_night_rsvps', column: 'discord_user_id', label: 'Your answers to events and game nights' },
    { table: 'event_date_votes', column: 'discord_user_id', label: 'The dates you can make, in polls that find a date for an event' }, { table: 'steam_links', column: 'discord_user_id', label: 'Steam link' },
    { table: 'spotify_links', column: 'user_id', label: 'Spotify link' }, { table: 'lastfm_accounts', column: 'discord_id', label: 'Last.fm link' },
    { table: 'epic_sprite_discord_links', column: 'discord_user_id' }, { table: 'throne_user_links', column: 'user_id' },
    { table: 'community_twitch_links', column: 'discord_user_id', label: 'Twitch link' },
    // The table map (core/privacy-map.js): one step per member column.
    ...mapped('delete').flatMap(([table, e]) => e.columns.map((column) => ({ table, column, ...(e.label ? { label: e.label } : {}) }))),
]);

/**
 * Rows that stay (other members' history depends on them) but lose the member's identity.
 * `set` columns are nulled; they must be nullable.
 */
export const ANONYMISE_PLAN = Object.freeze([
    { table: 'music_play_log', column: 'requester_id', set: ['requester_id', 'requester_name'], label: 'Songs you requested (kept anonymously)' },
    { table: 'music_play_log', column: 'skipped_by', set: ['skipped_by', 'skipped_by_name'], label: 'Songs you skipped (kept anonymously)' },
    { table: 'streamers', column: 'discord_user_id', set: ['discord_user_id'], label: 'Link between your Discord and a tracked stream channel' },
    // Two-party records: the other tamer keeps their side of the history, without this member's id.
    { table: 'digimon_trades', column: 'from_user', set: ['from_user'], label: 'Digimon trades you offered (kept anonymously)' },
    { table: 'digimon_trades', column: 'to_user', set: ['to_user'], label: 'Digimon trades offered to you (kept anonymously)' },
    { table: 'digimon_market', column: 'seller_id', set: ['seller_id'], label: 'Digimon you sold (kept anonymously)' },
    { table: 'digimon_market', column: 'buyer_id', set: ['buyer_id'], label: 'Digimon you bought (kept anonymously)' },
    // Critters transfer ledger and last lottery winner: the other side keeps its history.
    ...CRITTERS_ANONYMISE_PLAN,
    ...mapped('anonymise').flatMap(([table, e]) => e.columns.map((column) => ({ table, column, set: [...e.set], ...(e.label ? { label: e.label } : {}) }))),
]);

/** What /privacy delete deliberately keeps, in member-facing words (keys: core/privacy-map.js KEPT_KEYS). */
export const KEPT_TEXT = Object.freeze({
    safety: 'Moderation and safety records (warnings, bans, moderation logs, spam/raid/scam detections, join applications, invite attribution, the shared ban lists).',
    deleted_messages: 'Copies of your messages that were deleted and logged by a server, with their edit history: kept as the record of the deletion for as long as CertiFried is in that server (a server can choose less), and removed 7 days after CertiFried leaves it.',
    staff_submissions: 'Things you submitted to a server\'s staff (tickets, forms, modmail, suggestions, bug reports) — ask that server.',
    payments: 'Payment records (Ko-fi, Buy Me a Coffee), kept for accounting.',
    others_content: 'Things other members made or share with you, or that you made for others (birthday cards, shared game sessions and results, D&D campaigns, polls, server tags).',
    privacy_records: 'Your privacy settings, opt-outs, consent choices and the record of this request (your ID and when). They are needed to keep honouring them, also when a server restores a backup made before your request.',
    server_config: 'Server settings that name you (an exception or allowed-member list, the server owner) — ask that server\'s staff; they go when the server removes them, or 30 days after CertiFried leaves the server.',
    operational: 'Short-lived records the bot needs to undo something it did for you (a live or temporary role to take off, the extra role of a server that thanks its boosters, sticky roles for 30 days after you leave, a temporary voice channel); they end on their own.',
    services_you_run: 'Things you run for others (a custom bot you own, a Twitch role sync you set up, a file vault, a game-server access list) — remove them from their dashboard page first.',
});
export const KEPT_CATEGORIES = Object.freeze(Object.values(KEPT_TEXT));

/** Every table either plan touches. */
export function plannedTables() {
    return [...new Set([...DELETE_PLAN, ...ANONYMISE_PLAN].map(p => p.table))];
}

/**
 * Fit export sections into a byte budget by dropping rows from the largest sections first.
 * @param {Record<string, { rows: object[], total: number }>} sections
 * @returns {{ sections: object, truncated: string[] }}
 */
export function fitExportToBudget(sections, maxBytes, serialise = JSON.stringify) {
    const truncated = new Set();
    const size = () => Buffer.byteLength(serialise(sections), 'utf8');
    let guard = 0;
    while (size() > maxBytes && guard++ < 10000) {
        let biggest = null;
        for (const [name, s] of Object.entries(sections)) {
            if (s.rows.length && (!biggest || s.rows.length > sections[biggest].rows.length)) biggest = name;
        }
        if (!biggest) break;
        const s = sections[biggest];
        s.rows = s.rows.slice(0, Math.floor(s.rows.length / 2));
        s.truncated = true;
        truncated.add(biggest);
    }
    return { sections, truncated: [...truncated] };
}

/**
 * (table.column) pairs of a { table: [columns] } schema that may name a person and that nothing classifies: the
 * check behind tests/privacy-map.test.js (schema snapshot) and tests/privacy-map-db.test.js (the CI database).
 */
export function unclassifiedColumns(schema) {
    const lists = { secretTables: SECRET_TABLES, safetyTables: SAFETY_TABLES, safetyName: SAFETY_NAME, plan: [...DELETE_PLAN, ...ANONYMISE_PLAN], extra: EXPORT_EXTRA };
    const out = [];
    for (const [t, cols] of Object.entries(schema)) for (const c of cols) if (PERSON_COLUMN.test(c) && !coverageOf(t, c, lists)) out.push(`${t}.${c}`);
    return out;
}
