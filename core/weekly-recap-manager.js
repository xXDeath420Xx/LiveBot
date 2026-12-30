/**
 * Weekly Recap — per-server digest of the last 7 days.
 *
 * Posts a single embed to the configured channel:
 *   - total messages + daily average
 *   - active members (sent >= 1 message in the window)
 *   - new members (guildMemberAdd events in the window), and who invited the most of them
 *   - top 5 channels by message volume
 *   - top 5 members by message volume
 *   - moderation summary (infractions logged, bans / kicks / timeouts)
 *   - stream highlights (count of unique streamers who went live)
 *
 * All data sourced from existing tables — no new schema beyond weekly_recap_config.
 * Opt-in per guild: the Weekly recap page (core/feature-config-spec.js 'weekly-recap') or `/weekly-recap enable|disable`
 * (commands/admin/weekly-recap.js, only in servers it is switched on for). Day and hour are in the server's timezone
 * (core/recap-schedule.js).
 *
 * Called by jobs/weekly-recap-scheduler.js on a 60-min cron; the scheduler decides which
 * guilds are due and calls `postRecapIfDue(guildId)` for each.
 */
import { recapAction, WEEK_MS } from './recap-schedule.js';
import { themeColor } from './guild-theme.js';
import { resolveZone } from './insights/insights-logic.js';
import { getGuildTimezone } from '../utils/guild-timezone.js';
import { EmbedBuilder } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import botManager from './bot-manager.js';
import { leaderboardOptOutClause } from './privacy-settings.js';
import { loadInviters, invitersLine } from './inviters.js';
import { channelIn, noteNoChannel } from '../utils/guild-channel.js';

const LOG = '[WeeklyRecap]';

/** A 1–2 sentence human summary of the week's numbers from the LOCAL models (the owner's PC, then server2).
 *  Returns null on any failure — the recap just doesn't include the AI field.
 *  It used to ask Google Gemini on a schedule, for every server with the recap on, without anyone agreeing to send
 *  server data to Google (audit 2026-11-22): local only now, nothing billed, nothing leaves the owner's machines. */
const RECAP_OLLAMA = process.env.WEEKLY_RECAP_OLLAMA || 'http://127.0.0.1:11434#qwen3.6:35b-a3b,http://127.0.0.1:11435#qwen2.5:7b';
async function aiRecapSummary(statSnapshot) {
    const prompt = `Write ONE sentence (max 40 words) summarising this Discord server's week in plain English. Be concrete, upbeat, and NEVER make up numbers — only use what's in the data.\n\nDATA (JSON): ${JSON.stringify(statSnapshot).slice(0, 2000)}\n\nSENTENCE:`;
    for (const entry of RECAP_OLLAMA.split(',').map(s => s.trim()).filter(Boolean)) {
        const [url, model = 'qwen2.5:7b'] = entry.split('#');
        try {
            const res = await fetch(`${url.replace(/\/+$/, '')}/api/generate`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model, prompt, stream: false, think: false, options: { temperature: 0.4, num_predict: 120 } }),
                signal: AbortSignal.timeout(45_000),
            });
            if (!res.ok) continue;
            const body = await res.json();
            const text = String(body?.response || '').trim();
            if (text) return text.slice(0, 300);
        } catch { /* next endpoint */ }
    }
    return null;
}

/**
 * A recap count that could not be read is logged and shown as 0 (the recap still posts). Before
 * 2026-11-18 these queries named columns the tables do not have and the errors were swallowed, so
 * new members and moderation were always 0 (register H-301).
 */
function countFailed(what, guildId, fallback) {
    return (e) => {
        logger.warn(`[WeeklyRecap] ${what} count failed for guild ${guildId}: ${e.message}`);
        return [[fallback]];
    };
}

/** How a number compares with the week before: a share when there is enough to compare, else last week's number. */
export function change(now, before) {
    if (!before) return '';
    if (before < 20) return ` (${before} the week before)`;
    const p = Math.round(((now - before) / before) * 100);
    return p === 0 ? ' (as many as the week before)' : ` (${Math.abs(p)}% ${p > 0 ? 'more' : 'less'} than the week before)`;
}

/** Infraction types the Moderation line counts (infractions.type; timeouts are recorded as Mute). */
const AUTOMATIC_INFRACTIONS = ['AdaptiveSpam', 'AntiSpam', 'SelfbotDetection', 'RaidDetection'];

