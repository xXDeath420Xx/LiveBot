/*
 * DM-spam reports — crowdsourced closure of the DM-content blind spot.
 *
 * Discord does not expose DM content to bots, by design. The one ToS-clean path to see what
 * commission-spammers are sending to our server members is for the recipient to voluntarily share
 * a message they received. `/engage report-dm` collects that evidence; this module stores it, delivers it
 * to the server's review channel, and (when enough reports converge) auto-promotes the reported
 * user into the network-scoped blacklist that join-gate reads on every join.
 *
 * The auto-promotion rule: within W hours, at least N servers AND at least N different members
 * reported the account, and staff of each of those servers confirmed the report. N and W are
 * join_gate_config.network_report_threshold / network_report_window_hours of the servers that
 * reported (N is never below 2: one server or one person never puts anybody on the shared list). A
 * server that switched reports off (dm_report_enabled) takes none. The servers that read the list
 * decide what to do with it (network_blacklist_action).
 */
import crypto from 'node:crypto';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { isManager } from './protection-exempt.js';
import { getConfig as getJoinGateConfig } from './join-gate.js';
import { recordNetworkBan, getNetworkActivity } from './network-intel.js';

const MAX_FULL = 2000;
const MAX_PREVIEW = 500;
/** The fewest servers, and different members, that can put somebody on the shared list. The Security page offers no less. */
export const MIN_REPORT_THRESHOLD = 2;

/** The same text in another server is another report: its staff decide on their own. */
function hashContent(guildId, content) {
  if (!content) return null;
  const normalised = content.toLowerCase().replace(/\s+/g, ' ').trim();
  return crypto.createHash('sha256').update(`${guildId}\n${normalised}`).digest('hex');
}

/**
 * Create a new report. Returns the inserted row (or the same report they sent before). It counts
 * towards the shared list once staff of this server confirmed it (setVerdict).
 *
 *  reporter        — the user running /report-dm
 *  reported        — the user whose DM is being reported
 *  guildId         — the guild the reporter was in when they filed
 *  content         — the DM text (optional; may be null if only a link is provided)
 *  attachments     — stringified JSON of attachment URLs (optional)
 *  client          — Discord client, used to deliver the embed to the review channel
 */
