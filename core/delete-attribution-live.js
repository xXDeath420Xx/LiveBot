/*
 * The log side of delete attribution (2026-11-22): given a deleted message, who deleted it. Our bots first (the REST
 * hook's record, core/rest-delete-hook.js), then the guild audit log, then "the author". The decision rules are in
 * core/delete-attribution.js (pure, tested); this file does the Discord and Redis I/O.
 */
import { PermissionFlagsBits, AuditLogEvent } from 'discord.js';
import { deleteStore, ourDeletingBots } from './rest-delete-hook.js';
import { createAuditMatcher, normalizeAuditEntry } from './delete-attribution.js';
import { isBotAccount } from './log-who.js';

const matcher = createAuditMatcher();
const fetchCache = new Map();     // `${guildId}:${type}` -> { at, promise }
const FETCH_REUSE_MS = 700;
const sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });

function fetchAudit(guild, type, limit = 10) {
    const key = `${guild.id}:${type}`;
    const hit = fetchCache.get(key);
    if (hit && Date.now() - hit.at < FETCH_REUSE_MS) return hit.promise;
    const promise = guild.fetchAuditLogs({ type, limit })
        .then((logs) => [...logs.entries.values()].map((e) => ({ ...normalizeAuditEntry(e), action: type })));
    fetchCache.set(key, { at: Date.now(), promise });
    if (fetchCache.size > 2000) fetchCache.delete(fetchCache.keys().next().value);
    promise.catch(() => fetchCache.delete(key));
    return promise;
}

/** A display name for a user id: member cache, user cache, then one fetch. */
export async function resolveUserTag(guild, userId) {
    if (!userId) return null;
    const member = guild?.members?.cache?.get(userId);
    if (member) return member.user?.tag || member.displayName || null;
    const cached = guild?.client?.users?.cache?.get(userId);
    if (cached) return cached.tag || cached.username;
    try {
        const user = await guild.client.users.fetch(userId);
        return user?.tag || user?.username || null;
    } catch { return null; }
}

function hasAuditAccess(guild) {
    try { return !!guild?.members?.me?.permissions?.has?.(PermissionFlagsBits.ViewAuditLog); } catch { return false; }
}

/**
 * Who deleted these messages.
 * @param {import('discord.js').Guild} guild
 * @param {object} q
 * @param {string[]} q.messageIds
 * @param {string|null} q.channelId
 * @param {string|null} [q.authorId]     the author when known (single deletes)
 * @param {string[]} [q.authorIds]       the known authors (bulk deletes)
 * @param {'single'|'bulk'} [q.kind]
 * @param {object} [opts]
 * @param {number[]} [opts.delays]       waits before each audit-log fetch (Discord writes the entry a moment after the delete)
 * @returns {Promise<{ source: 'bot'|'moderator'|'author'|'unknown', byId?: string|null, byTag?: string|null, label?: string|null,
 *                     file?: string|null, fn?: string|null, reason?: string|null, uncertain?: boolean, why?: string|null, covered?: number }>}
 */
export async function attributeDeletion(guild, { messageIds, channelId = null, authorId = null, authorIds = [], kind = 'single', interactionId = null }, { delays = [1200, 1500] } = {}) {
    const ids = (messageIds || []).map(String);
    // An interaction reply deleted as @original before its message id was known is recorded under the interaction.
    const pendingKey = interactionId ? `i:${interactionId}` : null;
    let recs = new Map();
    try { recs = await deleteStore.lookupMany(pendingKey ? [...ids, pendingKey] : ids); } catch { /* fall through to the audit log */ }
    const rec = recs.get(ids[0]) || recs.values().next().value;
    if (rec) {
        if (rec.b) ourDeletingBots.add(rec.b);
        const byTag = rec.b ? await resolveUserTag(guild, rec.b) : (rec.w ? `webhook ${rec.w}` : null);
        return { source: 'bot', byId: rec.b || null, byTag, label: rec.l, file: rec.f, fn: rec.n, reason: rec.r, forId: rec.q || null, covered: recs.size };
    }

    if (!hasAuditAccess(guild)) {
        return { source: 'unknown', why: 'no audit-log access: CertiFried lacks View Audit Log here, so a moderator delete cannot be told from a self-delete' };
    }

    const type = kind === 'bulk' ? AuditLogEvent.MessageBulkDelete : AuditLogEvent.MessageDelete;
    const stateKey = `${guild.id}:${type}`;
    const skip = new Set(ourDeletingBots);
    if (guild.client?.user?.id) skip.add(guild.client.user.id);
    let failure = null;
    for (const wait of delays) {
        if (wait > 0) await sleep(wait);
        let entries;
        try { entries = await fetchAudit(guild, type); } catch (err) { failure = err.message; continue; }
        matcher.ingest(stateKey, entries.filter((e) => !skip.has(e.executorId)));
        const hit = matcher.take(stateKey, { authorId, channelId, kind });
        if (hit) {
            const byTag = hit.executorTag || await resolveUserTag(guild, hit.executorId);
            return { source: 'moderator', byId: hit.executorId, byTag, byBot: hit.executorId ? await isBotAccount(guild, hit.executorId) : false, reason: hit.reason, uncertain: hit.uncertain };
        }
    }

    if (kind === 'bulk') {
        // A ban with "delete message history" removes the member's recent messages as a bulk delete with no bulk entry.
        try {
            const bans = await fetchAudit(guild, AuditLogEvent.MemberBanAdd);
            const ban = bans.find((e) => Date.now() - e.createdTimestamp <= 30_000 && (!authorIds.length || authorIds.includes(e.targetId)));
            if (ban) {
                const byTag = ban.executorTag || await resolveUserTag(guild, ban.executorId);
                return { source: 'moderator', byId: ban.executorId, byTag, reason: `banned <@${ban.targetId}>; the ban removed their recent messages${ban.reason ? ` (${ban.reason})` : ''}` };
            }
        } catch { /* reported below */ }
        return { source: 'unknown', why: failure ? `audit log unavailable: ${failure}` : 'no audit-log entry for this bulk delete' };
    }
    if (failure) return { source: 'unknown', why: `audit log unavailable: ${failure}` };
    return { source: 'author', why: authorId ? null : 'no moderator entry in the audit log; author not stored' };
}
