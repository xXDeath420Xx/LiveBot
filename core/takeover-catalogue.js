/*
 * Doing what the owner asked for.
 *
 * The questionnaire has always ASKED which of our features a server wants — forty-five of them —
 * stored the answers, and then acted on none of them. An owner could tick twenty-four boxes, watch
 * the plan report success, and find nothing switched on, because every step in the takeover was
 * about REPLACING an incumbent. Anything the server never had was recorded and forgotten.
 *
 * This is the other half: each `feat_*` answer mapped to the thing that makes it true.
 *
 * `kind` is the honest verdict on what that takes, and the difference matters more here than
 * anywhere else in the takeover, because this is where we would be creating things in somebody's
 * server rather than reproducing what was already there:
 *
 *   'config'      — a row we can write. One click, reversible, nothing appears in the server.
 *   'standing'    — already true. A command that exists from startup; there is nothing to set up.
 *                   Where the server has its own switch for it, `done` reads that switch: one that is
 *                   switched off is said to be off (`off`), and it is never switched back on from here.
 *   'creates'     — needs a channel, a category or a role that does not exist yet. We make it, and
 *                   we say exactly what we made.
 *   'needs-input' — needs a decision only the owner can make: WHICH game to watch, WHICH account to
 *                   mirror, WHICH voice channel to lock. Offering to guess at these would be how a
 *                   server ends up with a feed nobody asked for pointing at the wrong account.
 *                   Every one of them has a `done` that looks in the feature's own settings first, so a
 *                   decision that is already made is shown as made, not asked for again.
 *
 * Every key of the menu (CATALOGUE in core/takeover-questions.js) has an entry, and every `done` says
 * which tables and columns it reads (`reads`): tests/takeover-catalogue-rules.test.js holds both, and
 * the tables against the schema. `page` is the dashboard page a note sends somebody to.
 *
 * Nothing here runs unless the owner answered `yes` to it. A `no` is a decision, and a question we
 * never put to them is not consent.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { backupBeforeTakeover } from '../utils/backup-utils.js';

/** Write a single flag on a per-guild config table. The workhorse. */
export const enable = (table, column = 'enabled', extra = {}) => async (guild) => {
  const cols = ['guild_id', column, ...Object.keys(extra)];
  const vals = [guild.id, 1, ...Object.values(extra)];
  const updates = [column, ...Object.keys(extra)].map(c => `\`${c}\` = VALUES(\`${c}\`)`).join(', ');
  await pool.execute(
    `INSERT INTO \`${table}\` (${cols.map(c => `\`${c}\``).join(',')}) VALUES (${cols.map(() => '?').join(',')})
     ON DUPLICATE KEY UPDATE ${updates}`, vals);
  return `${table}.${column} = on`;
};

/** Names what a check reads: [{ table, columns }], for the test that holds them against the schema. */
const reading = (fn, ...reads) => Object.assign(fn, { reads });

/** True when the server has a row of `table`, with `where` when a row alone does not mean it is on (`columns`: the ones `where` names). */
const hasRow = (table, where = null, columns = []) => reading(async (guild) => {
  const [[row]] = await pool.execute(
    `SELECT 1 AS v FROM \`${table}\` WHERE guild_id = ?${where ? ` AND ${where}` : ''} LIMIT 1`, [guild.id]).catch(() => [[]]);
  return !!row?.v;
}, { table, columns: ['guild_id', ...columns] });

/** True when the server has at least one row of `table` that is switched on (tables with several rows per server). */
const hasOne = (table, column = 'enabled') => hasRow(table, `\`${column}\` = 1`, [column]);

/** Is a flag already set? Used so a re-run reports "already on" instead of pretending it did work. */
const isOn = (table, column = 'enabled') => reading(async (guild) => {
  const [[row]] = await pool.execute(
    `SELECT \`${column}\` AS v FROM \`${table}\` WHERE guild_id = ?`, [guild.id]).catch(() => [[]]);
  return !!row?.v;
}, { table, columns: ['guild_id', column] });

