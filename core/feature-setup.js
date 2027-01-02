/*
 * "Is this feature set up in this server?" One table, one reader.
 *
 * The form (core/takeover-questionnaire.js), the list of what the owner said yes to (core/takeover-catalogue.js),
 * the plan and the removal checks (core/takeover-manager.js, core/bot-retirement.js), the overview checklist
 * (core/setup-checklist.js), the basics (core/basics.js) and /setup (core/setup-wizard.js) each had a table of
 * their own for this, and they did not agree: a server with a ticket panel had tickets on the form and in the
 * plan, a server with only the first ticket settings had them in the list and on the checklist. Each of them
 * now asks here, and tests/feature-setup.test.js keeps a second table from coming back.
 *
 * An entry is one of:
 *   ways      [[table, condition, channel column]]: set up when one of them has a row. The condition is what
 *             the feature itself runs on: switched on, and with a channel where it cannot post without one.
 *             `true` for the channel column means channel_id.
 *   switch    { table, extra, offWithoutRow }: a switch of its own, column `enabled`. Without a row it is on,
 *             unless offWithoutRow (music is refused until its switch is on, utils/music_helpers.js).
 *   flag      a key of the Feature catalog (core/feature-flags.js, flagGateFor): on until it is switched off.
 *   managed   [feature, setting] in guild_feature_config, read the way the feature reads it (core/feature-config.js).
 *
 * `plan: true` marks what the plan takes as "set up here already" for a bot's job. Not marked, and so still
 * asked for or confirmed by hand: events, shoutouts, chat_relay, multistream (no one row says the server has
 * what the old bot did), reminders and soundboard (nothing to set up), lastfm (not replaced).
 *
 * The answer has three values. `null` is "could not be read", and each caller decides what that means for it:
 * the list offers the feature, the plan asks a person, the checklist leaves the step out.
 */
import pool from '../utils/db.js';

const NOT_EMPTY = (c) => `COALESCE(${c}, '') <> ''`;
const plan = (...ways) => ({ ways, plan: true });
const rows = (...ways) => ({ ways });
const flag = (key) => ({ flag: key });
const managed = (feature, key = 'enabled') => ({ managed: [feature, key] });

