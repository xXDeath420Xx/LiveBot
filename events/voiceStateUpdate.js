import { Events, ChannelType, PermissionFlagsBits, EmbedBuilder } from 'discord.js';
import { getLock, mayJoin } from '../core/voice-channel-lock.js';
import logger from '../utils/logger.js';
import { logVoiceJoin, logVoiceLeave, logVoiceMove, sendLogEmbed } from '../core/log-manager.js';
import { asks, whoDid, whoFields } from '../core/log-who.js';
import { logVoiceStateUpdate as logVoiceActivity } from '../core/activity-logger.js';
import pool from '../utils/db.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';
import { musicChanged } from '../core/music-live.js';
import { markActivity as markTempAccessActivity } from '../core/temp-access-manager.js';
import { noteVoiceJoin as noteActivityVoice } from '../core/member-activity.js';
import { noteMemberActivity as noteStatRoleActivity } from '../core/statrole-manager.js';
import { noteVoiceMove } from '../core/voice-roles.js';
import { logFeatureEvent, userLabel } from '../core/feature-log.js';
import { ownerOverwrite, saveRoom, removeRoomIfEmpty } from '../core/voice-rooms.js';
import { channelName as nameOf } from '../core/hidden-channels.js';
import { runWithCorrelation } from '../core/correlation.js';
import { postRoomPanel } from '../core/voice-room-panel.js';
import { botChangedChannel } from '../core/music-voice-status.js';

export default {
  name: Events.VoiceStateUpdate,
  async execute(oldState, newState) {
    try {
      // Both channels as they are now: a temporary one is deleted below when its last member leaves, and the logs come after that.
      const [from, to] = [oldState.channel, newState.channel];
      // Only the default bot should ignore guilds with custom bots
      if (newState.guild && newState.client.isDefaultBot && await shouldIgnoreGuild(newState.guild.id)) return;
      musicChanged(newState.guild?.id);   // who may use the web player's buttons depends on the channel they are in

      // The bot itself was moved, joined or was thrown out: the song under its channel goes with it.
      if (newState.id === newState.client.user?.id) botChangedChannel(oldState, newState).catch(err => logger.debug(`[SongStatus] ${err.message}`));

      // Locked voice channel (core/voice-channel-lock.js, the Utilities page): disconnect whoever is not on its list
      // (runs before logging/XP so we don't credit a session the user is about to be removed from)
      if (newState.channelId && newState.channelId !== oldState.channelId) {
        try {
          const lock = await getLock(newState.guild.id, newState.channelId);
          if (lock && !mayJoin(lock, newState.id, newState.member)) {
            // The reason is what the server's audit log shows.
            await newState.disconnect('Locked voice channel (dashboard, Utilities): not on its list').catch(err => {
              logger.warn('[VoiceGuard] Failed to disconnect intruder', {
                guildId: newState.guild.id,
                channelId: newState.channelId,
                userId: newState.id,
                error: err.message,
              });
            });
            return; // skip the remaining logic — they were never really here
          }
        } catch (err) {
          logger.error('[VoiceGuard] Lookup error', { error: err.message });
        }
      }

      // Temporary access: landing in a voice channel counts as showing up. Note
      // this fires on JOIN, not on leave — a guest who joins voice and stays there
      // for the whole trial never ends a session, so waiting for one to be logged
      // would treat them as having done nothing.
      if (newState.channelId && newState.channelId !== oldState.channelId && newState.member && !newState.member.user?.bot) {
        markTempAccessActivity(newState.guild.id, newState.id, 'voice', newState.member);
        // Last-activity record for the inactivity prune: a voice join counts on JOIN (memory only).
        noteActivityVoice(newState.guild.id, newState.id, newState.channelId);
      }

      // Roles for as long as they are in a voice channel (the Utilities page). Looks a moment later, never throws.
      noteVoiceMove(oldState, newState);

      // Log voice activity for tracking (time spent in voice channels)
      logVoiceActivity(oldState, newState);

      // Track voice activity with voice activity manager
      if (newState.client.voiceActivityManager) {
        await newState.client.voiceActivityManager.handleVoiceStateUpdate(oldState, newState);
      }

      // Stat roles: a finished voice session may cross a voice-minutes milestone.
      if (oldState.channelId && oldState.channelId !== newState.channelId) {
        noteStatRoleActivity(newState.member || oldState.member, 'voice');
      }

      // Award voice XP via leveling manager
      if (newState.client.levelingManager) {
        await newState.client.levelingManager.handleVoiceStateUpdate(oldState, newState);
      }

      // Handle temporary voice channels
      await handleTempChannels(oldState, newState);

      // Log specific voice events for audit trail
      if (!oldState.channelId && newState.channelId) {
        // User joined a voice channel
        await logVoiceJoin(newState);
      } else if (oldState.channelId && !newState.channelId) {
        // User left a voice channel
        await logVoiceLeave(oldState, { channel: from });
      } else if (oldState.channelId && newState.channelId && oldState.channelId !== newState.channelId) {
        // User moved between voice channels
        await logVoiceMove(oldState, newState, { from, to });
      } else if (oldState.channelId && newState.channelId && oldState.channelId === newState.channelId) {
        // User is in same channel but state changed
        await logVoiceStateChanges(oldState, newState);
      }
    } catch (error) {
      logger.error('[VoiceStateUpdate] Error logging voice state update', {
        error: error.message,
        stack: error.stack,
        guildId: newState.guild?.id,
        userId: newState.id
      });
    }
  }
};

