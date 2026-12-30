/*
 * Alt-account detection — the live side (the rules and the scoring are in core/alt-detection-logic.js).
 *
 * Links a NEW account to an account the server already removed, from data CertiFried holds or can read from Discord:
 * names, the avatar fingerprint, account creation time, the invite used and timing. No IP addresses, no device data,
 * no extra verification step.
 *
 *   watch list     recordRemoval(): a ban (always), a moderator's kick and a removal by one of CertiFried's own
 *                  protections (each when the server chose it) store a profile of the removed account in alt_watchlist,
 *                  while the feature is on. backfillGuild() adds the server's existing ban list the first time it is
 *                  switched on (and on "sync with the ban list"), in the background, with progress. An unban takes the
 *                  account off (removeFromWatch, events/guildBanRemove.js).
 *   shared list    refreshGlobal(): profiles of the accounts on the shared cross-server ban list (global_ban_entries),
 *                  under guild_id 'global', used by servers that have the global ban on and alt detection's "include
 *                  the shared ban list" on, for entries at or above that server's confidence threshold. Run from
 *                  jobs/global-ban-aggregator.js at most every six hours, and only while some server uses it.
 *   on join        checkAltOnJoin(), called by core/join-gate.js checkJoin after the rejoin limit. Scores the joiner
 *                  against the watch list; Medium and High take the server's action for that level (log only,
 *                  quarantine, kick, ban, or remove with the join gate's Apply button), record an alt_flags row and post
 *                  a log card (join-gate.altFlagged). Low is never acted on or logged. Fails open: the caller catches.
 *   review         dismissFlag() "Not an alt" (remembers the pair, undoes a quarantine or a ban this made), confirmFlag()
 *                  (bans the account), lookup() for a manual check of any user id (Low included).
 *
 * Every automatic action goes through raid-lockdown's actOnMember (protectionHold: allowlist, managers, pause; "manual
 * action needed" when the bot lacks a permission). Off until a server switches it on.
 */
import { registerInvalidator, publishInvalidate } from './cache-bus.js';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { BAN_DELETE_SECONDS, purgeAfterBanInBackground } from './ban-purge.js';
import { logFeatureEvent, userLabel } from './feature-log.js';
import { letIn } from './quarantine.js';
import { fingerprintUrl } from './avatar-protection.js';
import { avatarTargets, fpToString, fpFromString } from './avatar-match-logic.js';
import { entryConfidence, normaliseThreshold } from './global-ban-confidence.js';
import { jobBoard } from './job-progress.js';
import {
    settingsFrom, shouldWatch, actionFor, namesOf, nameKey, snowflakeTime, rankMatches, reasonsText, parseReasons,
    LEVEL_LABEL, ACTION_LABEL,
} from './alt-detection-logic.js';

export const GLOBAL_SCOPE = 'global';
export const SOURCE_LABEL = Object.freeze({ ban: 'Banned', kick: 'Kicked by a moderator', protection: 'Removed by a protection', global: 'Shared ban list' });
const OUTCOME_TEXT = Object.freeze({
    logged: 'Logged only', quarantined: 'Quarantined', kicked: 'Kicked', banned: 'Banned', apply: 'Removed, may apply',
    held: 'Not acted on: allowlisted', paused: 'Not acted on: protections paused', failed: 'Could not act',
});
export { OUTCOME_TEXT };

const WATCH_TTL_MS = 10 * 60_000;
const WATCH_MAX_ROWS = 20_000;
const AVATAR_TIMEOUT_MS = 6000;
const BACKFILL_MAX_BANS = 10_000;
const GLOBAL_MAX = 5000;
const GLOBAL_EVERY_MS = 6 * 3600_000;
const GLOBAL_STALE_MS = 7 * 86_400_000;
const INVITE_RECENT_MS = 5 * 60_000;

// join-gate imports this module; importing it (and raid-lockdown) lazily keeps the cycle out of module load.
const gate = () => import('./join-gate.js');
const lockdown = () => import('./raid-lockdown.js');

// ── settings ─────────────────────────────────────────────────────────────────

export async function getSettings(guildId) {
    const { getConfig } = await gate();
    return settingsFrom(await getConfig(guildId));
}

/** The server's shared-ban-list settings: { enabled, threshold }. Off when the table or row is missing. */
async function globalBanFor(guildId) {
    try {
        const [[row]] = await pool.execute('SELECT enabled, confidence_threshold FROM global_ban_config WHERE guild_id = ?', [guildId]);
        return { enabled: !!Number(row?.enabled), threshold: normaliseThreshold(row?.confidence_threshold) };
    } catch {
        return { enabled: false, threshold: normaliseThreshold(null) };
    }
}

// ── the watch list cache ─────────────────────────────────────────────────────

const watchCache = new Map();   // scope ('global' or a guild id) -> { at, candidates }