/** A switch that is on until somebody switches it off: no row is on, a row says which (the economy). */
const notSwitchedOff = (table, column = 'enabled') => reading(async (guild) => {
  const [[row]] = await pool.execute(
    `SELECT \`${column}\` AS v FROM \`${table}\` WHERE guild_id = ?`, [guild.id]).catch(() => [[]]);
  return row ? Number(row.v) === 1 : true;
}, { table, columns: ['guild_id', column] });

/**
 * A setting of a feature kept in guild_feature_config, read the way the feature reads it itself
 * (core/feature-config.js: the saved value, else the default of its page), not from this process's cache.
 */
const managedOn = (feature, key = 'enabled') => Object.assign(reading(async (guild) => {
  const { readConfig, isEnabledValue } = await import('./feature-config.js');
  const { value } = await readConfig(feature, guild.id, { fresh: true });
  return isEnabledValue(value?.[key]);
}, { table: 'guild_feature_config', columns: ['guild_id', 'feature_key', 'config'] }), { managed: [feature, key] });

/**
 * A feature whose commands run unless the server switched it off in the Feature catalog (core/feature-flags.js,
 * flagGateFor): no row means nobody touched it, and it runs.
 */
const notFlaggedOff = (key) => Object.assign(reading(async (guild) => {
  const [[row]] = await pool.execute(
    'SELECT enabled AS v FROM guild_feature_flags WHERE guild_id = ? AND feature_key = ?', [guild.id, key]).catch(() => [[]]);
  return row ? Number(row.v) === 1 : true;
}, { table: 'guild_feature_flags', columns: ['guild_id', 'feature_key', 'enabled'] }), { flag: key });

/** True when one of the checks is. */
const anyOf = (...checks) => reading(async (guild) => {
  for (const check of checks) if (await check(guild)) return true;
  return false;
}, ...checks.flatMap(c => c.reads));

/**
 * Where a new channel belongs, in a server we did not lay out.
 *
 * A channel created with no parent lands at the server root, above every category — mechanically
 * fine and visually wrong, which is how a support channel ends up floating above the rules. Match
 * the server's OWN category names rather than imposing a structure on it: a server that calls its
 * chat section "Text Channels" and one that calls it "💬 Community" both get the right answer, and a
 * server with no matching category gets no parent rather than a category it never asked for.
 */
const CATEGORY_HINTS = Object.freeze({
  community: /text|chat|community|general|main|lounge|social/i,
  support:   /support|help|ticket/i,
  staff:     /staff|admin|mod|team/i,
  stats:     /stat|info|counter/i,
});

export function findCategory(guild, kind) {
  const re = CATEGORY_HINTS[kind];
  if (!re) return null;
  return [...guild.channels.cache.values()].find(c => c.type === 4 && re.test(String(c.name))) ?? null;
}

/**
 * Find a channel by name-ish, or make one — under a sensible parent.
 *
 * `category` names the KIND of home it wants; the server's own category names decide which that is.
 */
async function ensureChannel(guild, { name, topic, type = 0, parent = null, category = null, reason }) {
  const want = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  const found = [...guild.channels.cache.values()].find(c =>
    c.type === type && String(c.name).toLowerCase().replace(/[^a-z0-9]/g, '') === want);
  if (found) return { channel: found, created: false };

  const home = parent ?? findCategory(guild, category)?.id ?? null;
  const channel = await guild.channels.create({
    name, type, ...(home ? { parent: home } : {}), ...(topic ? { topic } : {}),
    reason: String(reason ?? 'Takeover: the owner asked for this').replace(/[^\x20-\x7E]/g, '').slice(0, 400),
  });
  return { channel, created: true, parentName: home ? guild.channels.cache.get(home)?.name ?? null : null };
}

