import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { EmbedBuilder } from 'discord.js';
import { isProtectedFromBanCommands } from '../utils/owner-protection.js';
import { themeColor } from './guild-theme.js';
import { logFeatureEvent, userLabel } from './feature-log.js';
import { protectionHold } from './protection-exempt.js';
import { describeMinutes, getModerationSettings, sendModerationDm } from './moderation-manager.js';
import { insertInfraction, caseTitle, adaptiveSpamReason, MESSAGE_SPAM_REASON } from './infraction-cases.js';

/**
 * The infractions an escalation rule counts: warnings, timeouts, kicks and bans (H-658). Not reversals
 * (Unmute, Unban), not the ClearInfractions marker, and not the raid / self-bot / spam detector rows,
 * which record a detection rather than a moderation action. A server can have its spam rows counted too.
 */
export const ESCALATION_COUNTED_TYPES = Object.freeze(['Warn', 'Mute', 'Kick', 'Ban']);

/** What spam protection records: the longer and longer timeouts of a Message spam rule, the spam limits, adaptive spam. */
export const SPAM_CASE_TYPES = Object.freeze(['AntiSpam', 'AdaptiveSpam']);
/** One burst of spam often makes several cases: two filters notice it, or one of them twice. This close together they are one. */
export const SAME_BURST_MS = 10 * 60_000;

/** The reason every escalation-made infraction carries; those rows are the punishment, not an offence. */
const ESCALATION_REASON_PREFIX = 'Automatic action:';
const byRule = (r) => String(r.reason || '').startsWith(ESCALATION_REASON_PREFIX);
const at = (r) => new Date(r.created_at).getTime();

/**
 * The infractions that count towards a rule: the counted types created at or after `sinceMs`, after the
 * member's last ClearInfractions row (/admin mod clearinfractions wipes the history, then writes that row),
 * leaving out the rows escalation itself recorded.
 * @param {Array<{ id:number, type:string, reason?:string|null, created_at:Date|string }>} rows  the member's rows
 * @param {number} sinceMs  start of the rule's window
 * @param {{ spam?: boolean }} [options]  spam: the server also counts what spam protection records (Moderation page, "Spam
 *        protection counts too"): one for each burst, and none where adaptive spam only alerted staff
 */
export function countedInfractions(rows, sinceMs, { spam = false } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const lastClear = list.reduce((max, r) => (r.type === 'ClearInfractions' && Number(r.id) > max ? Number(r.id) : max), 0);
  const inWindow = list.filter((r) => Number(r.id) > lastClear && at(r) >= sinceMs && !byRule(r));
  const counted = inWindow.filter((r) => ESCALATION_COUNTED_TYPES.includes(r.type));
  if (!spam) return counted;

  // A Message spam rule set to warn, time out, kick or ban is among these already; the other filters may have seen the same burst.
  const bursts = counted.filter((r) => r.reason === MESSAGE_SPAM_REASON).map(at);
  const cases = inWindow.filter((r) => SPAM_CASE_TYPES.includes(r.type) && r.reason !== adaptiveSpamReason('alert'));
  for (const r of cases.sort((a, b) => at(a) - at(b) || a.id - b.id)) {
    if (bursts.some((t) => Math.abs(at(r) - t) < SAME_BURST_MS)) continue;
    bursts.push(at(r));
    counted.push(r);
  }
  return counted;
}
export const countTowardEscalation = (rows, sinceMs, options) => countedInfractions(rows, sinceMs, options).length;

/**
 * Is there something to do for the spam case `id`: it counts, and no rule has acted on its burst yet. The cases of one burst can
 * arrive at the same moment, so the one that counts need not be the one asked about.
 */
export function newSpamToActOn(id, counted, history) {
  const it = history.find((r) => Number(r.id) === Number(id));
  const burst = it ? counted.filter((r) => SPAM_CASE_TYPES.includes(r.type) && Math.abs(at(r) - at(it)) < SAME_BURST_MS) : [];
  return burst.length > 0 && !history.some((r) => byRule(r) && at(r) >= Math.min(...burst.map(at)));
}

/**
 * escalation_rules.action → the infractions.type ENUM value it is recorded as.
 *
 * The type used to be built by capitalising the action, so a 'timeout' rule (what the dashboard's
 * "Timeout" option means) became 'Timeout', which the ENUM rejects — the INSERT threw before the
 * action ran and the rule never fired. A timeout IS a mute in Discord terms.
 */
const ACTION_INFRACTION_TYPE = {
  warn: 'Warn',
  mute: 'Mute',
  timeout: 'Mute',
  kick: 'Kick',
  ban: 'Ban'
};

/** infractions.type → the Moderation page's DM switch and wording (core/moderation-manager.js MOD_DM_ACTIONS). */
const ESCALATION_DM_ACTION = { Warn: 'warn', Mute: 'mute', Kick: 'kick', Ban: 'ban' };

/**
 * Length of an escalation mute/timeout whose rule has no action_duration_minutes. The dashboard form
 * never asked for one, so most mute rules have NULL — which timed the member out for 0 ms (no mute).
 */