function toCandidate(row) {
    const variants = row.avatar_fp ? fpFromString(row.avatar_fp) : [];
    return {
        id: row.id,
        userId: String(row.user_id),
        username: row.username || null,
        displayName: row.display_name || null,
        names: namesOf({ username: row.username, globalName: row.display_name }),
        avatar: variants.length ? { variants, usable: true } : null,
        avatarHash: row.avatar_hash || null,
        removedAt: row.removed_at || null,
        source: row.source,
        reason: row.reason || null,
        inviteCode: row.invite_code || null,
        scope: row.guild_id === GLOBAL_SCOPE ? 'global' : 'server',
        confidence: row.confidence == null ? null : Number(row.confidence),
    };
}

async function loadWatch(scope) {
    const hit = watchCache.get(scope);
    if (hit && Date.now() - hit.at < WATCH_TTL_MS) return hit.candidates;
    const [rows] = await pool.query(
        `SELECT id, guild_id, user_id, source, reason, removed_at, username, display_name, avatar_hash, avatar_fp, invite_code, confidence
           FROM alt_watchlist WHERE guild_id = ? ORDER BY id DESC LIMIT ${WATCH_MAX_ROWS}`, [scope]);
    const candidates = rows.map(toCandidate);
    watchCache.set(scope, { at: Date.now(), candidates });
    return candidates;
}

function invalidateInProcess(scope) {
    if (scope) watchCache.delete(String(scope));
    else watchCache.clear();
}

/** Drop the cached watch list of a server (or 'global') in every process (cache bus). */
export function invalidateWatch(...args) {
    const r = invalidateInProcess(...args);
    publishInvalidate('core/alt-detection.js#invalidateWatch', args);
    return r;
}
registerInvalidator('core/alt-detection.js#invalidateWatch', invalidateInProcess);

/** Everything a joiner in this server is compared with: its own watch list, plus the shared list when it applies. */
export async function candidatesFor(guildId, settings) {
    const own = await loadWatch(String(guildId));
    if (!settings?.includeGlobal) return own;
    const gb = await globalBanFor(guildId);
    if (!gb.enabled) return own;
    const shared = (await loadWatch(GLOBAL_SCOPE)).filter((c) => (c.confidence ?? 0) >= gb.threshold);
    return shared.length ? [...own, ...shared] : own;
}

// ── profiles ─────────────────────────────────────────────────────────────────

function withTimeout(promise, ms) {
    let t;
    return Promise.race([promise, new Promise((resolve) => { t = setTimeout(() => resolve(null), ms); t.unref?.(); })])
        .finally(() => clearTimeout(t));
}

/**
 * A user's profile for matching: names, the global avatar's fingerprint (only a custom, informative picture; a default
 * avatar has none) and the account's creation time. Never throws; an unreadable avatar is simply left out.
 */
export async function profileOf(user, { priority = false, withAvatar = true } = {}) {
    const userId = String(user.id);
    let avatar = null;
    const target = withAvatar ? avatarTargets({ userId, guildId: null, userAvatar: user.avatar ?? null }, 128).find((t) => t.scope === 'global') : null;
    if (target) {
        try {
            const d = await withTimeout(fingerprintUrl(target.url, { priority }), AVATAR_TIMEOUT_MS);
            if (d?.usable && d.variants?.length) avatar = { variants: d.variants, usable: true };
        } catch (err) {
            logger.debug(`[AltDetection] avatar of ${userId} unreadable: ${err.message}`);
        }
    }
    return {
        userId,
        username: user.username || null,
        globalName: user.globalName || null,
        names: namesOf({ username: user.username, globalName: user.globalName }),
        avatarHash: user.avatar || null,
        avatar,
        createdAt: Number.isFinite(user.createdTimestamp) ? user.createdTimestamp : snowflakeTime(userId),
    };
}

async function lastInvite(guildId, userId, { sinceMs = null } = {}) {
    try {
        const [[row]] = await pool.execute(
            `SELECT invite_code FROM invite_tracker_logs WHERE guild_id = ? AND user_id = ? AND event_type = 'join'
             ${sinceMs ? 'AND timestamp > ?' : ''} ORDER BY id DESC LIMIT 1`,
            sinceMs ? [guildId, userId, new Date(Date.now() - sinceMs)] : [guildId, userId]);
        return row?.invite_code || null;
    } catch { return null; }
}

async function lastJoin(guildId, userId) {
    try {
        const [[row]] = await pool.execute('SELECT MAX(joined_at) AS at FROM member_join_history WHERE guild_id = ? AND user_id = ?', [guildId, userId]);
        return row?.at || null;
    } catch { return null; }
}

