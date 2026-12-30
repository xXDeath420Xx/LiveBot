/*
 * Erase a departed member's traces from a server.
 *
 * What this is for: a server that promises "when you leave, your data goes", or that has to honour
 * an erasure request. It reads every readable channel and removes messages belonging to people who
 * are no longer members. This file reads and deletes; the jobs around it are core/member-erase.js.
 *
 * WHAT IT DELIBERATELY WILL NOT DO
 *
 * 1. Moderation and ban records are exempt by default. Erasing someone's chat is data hygiene;
 *    erasing WHY they were banned destroys the only record staff have for spotting ban evasion, and
 *    on a server with 185 bans that is not a footnote. `exempt_mod_logs = 0` turns it off, and the
 *    owner has to choose that deliberately. The threads of an exempt channel are exempt with it.
 *
 * 2. Nothing is deleted without being archived first, into `takeover_archived_messages`, unless the
 *    server switched that off. Message deletion is irreversible and Discord offers no undo; the
 *    archive is the receipt. If archiving fails, the delete does not happen. The copy is deleted
 *    after 30 days (migration 687, jobs/retention-sweeper.js), or nothing would ever be erased.
 *
 * 3. A member inside the grace window is skipped. Somebody who leaves and rejoins within minutes —
 *    a reconnect, a mis-click, a kick that is immediately reversed — should not have their history
 *    shredded in between.
 *
 * 4. Somebody else's message stays, also when it mentions the person, unless the server chose that
 *    (`include_mentions`): it is not theirs. So does a bot's post that names somebody else too, a
 *    giveaway result or a leaderboard. A webhook's post may be a member's words under another name.
 *
 * An erased message is not written to the server's delete log, which would put name and text back
 * into a channel (events/messageDelete.js asks wasErased), and the bot's own stored copy of it goes
 * too.
 *
 * WHAT IT CANNOT DO, and the caller should say so rather than imply otherwise:
 *   • Discord's own guild audit log keeps 45 days and no bot can purge it.
 *   • Messages older than 14 days cannot be bulk-deleted; each is a separate rate-limited call. A
 *     large backfill is therefore slow by construction, not by choice.
 *   • Anything in a channel we cannot read is invisible to this, and is reported as such.
 */
import { ChannelType, Constants, MessageType } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { forgetMessages } from '../utils/message-cache.js';
import { everyone } from './all-members.js';
import { purgeMessageEvidenceCache } from './evidence-capture.js';
import { channelName, isHiddenChannel } from './hidden-channels.js';
import { LOG_CHANNEL_GROUPS } from './logs-setup-plan.js';

/** Discord refuses bulk delete for anything older than this. Past it, one call per message. */
const BULK_LIMIT_MS = 14 * 24 * 60 * 60 * 1000;

/** Channels that look like a moderation or ban record. Exempt unless the owner says otherwise. */
const MOD_LOG_RE = /\b(mod|admin|ban|kick|warn|case|infract|audit|punish|discipline)\b|mod-?log|admin-?log/i;

export const DEFAULTS = Object.freeze({
  enabled: 0, on_leave: 1, on_kick: 1, on_ban: 1,
  include_mentions: 0, exempt_mod_logs: 1, archive_before: 1, grace_minutes: 5,
});

export async function getConfig(guildId) {
  const [[row]] = await pool.execute('SELECT * FROM member_purge_config WHERE guild_id = ?', [guildId]);
  return row ?? { guild_id: guildId, ...DEFAULTS, exempt_channels: null };
}

export async function setConfig(guildId, patch) {
  const cur = await getConfig(guildId);
  const next = { ...cur, ...patch };
  await pool.execute(
    `INSERT INTO member_purge_config
       (guild_id, enabled, on_leave, on_kick, on_ban, include_mentions, exempt_mod_logs,
        exempt_channels, archive_before, grace_minutes)
     VALUES (?,?,?,?,?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE enabled=VALUES(enabled), on_leave=VALUES(on_leave), on_kick=VALUES(on_kick),
       on_ban=VALUES(on_ban), include_mentions=VALUES(include_mentions), exempt_mod_logs=VALUES(exempt_mod_logs),
       exempt_channels=VALUES(exempt_channels), archive_before=VALUES(archive_before),
       grace_minutes=VALUES(grace_minutes)`,
    [guildId, next.enabled ? 1 : 0, next.on_leave ? 1 : 0, next.on_kick ? 1 : 0, next.on_ban ? 1 : 0,
      next.include_mentions ? 1 : 0, next.exempt_mod_logs ? 1 : 0,
      next.exempt_channels ?? null, next.archive_before ? 1 : 0, Number(next.grace_minutes) || 0]);
  return next;
}