export const DEFAULT_ESCALATION_MUTE_MINUTES = 60;

/** Discord refuses timeouts longer than 28 days. */
const MAX_TIMEOUT_MINUTES = 28 * 24 * 60;

/** A rule in words, as on the Moderation page: "After 3 infractions within 24 hours: timeout for 1 hour". */
export function describeRule(rule) {
  const type = ACTION_INFRACTION_TYPE[String(rule.action || '').toLowerCase()];
  const counted = (n, one) => `${n} ${one}${Number(n) === 1 ? '' : 's'}`;
  const what = type === 'Mute' ? `timeout for ${describeMinutes(rule.action_duration_minutes) || describeMinutes(DEFAULT_ESCALATION_MUTE_MINUTES)}`
    : type?.toLowerCase() || String(rule.action);
  return `After ${counted(rule.infraction_count, 'infraction')} within ${counted(rule.time_period_hours, 'hour')}: ${what}`;
}

/**
 * Check if a user has met escalation criteria and apply automatic actions
 * @param {Guild} guild - The guild where the escalation check is happening
 * @param {User} user - The user to check for escalations
 * @param {{ spamCase?: number|null, kicked?: boolean }} [options]  spamCase: the id of a case spam protection has just recorded. A
 *        rule acts on it only where the server counts such cases, and once for each burst.
 *        kicked: the filter has just removed them, so of the rules only a ban is left to do.
 */
export async function checkEscalations(guild, user, { spamCase = null, kicked = false } = {}) {
  try {
    const { escalationCountsSpam: spam } = await getModerationSettings(guild.id);
    if (spamCase && !spam) return;

    // Get all escalation rules for this guild, ordered by highest count first
    const [rules] = await pool.execute(
      'SELECT * FROM escalation_rules WHERE guild_id = ? ORDER BY infraction_count DESC',
      [guild.id]
    );

    if (rules.length === 0) {
      logger.debug('[EscalationManager] No escalation rules configured for guild', {
        guildId: guild.id
      });
      return;
    }

    // Fetch the member
    const member = kicked ? null : await guild.members.fetch(user.id).catch(() => null);
    if (!member && !kicked) {
      logger.debug('[EscalationManager] Member not found in guild', {
        userId: user.id,
        guildId: guild.id
      });
      return;
    }

    if (member && !member.moderatable) {
      logger.debug('[EscalationManager] Member not moderatable (higher role or owner)', {
        userId: user.id,
        guildId: guild.id
      });
      return;
    }

    // The member's record in this server, read once and counted per rule (countedInfractions).
    const [history] = await pool.execute(
      'SELECT id, type, reason, created_at FROM infractions WHERE guild_id = ? AND user_id = ?',
      [guild.id, user.id]
    );

    // Check each rule (highest count first)
    for (const rule of rules) {
      const sinceMs = Date.now() - rule.time_period_hours * 60 * 60 * 1000;
      const counted = countedInfractions(history, sinceMs, { spam });
      const infractionCount = counted.length;

      if (infractionCount >= rule.infraction_count && (!spamCase || newSpamToActOn(spamCase, counted, history))) {
        if (!member && String(rule.action).toLowerCase() !== 'ban') return;
        // Escalation triggered - apply action and stop checking
        logger.info('[EscalationManager] Escalation triggered', {
          guildId: guild.id,
          userId: user.id,
          infractionCount,
          requiredCount: rule.infraction_count,
          action: rule.action
        });

        await applyAction(guild, member, user, rule);
        return; // Stop after applying the first matching (highest) rule
      }
    }

  } catch (error) {
    logger.error('[EscalationManager] Error checking escalations', {
      error: error.message,
      stack: error.stack,
      userId: user.id,
      guildId: guild.id
    });
  }
}

/**
 * Apply an automatic escalation action
 * @param {Guild} guild - The guild
 * @param {GuildMember|null} member - The member to moderate; null when a spam filter has just kicked them (then the rule is a ban)
 * @param {User} user - The user
 * @param {Object} rule - The escalation rule
 */