export async function createReport({ reporter, reported, guildId, content, attachments, client }) {
  if (!reporter?.id || !reported?.id || !guildId) {
    return { ok: false, reason: 'missing_fields' };
  }
  if (reporter.id === reported.id) {
    return { ok: false, reason: 'self_report' };
  }
  if (reported.bot) {
    return { ok: false, reason: 'bot_target' };
  }
  // "Accept scam DM reports from members" (Security page). No row yet = on, as the page shows it.
  const cfg = await getJoinGateConfig(guildId);
  if (cfg && cfg.dm_report_enabled !== undefined && !Number(cfg.dm_report_enabled)) {
    return { ok: false, reason: 'switched_off' };
  }

  const trimmedContent = (content || '').slice(0, MAX_FULL) || null;
  const preview = trimmedContent ? trimmedContent.slice(0, MAX_PREVIEW) : null;
  const contentHash = hashContent(guildId, trimmedContent);

  // The same report again while staff still have it, or right after (a double click), is that report: not counted and not posted twice.
  // Later on it is news: scammers send the same text again.
  const [[before]] = await pool.query(
    'SELECT id, verdict, created_at FROM dm_spam_reports WHERE reported_user_id = ? AND reporter_user_id = ? AND content_hash = ? AND guild_id = ? LIMIT 1',
    [reported.id, reporter.id, contentHash, guildId]
  ).catch(() => [[]]);
  // What staff have confirmed stays confirmed for as long as it counts for the shared list.
  const age = before ? Date.now() - new Date(before.created_at).getTime() : 0;
  const counts = before?.verdict === 'confirmed' && age < (Number(cfg?.network_report_window_hours) || 72) * 3_600_000;
  if (before && (before.verdict === 'pending' || counts || age < 10 * 60_000)) return { ok: true, reportId: before.id };

  // Resolve how long after the reported user joined this guild. Small values ("joined 90 seconds
  // ago, DM arrived immediately") are the single strongest "they're here to DM, not chat" signal.
  let joinDelta = null;
  try {
    const [[j]] = await pool.query(
      `SELECT TIMESTAMPDIFF(SECOND, joined_at, NOW()) AS d
         FROM member_join_history
        WHERE guild_id = ? AND user_id = ?
        ORDER BY joined_at DESC LIMIT 1`,
      [guildId, reported.id]
    );
    if (j && Number.isFinite(j.d) && j.d >= 0) joinDelta = j.d;
  } catch { /* best effort */ }

  let reportId = null;
  try {
    const [res] = await pool.query(
      `INSERT INTO dm_spam_reports
         (reported_user_id, reporter_user_id, guild_id, content_hash, content_preview,
          content_full, attachments, verdict, join_delta_seconds)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
       ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id), verdict = 'pending', created_at = NOW(), reviewed_by = NULL, reviewed_at = NULL`,
      [reported.id, reporter.id, guildId, contentHash, preview, trimmedContent,
       attachments || null, joinDelta]
    );
    reportId = res.insertId;
  } catch (e) {
    logger.error(`[DmSpamReports] insert failed: ${e.message}`);
    return { ok: false, reason: 'db_error' };
  }

  // Bump the dm_reports_count summary on network_member_activity so join-gate can read one row
  // instead of running a COUNT every join.
  try {
    await pool.query(
      `INSERT INTO network_member_activity (user_id, dm_reports_count, first_seen_at, last_seen_at)
       VALUES (?, 1, NOW(), NOW())
       ON DUPLICATE KEY UPDATE dm_reports_count = dm_reports_count + 1, last_seen_at = NOW()`,
      [reported.id]
    );
  } catch { /* best effort */ }

  // Deliver the embed to the configured review channel (fire-and-forget).
  deliverReport({ reportId, reporter, reported, guildId, preview, joinDelta, client })
    .catch((e) => logger.warn(`[DmSpamReports] deliver failed: ${e.message}`));

  return { ok: true, reportId };
}

/**
 * Set a report's verdict, from the review buttons or the Network intel page; both check first that the
 * reviewer is staff of the server the report was made in. Only confirmed reports count.
 */
export async function setVerdict(reportId, verdict, reviewerUserId) {
  if (!['confirmed', 'rejected', 'duplicate'].includes(verdict)) {
    return { ok: false, reason: 'bad_verdict' };
  }
  try {
    await pool.query(
      `UPDATE dm_spam_reports
          SET verdict = ?, reviewed_by = ?, reviewed_at = NOW()
        WHERE id = ?`,
      [verdict, reviewerUserId, reportId]
    );
    // A confirmed report is what can move somebody over the threshold.
    const [[row]] = await pool.query(
      `SELECT reported_user_id FROM dm_spam_reports WHERE id = ?`, [reportId]);
    if (row?.reported_user_id && verdict === 'confirmed') {
      await evaluateForBlacklist(row.reported_user_id);
    }
    return { ok: true };
  } catch (e) {
    logger.error(`[DmSpamReports] setVerdict failed: ${e.message}`);
    return { ok: false, reason: 'db_error' };
  }
}

/**
 * The core promotion rule (see the top of this file): confirmed reports, from enough servers and from enough
 * different members, in the widest window of the servers that reported. When they set different numbers the
 * lowest applies, but never less than MIN_REPORT_THRESHOLD.
 */