/** Store (or refresh) one profile on a watch list. A ban is never downgraded to a kick by a later event. */
async function upsertWatch(scope, p, { source, reason = null, removedBy = null, removedAt = null, inviteCode = null, joinedAt = null, confidence = null }) {
    await pool.execute(
        `INSERT INTO alt_watchlist (guild_id, user_id, source, reason, removed_by, removed_at, username, display_name, name_key,
                                    display_key, avatar_hash, avatar_fp, account_created_at, invite_code, joined_at, confidence)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
             source = IF(source = 'ban' AND VALUES(source) <> 'ban', source, VALUES(source)),
             reason = COALESCE(VALUES(reason), reason), removed_by = COALESCE(VALUES(removed_by), removed_by),
             removed_at = COALESCE(VALUES(removed_at), removed_at), username = VALUES(username), display_name = VALUES(display_name),
             name_key = VALUES(name_key), display_key = VALUES(display_key), avatar_hash = VALUES(avatar_hash),
             avatar_fp = COALESCE(VALUES(avatar_fp), IF(VALUES(avatar_hash) IS NULL, NULL, avatar_fp)),
             invite_code = COALESCE(VALUES(invite_code), invite_code), joined_at = COALESCE(VALUES(joined_at), joined_at),
             confidence = VALUES(confidence)`,
        [scope, p.userId, source, reason ? String(reason).slice(0, 255) : null, removedBy, removedAt,
            p.username ? p.username.slice(0, 100) : null, p.globalName ? p.globalName.slice(0, 100) : null,
            nameKey(p.username).slice(0, 100) || null, nameKey(p.globalName).slice(0, 100) || null,
            p.avatarHash ? String(p.avatarHash).slice(0, 64) : null, p.avatar ? fpToString(p.avatar.variants) : null,
            Number.isFinite(p.createdAt) ? new Date(p.createdAt) : null, inviteCode ? String(inviteCode).slice(0, 32) : null,
            joinedAt || null, confidence]);
}

/**
 * A member was removed: put their profile on the server's watch list if the server watches removals of this kind
 * (ban always, kick / protection when chosen) and the feature is on. Never throws.
 * @param {'ban'|'kick'|'protection'} source
 */
export async function recordRemoval(guild, user, { source, reason = null, removedBy = null, removedAt = new Date() } = {}) {
    try {
        if (!guild?.id || !user?.id || user.bot) return false;
        const settings = await getSettings(guild.id);
        if (!shouldWatch(source, settings)) return false;
        const p = await profileOf(user);
        await upsertWatch(String(guild.id), p, {
            source, reason, removedBy, removedAt,
            inviteCode: await lastInvite(guild.id, user.id), joinedAt: await lastJoin(guild.id, user.id),
        });
        invalidateWatch(String(guild.id));
        return true;
    } catch (err) {
        logger.warn(`[AltDetection] could not add ${user?.id} to the watch list of ${guild?.id}: ${err.message}`);
        return false;
    }
}

/** An unban: the account is no longer watched in that server (whether or not the feature is on). Never throws. */
export async function removeFromWatch(guildId, userId) {
    try {
        const [r] = await pool.execute('DELETE FROM alt_watchlist WHERE guild_id = ? AND user_id = ?', [String(guildId), String(userId)]);
        if (r.affectedRows) invalidateWatch(String(guildId));
        return r.affectedRows > 0;
    } catch (err) {
        logger.warn(`[AltDetection] could not take ${userId} off the watch list of ${guildId}: ${err.message}`);
        return false;
    }
}

// ── the join check ───────────────────────────────────────────────────────────

/** Matched user ids staff marked "not an alt" for this joiner in this server. */
export async function dismissedFor(guildId, userId) {
    const [rows] = await pool.execute(
        "SELECT DISTINCT matched_user_id FROM alt_flags WHERE guild_id = ? AND user_id = ? AND status = 'dismissed'", [guildId, userId]);
    return new Set(rows.map((r) => String(r.matched_user_id)));
}

/** The joiner as the scoring sees them. */
async function joinerOf(member, { priority = true, withAvatar = true, inviteSinceMs = INVITE_RECENT_MS } = {}) {
    const p = await profileOf(member.user, { priority, withAvatar });
    return {
        ...p,
        joinedAt: member.joinedTimestamp || Date.now(),
        inviteCode: await lastInvite(member.guild.id, member.id, { sinceMs: inviteSinceMs }),
    };
}

/** The server's vanity code: everyone uses it, so "joined with the same invite" means nothing there. */
const ignoreInvitesOf = (guild) => (guild?.vanityURLCode ? new Set([guild.vanityURLCode]) : null);

function matchedLabel(c) {
    const name = c.displayName || c.username;
    return `<@${c.userId}>${name ? ` (${name})` : ''}${c.scope === 'global' ? ', on the shared ban list' : ''}`;
}

function kickDm(guild) {
    return {
        embeds: [new EmbedBuilder().setColor(0xE67E22).setTitle(`You were removed from ${guild.name}`)
            .setDescription("This is automatic. If you think it is a mistake, contact the server's staff.")],
    };
}