/** Build the digest payload for a guild. Returns an EmbedBuilder or null if there's nothing
 *  worth posting (zero activity + zero moderation). sentence: false leaves out the AI's sentence, which can take a minute. */
export async function buildRecap(guildId, windowFrom, scheduledAt, { sentence = true } = {}) {
    const fromStr = windowFrom.toISOString().slice(0, 10);
    const toStr = scheduledAt.toISOString().slice(0, 10);

    const [[totals]] = await pool.execute(
        `SELECT SUM(message_count) AS messages,
                COUNT(DISTINCT user_id) AS active_members
           FROM message_stats
          WHERE guild_id = ? AND stat_date >= ? AND stat_date < ?`,
        [String(guildId), fromStr, toStr]);
    const [[earlier]] = await pool.execute(
        `SELECT SUM(message_count) AS week_before FROM message_stats WHERE guild_id = ? AND stat_date >= ? AND stat_date < ?`,
        [String(guildId), new Date(windowFrom.getTime() - WEEK_MS).toISOString().slice(0, 10), fromStr]);
    const totalMessages = Number(totals?.messages) || 0;
    const activeMembers = Number(totals?.active_members) || 0;
    const dailyAvg = Math.round(totalMessages / 7);

    // Every join is recorded in member_join_history (events/guildMemberAdd.js, core/join-history.js),
    // whatever the server's logging settings. Someone who left and came back counts once; bots do not count.
    const [[newMemberRow]] = await pool.execute(
        `SELECT COUNT(DISTINCT IF(joined_at >= ?, user_id, NULL)) AS cnt, COUNT(DISTINCT IF(joined_at < ?, user_id, NULL)) AS week_before
           FROM member_join_history
          WHERE guild_id = ? AND joined_at >= ? AND joined_at < ? AND COALESCE(was_bot_user, 0) = 0`,
        [windowFrom, windowFrom, String(guildId), new Date(windowFrom.getTime() - WEEK_MS), scheduledAt]).catch(countFailed('new member', guildId, { cnt: 0, week_before: 0 }));
    const newMembers = Number(newMemberRow?.cnt) || 0;

    const [topChannels] = await pool.execute(
        `SELECT channel_id, SUM(message_count) AS c FROM message_stats
          WHERE guild_id = ? AND stat_date >= ? AND stat_date < ?
          GROUP BY channel_id ORDER BY c DESC LIMIT 5`,
        [String(guildId), fromStr, toStr]);
    const [topMembers] = await pool.execute(
        `SELECT user_id, SUM(message_count) AS c FROM message_stats
          WHERE guild_id = ? AND stat_date >= ? AND stat_date < ? AND ${leaderboardOptOutClause()}
          GROUP BY user_id ORDER BY c DESC LIMIT 5`,
        [String(guildId), fromStr, toStr]);

    // infractions.type is Ban / Kick / Mute (a timeout) / Warn for moderator actions; automod and
    // anti-raid entries are counted separately so B/K/T/W add up to the total.
    const [[modCounts]] = await pool.execute(
        `SELECT SUM(type IN ('Ban', 'Kick', 'Mute', 'Warn')) AS total,
                SUM(type = 'Ban') AS bans,
                SUM(type = 'Kick') AS kicks,
                SUM(type = 'Mute') AS timeouts,
                SUM(type = 'Warn') AS warns,
                SUM(type IN (${AUTOMATIC_INFRACTIONS.map(() => '?').join(', ')})) AS automatic
           FROM infractions WHERE guild_id = ? AND created_at >= ?`,
        [...AUTOMATIC_INFRACTIONS, String(guildId), windowFrom])
        .catch(countFailed('moderation', guildId, { total: 0, bans: 0, kicks: 0, timeouts: 0, warns: 0, automatic: 0 }));

    const [[streamRow]] = await pool.execute(
        `SELECT COUNT(DISTINCT u.streamer_id) AS unique_streamers,
                COUNT(*) AS sessions
           FROM stream_uptime u
          WHERE u.stream_start >= ?
            AND EXISTS (SELECT 1 FROM subscriptions s
                         WHERE s.streamer_id = u.streamer_id AND s.guild_id = ? AND s.departed_at IS NULL)`,
        [windowFrom, String(guildId)]).catch((e) => { logger.warn(`[WeeklyRecap] stream count failed: ${e.message}`); return [[{ unique_streamers: 0, sessions: 0 }]]; });

    // Nothing to say? Skip rather than spam a dead-air embed.
    if (totalMessages === 0 && newMembers === 0 && !Number(modCounts?.total) && !Number(modCounts?.automatic) && !Number(streamRow?.sessions)) {
        return null;
    }

    const guild = newMembers ? (globalThis.botManager ?? botManager).getClientForGuild(String(guildId))?.guilds?.cache.get(String(guildId)) : null;
    const invitedBy = guild ? await loadInviters(guild, { from: windowFrom, to: scheduledAt }).then(invitersLine)
        .catch((e) => { logger.warn(`[WeeklyRecap] inviters failed for guild ${guildId}: ${e.message}`); return ''; }) : '';

    const fmt = n => { try { return new Intl.NumberFormat('en-US').format(Number(n) || 0); } catch { return String(n); } };
    const channelList = topChannels.map((r, i) => `${i + 1}. <#${r.channel_id}> — ${fmt(r.c)}`).join('\n') || '—';
    const memberList  = topMembers.map((r, i) => `${i + 1}. <@${r.user_id}> — ${fmt(r.c)}`).join('\n') || '—';

    const automaticLine = Number(modCounts?.automatic) > 0 ? ` · ${fmt(modCounts.automatic)} by automod` : '';
    const modTotal = Number(modCounts?.total) || 0;
    const modSummary = modTotal > 0
        ? `${fmt(modTotal)} action${modTotal === 1 ? '' : 's'} — ${fmt(modCounts.bans)}B / ${fmt(modCounts.kicks)}K / ${fmt(modCounts.timeouts)}T / ${fmt(modCounts.warns)}W${automaticLine}`
        : (automaticLine ? `No moderator actions${automaticLine}` : 'No moderation actions — quiet week');
    const streamSummary = Number(streamRow?.sessions) > 0
        ? `${fmt(streamRow.unique_streamers)} streamer(s) · ${fmt(streamRow.sessions)} session(s)`
        : 'No streams tracked';

    const embed = new EmbedBuilder()
        .setColor(themeColor(String(guildId), 'primary'))
        .setTitle('Weekly recap')
        .setDescription(`Activity from **${fromStr}** to **${toStr}** (UTC).`)
        .addFields(
            { name: 'Messages',       value: `${fmt(totalMessages)} total · ${fmt(dailyAvg)}/day${change(totalMessages, Number(earlier?.week_before) || 0)}`, inline: true },
            { name: 'Active members', value: fmt(activeMembers), inline: true },
            { name: 'New members',    value: `${fmt(newMembers)}${change(newMembers, Number(newMemberRow?.week_before) || 0)}`, inline: true },
            ...(invitedBy ? [{ name: 'Who invited them', value: invitedBy, inline: false }] : []),
            { name: 'Top channels',   value: channelList, inline: false },
            { name: 'Top members',    value: memberList, inline: false },
            { name: 'Moderation',     value: modSummary, inline: false },
            { name: 'Streams',        value: streamSummary, inline: false },
        )
        .setFooter({ text: 'CertiFried Weekly Recap' })
        .setTimestamp();

    // AI summary field (P3.6). Best-effort: silently omitted on any failure, including
    // Gemini being unavailable or GOOGLE_API_KEY unset. Reuses the same numbers the
    // numeric fields are built from so the sentence cannot drift from what the embed shows.
    try {
        const snapshot = {
            window: { from: fromStr, to: toStr },
            messages: totalMessages, daily_avg: dailyAvg,
            active_members: activeMembers, new_members: newMembers,
            top_channel_counts: topChannels.map(r => Number(r.c)),
            top_member_counts: topMembers.map(r => Number(r.c)),
            moderation: { total: Number(modCounts?.total || 0), bans: Number(modCounts?.bans || 0), kicks: Number(modCounts?.kicks || 0), timeouts: Number(modCounts?.timeouts || 0), warns: Number(modCounts?.warns || 0), automod: Number(modCounts?.automatic || 0) },
            streams: { unique: Number(streamRow?.unique_streamers || 0), sessions: Number(streamRow?.sessions || 0) },
        };
        const ai = sentence ? await aiRecapSummary(snapshot) : null;
        if (ai) embed.addFields({ name: 'The week in one sentence', value: ai, inline: false });
    } catch { /* non-fatal */ }

    return embed;
}