export const FEATURE_SETUP = Object.freeze({
  // ── Protections. The same four the basics switch on, by the switch the security grid reads. ──
  anti_nuke: rows(['anti_nuke_config', 'enabled = 1', false]),
  raid: rows(['raid_detection_config', 'enabled = 1', false]),
  phishing: rows(['phishing_config', 'enabled = 1', false]),
  selfbot: rows(['selfbot_detection_config', 'enabled = 1', false]),
  // Not its own table: the same detector reading pictures.
  scam_images: rows(['phishing_config', 'scan_images = 1', false]),
  global_ban: rows(['global_ban_config', 'enabled = 1', false]),
  automod_spam: rows(['automod_spam_config', 'enabled = 1', false]),
  automod: rows(['automod_rules', 'is_enabled = 1', false]),

  // ── Running the place ──
  mod_log: rows(['moderation_config', NOT_EMPTY('mod_log_channel_id'), 'mod_log_channel_id']),
  // The server log is on when it has a channel and was not switched off.
  server_log: rows(['logging_config', `${NOT_EMPTY('log_channel_id')} AND (enabled IS NULL OR enabled = 1)`, 'log_channel_id']),
  warnings: rows(['moderation_config', `${NOT_EMPTY('mod_log_channel_id')} AND ${NOT_EMPTY('muted_role_id')}`, false]),
  // Either way of having tickets: a panel in use, or the first settings (a category and a staff role).
  tickets: plan(['ticket_panels', 'is_active = 1', false],
    ['ticket_config', `${NOT_EMPTY('ticket_category_id')} AND ${NOT_EMPTY('support_role_id')}`, false]),
  verification: plan(['verify_config', 'enabled = 1', 'gate_channel_id']),
  alt_detection: plan(['join_gate_config', 'alt_enabled = 1', false]),
  stat_channels: plan(['stat_display_channels', '1 = 1', true]),
  welcome: plan(['welcome_settings', NOT_EMPTY('channel_id'), true]),
  // Either place a role for new members is kept: the Welcome page's one role, or the Auto roles list.
  autorole: plan(['welcome_settings', NOT_EMPTY('auto_role_id'), false], ['autoroles_config', 'is_enabled = 1', false]),
  reaction_roles: plan(['reaction_role_panels', "message_id IS NOT NULL AND message_id <> 'PENDING'", true]),
  forms: plan(['form_panels', NOT_EMPTY('message_id'), true]),
  temp_voice: plan(['temp_channel_config', NOT_EMPTY('creator_channel_id'), 'creator_channel_id']),
  vc_guard: rows(['voice_channel_guards', '1 = 1', false]),
  auto_publish: plan(['auto_publisher_config', 'is_enabled = 1', false]),
  sticky: plan(['sticky_messages', '1 = 1', true]),
  auto_purge: plan(['scheduled_purges', 'enabled = 1', true], ['channel_purge_rules', 'enabled = 1', true]),
  announcements: rows(['scheduled_announcements', 'enabled = 1', false]),
  proxy: plan(['guild_feature_config', "feature_key = 'proxy' AND JSON_UNQUOTE(JSON_EXTRACT(config, '$.enabled')) IN ('1', 'true')", false]),

  // ── Community ──
  suggestions: plan(['suggestion_config', 'enabled = 1', false]),
  starboard: plan(['starboard_config', 'enabled = 1 AND channel_id IS NOT NULL', true]),
  qotd: plan(['qotd_channels', 'enabled = 1', true]),
  leveling: rows(['level_config', 'enabled = 1', false]),
  achievements: rows(['achievement_config', 'enabled = 1', false]),
  confessions: rows(['confession_config', `enabled = 1 AND ${NOT_EMPTY('channel_id')}`, true]),
  event_schedule: rows(['event_schedule_config', 'is_enabled = 1 AND channel_id IS NOT NULL', true]),
  // Two features with one name: the voice reader is the job a bot is replaced for, the command has a switch of its own.
  tts: plan(['voice_reader_config', 'enabled = 1', false]),
  tts_command: rows(['tts_config', 'enabled = 1', false]),
  ai_chat: plan(['ai_config', 'enabled = 1', false]),

  // ── Streams and feeds ──
  self_promo: rows(['self_promo_config', 'enabled = 1', false]),
  // Only reached when the scan gave no profile to build the step of their own from.
  streams: plan(['subscriptions', 'paused = 0', 'announcement_channel_id']),
  tiktok: plan(['subscriptions', "paused = 0 AND streamer_id IN (SELECT streamer_id FROM streamers WHERE platform = 'tiktok')", 'announcement_channel_id']),
  clips: plan(['twitch_clip_feeds', 'enabled = 1', true]),
  twitch_schedule: rows(['twitch_schedule_sync_config', 'is_enabled = 1', false]),
  social_feeds: plan(['youtube_feeds', '1 = 1', 'discord_channel_id'], ['twitter_feeds', '1 = 1', true], ['bluesky_feeds', '1 = 1', true],
    ['reddit_feeds', '1 = 1', true], ['rss_feeds', '1 = 1', true]),
  game_news: plan(['game_patch_watchers', 'is_enabled = 1', true]),
  free_games: plan(['free_games_subscriptions', 'is_enabled = 1', 'discord_channel_id']),
  throne: plan(['throne_guild_config', NOT_EMPTY('featured_username'), false]),
  bmac: rows(['bmc_announce', 'enabled = 1', false]),
  fourthwall: rows(['fourthwall_connections', '1 = 1', false], ['fourthwall_tracked_shops', '1 = 1', false]),

  // ── Games ──
  pokemon: plan(['pokemon_settings', 'spawn_enabled = 1', 'pokemon_channel_id']),
  destiny: plan(['destiny_settings', 'enabled = 1', false]),
  grow: managed('grow'),
  afk: managed('colorroles', 'afk_enabled'),
  fishing: managed('fishing'),
  lfg: managed('arcade', 'lfg_enabled'),
  selfcare: managed('selfcare'),

  // ── Standing commands the server can switch off itself ──
  music: { switch: { table: 'music_config', extra: '', offWithoutRow: true } },
  economy: { switch: { table: 'economy_config', extra: '', offWithoutRow: false } },
  giveaways: flag('giveaways'),
  polls: flag('polls'),
  rpg: flag('rpg'),
  cah: flag('cah'),
  trivia: flag('trivia'),
  soundboard_commands: flag('soundboard'),
});

const FLAG_TABLE = 'guild_feature_flags';
const MANAGED_TABLE = 'guild_feature_config';

/** The ways of a feature, each as [table, condition, channel column or null]. Empty for one that is no row of a table. */
export function setUpWays(feature) {
  return (FEATURE_SETUP[feature]?.ways ?? []).map(([table, where, channel]) => [table, where, channel === true ? 'channel_id' : channel || null]);
}

/** The features the plan takes as "set up here already" for a bot's job. */
export const PLAN_FEATURES = Object.freeze(Object.keys(FEATURE_SETUP).filter((k) => FEATURE_SETUP[k].plan));

/** On while nobody switched it off: the entries with a switch of their own that starts out on. */
export const defaultOn = (feature) => {
  const e = FEATURE_SETUP[feature];
  return Boolean(e?.flag || (e?.switch && !e.switch.offWithoutRow));
};

/** The columns a condition names: the words that are not SQL, not a text and not inside a sub-query. */
const SQL_WORDS = new Set('and or is not null in coalesce json_unquote json_extract'.split(' '));
export const columnsIn = (where) => [...new Set(String(where ?? '').replace(/IN \(SELECT[^)]*\)/gi, '').replace(/'[^']*'/g, '')
  .match(/[a-z_]+/gi)?.filter((w) => !SQL_WORDS.has(w.toLowerCase())) ?? [])];