function applyDm(guild) {
    return {
        embeds: [new EmbedBuilder().setColor(0x3498DB).setTitle(`You were removed from ${guild.name}`)
            .setDescription('This is automatic. A moderator needs to look at this account before it can join.\n\n'
                + '**How to come back:** press the button below and answer three questions. A moderator reads it, and if '
                + 'you are approved the bot DMs you an invite.')],
        components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`jgate_apply:${guild.id}`).setLabel('Apply to join').setStyle(ButtonStyle.Primary))],
    };
}

async function recordFlag(guildId, member, match, action, outcome, problem) {
    const c = match.candidate;
    const [r] = await pool.execute(
        `INSERT INTO alt_flags (guild_id, user_id, username, matched_user_id, matched_scope, matched_name, matched_source,
                                level, score, reasons, action, outcome, problem)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [guildId, member.id, (member.user?.username || '').slice(0, 100) || null, c.userId, c.scope,
            (c.displayName || c.username || '').slice(0, 100) || null, c.source, match.level, Math.round(match.score),
            JSON.stringify(match.reasons), action, outcome, problem ? String(problem).slice(0, 255) : null]);
    return r.insertId;
}

/** The join gate's own log/review channel, as the rejoin limit posts there. */
async function announce(guild, cfg, member, match, outcomeText) {
    const channelId = cfg?.log_channel_id || cfg?.review_channel_id;
    if (!channelId) return;
    const channel = await guild.channels.fetch(channelId).catch(() => null);
    if (!channel?.isTextBased?.()) return;
    await channel.send({
        embeds: [new EmbedBuilder().setColor(match.level === 'high' ? 0xC0392B : 0xE67E22)
            .setTitle(`Possible alt account: ${LEVEL_LABEL[match.level]}`)
            .setDescription(`**${member.user?.tag ?? member.user?.username}** (${member.id})`)
            .addFields(
                { name: 'Matched account', value: matchedLabel(match.candidate).slice(0, 1024), inline: false },
                { name: 'Why', value: reasonsText(match.reasons) || '—', inline: false },
                { name: 'What happened', value: outcomeText, inline: true },
                { name: 'Review', value: 'Dashboard, Alt detection page', inline: true },
            ).setTimestamp()],
    }).catch(() => {});
}

/**
 * The join check. Returns 'alt_removed' (kicked, banned or sent to apply), 'alt_quarantined', or null to carry on
 * (no match at Medium or above, log only, held, or unable to act). Throws only on a database error; core/join-gate.js
 * catches that and lets the join through.
 */
export async function checkAltOnJoin(member, cfg) {
    const settings = settingsFrom(cfg);
    if (!settings.enabled || member.user?.bot) return null;
    const guild = member.guild;

    // An approved application is staff saying this account is fine.
    const { latestApplication } = await gate();
    const app = await latestApplication(guild.id, member.id).catch(() => null);
    if (app?.status === 'approved') return null;

    const candidates = await candidatesFor(guild.id, settings);
    if (!candidates.length) return null;
    // The avatar is only downloaded when some watched account has one to compare with.
    const joiner = await joinerOf(member, { withAvatar: candidates.some((c) => c.avatar) });
    const dismissed = await dismissedFor(guild.id, member.id);
    const [match] = rankMatches(joiner, candidates, { dismissed, minLevel: 'medium', limit: 1, ignoreInvites: ignoreInvitesOf(guild) });
    if (!match) return null;

    const action = actionFor(match.level, settings);
    let outcome = 'logged';
    let problem = null;
    if (action !== 'log') {
        const { actOnMember } = await lockdown();
        const who = match.candidate.username || match.candidate.userId;
        const res = await actOnMember(member, action === 'apply' ? 'kick' : action, {
            source: 'Alt detection',
            reason: `Alt detection: likely alt of ${who} (${LEVEL_LABEL[match.level]}, score ${Math.round(match.score)})`,
            dm: action === 'apply' ? applyDm(guild) : action === 'kick' ? kickDm(guild) : null,
        });
        outcome = action === 'apply' && res.outcome === 'kicked' ? 'apply' : res.outcome;
        problem = res.problem || res.note || null;
    }

    const flagId = await recordFlag(guild.id, member, match, action, outcome, problem);
    const outcomeText = `${OUTCOME_TEXT[outcome] || outcome}${problem ? ` (${problem})` : ''}`;
    logger.info(`[AltDetection] flag #${flagId}: ${member.id} in ${guild.id} looks like ${match.candidate.userId} `
        + `(${match.level}, ${Math.round(match.score)}) — ${outcome}`);
    void logFeatureEvent(() => guild, 'join-gate.altFlagged', () => ({
        title: `Possible alt account: ${LEVEL_LABEL[match.level]}`,
        fields: [
            ['Member', userLabel(member)],
            ['Matched account', matchedLabel(match.candidate)],
            ['Level', `${LEVEL_LABEL[match.level]} (score ${Math.round(match.score)})`],
            ['Action', `${ACTION_LABEL[action]}: ${outcomeText}`],
            ['Why', reasonsText(match.reasons), false],
            ['Review', 'Dismiss or confirm on the dashboard, Alt detection page', false],
        ],
        avoidChannelIds: [cfg?.log_channel_id || cfg?.review_channel_id],
    }));
    await announce(guild, cfg, member, match, outcomeText);

    if (['kicked', 'banned', 'apply'].includes(outcome)) return 'alt_removed';
    if (outcome === 'quarantined') return 'alt_quarantined';
    return null;
}