export async function handleTempChannels(oldState, newState) {
  try {
    const guildId = newState.guild.id;

    const [configs] = await pool.execute(
      'SELECT * FROM temp_channel_config WHERE guild_id = ?',
      [guildId]
    );

    if (configs.length === 0) return;

    const joinedCreator = (channelId) => configs.find(c => c.creator_channel_id === channelId);

    // User joined a voice channel (or moved into one)
    const justJoined = (!oldState.channelId && newState.channelId)
      || (oldState.channelId && newState.channelId && oldState.channelId !== newState.channelId);

    if (justJoined) {
      const matched = joinedCreator(newState.channelId);
      if (matched) {
        if (matched.required_role_id && !newState.member?.roles?.cache?.has(matched.required_role_id)) {
          // Member lacks the gating role — disconnect them so they don't sit in the creator channel
          await newState.disconnect(`Temp-VC creator ${matched.creator_channel_id} requires role ${matched.required_role_id}`).catch(() => {});
          logger.info('[TempChannels] Blocked spawn - missing required role', {
            guildId, userId: newState.id, creatorChannelId: matched.creator_channel_id, requiredRoleId: matched.required_role_id,
          });
          void logFeatureEvent(() => (newState.guild), 'temp-channels.blocked', () => ({
            title: '🚫 Temp Channel Blocked',
            fields: [
              ['Member', userLabel(newState.member ?? newState.id)],
              ['Creator channel', `<#${matched.creator_channel_id}>`],
              ['Required role', `<@&${matched.required_role_id}>`],
            ],
            // Someone rejoining the creator channel over and over gets one post a minute.
            throttle: { key: 'tempvc-blocked:' + guildId + ':' + newState.id, ms: 60000 },
          }));
        } else {
          await runWithCorrelation(null, () => createTempChannel(newState, matched), { userId: newState.id });   // for whom: the logs say so
        }
      }
    }

    // They left a channel, or moved to another one: a room that is empty now goes away
    if (oldState.channelId && oldState.channelId !== newState.channelId) {
      await removeRoomIfEmpty(oldState.guild, oldState.channelId);
    }
  } catch (error) {
    logger.error('[TempChannels] Error handling temp channels', {
      error: error.message,
      stack: error.stack,
      guildId: newState.guild?.id,
      userId: newState.id
    });
  }
}