export async function evaluateForBlacklist(reportedUserId) {
  if (!reportedUserId) return { tripped: false };

  // The lowest configured threshold + widest window among guilds that have reported this user. If no
  // guild has configured one, the default (3 reports / 72h) applies.
  let threshold = 3;
  let windowHours = 72;
  try {
    const [cfgs] = await pool.query(
      `SELECT jgc.network_report_threshold, jgc.network_report_window_hours
         FROM join_gate_config jgc
         WHERE jgc.guild_id IN (
           SELECT DISTINCT guild_id FROM dm_spam_reports WHERE reported_user_id = ?
         )`,
      [reportedUserId]
    );
    if (cfgs.length) {
      threshold = Math.max(MIN_REPORT_THRESHOLD, Math.min(...cfgs.map(c => c.network_report_threshold || 3)));
      windowHours = Math.max(...cfgs.map(c => c.network_report_window_hours || 72));
    }
  } catch { /* best effort — defaults apply */ }

  // The servers, and the different members, behind the confirmed reports in the window.
  let distinctGuilds = 0;
  let distinctReporters = 0;
  let evidenceReportIds = [];
  try {
    const [rows] = await pool.query(
      `SELECT id, guild_id, reporter_user_id
         FROM dm_spam_reports
        WHERE reported_user_id = ?
          AND verdict = 'confirmed'
          AND created_at >= DATE_SUB(NOW(), INTERVAL ? HOUR)`,
      [reportedUserId, windowHours]
    );
    distinctGuilds = new Set(rows.map(r => String(r.guild_id))).size;
    distinctReporters = new Set(rows.map(r => String(r.reporter_user_id))).size;
    evidenceReportIds = rows.map(r => Number(r.id));
  } catch (e) {
    logger.error(`[DmSpamReports] threshold query failed: ${e.message}`);
    return { tripped: false };
  }

  if (Math.min(distinctGuilds, distinctReporters) < threshold) return { tripped: false, distinctGuilds, distinctReporters, threshold, windowHours };

  // Already blacklisted? Just update evidence; don't create duplicate.
  let existing = null;
  try {
    const [[row]] = await pool.query(
      `SELECT id, evidence_count FROM blacklisted_users
         WHERE scope = 'network' AND platform = 'discord' AND platform_user_id = ? LIMIT 1`,
      [reportedUserId]
    );
    existing = row || null;
  } catch { /* fall through, we'll INSERT */ }

  const evidenceJson = JSON.stringify({
    report_ids: evidenceReportIds,
    distinct_guilds: distinctGuilds,
    distinct_reporters: distinctReporters,
    threshold_met: threshold,
    window_hours: windowHours,
    computed_at: new Date().toISOString(),
  });

  try {
    if (existing) {
      await pool.query(
        `UPDATE blacklisted_users
            SET evidence_count = ?, evidence_json = ?, blacklisted_at = COALESCE(blacklisted_at, NOW())
          WHERE id = ?`,
        [evidenceReportIds.length, evidenceJson, existing.id]
      );
    } else {
      await pool.query(
        `INSERT INTO blacklisted_users
           (platform, platform_user_id, discord_user_id, blacklisted_by, blacklisted_at,
            guild_id, reason, scope, source, evidence_count, evidence_json)
         VALUES ('discord', ?, ?, 'SYSTEM:NETWORK_INTEL', NOW(),
                 '0', ?, 'network', 'network_intel', ?, ?)`,
        [reportedUserId, reportedUserId,
         `Reported for scam DMs in ${distinctGuilds} servers and confirmed by their staff`,
         evidenceReportIds.length, evidenceJson]
      );
    }
    // Mark contributing reports as having contributed to a blacklist.
    if (evidenceReportIds.length) {
      await pool.query(
        `UPDATE dm_spam_reports SET contributed_to_blacklist = 1
           WHERE id IN (${evidenceReportIds.map(() => '?').join(',')})`,
        evidenceReportIds
      );
    }
    logger.info(`[DmSpamReports] auto-blacklisted ${reportedUserId}: ${distinctGuilds} guild(s), ${evidenceReportIds.length} report(s)`);
    return { tripped: true, distinctGuilds, distinctReporters, threshold, windowHours, reportIds: evidenceReportIds };
  } catch (e) {
    logger.error(`[DmSpamReports] blacklist write failed: ${e.message}`);
    return { tripped: false, reason: 'db_error' };
  }
}