// ── review ───────────────────────────────────────────────────────────────────

async function flagRow(guildId, flagId) {
    const [[row]] = await pool.execute('SELECT * FROM alt_flags WHERE id = ? AND guild_id = ?', [Number(flagId) || 0, String(guildId)]);
    return row || null;
}

/** Take back a quarantine this feature gave (the role, and the quarantined_users row it wrote). */
async function releaseQuarantine(guild, userId, why) {
    const [[q]] = await pool.execute('SELECT quarantine_role_id FROM quarantine_config WHERE guild_id = ?', [guild.id]).catch(() => [[null]]);
    const member = await guild.members.fetch(userId).catch(() => null);
    const [[row]] = await pool.execute("SELECT quarantined_at FROM quarantined_users WHERE guild_id = ? AND user_id = ? AND reason LIKE 'Alt detection%'", [guild.id, userId]).catch(() => [[null]]);
    if (member) await letIn(member, q?.quarantine_role_id, row?.quarantined_at, why).catch(() => {});
    await pool.execute("DELETE FROM quarantined_users WHERE guild_id = ? AND user_id = ? AND reason LIKE 'Alt detection%'", [guild.id, userId]).catch(() => {});
    return !!member;
}

/**
 * "Not an alt": the pair is remembered (every open flag of it is dismissed) and never flagged again; a quarantine or a
 * ban this feature applied is undone. @returns {{ ok, error?, undone? }}
 */
export async function dismissFlag(guild, flagId, actorId, { mayUnban = true } = {}) {
    const row = await flagRow(guild.id, flagId);
    if (!row) return { ok: false, error: 'That flag was not found.' };
    if (row.outcome === 'banned' && !mayUnban) {
        return { ok: false, error: 'This account was banned. Lifting that ban needs the Ban Members permission in this server.' };
    }
    await pool.execute(
        `UPDATE alt_flags SET status = 'dismissed', decided_by = ?, decided_at = NOW()
          WHERE guild_id = ? AND ((user_id = ? AND matched_user_id = ? AND status = 'open') OR id = ?)`,
        [actorId, guild.id, row.user_id, row.matched_user_id, row.id]);
    const why = 'Alt detection: marked not an alt by staff';
    let undone = null;
    try {
        if (row.outcome === 'quarantined' || (row.action === 'quarantine' && row.outcome === 'timed_out')) { await releaseQuarantine(guild, row.user_id, why); undone = 'released'; }
        else if (row.outcome === 'banned') { await guild.members.unban(row.user_id, why); undone = 'unbanned'; }
    } catch (err) {
        logger.warn(`[AltDetection] undo after "not an alt" failed for ${row.user_id} in ${guild.id}: ${err.message}`);
    }
    void logFeatureEvent(() => guild, 'join-gate.altFlagged', () => ({
        title: 'Alt flag cleared',
        fields: [['Member', userLabel(row.user_id)], ['Matched account', userLabel(row.matched_user_id)], ['Cleared by', userLabel(actorId)],
            ['Undone', undone === 'released' ? 'Quarantine lifted' : undone === 'unbanned' ? 'Unbanned' : 'Nothing to undo']],
    }));
    return { ok: true, undone };
}

/** "Confirm": the account is banned (unless it already is) and the flag marked confirmed. @returns {{ ok, error? }} */
export async function confirmFlag(guild, flagId, actorId) {
    const row = await flagRow(guild.id, flagId);
    if (!row) return { ok: false, error: 'That flag was not found.' };
    if (row.outcome !== 'banned') {
        const who = row.matched_name || row.matched_user_id;
        try {
            await guild.members.ban(row.user_id, { reason: `Alt detection: confirmed as an alt of ${who} by staff`.slice(0, 500), deleteMessageSeconds: BAN_DELETE_SECONDS });
            purgeAfterBanInBackground(guild, row.user_id);   // H-879
        } catch (err) {
            return { ok: false, error: `Could not ban them: ${err.message}` };
        }
        if (row.outcome === 'quarantined') {
            await pool.execute("DELETE FROM quarantined_users WHERE guild_id = ? AND user_id = ? AND reason LIKE 'Alt detection%'", [guild.id, row.user_id]).catch(() => {});
        }
    }
    await pool.execute(
        "UPDATE alt_flags SET status = 'confirmed', outcome = 'banned', decided_by = ?, decided_at = NOW() WHERE id = ? AND guild_id = ?",
        [actorId, row.id, guild.id]);
    void logFeatureEvent(() => guild, 'join-gate.altFlagged', () => ({
        title: 'Alt confirmed and banned',
        fields: [['Member', userLabel(row.user_id)], ['Matched account', userLabel(row.matched_user_id)], ['Confirmed by', userLabel(actorId)]],
    }));
    return { ok: true };
}