async function createTempChannel(voiceState, config) {
  try {
    const guild = voiceState.guild;
    const member = voiceState.member;

    // Get category
    const category = await guild.channels.fetch(config.category_id);
    if (!category || category.type !== ChannelType.GuildCategory) {
      logger.error('[TempChannels] Invalid category', { categoryId: config.category_id });
      return;
    }

    // Format channel name — support both {username} and {user} placeholders
    let channelName = config.naming_template || "{username}'s Channel";
    channelName = channelName.replace(/\{username\}/g, member.displayName);
    channelName = channelName.replace(/\{user\}/g, member.displayName);

    // Handle {number} placeholder - find next available number
    if (channelName.includes('{number}')) {
      const basePattern = channelName.replace('{number}', '').trim();
      const existingChannels = category.children.cache.filter(
        ch => ch.type === ChannelType.GuildVoice && ch.name.startsWith(basePattern.split('{')[0].trim())
      );

      // Find the highest existing number
      let maxNumber = 0;
      const numberRegex = new RegExp(basePattern.replace('{number}', '(\\d+)').replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace('\\(\\\\d\\+\\)', '(\\d+)'));

      existingChannels.forEach(ch => {
        const match = ch.name.match(/(\d+)/);
        if (match) {
          const num = parseInt(match[1], 10);
          if (num > maxNumber) maxNumber = num;
        }
      });

      channelName = channelName.replace('{number}', (maxNumber + 1).toString());
    }

    const userLimit = Number(config.default_user_limit);
    const channelOpts = {
      name: channelName,
      type: ChannelType.GuildVoice,
      parent: category.id,
      // The category's own permissions, so a room in a hidden or staff-only category stays that way (it used
      // to allow @everyone to view and join, H-810), plus the owner's controls.
      permissionOverwrites: [
        ...[...(category.permissionOverwrites?.cache?.values?.() ?? [])]
          .filter(ow => ow.id !== member.id)
          .map(ow => ({ id: ow.id, type: ow.type, allow: ow.allow.bitfield, deny: ow.deny.bitfield })),
        ownerOverwrite(category, member)
      ]
    };
    if (Number.isFinite(userLimit) && userLimit > 0 && userLimit <= 99) {
      channelOpts.userLimit = userLimit;
    }
    const tempChannel = await guild.channels.create(channelOpts);
    void logFeatureEvent(() => (guild), 'temp-channels.created', () => ({
      title: '🔊 Temp Channel Created',
      fields: [
        ['Channel', `<#${tempChannel.id}>`],
        ['Owner', userLabel(member)],
        ['From', `<#${config.creator_channel_id}>`],
      ],
    }));

    // Track the temp channel in database
    await saveRoom({ channelId: tempChannel.id, guildId: guild.id, ownerId: member.id, creatorChannelId: config.creator_channel_id });

    // Move the user to their new channel. They may have left again by now: then nobody will ever leave the room, which is
    // what it is deleted on.
    try {
      await member.voice.setChannel(tempChannel);
    } catch (err) {
      logger.info(`[TempChannels] Could not move the member into room ${tempChannel.id}: ${err.message}`);
      await removeRoomIfEmpty(guild, tempChannel.id, 'The member had left before they could be moved in');
      return;
    }
    await postRoomPanel(tempChannel);

    logger.info('[TempChannels] Created temp channel', {
      channelId: tempChannel.id,
      channelName: tempChannel.name,
      ownerId: member.id,
      guildId: guild.id
    });
  } catch (error) {
    logger.error('[TempChannels] Error creating temp channel', {
      error: error.message,
      stack: error.stack,
      guildId: voiceState.guild?.id,
      userId: voiceState.id
    });
  }
}