export async function deliverReport({ reportId, reporter, reported, guildId, preview, joinDelta, client }) {
  const cfg = await getJoinGateConfig(guildId);
  if (!cfg?.dm_report_enabled) return;
  const channelId = cfg?.dm_report_channel_id || cfg?.log_channel_id;
  if (!channelId || !client) return;
  // Looked up in the server the report was made in: a channel id of another server is never written to.
  const channels = client.guilds.cache.get(guildId)?.channels;
  const channel = channels?.cache.get(channelId) ?? await channels?.fetch(channelId).catch(() => null);
  if (!channel?.send) return;

  const activity = await getNetworkActivity(reported.id);
  const deltaStr = joinDelta == null
    ? '—'
    : joinDelta < 60 ? `${joinDelta}s`
    : joinDelta < 3600 ? `${Math.round(joinDelta / 60)}m`
    : joinDelta < 86400 ? `${Math.round(joinDelta / 3600)}h`
    : `${Math.round(joinDelta / 86400)}d`;

  const embed = new EmbedBuilder()
    .setTitle('DM-spam report')
    .setColor(0xC13E3E)
    .setDescription(preview ? `> ${preview.slice(0, 400)}` : '*(no text supplied)*')
    .addFields(
      { name: 'Reported user', value: `<@${reported.id}>\n\`${reported.id}\``, inline: true },
      { name: 'Reporter', value: `<@${reporter.id}>`, inline: true },
      { name: 'Join → DM', value: deltaStr, inline: true },
      { name: 'Network stats',
        value: activity
          ? `Guilds joined: **${activity.guilds_joined}** · currently in **${activity.guilds_currently_in}** · banned from **${activity.guilds_banned_from}** · reports **${activity.dm_reports_count}**`
          : 'No prior cross-guild activity on file.',
        inline: false },
    )
    .setFooter({ text: `Report #${reportId}` })
    .setTimestamp(new Date());

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`dmsr:confirm:${reportId}`).setLabel('Confirm').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`dmsr:reject:${reportId}`).setLabel('False positive').setStyle(ButtonStyle.Secondary),
  );

  await channel.send({ embeds: [embed], components: [row] }).catch(() => {});
}

export async function handleReviewButton(interaction) {
  const [prefix, action, idStr] = (interaction.customId || '').split(':');
  if (prefix !== 'dmsr') return false;
  const reportId = Number(idStr);
  if (!Number.isFinite(reportId)) return true;
  const verdict = action === 'confirm' ? 'confirmed' : action === 'reject' ? 'rejected' : null;
  if (!verdict) return true;

  // A confirmed report counts for every server, so the card decides nothing for somebody who only happens to see the channel.
  const refuse = (content) => interaction.reply({ content, ephemeral: true }).then(() => true, () => true);
  const { isStaffMember } = await import('./message-threats.js');
  if (!isStaffMember(interaction.member) && !await isManager(interaction.member)) {
    return refuse('Only staff of this server can decide on a report (a moderation permission, Manage Server or a bot-manager role).');
  }
  const [[own]] = await pool.query('SELECT id FROM dm_spam_reports WHERE id = ? AND guild_id = ? LIMIT 1', [reportId, interaction.guildId]);
  if (!own) return refuse('This report was not made in this server.');

  const res = await setVerdict(reportId, verdict, interaction.user.id);
  const msg = res.ok
    ? (verdict === 'confirmed' ? 'Report confirmed. It now counts towards the network blacklist.' : 'Report marked false positive.')
    : 'Could not update report.';
  await interaction.reply({ content: msg, ephemeral: true }).catch(() => {});
  // Disable the buttons so no-one re-votes.
  try {
    const disabled = ActionRowBuilder.from(interaction.message.components[0]);
    disabled.components.forEach(c => c.setDisabled(true));
    await interaction.message.edit({ components: [disabled] });
  } catch { /* best effort */ }
  return true;
}