/** Find a role by name, or make one. */
async function ensureRole(guild, { name, colour = null, permissions = [], reason }) {
  const want = name.toLowerCase().trim();
  const found = guild.roles.cache.find(r => !r.managed && r.name.toLowerCase().trim() === want);
  if (found) return { role: found, created: false };

  const role = await guild.roles.create({
    name, ...(colour ? { color: colour } : {}), permissions,
    reason: String(reason ?? 'Takeover: the owner asked for this').replace(/[^\x20-\x7E]/g, '').slice(0, 400),
  });
  return { role, created: true };
}

/**
 * The map. One entry per catalogue key the owner can say yes to, every key of the menu.
 *
 * `done` is what the server's own settings say, read before anything is asked for or set up. A key
 * with no entry would report as `needs-input` with NO_RULE_NOTE; the rules test keeps that from
 * happening for a key of the menu.
 */
export const CATALOGUE_SETUP = Object.freeze({
  // ── Safety. All flags; nothing appears in the server. ──────────────────────
  feat_antinuke: { label: 'Anti-nuke', kind: 'config',
    done: isOn('anti_nuke_config'),
    apply: async (guild) => { await (await import('./anti-nuke-settings.js')).enableAntiNuke(guild, { where: 'Replace other bots' }); return 'anti_nuke_config.enabled = on'; } },
  // The raid system's own switch (core/raid-lockdown.js; the old anti_raid_config was never enforced).
  feat_antiraid: { label: 'Raid protection', kind: 'config',
    done: reading(async (guild) => (await (await import('./raid-lockdown.js')).raidProtectionState(guild.id)).on,
      { table: 'raid_detection_config', columns: ['guild_id', 'enabled', 'auto_lockdown_enabled'] }),
    apply: async (guild) => (await import('./raid-lockdown.js')).enableRaidDetection(guild.id) },
  feat_antispam: { label: 'Anti-spam', kind: 'config',
    // A new row gets the Spam limits page's defaults; an existing one keeps its limits (core/automod-spam-config.js).
    done: isOn('automod_spam_config'), apply: async (guild) => { await (await import('./automod-spam-config.js')).enableAutomodSpam(guild.id); return 'automod_spam_config.enabled = on'; } },
  feat_phishing: { label: 'Scam link detection', kind: 'config',
    done: isOn('phishing_config'), apply: enable('phishing_config') },
  // Not its own table — image scanning is a column on the phishing config, because it is the same
  // detector reading a different surface.
  feat_scamimage: { label: 'Scam image detection', kind: 'config',
    done: isOn('phishing_config', 'scan_images'),
    apply: enable('phishing_config', 'enabled', { scan_images: 1 }) },
  feat_globalban: { label: 'Shared ban list', kind: 'config',
    done: isOn('global_ban_config'), apply: enable('global_ban_config') },

  feat_automod: {
    label: 'Word filters & automod', kind: 'config',
    done: hasOne('automod_rules', 'is_enabled'),
    // Invite blocking only. A banned-WORD list is a judgement about a community's own culture and
    // inventing one would be us deciding what a server may say.
    apply: async (guild) => {
      await pool.execute(
        `INSERT INTO automod_rules (guild_id, filter_type, is_enabled, action)
         VALUES (?, 'discord_invites', 1, 'delete')
         ON DUPLICATE KEY UPDATE is_enabled = 1`, [guild.id]).catch(async () => {
        await pool.execute(
          `INSERT INTO automod_rules (guild_id, filter_type, is_enabled, action) VALUES (?, 'discord_invites', 1, 'delete')`,
          [guild.id]);
      });
      return 'invite filter on — add your own word list with /admin mod';
    },
  },

  // ── Running the place ──────────────────────────────────────────────────────
  feat_warnings: {
    label: 'Warnings that escalate', kind: 'creates',
    done: hasRow('moderation_config', "COALESCE(mod_log_channel_id, '') <> '' AND COALESCE(muted_role_id, '') <> ''",
      ['mod_log_channel_id', 'muted_role_id']),
    apply: async (guild) => {
      const made = [];
      // Prefer the channel this server already uses for moderation logs over making another one.
      const modLog = [...guild.channels.cache.values()].find(c =>
        c.isTextBased?.() && /log/i.test(c.name) && /\bmod/i.test(c.name))
        ?? (await ensureChannel(guild, { name: 'mod-log', reason: 'Takeover: moderation log' })).channel;

      const { role, created } = await ensureRole(guild, { name: 'Muted', permissions: [], reason: 'Takeover: mute role' });
      if (created) made.push(`created the @${role.name} role`);

      await pool.execute(
        `INSERT INTO moderation_config (guild_id, mod_log_channel_id, muted_role_id) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE mod_log_channel_id = VALUES(mod_log_channel_id), muted_role_id = VALUES(muted_role_id)`,
        [guild.id, modLog.id, role.id]);
      made.push(`warnings log to #${modLog.name}`);
      return made.join(', ');
    },
  },

  feat_suggestions: {
    label: 'Suggestions box', kind: 'creates',
    done: isOn('suggestion_config'),
    apply: async (guild) => {
      const { channel, created, parentName } = await ensureChannel(guild, {
        name: 'suggestions', topic: 'Suggest something — everyone votes, staff decide.',
        category: 'community',
        reason: 'Takeover: the owner asked for a suggestions box',
      });
      await pool.execute(
        `INSERT INTO suggestion_config (guild_id, suggestions_channel_id, enabled) VALUES (?, ?, 1)
         ON DUPLICATE KEY UPDATE suggestions_channel_id = VALUES(suggestions_channel_id), enabled = 1`,
        [guild.id, channel.id]);
      return `${created ? 'created' : 'using'} #${channel.name}`
        + (created && parentName ? ` in ${parentName}` : '');
    },
  },

  feat_tickets: {
    label: 'Support tickets', kind: 'creates',
    // Either way of having tickets: the first settings (a category and a staff role), or a ticket panel that is
    // in use. A server with a working panel was offered a second Support category and a second staff role.
    done: anyOf(
      hasRow('ticket_config', "COALESCE(ticket_category_id, '') <> '' AND COALESCE(support_role_id, '') <> ''",
        ['ticket_category_id', 'support_role_id']),
      hasOne('ticket_panels', 'is_active')),
    apply: async (guild) => {
      const made = [];
      const { channel: category, created: catNew } = await ensureChannel(guild, {
        name: 'Support', type: 4, category: 'support', reason: 'Takeover: ticket category',
      });
      if (catNew) made.push('created the Support category');

      const { channel: panel, created: panelNew } = await ensureChannel(guild, {
        name: 'open-a-ticket', parent: category.id,
        topic: 'Press the button to open a private channel with staff.',
        reason: 'Takeover: ticket panel channel',
      });
      if (panelNew) made.push(`created #${panel.name}`);

      // Reuse an existing staff role rather than inventing a second one — a server with @Moderator
      // does not need an @Support that nobody holds.
      const staff = guild.roles.cache.find(r => !r.managed && /^(support|staff|mod(erator)?s?|admin)$/i.test(r.name))
        ?? (await ensureRole(guild, { name: 'Support', reason: 'Takeover: ticket staff role' })).role;

      const modLog = [...guild.channels.cache.values()].find(c =>
        c.isTextBased?.() && /log/i.test(c.name) && /\bmod/i.test(c.name)) ?? null;

      await pool.execute(
        `INSERT INTO ticket_config (guild_id, panel_channel_id, ticket_category_id, support_role_id, log_channel_id)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE panel_channel_id = VALUES(panel_channel_id),
                                 ticket_category_id = VALUES(ticket_category_id),
                                 support_role_id = VALUES(support_role_id),
                                 log_channel_id = VALUES(log_channel_id)`,
        [guild.id, panel.id, category.id, staff.id, modLog?.id ?? null]);

      made.push(`staff role @${staff.name}`);
      made.push('post the panel with /support panel');
      return made.join(', ');
    },
  },

  feat_verify: {
    label: 'Verification gate', kind: 'config',
    done: isOn('verify_config'),
    // Deliberately reuses an existing rules gate rather than building a second one. A server that
    // already makes people click 👍 on its rules HAS a verification gate; standing up another would
    // be two doors into the same room.
    apply: async (guild) => {
      const [[panel]] = await pool.execute(
        `SELECT p.channel_id, p.message_id, m.role_id
           FROM reaction_role_panels p JOIN reaction_role_mappings m ON m.panel_id = p.id
          WHERE p.guild_id = ? AND (p.panel_name LIKE '%rule%' OR p.panel_name LIKE '%agree%')
          LIMIT 1`, [guild.id]).catch(() => [[]]);
      if (!panel?.role_id) {
        return 'no rules gate found to attach to — run /systems verification setup to build one';
      }
      await pool.execute(
        `INSERT INTO verify_config (guild_id, verified_role_id, gate_channel_id, gate_message_id, enabled)
         VALUES (?, ?, ?, ?, 1)
         ON DUPLICATE KEY UPDATE verified_role_id = VALUES(verified_role_id),
                                 gate_channel_id = VALUES(gate_channel_id),
                                 gate_message_id = VALUES(gate_message_id), enabled = 1`,
        [guild.id, panel.role_id, panel.channel_id, panel.message_id]);
      const role = guild.roles.cache.get(panel.role_id);
      return `attached to the existing rules gate — granting @${role?.name ?? panel.role_id}`;
    },
  },

  feat_serverstats: {
    label: 'Live stat channels', kind: 'creates',
    done: hasRow('stat_display_channels'),
    apply: async (guild) => {
      const made = [];
      // Voice channels nobody can connect to — that is the whole trick; the NAME is the display.
      // Their own category, at the top, because that is what these are for: a banner. Created once
      // and reused, so a re-run does not stack up empty categories.
      let home = findCategory(guild, 'stats');
      if (!home) {
        home = await guild.channels.create({
          name: '📊 Server Stats', type: 4, position: 0,
          reason: 'Takeover: a home for the live stat channels',
        });
      }

      // The placeholder is `{value}` — that is the token core/stat-display-manager.js substitutes.
      // Writing `{count}` here produced channels literally named "Members: {count}": the updater ran
      // on schedule, found no `{value}` to replace, and renamed each channel to its own template.
      for (const [statType, template] of [['members', 'Members: {value}'], ['online', 'Online: {value}']]) {
        const { channel } = await ensureChannel(guild, {
          name: template.replace('{value}', '—'), type: 2, parent: home.id,
          reason: 'Takeover: live stat channel',
        });
        // Display-only. A voice channel called "Members: 22" that people can sit in is just confusing.
        await channel.permissionOverwrites?.edit(guild.roles.everyone, { Connect: false, ViewChannel: true })
          .catch(() => { /* a locked channel is a nicety; the number is the point */ });
        await pool.execute(
          `INSERT INTO stat_display_channels (guild_id, channel_id, stat_type, template) VALUES (?, ?, ?, ?)`,
          [guild.id, channel.id, statType, template]).catch(() => {});
        made.push(`#${channel.name}`);
      }
      return made.join(', ');
    },
  },

  feat_tts: { label: 'Text to speech', kind: 'config',
    done: isOn('tts_config'), apply: enable('tts_config') },

  feat_selfpromo: {
    label: 'Member stream promotion', kind: 'creates',
    done: isOn('self_promo_config'),
    apply: async (guild) => {
      // Prefer a channel this server already announces lives in.
      const live = [...guild.channels.cache.values()].find(c =>
        c.isTextBased?.() && /live|stream|promo/i.test(c.name));
      if (!live) return 'no live/promo channel found — run /systems selfpromo and pick one';
      await pool.execute(
        `INSERT INTO self_promo_config (guild_id, enabled, channel_id, auto_subscribe) VALUES (?, 1, ?, 1)
         ON DUPLICATE KEY UPDATE enabled = 1, channel_id = VALUES(channel_id), auto_subscribe = 1`,
        [guild.id, live.id]);
      return `members can sign themselves up; announcements go to #${live.name}`;
    },
  },

  // ── Standing commands. Nothing to configure; they exist from startup. ──────
  feat_leveling: { label: 'Levels & XP', kind: 'config', done: isOn('level_config'), apply: enable('level_config') },
  feat_welcome: { label: 'Welcome messages', kind: 'creates',
    done: hasRow('welcome_settings', "COALESCE(channel_id, '') <> ''", ['channel_id']),
    apply: async (guild) => {
      const { channel, created } = await ensureChannel(guild, {
        name: 'welcome', category: 'community', reason: 'Takeover: welcome channel' });
      await pool.execute(
        `INSERT INTO welcome_settings (guild_id, channel_id, message) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE channel_id = VALUES(channel_id)`,
        [guild.id, channel.id, 'Welcome {mention} to {server}!']);
      return `${created ? 'created' : 'using'} #${channel.name} — reword it with /manage welcome`;
    },
  },
  // Their commands run from the start. The server can switch each off in the Feature catalog, and then it is off.
  feat_giveaways: { label: 'Giveaways', kind: 'standing', page: 'catalog', note: '/manage giveaway', done: notFlaggedOff('giveaways'),
    off: 'Giveaways are switched off in the Feature catalog of this server — switch them on there' },
  feat_polls: { label: 'Polls', kind: 'standing', page: 'catalog', note: '/manage poll', done: notFlaggedOff('polls'),
    off: 'Polls are switched off in the Feature catalog of this server — switch them on there' },
  // Not a standing command: every music command is refused until the Music switch is on (utils/music_helpers.js).
  // Not switched on from here either: a server that has it off may have a voice channel saved to stay in.
  feat_music: { label: 'Music player', kind: 'needs-input', done: isOn('music_config'), page: 'music',
    note: 'the Music page — switch Music on there; every music command is refused until then' },
  feat_weather: { label: 'Weather & lookups', kind: 'standing', note: '/tools, /weather' },
  // starboard_config is one row per board (migration 423), so there is no guild_id key to upsert on:
  // switch on the boards the server has; with none, the channel has to be chosen on the Starboard page.
  // Done by any board that is on, not by the first row alone.
  feat_starboard: { label: 'Starboard', kind: 'config', done: hasOne('starboard_config'), apply: async (guild) => {
    const [res] = await pool.execute('UPDATE starboard_config SET enabled = 1 WHERE guild_id = ?', [guild.id]);
    if (!res.affectedRows) throw new Error('No starboard yet: choose its channel on the Starboard page.');
    return 'starboard_config.enabled = on';
  } },
  // `done` on a needs-input entry: once somebody has made the decision on its own page, the list says
  // "already on" instead of asking for it again.
  feat_qotd: { label: 'Question of the day', kind: 'needs-input', page: 'qotd', done: hasOne('qotd_channels'),
    note: '/qotd setup — pick the channel and how often' },
  // Never switched on from here: achievements announce in a channel, and that is the server's own choice.
  feat_achievements: { label: 'Achievements', kind: 'needs-input', page: 'achievements', done: isOn('achievement_config'),
    note: 'the Achievements page — switch it on and choose where it posts' },

  // ── Genuinely a conversation. We will not guess these. ─────────────────────
  feat_vcguard: { label: 'Locked voice channels', kind: 'needs-input', page: 'utilities', done: hasRow('voice_channel_guards'),
    note: 'Locked voice channels on the Utilities page — which channel, and who is allowed in it' },
  feat_socialfeeds: { label: 'Social feeds', kind: 'needs-input', page: 'feeds',
    done: anyOf(hasRow('youtube_feeds'), hasRow('twitter_feeds'), hasRow('bluesky_feeds'), hasRow('reddit_feeds'), hasRow('rss_feeds')),
    note: 'the Social feeds page — which account, on which platform, into which channel' },
  feat_twitchsched: { label: 'Twitch schedule', kind: 'needs-input', page: 'twitch-schedules', done: hasOne('twitch_schedule_sync_config', 'is_enabled'),
    note: '/integrations twitch add — whose schedule, and where to mirror it' },
  feat_gamepatch: { label: 'Game update watcher', kind: 'needs-input', page: 'game-news', done: hasOne('game_patch_watchers', 'is_enabled'),
    note: '/alerts gamenews — which games you follow' },
  feat_announce: { label: 'Scheduled announcements', kind: 'needs-input', page: 'scheduled-messages', done: hasOne('scheduled_announcements'),
    note: 'the Scheduled messages page, or /alerts scheduled create — what to post, where and when' },
  feat_events: { label: 'Event schedule', kind: 'needs-input', page: 'event-schedule',
    done: hasRow('event_schedule_config', 'is_enabled = 1 AND channel_id IS NOT NULL', ['is_enabled', 'channel_id']),
    note: 'the Event schedules page, or /engage events setup — the channel the timetable is posted in' },
  feat_confessions: { label: 'Anonymous confessions', kind: 'needs-input', page: 'confessions',
    done: hasRow('confession_config', "enabled = 1 AND COALESCE(channel_id, '') <> ''", ['enabled', 'channel_id']),
    note: 'the Confessions page — the channel they are posted in, and whether staff approve them first' },
  // Spawning is off until a channel is chosen for it; collections and trades work without.
  feat_pokemon: { label: 'Pokémon', kind: 'needs-input', page: 'pokemon', done: hasOne('pokemon_settings', 'spawn_enabled'),
    note: 'the Pokémon page, or /pokemon setchannel — the channel they appear in' },
  // A member's own Buy Me a Coffee key is needed first, so nobody but that member can start this.
  feat_bmac: { label: 'Buy Me a Coffee', kind: 'needs-input', page: 'buymeacoffee', done: hasOne('bmc_announce'),
    note: '/creator buymeacoffee link with your own key, then /creator buymeacoffee announce — the channel for the posts' },
  feat_fourthwall: { label: 'Fourthwall shop', kind: 'needs-input', page: 'fourthwall',
    done: anyOf(hasRow('fourthwall_connections'), hasRow('fourthwall_tracked_shops')),
    note: '/fourthwall setup, or the Fourthwall shop page — which shop, and the channel for its posts' },
  // For adults, and off in every server until that server switches it on itself. Never switched on from here.
  feat_grow: { label: 'Grow journal', kind: 'needs-input', page: 'grow', done: managedOn('grow'),
    note: 'the Grow Toolkit page — it is for adults and stays off until this server switches it on there' },

  // ── Commands that are there from the start. Where the server has a switch for one, it is read. ──
  feat_afk: { label: 'AFK', kind: 'standing', page: 'colorroles', note: '/tools afk', done: managedOn('colorroles', 'afk_enabled'),
    off: 'AFK is switched off on the Colour Roles & AFK page of this server — switch it on there' },
  feat_reminders: { label: 'Reminders', kind: 'standing', note: '/notes remind me' },
  feat_tags: { label: 'Tags / FAQ snippets', kind: 'standing', note: '/engage tags create, then /engage tags get' },
  feat_fishing: { label: 'Fishing', kind: 'standing', page: 'fishing', note: '/fish', done: managedOn('fishing'),
    off: 'Fishing is switched off on the Fishing page of this server — switch it on there' },
  feat_rpg: { label: 'Dungeons & Dragons', kind: 'standing', page: 'catalog', note: '/rpg', done: notFlaggedOff('rpg'),
    off: 'The role-playing game is switched off in the Feature catalog of this server — switch it on there' },
  feat_cah: { label: 'Cards Against Humanity', kind: 'standing', page: 'catalog', note: '/cah start', done: notFlaggedOff('cah'),
    off: 'Cards Against Humanity is switched off in the Feature catalog of this server — switch it on there' },
  feat_trivia: { label: 'Trivia & quizzes', kind: 'standing', page: 'catalog', note: '/arcade trivia start, /arcade hangman start',
    done: notFlaggedOff('trivia'),
    off: 'Trivia and hangman are switched off in the Feature catalog of this server — switch them on there' },
  feat_economy: { label: 'Coins, shop & gambling', kind: 'standing', page: 'economy', note: '/economy', done: notSwitchedOff('economy_config'),
    off: 'The economy is switched off on the Economy page of this server — switch it on there' },
  feat_lfg: { label: 'Looking-for-group', kind: 'standing', page: 'arcade', note: '/arcade lfg create', done: managedOn('arcade', 'lfg_enabled'),
    off: 'Looking-for-group is switched off on the LFG & Music Quiz page of this server — switch it on there' },
  feat_soundboard: { label: 'Soundboard', kind: 'standing', page: 'catalog', note: '/soundboard upload, then /soundboard play',
    done: notFlaggedOff('soundboard'),
    off: 'The soundboard is switched off in the Feature catalog of this server — switch it on there' },
  // Its reminders go to members who made a habit themselves; it is on unless the server switched it off.
  feat_selfcare: { label: 'Self-care nudges', kind: 'standing', page: 'selfcare', note: '/selfcare', done: managedOn('selfcare'),
    off: 'Self-care is switched off on the Self-Care page of this server — switch it on there' },
});

