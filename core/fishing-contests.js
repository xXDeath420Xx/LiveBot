/*
 * Starting a fishing contest: where it is announced and what the post says. /fish tournament start and the Fishing page
 * (core/page-lists/contests.js) share it. The rules, the payout and the end are in core/fishing-manager.js; the results are posted where
 * the start was announced (jobs/fishing-tournament-scheduler.js).
 */
import { EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import { getConfig } from './feature-config.js';

const COIN = '🪙';
const n = (x) => Number(x).toLocaleString();
export const CONTEST_TYPES = Object.freeze({ biggest: 'Biggest single catch', most: 'Most fish caught' });

/** A text channel in this server the bot can post an embed in, or null. */
function postableChannel(guild, channelId) {
  if (!channelId) return null;
  const ch = guild?.channels?.cache?.get(String(channelId));
  if (!ch?.isTextBased?.() || !guild.members?.me) return null;
  const perms = ch.permissionsFor(guild.members.me);
  return perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks]) ? ch : null;
}

/** The Fishing page's "Tournament announcements" channel and "Ping role for tournaments"; null for what is not set or cannot be used. */
export async function contestSettings(guild) {
  const cfg = await getConfig('fishing', guild.id);
  return {
    channel: postableChannel(guild, cfg.tournament_channel_id),
    pingRole: cfg.tournament_role_id && guild.roles.cache.has(String(cfg.tournament_role_id)) ? String(cfg.tournament_role_id) : null,
  };
}

/** The message that says a contest has started; `started` is what startTournament() answered. */
export function contestPost(started, pingRole = null) {
  const how = started.entryFee > 0
    ? `**Entry fee:** ${n(started.entryFee)} ${COIN} — join with \`/fish tournament join\`; only players who joined are scored. Fees go into the pot (less a 10% harbour fee) and the top three split it 60/25/15.`
    : 'Every `/fish catch` in this server counts automatically — no sign-up needed. The top three split the prize 60/25/15.';
  const embed = new EmbedBuilder().setColor(0xf59e0b).setTitle('🏁 Fishing Tournament started!')
    .setDescription(`**Win condition:** ${CONTEST_TYPES[started.type] || started.type}\n**Prize:** ${n(started.prize)} ${COIN}\n**Ends:** <t:${Math.floor(started.endsAt.getTime() / 1000)}:R>\n\n${how}`);
  return { ...(pingRole ? { content: `<@&${pingRole}>` } : {}), embeds: [embed], allowedMentions: { roles: pingRole ? [pingRole] : [] } };
}