/** Every open flag of one member, dismissed (the slash command). @returns {{ ok, count }} */
export async function dismissUser(guild, userId, actorId) {
    const [rows] = await pool.execute("SELECT id FROM alt_flags WHERE guild_id = ? AND user_id = ? AND status = 'open'", [guild.id, String(userId)]);
    for (const r of rows) await dismissFlag(guild, r.id, actorId);
    return { ok: true, count: rows.length };
}

// ── manual lookup ────────────────────────────────────────────────────────────

/**
 * Any user id against the server's watch list (and the shared list where it applies), Low included. Pairs staff marked
 * "not an alt" are shown with `dismissed: true`. @returns {{ notFound } | { user, inServer, onWatch, matches }}
 */
export async function lookup(guild, userId) {
    const id = String(userId || '');
    if (!/^\d{17,20}$/.test(id)) return { notFound: true };
    const client = guild.client;
    const member = await guild.members.fetch(id).catch(() => null);
    const user = member?.user || await client?.users?.fetch(id).catch(() => null);
    if (!user) return { notFound: true };
    const settings = await getSettings(guild.id);
    const candidates = await candidatesFor(guild.id, settings);
    const p = await profileOf(user);
    const joiner = { ...p, joinedAt: member?.joinedTimestamp || await lastJoin(guild.id, id) || Date.now(), inviteCode: await lastInvite(guild.id, id) };
    const dismissed = await dismissedFor(guild.id, id);
    const matches = rankMatches(joiner, candidates, { minLevel: 'low', limit: 10, ignoreInvites: ignoreInvitesOf(guild) })
        .map((m) => ({ ...m, dismissed: dismissed.has(m.candidate.userId) }));
    const onWatch = candidates.find((c) => c.userId === id && c.scope === 'server') || null;
    return {
        user: {
            id, username: user.username || null, name: member?.displayName || user.globalName || user.username || null,
            avatar: user.displayAvatarURL ? user.displayAvatarURL({ size: 64 }) : null, createdAt: p.createdAt,
            hasAvatar: !!user.avatar, avatarUsable: !!p.avatar,
        },
        inServer: !!member,
        onWatch: onWatch ? { source: onWatch.source, removedAt: onWatch.removedAt, reason: onWatch.reason } : null,
        matches,
    };
}

// ── backfill from the ban list ───────────────────────────────────────────────

const backfills = jobBoard('alt-backfill');   // { running, startedAt, total, done, added, finishedAt, problem }

/** Progress of the ban-list backfill for one server, or null. */
export const backfillStatus = (guildId) => backfills.status(String(guildId));

async function fetchBans(guild, max) {
    const bans = [];
    let after;
    let complete = true;
    for (;;) {
        const page = await guild.bans.fetch({ limit: 1000, after, cache: false });
        for (const ban of page.values()) bans.push(ban);
        if (page.size < 1000) break;
        if (bans.length >= max) { complete = false; break; }
        after = [...page.keys()].sort((a, b) => (BigInt(a) > BigInt(b) ? 1 : -1)).at(-1);
    }
    return { bans: bans.slice(0, max), complete };
}

/**
 * Put the server's existing bans on its watch list (each banned user's names and avatar fingerprint), and drop ban rows
 * whose ban was lifted while the bot was not watching. In the background; backfillStatus() reports progress.
 */