/** Said for a key the map does not know. It promises nothing: no rule was read, so nothing was looked up. */
export const NO_RULE_NOTE = 'this list has no rule for it, so nothing was looked up — open the page of the feature on the dashboard to see how it is set';

/**
 * Everything the owner said yes to, and what it would take.
 *
 * Read-only. Every entry carries whether it is already true, so a second run reports "already on"
 * rather than claiming credit for work it did not do.
 */
export async function catalogueWork(guild, decisions) {
  const out = [];
  for (const item of decisions?.wanted ?? []) {
    const spec = CATALOGUE_SETUP[item.key];
    if (!spec) {
      out.push({ key: item.key, label: item.name, kind: 'needs-input', note: NO_RULE_NOTE, done: false });
      continue;
    }
    // A standing command whose switch could not be read is taken as available, which is how it starts out.
    const standing = spec.kind === 'standing';
    const already = spec.done ? await spec.done(guild).catch(() => standing) : standing;
    if (standing && !already) {
      // Switched off by the server itself. Said, and left to them: nothing here switches it back on.
      out.push({ key: item.key, label: spec.label, kind: 'needs-input', note: spec.off ?? null, done: false, off: true });
      continue;
    }
    out.push({ key: item.key, label: spec.label, kind: spec.kind, note: spec.note ?? null, done: already });
  }
  return out;
}