/** The channels a server chose to leave alone, as ids. */
export const exemptIds = (config) => String(config?.exempt_channels ?? '').split(',').map(s => s.trim()).filter(Boolean);

/** A forum or media channel has no messages of its own: its posts are threads. */
const isForum = (c) => c.type === ChannelType.GuildForum || c.type === ChannelType.GuildMedia;

/** Settings that say where bans, cases, alerts, evidence and tickets are written: [table, column]. */
const RECORDS = Object.freeze([
  ['moderation_config', 'mod_log_channel_id'], ['ban_request_config', 'request_channel_id'], ['logging_config', 'evidence_channel_id'], ['ticket_config', 'log_channel_id'],
  ['anti_nuke_config', 'alert_channel_id'], ['phishing_config', 'alert_channel_id'], ['phishing_config', 'threat_channel_id'], ['raid_detection_config', 'alert_channel_id'],
  ['global_ban_config', 'alert_channel_id'], ['adaptive_spam_config', 'alert_channel_id'], ['selfbot_detection_config', 'alert_channel_id'],
]);

/** The channels this server's settings send its moderation records to, whatever they are called. */
async function recordChannels(guildId) {
  const read = async (sql, params) => {
    try { return (await pool.execute(sql, params))[0]; } catch (err) {
      if (err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR') return [];
      throw err;   // not knowing where the records are must never end in erasing them
    }
  };
  const ids = new Set();
  for (const [table, column] of RECORDS) for (const row of await read(`SELECT ${column} AS id FROM ${table} WHERE guild_id = ?`, [guildId])) ids.add(row.id);
  // A moderation event goes to a channel of its own, or else to the default log channel (core/log-manager.js resolveLogTarget).
  const [log] = await read('SELECT log_channel_id AS id FROM logging_config WHERE guild_id = ?', [guildId]);
  const events = LOG_CHANNEL_GROUPS['cf-mod-log'];
  const routes = new Map((await read(`SELECT event_type, log_channel_id AS id FROM log_event_config WHERE guild_id = ? AND log_channel_id IS NOT NULL AND event_type IN (${events.map(() => '?').join(', ')})`, [guildId, ...events]))
    .map(r => [r.event_type, r.id]));
  for (const event of events) ids.add(routes.get(event) ?? log?.id);
  return ids;
}

/**
 * The channels a purge may touch, and the ones it must not.
 *
 * Exemption is by NAME and by the server's own settings: a channel they send moderation events to is
 * a mod log whatever it is called. A thread goes with the channel it hangs under, so an exempt
 * channel's threads are not touched either (and are not listed one by one).
 */
export async function channelScope(guild, config) {
  const explicit = new Set(exemptIds(config));
  const modRouted = config.exempt_mod_logs ? await recordChannels(guild.id) : new Set();

  /** Why this channel stays as it is, or null: { kind, why } */
  const spared = (c) => {
    if (isHiddenChannel(c)) return { kind: 'hidden', why: 'the bot cannot see it' };
    const perms = c.permissionsFor?.(guild.members.me);
    if (!perms?.has('ViewChannel') || !perms?.has('ReadMessageHistory')) return { kind: 'unreadable', why: 'cannot read it' };
    if (explicit.has(c.id)) return { kind: 'chosen', why: 'exempted by the owner' };
    if (config.exempt_mod_logs && (modRouted.has(c.id) || MOD_LOG_RE.test(c.name))) return { kind: 'record', why: 'moderation record — exempt' };
    if (!perms.has('ManageMessages')) return { kind: 'locked', why: 'no Manage Messages — cannot delete here' };
    return null;
  };

  const usable = [], skipped = [];
  for (const c of guild.channels.cache.values()) {
    if (!isForum(c) && !c.isTextBased?.()) continue;
    const thread = !!c.isThread?.();
    const why = spared(c) ?? (thread && c.parent ? spared(c.parent) : null);
    if (!why) usable.push(c);
    else if (!thread) skipped.push({ id: c.id, name: why.kind === 'hidden' ? channelName(c) : c.name, hidden: why.kind === 'hidden', ...why });
  }
  // Closed private threads are only listed for somebody with Manage Threads: said, because nothing else would tell.
  const blind = usable.filter(c => c.type === ChannelType.GuildText && !c.permissionsFor?.(guild.members.me)?.has('ManageThreads')).map(c => c.name);
  return { usable, skipped, blind };
}

/**
 * Discord says no to this one channel or message: no access, gone, not possible. Anything else (no answer, signed out) is not about it:
 * then the whole job stops where it is, instead of taking a channel it could not read for one that is done.
 */
const saysNo = (err) => err?.status >= 400 && err.status < 500 && ![401, 429].includes(err.status);

/** Discord did not let us read something: the name goes on the list of channels that were not read to the end. */
function refused(room, err, unread) {
  if (!saysNo(err)) throw err;
  logger.warn(`[MemberPurge] could not read #${room.name}: ${err.message}`);
  if (!unread.includes(room.name)) unread.push(room.name);
  return null;
}

/**
 * Where the messages of a channel are: in the channel itself, and in its archived threads (every closed forum post is one). Messages in
 * an archived thread can still be deleted. Active threads are in the channel list already.
 */
async function* roomsOf(channel, seen, signal, unread) {
  if (channel.isTextBased?.() && !seen.has(channel.id)) { seen.add(channel.id); yield channel; }
  if (channel.isThread?.() || typeof channel.threads?.fetchArchived !== 'function') return;
  const all = channel.permissionsFor?.(channel.guild?.members?.me)?.has('ManageThreads');
  for (const type of channel.type === ChannelType.GuildText && all ? ['public', 'private'] : ['public']) {
    let before = null;
    for (;;) {
      if (signal?.cancelled) return;
      const page = await channel.threads.fetchArchived({ type, fetchAll: type === 'private', limit: 100, ...(before && { before }) }, false).catch(err => refused(channel, err, unread));
      if (!page?.threads?.size) break;
      for (const thread of page.threads.values()) {
        if (seen.has(thread.id)) continue;
        seen.add(thread.id);
        yield thread;
      }
      const last = page.threads.last().archivedAt;
      if (!page.hasMore || !last || (before && last >= before)) break;
      before = last;
    }
  }
}

/** One page of messages, the newest first. Not kept in memory: a scan reads years of them. */
const pageOf = (room, before, unread) => room.messages.fetch({ limit: 100, cache: false, ...(before && { before }) }).catch(err => refused(room, err, unread));

/**
 * Names that are not names.
 *
 * These are single words a log embed uses as a FIELD LABEL, not as somebody's handle — an embed here
 * reads `… | User | fennel (100…) | Channel | general`. If a departed member's
 * username were literally "User", matching it by name would hit every log entry in the server.
 *
 * "Deleted User" is deliberately NOT in this list. It is two words, so it does not collide with a
 * field label, and it only ever appears where an account was already deleted when the entry was
 * written — which is exactly the trace that should be cleaned up. Its own records still match by id
 * as well; this only governs the name path.
 */
const GENERIC_NAMES = /^(unknown[ _-]?user|unknown|user|member|someone|none|n\/a)$/i;

/** Every word an embed carries, flattened — a log entry keeps its subject in here, not in `content`. The bot's newer posts keep it in components. */
function embedText(msg) {
  const parts = [];
  for (const e of msg.embeds ?? []) {
    parts.push(e.title, e.description, e.author?.name, e.footer?.text, e.url);
    for (const f of e.fields ?? []) parts.push(f.name, f.value);
  }
  const said = (list) => (list ?? []).flatMap(c => [c.content, ...said(c.components)]);
  return [...parts, ...said(msg.components)].filter(Boolean).join('\n');
}

/** The names worth looking for in embeds, each with its pattern: only as a word of its own, because names are not unique. */
const namePatterns = (targets) => [...targets].filter(([, name]) => name && name.length >= 3 && !GENERIC_NAMES.test(name))
  .map(([id, name]) => ({ id, lower: name.toLowerCase(), re: new RegExp(`(^|[^a-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9_]|$)`, 'i') }));

/** Nobody can delete these: a thread's pointer to the message it was started from, for one. */
const UNDELETABLE = new Set(Constants.UndeletableMessageTypes);

/**
 * Posts under the name of a proxy member (core/proxy): a webhook sent them, but the words are a member's. message id -> user id, for the 90
 * days this is known.
 */
async function repostsIn(guildId) {
  const [rows] = await pool.execute('SELECT message_id, user_id FROM proxy_messages WHERE guild_id = ?', [guildId]);
  return new Map(rows.map(r => [String(r.message_id), String(r.user_id)]));
}

/**
 * Does this message belong to, or name, one of the users we are purging? Answers [why, whose] or null:
 *
 *   author   they wrote it
 *   record   a bot posted it about them and nobody else: a log entry, a level-up, a welcome
 *   mention  somebody else wrote it and mentions them, or a bot's post names others too; only with `include_mentions`
 *   named    a bot's embed has their name; only with `include_mentions`, because names are not unique
 *
 * `targets` is a Map of id -> username, not a bare id set, and that matters for the whole point of
 * scanning logs. A moderation or join/leave log entry ABOUT somebody is a message posted BY A BOT,
 * with the person named inside an embed — so an author check never fires and a `content` check
 * never fires either, because the content is empty. Scanning five years of log channels while
 * looking only at author and content is pure cost for no result, which is exactly what it was doing.
 */
function matches(msg, targets, { mentions, names, reposts, records }) {
  if (UNDELETABLE.has(msg.type)) return null;
  // AutoMod's alert to the staff has the member it stopped as its author. It is a record, not a message of theirs.
  const alert = msg.type === MessageType.AutoModerationAction;
  if (alert && records) return null;
  const writer = reposts.get(msg.id) ?? msg.author?.id;
  if (targets.has(writer)) return [alert ? 'record' : 'author', writer];

  const idsIn = (text) => [...text.matchAll(/\d{17,20}/g)].map(([id]) => id);
  const content = msg.content ?? '', embeds = embedText(msg);
  // A bot's own words are what it posts in its own name. A webhook may be passing on what a member wrote (proxy members, other bots that do
  // the same, bridges), so of a webhook only our own embeds count: the log posts them.
  const own = msg.webhookId ? (msg.applicationId === (msg.client?.application?.id ?? msg.client?.user?.id) && !reposts.has(msg.id) ? embeds : '') : msg.author?.bot ? `${content}\n${embeds}` : '';
  const about = own && idsIn(own).find(id => targets.has(id));
  if (about && (mentions || ![...own.matchAll(/<@!?(\d{17,20})>/g)].some(([, id]) => !targets.has(id)))) return ['record', about];
  if (!mentions) return null;   // somebody else's words, or about somebody else too

  // The id, wherever it appears: a mention, an embed footer, a "User ID: 123" field. An id is exact. A reply mentions without writing it.
  const mentioned = idsIn(`${content}\n${embeds}`).find(id => targets.has(id)) ?? msg.mentions?.users?.find?.(u => targets.has(u.id))?.id;
  if (mentioned) return ['mention', mentioned];

  if (embeds && (msg.author?.bot || msg.webhookId)) {
    const lower = embeds.toLowerCase();
    const hit = names.find(n => lower.includes(n.lower) && n.re.test(embeds));
    if (hit) return ['named', hit.id];
  }
  return null;
}

/** Keep the receipt. A delete that was never archived does not happen. */
async function archive(guildId, msg, jobId) {
  // Of a picture or file only the name: the copy is for reading, and the link Discord gives us ends within a day.
  const text = [msg.content || (msg.components?.length ? embedText({ components: msg.components }) : ''), ...[...(msg.attachments?.values?.() ?? [])].map(a => `[file: ${a.name}]`)].filter(Boolean).join('\n');
  const row = [guildId, msg.channelId, msg.id, msg.author?.id ?? null, msg.author?.username ?? null,
    text, JSON.stringify(msg.embeds ?? []), JSON.stringify([])];
  const columns = 'guild_id, channel_id, message_id, author_id, author_name, content, embeds, reactions';
  try {
    // The job's number marks the copy as one of an erase, which goes after 30 days; a copy from replacing another bot stays.
    await pool.execute(`INSERT INTO takeover_archived_messages (${columns}, purge_job_id) VALUES (?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id = id`, [...row, jobId ?? 0]);
  } catch (err) {
    if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;   // before migration 687
    await pool.execute(`INSERT INTO takeover_archived_messages (${columns}) VALUES (?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id = id`, row);
  }
}

/** Messages this process is erasing, so that their deletion is not logged like somebody else's. */
const erased = new Map();
const ERASED_FOR_MS = 10 * 60_000;
export function wasErased(messageId) {
  const at = erased.get(String(messageId));
  return !!at && Date.now() - at < ERASED_FOR_MS;
}
function markErased(messageId) {
  erased.set(String(messageId), Date.now());
  if (erased.size > 5000) for (const [id, at] of erased) if (Date.now() - at > ERASED_FOR_MS) erased.delete(id);
}

/** What the bot keeps about these messages itself: the copy for the delete log, its versions, pictures, and who sent a repost. Best effort. */
async function forgetCopies(messageIds) {
  if (!messageIds.length) return;
  await pool.execute(`DELETE FROM proxy_messages WHERE message_id IN (${messageIds.map(() => '?').join(', ')})`, messageIds).catch(err => logger.warn(`[MemberPurge] stored senders not removed: ${err.message}`));
  await purgeMessageEvidenceCache(messageIds).catch(err => logger.warn(`[MemberPurge] stored pictures not removed: ${err.message}`));
  await forgetMessages(messageIds).catch(err => logger.warn(`[MemberPurge] stored copies not removed: ${err.message}`));
}

/**
 * Walk every in-scope channel and act on matching messages.
 *
 * `dryRun` reads and counts and touches nothing — and it is the default everywhere, because the
 * live version of this is not reversible.
 *
 * `until` (ms) leaves newer messages alone and `only` (channel ids) every other channel: an erase
 * takes what its count showed and nothing that came later.
 */
export async function run(guild, targets, {
  dryRun = true, jobId = null, config = null, onProgress = null, signal = null, maxAgeDays = null,
  resumeFrom = null, carry = null, until = null, only = null,
} = {}) {
  const cfg = config ?? await getConfig(guild.id);
  // Accepts a Map(id -> name), or a plain list of ids when no names are known.
  const ids = targets instanceof Map ? targets : new Map([...targets].map(id => [String(id), null]));
  const rules = { mentions: !!cfg.include_mentions, records: !!cfg.exempt_mod_logs, names: cfg.include_mentions ? namePatterns(ids) : [], reposts: await repostsIn(guild.id) };
  const cutoff = maxAgeDays ? Date.now() - maxAgeDays * 86_400_000 : null;
  const scope = await channelScope(guild, cfg);
  // A thread goes with its channel: one that was closed at the count may be open by now.
  const usable = only ? scope.usable.filter(c => only.includes(c.id) || (c.isThread?.() && only.includes(c.parentId))) : scope.usable;

  // Channels this job already finished before it was interrupted. A full-history run is hours long
  // and gets restarted for reasons that have nothing to do with it; starting over each time means
  // never finishing.
  const done = new Set(resumeFrom ?? []);

  // Why each message matched. An exact id is certain; a username inside an embed is an inference,
  // and before deleting thirteen thousand messages somebody should be able to see the split.
  //
  // A resumed job carries the totals it had already reached. The per-channel loop writes these
  // straight over the job row, so starting them at zero would report a resumed run as having
  // deleted only what the LAST attempt deleted — eleven thousand messages that really are gone
  // silently unaccounted for, and a final report that understates what was destroyed. The same goes
  // for whose messages they are and in which channels.
  const stats = {
    found: carry?.found ?? 0, deleted: carry?.deleted ?? 0, failed: carry?.failed ?? 0,
    scanned: carry?.scanned ?? 0,
    byChannel: carry?.byChannel ?? [], byPerson: carry?.byPerson ?? new Map(), byReason: { author: 0, record: 0, mention: 0, named: 0, ...carry?.byReason },
    unread: carry?.unread ?? [], scope: usable.map(c => c.id), skipped: scope.skipped, blind: scope.blind, tooOldForBulk: 0, resumed: done.size,
  };
  if (jobId) {
    await pool.execute("UPDATE member_purge_jobs SET channels_total=?, phase='purge' WHERE id=?",
      [usable.length, jobId]);
  }

  const seen = new Set();
  for (const channel of usable) {
    if (signal?.cancelled) break;
    if (done.has(channel.id)) continue;
    let found = 0, deleted = 0, failed = 0, scanned = 0, reportedAt = 0;

    for await (const room of roomsOf(channel, seen, signal, stats.unread)) {
      let before, reachedCutoff = false;
      for (;;) {
        if (signal?.cancelled) break;
        const page = await pageOf(room, before, stats.unread);
        if (!page?.size) break;

        // Oldest-first within the page tells us when we have gone past the window.
        if (cutoff && page.last().createdTimestamp < cutoff) reachedCutoff = true;

        const gone = [];
        const note = (progress) => pool.execute(
          'UPDATE member_purge_jobs SET progress=?, messages_scanned=?, messages_found=?, messages_deleted=?, messages_failed=? WHERE id=?',
          [progress.slice(0, 190), stats.scanned, stats.found + found, stats.deleted + deleted, stats.failed + failed, jobId]).catch(() => {});
        try {
          for (const msg of page.values()) {
            if (signal?.cancelled) break;
            if (cutoff && msg.createdTimestamp < cutoff) continue;
            if (until && msg.createdTimestamp > until) continue;
            const [why, whose] = matches(msg, ids, rules) ?? [];
            if (!why) continue;
            stats.byReason[why] = (stats.byReason[why] ?? 0) + 1;
            stats.byPerson.set(whose, (stats.byPerson.get(whose) ?? 0) + 1);
            found++;
            if (dryRun) continue;

            if (cfg.archive_before) await archive(guild.id, msg, jobId);
            if (Date.now() - msg.createdTimestamp > BULK_LIMIT_MS) stats.tooOldForBulk++;
            markErased(msg.id);
            try {
              await room.messages.delete(msg.id);   // not msg.delete(): that one wants the thread in the cache, and a closed one is not
              gone.push(msg.id);
              deleted++;
            } catch (err) {
              if (!saysNo(err)) throw err;
              failed++;
              logger.warn(`[MemberPurge] could not delete ${msg.id} in #${room.name}: ${err.message}`);
            }
            // Discord's delete bucket is unforgiving on old messages; pace rather than get 429'd
            // into a stall that looks like a hang.
            await new Promise(r => setTimeout(r, 350));
          }
        } catch (err) {
          if (jobId) await note(`stopped in #${channel.name}`);   // with what is gone by now
          throw err;
        } finally {
          await forgetCopies(gone);
        }
        scanned += page.size;
        stats.scanned = (stats.scanned ?? 0) + page.size;

        // Every ~1000 messages, and after a page with deletions, measured against the last report rather than with a modulo.
        //
        // `scanned % 1000 === 0` only ever fires when the running total lands exactly on a multiple,
        // which holds while every page is a full 100 and breaks permanently the moment one is not —
        // the end of a channel, a gap, anything. After that the intra-channel updates stop for good
        // and the job looks frozen between channel boundaries, which is precisely what it did.
        if (jobId && (scanned - reportedAt >= 1000 || gone.length)) {
          reportedAt = scanned;
          await note(`${dryRun ? 'counting' : 'erasing'} #${channel.name} — ${scanned.toLocaleString('en-US')} read`);
        }

        before = page.last().id;
        if (page.size < 100) break;
        if (reachedCutoff) break;
      }
    }

    stats.found += found; stats.deleted += deleted; stats.failed += failed;
    if (found) stats.byChannel.push({ id: channel.id, channel: channel.name, found, deleted, failed });
    if (signal?.cancelled) break;   // this channel is not finished

    done.add(channel.id);
    if (jobId) {
      await pool.execute(
        `UPDATE member_purge_jobs SET channels_done=?, messages_found=?, messages_deleted=?,
           messages_failed=?, messages_scanned=?, progress=?, done_channels=? WHERE id=?`,
        [done.size, stats.found, stats.deleted, stats.failed, stats.scanned ?? 0,
          `${dryRun ? 'counted' : 'erased'} #${channel.name} (${done.size}/${usable.length})`.slice(0, 190),
          JSON.stringify([...done]), jobId]);
    }
    if (found) await onProgress?.(stats);
  }
  return stats;
}

/**
 * Everyone who has posted here and is no longer a member.
 *
 * Read from the guild's own history rather than from a member list, because the people this feature
 * is about are precisely the ones NOT on the member list any more.
 *
 * `resumeFrom` (channel ids) and `known` (Map id -> name) are what a search had done and found before
 * a restart. The one without the other would leave out whoever wrote only in the channels done.
 */
export async function findDeparted(guild, {
  config = null, onProgress = null, jobId = null, signal = null, maxAgeDays = null, resumeFrom = null, known = null,
} = {}) {
  const cfg = config ?? await getConfig(guild.id);
  const { usable } = await channelScope(guild, cfg);

  // Publish a total straight away. Without this the first pass of a backfill sits at 0/0 for
  // minutes and is indistinguishable from a stuck job — which is exactly how it was read.
  if (jobId) {
    await pool.execute('UPDATE member_purge_jobs SET channels_total=?, channels_done=0 WHERE id=?',
      [usable.length, jobId]).catch(() => {});
  }

  const { members: present, complete } = await everyone(guild);
  if (!complete) return { departed: [], error: 'Discord did not send the whole member list, so nobody can tell who has left. Nothing was deleted. Try again in a few minutes.' };

  const cutoff = maxAgeDays ? Date.now() - maxAgeDays * 86_400_000 : null;
  const people = new Map();  // userId -> { id, name, messages }
  for (const [id, name] of known ?? []) if (!present.has(id)) people.set(id, { id, name, messages: 0 });
  let scanned = 0, reportedAt = 0, noted = 0;

  const done = new Set(resumeFrom ?? []);
  const seen = new Set();
  const reposts = await repostsIn(guild.id);
  for (const [i, channel] of usable.entries()) {
    if (signal?.cancelled) break;
    if (done.has(channel.id)) continue;
    for await (const room of roomsOf(channel, seen, signal, [])) {   // the count or the erase that follows says which channels were not read
      let before, reachedCutoff = false;
      for (;;) {
        if (signal?.cancelled) break;
        const page = await pageOf(room, before, []);
        if (!page?.size) break;
        if (cutoff && page.last().createdTimestamp < cutoff) reachedCutoff = true;

        for (const msg of page.values()) {
          if (cutoff && msg.createdTimestamp < cutoff) continue;
          const a = msg.author, sender = reposts.get(msg.id);
          if (!sender && (!a || a.bot || msg.webhookId)) continue;   // a webhook is on no member list and has not left
          const id = sender ?? a.id;
          if (present.has(id)) continue;
          const e = people.get(id) ?? { id, name: null, messages: 0 };
          if (!sender) e.name = a.username;
          e.messages++; people.set(id, e);
        }
        scanned += page.size;

        if (jobId && scanned - reportedAt >= 1000) {
          reportedAt = scanned;
          await pool.execute(
            'UPDATE member_purge_jobs SET progress=?, messages_scanned=?, users_total=? WHERE id=?',
            [`finding who has left — #${channel.name}, ${scanned.toLocaleString('en-US')} read`.slice(0, 190), scanned, people.size, jobId])
            .catch(() => {});
        }

        before = page.last().id;
        if (page.size < 100) break;
        if (reachedCutoff) break;
      }
    }
    if (signal?.cancelled) break;
    done.add(channel.id);
    if (jobId) {
      await pool.execute(
        `UPDATE member_purge_jobs SET channels_done=?, users_total=?, messages_scanned=?, progress=?,
           done_channels=?, target_ids=COALESCE(?, target_ids) WHERE id=?`,
        [done.size, people.size, scanned,
          `finding who has left — ${done.size}/${usable.length} channels, ${people.size} found`,
          JSON.stringify([...done]), people.size > noted ? JSON.stringify([...people.values()].map(p => [p.id, p.name])) : null, jobId]);
      noted = people.size;
    }
    onProgress?.({ done: i + 1, total: usable.length, channel: channel.name, found: people.size });
  }
  return { departed: [...people.values()].sort((a, b) => b.messages - a.messages) };
}

export default { getConfig, setConfig, exemptIds, channelScope, run, findDeparted, wasErased, DEFAULTS };