const recapZone = async (guildId) => resolveZone(await getGuildTimezone(guildId).catch(() => null));

/** Decide if `guildId` is due for a recap and post one if so. Marks last_posted_at on success
 *  so the next scheduler tick doesn't double-post. `now`: post the last seven days at once and leave the schedule alone.
 *  `sentence`: as in buildRecap.
 */
export async function postRecapIfDue(guildId, { now = false, sentence = true } = {}) {
    const [rows] = await pool.execute(
        `SELECT guild_id, channel_id, enabled, day_of_week, hour, last_posted_at
           FROM weekly_recap_config WHERE guild_id = ? AND enabled = 1`,
        [String(guildId)]);
    if (!rows.length) return { posted: false, reason: 'not_configured' };
    const cfg = rows[0];

    const todo = now ? { action: 'post', due: Date.now() } : recapAction(cfg, await recapZone(guildId));
    if (todo.action === 'wait') return { posted: false, reason: 'already_posted_this_week' };
    const scheduledAt = new Date(todo.due);
    const windowFrom = new Date(todo.due - WEEK_MS);
    const done = async () => { if (!now) await pool.execute('UPDATE weekly_recap_config SET last_posted_at = ? WHERE guild_id = ?', [scheduledAt, cfg.guild_id]); };
    // Just switched on or rescheduled: the first one goes out on the day that was picked, not within the hour.
    if (todo.action === 'start') { await done(); return { posted: false, reason: 'first_post_scheduled' }; }

    const client = (globalThis.botManager ?? botManager).getClientForGuild(cfg.guild_id);
    if (!client) return { posted: false, reason: 'no_client' };
    const channel = await channelIn(client, cfg.guild_id, cfg.channel_id);
    if (!channel) { noteNoChannel(cfg.guild_id, cfg.channel_id, 'the weekly recap'); return { posted: false, reason: 'channel_unreachable' }; }

    const embed = await buildRecap(cfg.guild_id, windowFrom, scheduledAt, { sentence });
    if (!embed) {
        // Still mark posted — nothing worth saying this week; don't re-check every hour.
        await done().catch(() => {});
        return { posted: false, reason: 'nothing_to_say' };
    }

    try {
        await channel.send({ embeds: [embed] });
        await done();
        logger.info(`${LOG} posted recap in ${cfg.guild_id} → ${cfg.channel_id}`);
        return { posted: true };
    } catch (err) {
        logger.warn(`${LOG} post failed`, { guildId: cfg.guild_id, err: err.message });
        return { posted: false, reason: 'send_failed', error: err.message };
    }
}