export async function backfillGuild(guild, { max = BACKFILL_MAX_BANS } = {}) {
    const guildId = String(guild.id);
    const state = await backfills.start(guildId, { total: 0, done: 0, added: 0, finishedAt: null, problem: null });
    if (!state) return { alreadyRunning: true };
    try {
        const { bans, complete } = await fetchBans(guild, max);
        state.total = bans.length;
        if (!complete) state.problem = `only the first ${max} bans were read`;

        const [existing] = await pool.execute(
            "SELECT user_id, avatar_hash, username, display_name FROM alt_watchlist WHERE guild_id = ? AND source = 'ban'", [guildId]);
        const known = new Map(existing.map((r) => [String(r.user_id), r]));
        let banTimes = new Map();
        try {
            const [rows] = await pool.execute(
                "SELECT user_id, MAX(timestamp) AS at FROM audit_logs WHERE guild_id = ? AND event_type = 'GUILD_BAN_ADD' GROUP BY user_id", [guildId]);
            banTimes = new Map(rows.map((r) => [String(r.user_id), r.at]));
        } catch { /* no audit log: ban times unknown */ }

        const banned = new Set();
        for (const ban of bans) {
            const user = ban.user;
            state.done++;
            if (!user?.id || user.bot) continue;
            banned.add(String(user.id));
            const k = known.get(String(user.id));
            if (k && (k.avatar_hash || null) === (user.avatar || null) && (k.username || null) === (user.username || null)
                && (k.display_name || null) === (user.globalName || null)) continue;
            const p = await profileOf(user);
            await upsertWatch(guildId, p, {
                source: 'ban', reason: ban.reason || null, removedAt: banTimes.get(String(user.id)) || null,
                inviteCode: await lastInvite(guildId, user.id), joinedAt: await lastJoin(guildId, user.id),
            });
            if (!k) state.added++;
        }
        // Lifted while nobody was listening: only when the whole list was read.
        if (complete) {
            const gone = [...known.keys()].filter((id) => !banned.has(id));
            for (let i = 0; i < gone.length; i += 500) {
                await pool.query("DELETE FROM alt_watchlist WHERE guild_id = ? AND source = 'ban' AND user_id IN (?)", [guildId, gone.slice(i, i + 500)]);
            }
        }
        await pool.execute('UPDATE join_gate_config SET alt_backfilled_at = NOW() WHERE guild_id = ?', [guildId]);
        invalidateWatch(guildId);
        logger.info(`[AltDetection] ban list of ${guildId}: ${state.total} bans read, ${state.added} added${state.problem ? ` (${state.problem})` : ''}`);
    } catch (err) {
        state.problem = err.message;
        logger.warn(`[AltDetection] ban list backfill of ${guildId} failed: ${err.message}`);
    } finally {
        await backfills.finish(guildId, state);
    }
    return { ...state };
}

// ── the shared ban list ──────────────────────────────────────────────────────

let lastGlobalRun = 0;
let globalRunning = false;

/** From jobs/global-ban-aggregator.js: refresh the shared-list profiles at most every six hours. Never throws. */
export function maybeRefreshGlobal(client, { now = Date.now() } = {}) {
    if (!client || globalRunning || now - lastGlobalRun < GLOBAL_EVERY_MS) return false;
    lastGlobalRun = now;
    refreshGlobal(client).catch((err) => logger.warn(`[AltDetection] shared ban list refresh failed: ${err.message}`));
    return true;
}

/**
 * Profiles of the accounts on the shared ban list (newest GLOBAL_MAX active entries), kept under guild_id 'global'.
 * Only while some server has alt detection with the shared list on and the global ban on; otherwise nothing is fetched.
 * A profile is fetched again after a week; entries no longer active are removed.
 */
export async function refreshGlobal(client, { max = GLOBAL_MAX, pauseMs = 100 } = {}) {
    if (globalRunning) return { running: true };
    globalRunning = true;
    try {
        const [[use]] = await pool.execute(
            `SELECT COUNT(*) AS n FROM join_gate_config j JOIN global_ban_config g ON g.guild_id = j.guild_id AND g.enabled = 1
              WHERE j.alt_enabled = 1 AND j.alt_include_global = 1`);
        if (!Number(use?.n)) return { skipped: 'unused' };
        const [entries] = await pool.query(
            `SELECT user_id, severity, confidence, created_at FROM global_ban_entries WHERE active = 1 ORDER BY created_at DESC LIMIT ${Number(max) || GLOBAL_MAX}`);
        const [have] = await pool.execute('SELECT user_id, updated_at FROM alt_watchlist WHERE guild_id = ?', [GLOBAL_SCOPE]);
        const fresh = new Map(have.map((r) => [String(r.user_id), new Date(r.updated_at).getTime()]));
        const active = new Set();
        let fetched = 0;
        for (const e of entries) {
            const id = String(e.user_id);
            active.add(id);
            const confidence = entryConfidence(e);
            if (fresh.has(id) && Date.now() - fresh.get(id) < GLOBAL_STALE_MS) {
                await pool.execute('UPDATE alt_watchlist SET confidence = ? WHERE guild_id = ? AND user_id = ?', [confidence, GLOBAL_SCOPE, id]);
                continue;
            }
            const user = await client.users.fetch(id).catch(() => null);
            if (!user || user.bot) continue;
            await upsertWatch(GLOBAL_SCOPE, await profileOf(user), { source: 'global', removedAt: e.created_at || null, confidence });
            fetched++;
            if (pauseMs) await new Promise((r) => { const t = setTimeout(r, pauseMs); t.unref?.(); });
        }
        const gone = [...fresh.keys()].filter((id) => !active.has(id));
        for (let i = 0; i < gone.length; i += 500) {
            await pool.query('DELETE FROM alt_watchlist WHERE guild_id = ? AND user_id IN (?)', [GLOBAL_SCOPE, gone.slice(i, i + 500)]);
        }
        invalidateWatch(GLOBAL_SCOPE);
        logger.info(`[AltDetection] shared ban list: ${entries.length} active, ${fetched} profiles fetched, ${gone.length} removed`);
        return { active: entries.length, fetched, removed: gone.length };
    } finally {
        globalRunning = false;
    }
}

