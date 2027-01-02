import { Events, REST, Routes } from 'discord.js';
import logger from '../utils/logger.js';
import pool from '../utils/db.js';
import { orientationOnJoin } from '../core/orientation-manager.js';
import { mapOnJoin } from '../core/custom-bot-mapping.js';
import { logFeatureEvent } from '../core/feature-log.js';
import { notifyOwnerOfInstall } from '../utils/owner-install-notifier.js';
import { fitCustomBotCommands, MAX_SLASH_COMMANDS } from '../core/custom-bot-commands.js';
import { buildShortcutJson, shortcutNamesByGuild } from '../core/guild-shortcuts.js';
import { buildDeployJson } from '../core/command-mounts.js';
import { jellyfinGuildCommandData } from '../cf-jellyfin/cf-jellyfin-commands.js';
import { seedGuild as seedInviteCache, isSeeded as isInviteCacheSeeded } from '../core/invite-cache.js';
import { privateValue } from '../core/private-values.js';

export default {
  name: Events.GuildCreate,
  async execute(guild) {
    const botTag = guild.client.botName || guild.client.user?.username || 'bot';
    logger.info(`[GuildCreate] ${botTag} joined guild: ${guild.name} (${guild.id}) — ${guild.memberCount} members`);

    // A server added while running gets its invite-use snapshot now (core/invite-cache.js); the startup fill
    // is covered by events/ready.js.
    if (guild.client.isReady?.() && !isInviteCacheSeeded(guild.id)) {
      seedInviteCache(guild).catch(err => logger.debug(`[InviteCache] seed on guildCreate failed: ${err.message}`));
    }

    // Classify this GuildCreate: Discord sends one per guild during the client
    // READY handshake, so the vast majority are "startup fill" of guilds we were
    // already in. The DB row from the prior session is the discriminator:
    //   - no prior row       -> true fresh install (first time this bot was ever here)
    //   - prior.left_at set  -> rejoin after a departure
    //   - prior row + null   -> startup/reconnect fill, suppress install DMs
    let previousLeftAt = null;
    let isNewInstall = false;
    // Asked twice before giving up: the write below clears left_at, and with it the only record that this is a
    // return. When it still cannot be read the answer is "not known", and is logged as that. It used to be taken
    // for "was here all along" without a word. No notice is sent on a guess: this runs for every server at
    // every start.
    const readPrior = async () => (await pool.execute('SELECT left_at FROM guilds WHERE guild_id = ?', [guild.id]))[0][0];
    try {
      let prior;
      try { prior = await readPrior(); } catch { prior = await readPrior(); }
      if (!prior) {
        isNewInstall = true;
      } else {
        previousLeftAt = prior.left_at || null;
      }
    } catch (err) {
      logger.warn(`[GuildCreate] ${guild.id}: could not read whether this server is new or a return (${err.message}). Not known: no install notice is sent and no "rejoined" entry is written for it`);
    }

    try {
      await pool.execute(`
        INSERT INTO guilds (guild_id, guild_name, owner_id, icon_hash, member_count, last_seen)
        VALUES (?, ?, ?, ?, ?, NOW())
        ON DUPLICATE KEY UPDATE
          guild_name = VALUES(guild_name),
          owner_id = VALUES(owner_id),
          icon_hash = VALUES(icon_hash),
          member_count = VALUES(member_count),
          last_seen = NOW(),
          left_at = NULL
      `, [guild.id, guild.name, guild.ownerId, guild.icon, guild.memberCount]);
      if (previousLeftAt) {
        const leftMs = new Date(previousLeftAt).getTime();
        void logFeatureEvent(() => (guild), 'system.rejoined', () => ({
          title: '🤖 Bot Rejoined Server',
          description: `**${botTag}** was added back to this server.`,
          fields: [
            ['Bot', guild.client.user ? `<@${guild.client.user.id}>` : botTag],
            ['Left', Number.isFinite(leftMs) ? `<t:${Math.floor(leftMs / 1000)}:R>` : null],
            ['Members', guild.memberCount],
          ],
        }));
      }
    } catch (error) {
      logger.error('[GuildCreate] Failed to upsert guild record', {
        error: error.message,
        guildId: guild.id
      });
    }

    // Custom-bot auto-deployment: when a non-default bot enters a guild,
    // push the full CertiFried command set to that guild immediately so the
    // owner doesn't have to invite the default bot or trigger a separate deploy.
    const isCustomBot = guild.client.isDefaultBot === false && guild.client.botId;
    if (isCustomBot) {
      const botId = guild.client.botId;
      try {
        // The server's row in guild_bot_mapping: made when there is none, left alone when it is this bot's, and
        // taken from another custom bot only when that one has gone from the server (core/custom-bot-mapping.js).
        // A server that is this bot's is also put on the bot's own list, which the command passes read.
        const mapping = await mapOnJoin(guild.id, botId, guild.ownerId, { guild, client: guild.client });
        if (mapping.took) logger.info(`[GuildCreate] ${guild.id}: custom bot ${botId} now serves this server; bot ${mapping.took}, which held it, is gone`);
        if (mapping.state !== 'mapped') {
          logger.warn(`[GuildCreate] Custom bot ${botId} is in ${guild.id}, which custom bot ${mapping.holder} serves. Nothing was changed and no commands were registered for ${botId} there. To hand the server over, move it on the custom bots page or remove the other bot`);
          throw Object.assign(new Error('served by another custom bot'), { skipDeploy: true });
        }

        // Per-server shortcuts (core/guild-shortcuts.js), only into slots the real commands leave free.
        // The PUT below replaces the server's whole list. When the shortcuts cannot be read, a list without them
        // would take them out of the server's menu, so nothing is registered here: the server keeps the commands
        // it has, and the bot manager registers for it at the next start and on its own check (it compares with
        // command_deploy_hashes, which this handler does not write).
        let names;
        try {
          names = (await shortcutNamesByGuild([guild.id])).get(guild.id) || [];
        } catch (err) {
          logger.warn(`[GuildCreate] bot ${botId}: the shortcuts of ${guild.id} could not be read, so its commands are left as they are; the bot manager tries again: ${err.message}`);
          throw Object.assign(new Error('shortcuts not readable'), { skipDeploy: true });
        }
        const extras = jellyfinGuildCommandData(guild.id);
        const builtCommands = buildDeployJson(Array.from(guild.client.commands?.values() || []).filter(c => c.data?.toJSON));
        const base = fitCustomBotCommands(builtCommands, extras.length).commands;
        const free = MAX_SLASH_COMMANDS - base.filter(c => (c.type ?? 1) === 1).length - extras.length;
        const commandData = [...base, ...extras, ...buildShortcutJson(builtCommands, names).slice(0, Math.max(0, free))];
        if (commandData.length > 0 && guild.client.token) {
          const rest = new REST().setToken(guild.client.token);
          await rest.put(
            Routes.applicationGuildCommands(botId, guild.id),
            { body: commandData }
          );
          logger.info(`[GuildCreate] Auto-deployed ${commandData.length} slash commands to ${guild.name} for custom bot ${botTag} (${botId})`);
        } else {
          logger.warn(`[GuildCreate] Custom bot ${botId} entered ${guild.id} but no commands available to deploy`);
        }
      } catch (error) {
        // Left out on purpose above, and said there: not a failed registration.
        if (!error?.skipDeploy) {
        logger.error('[GuildCreate] Failed to auto-deploy commands for custom bot', {
          error: error.message,
          botId,
          guildId: guild.id
        });
        void logFeatureEvent(() => (guild), 'system.commandsFailed', () => ({
          title: '❌ Command Registration Failed',
          description: `**${botTag}** joined but could not register its slash commands here, so some commands may be missing.`,
          fields: [['Bot', botTag], ['Why', String(error.message || 'Unknown error').slice(0, 300)]],
          throttle: { key: 'cmds-fail:' + guild.id, ms: 6 * 3600e3 },
        }));
        }
      }
    }

    // The guide, once for a server (not where the owner asked for none). This runs for every server at every
    // start: a guide that is on record is brought up to date where it is, and never posted a second time.
    if (!privateValue('noOrientationServers', []).includes(guild.id)) {
      try {
        // `rejoin`: the bot was really added now (a new server or a return), not found in place at a start.
        const did = await orientationOnJoin(guild.client, guild, { rejoin: isNewInstall || !!previousLeftAt });
        if (did.action === 'posted') logger.info(`[GuildCreate] Posted orientation message in ${guild.name} (#${did.channel})`);
        if (did.action === 'found') logger.info(`[GuildCreate] ${guild.id}: the guide in #${did.channel} was there already and is on record again`);
      } catch (error) {
        logger.error('[GuildCreate] Failed to post orientation message', {
          error: error.message,
          guildId: guild.id
        });
      }
    }

    // DM the bot owner with a full install summary ONLY for a true fresh install
    // or a rejoin after departure. GuildCreate also fires once per existing guild
    // during the client's READY handshake, so without this guard every pm2
    // restart would DM 40+ times.
    if (isNewInstall || previousLeftAt) {
      // Always via the default bot (so a branded custom bot entering a server
      // where the default isn't present still produces a notification).
      // Fire-and-forget so a DM failure never breaks the join flow.
      void notifyOwnerOfInstall(guild, { previousLeftAt });
    }
  }
};