async function applyAction(guild, member, user, rule) {
  if (isProtectedFromBanCommands(user?.id)) {
    logger.warn('[EscalationManager] Refusing to apply escalation to protected bot owner', {
      userId: user.id,
      guildId: guild.id,
      action: rule?.action
    });
    return;
  }

  const reason = `Automatic action: ${rule.infraction_count} infractions in ${rule.time_period_hours} hours.`;

  const action = String(rule.action || '').toLowerCase();
  const infractionType = ACTION_INFRACTION_TYPE[action];
  if (!infractionType) {
    logger.warn('[EscalationManager] Escalation rule has an unknown action — skipped', {
      guildId: guild.id,
      ruleId: rule.id,
      action: rule.action
    });
    return;
  }

  // Unified allowlist / global pause: no automatic escalation (core/protection-exempt.js logs the skip).
  const doing = { Mute: 'timeout', Kick: 'kick', Ban: 'ban', Warn: 'warn' }[infractionType];
  if (await protectionHold(member ?? { guild, id: user.id, user }, doing, 'Auto escalation')) return;

  // Only mutes have a length. Kick/ban rules carry 0 or NULL here, which is not a duration.
  let durationMinutes = null;
  if (infractionType === 'Mute') {
    durationMinutes = Number(rule.action_duration_minutes);
    if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) {
      logger.warn('[EscalationManager] Mute/timeout rule has no duration — using the default', {
        guildId: guild.id,
        ruleId: rule.id,
        action: rule.action,
        defaultMinutes: DEFAULT_ESCALATION_MUTE_MINUTES
      });
      durationMinutes = DEFAULT_ESCALATION_MUTE_MINUTES;
    }
    durationMinutes = Math.min(Math.round(durationMinutes), MAX_TIMEOUT_MINUTES);
  }

  try {
    // Get bot client from guild
    const botUser = guild.client.user;

    // Log the automated infraction
    const expiresAt = durationMinutes
      ? new Date(Date.now() + durationMinutes * 60000)
      : null;

    // The server's next case number comes with the record (core/infraction-cases.js).
    const { caseNumber } = await insertInfraction({
      guildId: guild.id,
      userId: user.id,
      moderatorId: botUser.id,
      type: infractionType,
      reason,
      durationMinutes,
      expiresAt
    });

    // DM the member through the Moderation page's messages: its on/off switch and wording for this
    // action (H-658 — this used to send its own DM whatever the switches said). Before a kick or ban,
    // while the bot still shares the server with them. sendModerationDm never throws.
    await sendModerationDm(guild, user, ESCALATION_DM_ACTION[infractionType], {
      reason,
      durationMinutes,
      expiresAtMs: durationMinutes ? Date.now() + durationMinutes * 60000 : undefined,
      permanent: infractionType === 'Ban',
      moderator: botUser,
    });

    // Apply the action
    switch (infractionType) {
      case 'Mute':
        await member.timeout(durationMinutes * 60 * 1000, reason);
        logger.info('[EscalationManager] User muted (escalation)', {
          userId: user.id,
          durationMinutes
        });
        break;

      case 'Kick':
        await member.kick(reason);
        logger.info('[EscalationManager] User kicked (escalation)', { userId: user.id });
        break;

      case 'Ban':
        await (member ? member.ban({ reason }) : guild.members.ban(user.id, { reason }));
        logger.info('[EscalationManager] User banned (escalation)', { userId: user.id });
        break;

      case 'Warn':
        // A warning is the recorded infraction plus the DM above; there is no Discord-side action.
        logger.info('[EscalationManager] User warned (escalation)', { userId: user.id });
        break;
    }

    // Post to mod log
    const [configRows] = await pool.execute(
      'SELECT mod_log_channel_id FROM moderation_config WHERE guild_id = ?',
      [guild.id]
    );

    const config = configRows[0];

    // Server log; the mod-log embed below goes to mod_log_channel_id, so it is not repeated there.
    void logFeatureEvent(() => (guild), 'moderation.escalation', () => ({
      title: '📈 Escalation Triggered',
      fields: [
        ['Member', userLabel(user)],
        ['Action', rule.action.toUpperCase()],
        ['Duration', describeMinutes(durationMinutes) || null],
        ['Rule', `${rule.infraction_count} infractions in ${rule.time_period_hours} hours`],
        ['Case', String(caseNumber)],
        ['Moderator', userLabel(botUser)],
        ['Reason', reason, false],
      ],
      avoidChannelIds: [config?.mod_log_channel_id],
    }));

    if (!config || !config.mod_log_channel_id) {
      logger.debug('[EscalationManager] No mod log channel configured');
      return;
    }

    const logChannel = await guild.channels.fetch(config.mod_log_channel_id).catch(() => null);
    if (!logChannel || !logChannel.isTextBased()) {
      logger.debug('[EscalationManager] Mod log channel not found or not text-based');
      return;
    }

    const logEmbed = new EmbedBuilder()
      .setColor(themeColor(guild.id, 'danger'))
      .setAuthor({ name: 'Automated Moderation · Escalation rule triggered' })
      .setTitle(caseTitle(caseNumber, infractionType, user.tag || user.username))
      .addFields(
        { name: 'User', value: `${user.tag} (${user.id})` },
        {
          name: 'Action Taken',
          value: `${rule.action.toUpperCase()}${durationMinutes ? ` (${durationMinutes}m)` : ''}`
        },
        {
          name: 'Trigger',
          value: `Reached ${rule.infraction_count} infractions in ${rule.time_period_hours} hours.`
        },
        { name: 'Case', value: String(caseNumber) }
      )
      .setTimestamp();

    await logChannel.send({ embeds: [logEmbed] });

  } catch (error) {
    logger.error('[EscalationManager] Failed to apply escalation action', {
      error: error.message,
      stack: error.stack,
      userId: user.id,
      action: rule.action
    });
  }
}