/**
 * Do it.
 *
 * Only `config` and `creates` run; `standing` is already true and `needs-input` is a decision that
 * is not ours. Each failure is caught and reported against its own item — one feature that cannot be
 * set up must never stop the other twenty.
 */
export async function applyCatalogue(guild, decisions, { only = null, userId = null } = {}) {
  const work = await catalogueWork(guild, decisions);
  const results = [];
  let saved = false;

  for (const item of work) {
    if (only && !only.includes(item.key)) continue;
    const spec = CATALOGUE_SETUP[item.key];

    if (item.done && item.kind === 'needs-input') {
      results.push({ ...item, outcome: 'already on' });
      continue;
    }
    if (!spec || item.kind === 'needs-input') {
      results.push({ ...item, outcome: 'needs you', detail: item.note });
      continue;
    }
    if (item.kind === 'standing') {
      results.push({ ...item, outcome: 'already available', detail: spec.note ?? null });
      continue;
    }
    if (item.done) {
      results.push({ ...item, outcome: 'already on' });
      continue;
    }
    if (!saved) { await backupBeforeTakeover(guild, userId); saved = true; }
    try {
      const detail = await spec.apply(guild);
      results.push({ ...item, outcome: 'set up', detail });
      logger.info(`[Takeover] set up "${spec.label}" for ${guild.name}: ${detail}`);
    } catch (err) {
      results.push({ ...item, outcome: 'failed', detail: err.message });
      logger.error(`[Takeover] could not set up "${spec.label}" for ${guild.name}: ${err.message}`);
    }
  }
  return results;
}

export default { CATALOGUE_SETUP, catalogueWork, applyCatalogue };