/** What the reader of a feature reads: [{ table, columns }], for the test that holds it against the schema. */
export function readsOf(feature) {
  const e = FEATURE_SETUP[feature];
  if (!e) return [];
  if (e.ways) return setUpWays(feature).map(([table, where, channel]) => ({ table, columns: ['guild_id', ...columnsIn(where), ...(channel ? [channel] : [])] }));
  if (e.switch) return [{ table: e.switch.table, columns: ['guild_id', 'enabled'] }];
  if (e.flag) return [{ table: FLAG_TABLE, columns: ['guild_id', 'feature_key', 'enabled'] }];
  return [{ table: MANAGED_TABLE, columns: ['guild_id', 'feature_key', 'config'] }];
}

/** Where a standing feature is switched: { table, key (of the Feature catalog) or extra, offWithoutRow }, or null for one that has no switch here. */
export function switchOf(feature) {
  const e = FEATURE_SETUP[feature];
  if (e?.switch) return e.switch;
  if (e?.flag) return { table: FLAG_TABLE, key: e.flag, offWithoutRow: false };
  return null;
}

/**
 * Read one feature for one server.
 * @returns {Promise<{ on: boolean|null, channels: string[] }>}  on: null = could not be read. channels: the ids its rows name.
 */
export async function readSetUp(feature, guildId, { limit = 5 } = {}) {
  const e = FEATURE_SETUP[feature];
  if (!e) return { on: null, channels: [] };
  const id = String(guildId);

  if (e.managed) {
    try {
      const { readConfig, isEnabledValue } = await import('./feature-config.js');
      const { value } = await readConfig(e.managed[0], id, { fresh: true });
      return { on: isEnabledValue(value?.[e.managed[1]]), channels: [] };
    } catch { return { on: null, channels: [] }; }
  }

  const sw = switchOf(feature);
  if (sw) {
    try {
      const [found] = await pool.execute(
        `SELECT enabled AS v FROM \`${sw.table}\` WHERE guild_id = ?${sw.key ? ' AND feature_key = ?' : ''}${sw.extra ? ` AND ${sw.extra}` : ''} LIMIT 1`,
        sw.key ? [id, sw.key] : [id]);
      if (!Array.isArray(found)) return { on: null, channels: [] };
      const row = found.find(Boolean);
      return { on: row ? Number(row.v) === 1 : !sw.offWithoutRow, channels: [] };
    } catch { return { on: null, channels: [] }; }
  }

  let on = false;
  let unread = false;
  const channels = [];
  for (const [table, where, channel] of setUpWays(feature)) {
    try {
      const [found] = await pool.execute(
        `SELECT ${channel ? `\`${channel}\` AS channel_id` : '1 AS n'} FROM \`${table}\` WHERE guild_id = ? AND ${where} LIMIT ${Number(limit) || 5}`, [id]);
      if (!Array.isArray(found)) { unread = true; continue; }
      const hit = found.filter(Boolean);
      if (!hit.length) continue;
      on = true;
      channels.push(...hit.map((r) => r.channel_id).filter(Boolean).map(String));
    } catch { unread = true; }
  }
  // One way that answers yes is enough. A no only counts when every way could be read.
  return { on: on ? true : unread ? null : false, channels: [...new Set(channels)] };
}

/** true, false, or null when it could not be read. */
export const isSetUp = async (feature, guildId) => (await readSetUp(feature, guildId, { limit: 1 })).on;

/**
 * The check a list entry carries: (guild) => boolean, with what it reads. Unreadable is "not set up", so the
 * feature is offered and not claimed; for a switch that starts out on it is "on", which is how it starts out.
 */
export function setUpCheck(feature) {
  const e = FEATURE_SETUP[feature];
  if (!e) throw new Error(`feature-setup: no entry "${feature}"`);
  const check = async (guild) => (await isSetUp(feature, guild.id)) ?? defaultOn(feature);
  return Object.assign(check, { feature, reads: readsOf(feature) }, e.managed ? { managed: e.managed } : {}, e.flag ? { flag: e.flag } : {});
}

/**
 * Is the switch of a row on? For a caller that has the row in hand (the basics read the whole row for its limits).
 * Only for an entry that is one table with one on/off column.
 */
export function rowIsOn(feature, row) {
  const ways = setUpWays(feature);
  const m = ways.length === 1 && /^([a-z_]+) = 1$/.exec(ways[0][1]);
  if (!m) throw new Error(`feature-setup: "${feature}" is not one switch of one table`);
  return !!Number(row?.[m[1]]);
}
/** The table of such an entry. */
export const tableOf = (feature) => setUpWays(feature)[0]?.[0] ?? switchOf(feature)?.table ?? null;

export default { FEATURE_SETUP, PLAN_FEATURES, setUpWays, readSetUp, isSetUp, setUpCheck, rowIsOn, tableOf, switchOf, readsOf, defaultOn, columnsIn };