// ── the dashboard page ───────────────────────────────────────────────────────

/** Display name from the caches only (no API calls while rendering). */
function cachedName(guild, id) {
    const member = guild?.members?.cache?.get(String(id));
    if (member) return member.displayName || member.user?.username || null;
    const user = guild?.client?.users?.cache?.get(String(id));
    return user ? (user.globalName || user.username) : null;
}

const avatarUrl = (userId, hash) => (hash ? `https://cdn.discordapp.com/avatars/${userId}/${hash}.png?size=64` : null);

function flagView(guild, r, watchById) {
    const w = watchById.get(String(r.matched_user_id));
    return {
        id: Number(r.id), userId: String(r.user_id), name: cachedName(guild, r.user_id) || r.username || null,
        matchedUserId: String(r.matched_user_id), matchedName: r.matched_name || null, matchedScope: r.matched_scope,
        matchedSource: r.matched_source, matchedAvatar: w ? avatarUrl(w.user_id, w.avatar_hash) : null,
        level: r.level, score: Number(r.score), reasons: parseReasons(r.reasons), action: r.action, outcome: r.outcome,
        problem: r.problem || null, status: r.status, decidedBy: r.decided_by || null, decidedAt: r.decided_at || null, createdAt: r.created_at,
    };
}

/** Everything the Alt detection page shows. `query.user` runs a manual lookup. */
export async function pageData(guild, guildId, query = {}) {
    const { getConfig } = await gate();
    const cfg = await getConfig(guildId);
    const settings = settingsFrom(cfg);
    const gb = await globalBanFor(guildId);
    const [counts] = await pool.execute('SELECT source, COUNT(*) AS n FROM alt_watchlist WHERE guild_id = ? GROUP BY source', [guildId]);
    const bySource = Object.fromEntries(counts.map((r) => [r.source, Number(r.n) || 0]));
    let shared = 0;
    if (gb.enabled) {
        const [[s]] = await pool.execute('SELECT COUNT(*) AS n FROM alt_watchlist WHERE guild_id = ? AND confidence >= ?', [GLOBAL_SCOPE, gb.threshold]);
        shared = Number(s?.n) || 0;
    }
    const [open] = await pool.execute(
        "SELECT * FROM alt_flags WHERE guild_id = ? AND status = 'open' ORDER BY id DESC LIMIT 50", [guildId]);
    const [recent] = await pool.execute(
        "SELECT * FROM alt_flags WHERE guild_id = ? AND status <> 'open' ORDER BY COALESCE(decided_at, created_at) DESC LIMIT 25", [guildId]);
    const matchedIds = [...new Set([...open, ...recent].map((r) => String(r.matched_user_id)))];
    let watchById = new Map();
    if (matchedIds.length) {
        const [w] = await pool.query('SELECT user_id, avatar_hash FROM alt_watchlist WHERE guild_id IN (?, ?) AND user_id IN (?)', [guildId, GLOBAL_SCOPE, matchedIds]);
        watchById = new Map(w.map((r) => [String(r.user_id), r]));
    }
    let quarantineReady = false;
    try {
        const [[q]] = await pool.execute('SELECT is_enabled, quarantine_role_id FROM quarantine_config WHERE guild_id = ?', [guildId]);
        quarantineReady = !!(Number(q?.is_enabled) && q?.quarantine_role_id);
    } catch { quarantineReady = false; }

    let lookupResult = null;
    const q = String(query.user || '').trim().slice(0, 32);
    if (q) {
        lookupResult = /^\d{17,20}$/.test(q) && guild ? { query: q, ...(await lookup(guild, q)) } : { query: q, notFound: true, invalid: !/^\d{17,20}$/.test(q) };
    }
    return {
        settings,
        reviewChannelSet: !!cfg?.review_channel_id,
        quarantineReady,
        globalBan: gb,
        counts: { ban: bySource.ban || 0, kick: bySource.kick || 0, protection: bySource.protection || 0, shared },
        open: open.map((r) => flagView(guild, r, watchById)),
        recent: recent.map((r) => flagView(guild, r, watchById)),
        backfill: await backfillStatus(guildId),
        lookup: lookupResult,
    };
}

/** For tests: forget cached lists and the refresh clock. */
export function _reset() { watchCache.clear(); backfills._reset(); lastGlobalRun = 0; globalRunning = false; }

export default {
    getSettings, candidatesFor, profileOf, recordRemoval, removeFromWatch, dismissedFor, checkAltOnJoin, dismissFlag, confirmFlag,
    dismissUser, lookup, backfillStatus, backfillGuild, maybeRefreshGlobal, refreshGlobal, pageData, invalidateWatch,
};
