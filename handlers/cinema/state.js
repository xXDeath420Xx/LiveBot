// handlers/cinema/state.js
import pool from '../../utils/db.js';
import { PermissionFlagsBits, ChannelType } from 'discord.js';

/** Pure: may this member operate playback controls? */
export function canControl(member, state, config) {
  if (!member || !state) return false;
  if (member.id === state.started_by) return true;
  if (config?.control_role_id && member.roles.cache.has(config.control_role_id)) return true;
  return member.permissions?.has?.(PermissionFlagsBits.ManageGuild) === true;
}

// The Go Live player was retired on 2026-11-20: every server plays films with Watch
// Together (the Discord Activity), whatever an old row's watch_mode says.
export async function getConfig(guildId) {
  const [rows] = await pool.execute('SELECT * FROM cinema_config WHERE guild_id = ?', [guildId]);
  return rows[0] ? { ...rows[0], watch_mode: 'activity' } : null;
}

/**
 * May this member start a film here, and from where they are now? (Cinema page: "Only this role can start a film" and
 * "Default voice channel".)
 *
 * - host role: when set, only members with it (or Manage Server) can start playback.
 * - voice channel: Watch Together opens in the voice channel the member is in, so they have to be in one. Someone who is
 *   not is told to join the server's default channel, when it has one.
 *
 * Pure. config: the cinema_config row (getConfig), or null.
 * @returns {{ok:true} | {ok:false, error:string}}
 */
export function resolveWatchPartyStart(member, guild, config) {
  const hostRoleId = config?.host_role_id ? String(config.host_role_id) : null;
  if (hostRoleId && guild.roles?.cache?.has?.(hostRoleId)) {
    const isHost = member?.roles?.cache?.has?.(hostRoleId);
    const isManager = member?.permissions?.has?.(PermissionFlagsBits.ManageGuild) === true;
    if (!isHost && !isManager) {
      return { ok: false, error: `Only members with the <@&${hostRoleId}> role can start a film here.` };
    }
  }

  const own = member?.voice?.channel;
  if (own && own.type !== ChannelType.GuildVoice) return { ok: false, error: 'Join a voice channel (not a stage) first.' };
  if (own) return { ok: true };
  const ch = config?.default_vc_id ? guild.channels?.cache?.get?.(String(config.default_vc_id)) : null;
  const where = ch?.type === ChannelType.GuildVoice ? `<#${ch.id}>` : 'a voice channel';
  return { ok: false, error: `Join ${where} first, then press Start again: Watch Together opens in the voice channel you are in.` };
}