async function logVoiceStateChanges(oldState, newState) {
  try {
    // discord.js changes this object when the next update comes, and the first two cards wait to hear who did it.
    const { guild, id, member, channel, serverMute, serverDeaf, selfMute, selfDeaf, streaming, selfVideo } = newState;
    newState = { guild, id, member, channel, serverMute, serverDeaf, selfMute, selfDeaf, streaming, selfVideo };
    const changes = [];

    // Server mute changes — uses its own key, NOT voiceUpdate
    if (oldState.serverMute !== newState.serverMute) {
      const by = await whoDid(newState.guild, asks.voiceState(newState.guild, newState.id, 'mute', newState.serverMute));
      const embed = new EmbedBuilder()
        .setColor(newState.serverMute ? 0xED4245 : 0x57F287)
        .setTitle(newState.serverMute ? '🔇 Server Muted' : '🔊 Server Unmuted')
        .setDescription(`${newState.member} was ${newState.serverMute ? 'server muted' : 'server unmuted'} in ${newState.channel}`)
        .addFields(
          { name: 'User', value: `${newState.member.user.tag} (${newState.member.id})`, inline: true },
          { name: 'Channel', value: nameOf(newState.channel), inline: true },
          ...whoFields(by, { aboutId: newState.id })
        )
        .setTimestamp(by.at);
      await sendLogEmbed(newState.guild, 'voiceServerMute', embed, newState.serverMute ? 'voiceServerMute.on' : 'voiceServerMute.off');
    }

    // Server deafen changes
    if (oldState.serverDeaf !== newState.serverDeaf) {
      const by = await whoDid(newState.guild, asks.voiceState(newState.guild, newState.id, 'deaf', newState.serverDeaf));
      const embed = new EmbedBuilder()
        .setColor(newState.serverDeaf ? 0xED4245 : 0x57F287)
        .setTitle(newState.serverDeaf ? '🔇 Server Deafened' : '🔊 Server Undeafened')
        .setDescription(`${newState.member} was ${newState.serverDeaf ? 'server deafened' : 'server undeafened'} in ${newState.channel}`)
        .addFields(
          { name: 'User', value: `${newState.member.user.tag} (${newState.member.id})`, inline: true },
          { name: 'Channel', value: nameOf(newState.channel), inline: true },
          ...whoFields(by, { aboutId: newState.id })
        )
        .setTimestamp(by.at);
      await sendLogEmbed(newState.guild, 'voiceServerDeaf', embed, newState.serverDeaf ? 'voiceServerDeaf.on' : 'voiceServerDeaf.off');
    }

    // Self mute changes
    if (oldState.selfMute !== newState.selfMute) {
      changes.push(`Self-mute: ${oldState.selfMute ? 'Yes' : 'No'} → ${newState.selfMute ? 'Yes' : 'No'}`);
    }

    // Self deafen changes
    if (oldState.selfDeaf !== newState.selfDeaf) {
      changes.push(`Self-deafen: ${oldState.selfDeaf ? 'Yes' : 'No'} → ${newState.selfDeaf ? 'Yes' : 'No'}`);
    }

    // Streaming changes
    if (oldState.streaming !== newState.streaming) {
      const embed = new EmbedBuilder()
        .setColor(newState.streaming ? 0x593695 : 0x5865F2)
        .setTitle(newState.streaming ? '📡 Stream Started' : '📴 Stream Stopped')
        .setDescription(`${newState.member} ${newState.streaming ? 'started' : 'stopped'} streaming in ${newState.channel}`)
        .addFields(
          { name: 'User', value: `${newState.member.user.tag} (${newState.member.id})`, inline: true },
          { name: 'Channel', value: nameOf(newState.channel), inline: true }
        )
        .setTimestamp();
      await sendLogEmbed(newState.guild, 'voiceStream', embed, newState.streaming ? 'voiceStream.start' : 'voiceStream.stop',
        { channel: newState.channel, member: newState.member });
    }

    // Video changes
    if (oldState.selfVideo !== newState.selfVideo) {
      const embed = new EmbedBuilder()
        .setColor(newState.selfVideo ? 0x57F287 : 0xFEE75C)
        .setTitle(newState.selfVideo ? '📹 Camera On' : '📴 Camera Off')
        .setDescription(`${newState.member} turned ${newState.selfVideo ? 'on' : 'off'} their camera in ${newState.channel}`)
        .addFields(
          { name: 'User', value: `${newState.member.user.tag} (${newState.member.id})`, inline: true },
          { name: 'Channel', value: nameOf(newState.channel), inline: true }
        )
        .setTimestamp();
      await sendLogEmbed(newState.guild, 'voiceVideo', embed, newState.selfVideo ? 'voiceVideo.on' : 'voiceVideo.off',
        { channel: newState.channel, member: newState.member });
    }

    // Log self-mute/self-deafen changes
    if (changes.length > 0) {
      const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle('🎙️ Voice State Changed')
        .setDescription(`${newState.member} changed their voice state in ${newState.channel}`)
        .addFields(
          { name: 'User', value: `${newState.member.user.tag} (${newState.member.id})`, inline: true },
          { name: 'Channel', value: nameOf(newState.channel), inline: true },
          { name: 'Changes', value: changes.join('\n'), inline: false }
        )
        .setTimestamp();
      await sendLogEmbed(newState.guild, 'voiceSelfMute', embed, 'voiceSelfMute',
        { channel: newState.channel, member: newState.member });
    }
  } catch (error) {
    logger.error('[VoiceStateChanges] Error logging voice state changes', {
      error: error.message,
      stack: error.stack,
      guildId: newState.guild?.id,
      userId: newState.member?.id
    });
  }
}