/** Called by the scheduler every hour. Walks all enabled guild configs. */
export async function runRecapCycle() {
    try {
        const [rows] = await pool.execute(
            `SELECT guild_id FROM weekly_recap_config WHERE enabled = 1`);
        if (!rows.length) return;
        logger.info(`${LOG} cycle: ${rows.length} enabled guild(s)`);
        for (const r of rows) {
            await postRecapIfDue(r.guild_id).catch(err =>
                logger.warn(`${LOG} postRecapIfDue failed for ${r.guild_id}`, { err: err.message }));
        }
    } catch (err) {
        logger.error(`${LOG} runRecapCycle failed`, { err: err.message });
    }
}

export default { postRecapIfDue, runRecapCycle };

/** The next post, for "saved" messages: Discord's own timestamp, or plain text with the server's timezone. */
export async function nextRecap(guildId, config) {
    const zone = await recapZone(guildId);
    const { next } = recapAction(config, zone);
    const text = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: zone.tz })
        .format(new Date(next + (zone.kind === 'offset' ? zone.offsetMs : 0)));
    return { at: next, text: `${text} (${zone.label})`, discord: `<t:${Math.floor(next / 1000)}:F>` };
}

/** Forget what was posted, so a changed day or a switch back on starts with the next slot instead of posting at once. */
export async function restartRecapSchedule(guildId) {
    await pool.execute('UPDATE weekly_recap_config SET last_posted_at = NULL WHERE guild_id = ?', [String(guildId)]);
}
