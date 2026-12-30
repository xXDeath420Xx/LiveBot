/*
 * Who deleted a message (2026-11-22).
 *
 * Delete logs used to say "Content unavailable" and never said who removed anything. Three sources answer "who":
 *
 *   1. Our own bots. core/rest-delete-hook.js wraps the discord.js REST layer of every client in every process (the
 *      main bot, the custom-bot workers, the bridge clients, the dashboard) and, BEFORE a
 *      DELETE /channels/:c/messages/:m, POST /channels/:c/messages/bulk-delete or DELETE /webhooks/:w/:t/messages/:m
 *      is sent, records { message ids, bot id, feature } here: in this process and in the shared Redis
 *      (cf:msgdel:<messageId>, 15 min), so the process that receives the gateway delete event can read it whichever
 *      process deleted. The feature is the first stack frame under core/ events/ commands/ jobs/ ... (V8 async stack
 *      frames carry it through awaited calls), mapped to a friendly label (featureLabel).
 *   2. People. No bot record: the guild audit log (createAuditMatcher). Discord folds repeated deletes by the same
 *      moderator of the same author in the same channel into ONE entry whose extra.count goes up, so each entry's last
 *      seen count is kept and an increase is a fresh delete (one "credit" per increase).
 *   3. Nobody else. With audit-log access and no entry, the author deleted it (bots deleting their own messages make
 *      no entry either). Without access it is "unknown", and the log says why.
 *
 * Everything here is pure or takes its I/O as arguments; tested in tests/delete-attribution.test.js.
 */
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SNOWFLAKE = /^\d{17,20}$/;
const DISCORD_EPOCH = 1420070400000n;

/** Creation time (ms) of a Discord snowflake, or null. */
export function snowflakeTime(id) {
    if (!SNOWFLAKE.test(String(id ?? ''))) return null;
    return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
}

// ---------------------------------------------------------------- the REST request -> what it deletes

const RE_SINGLE = /^\/channels\/(\d{17,20})\/messages\/(\d{17,20})$/;
const RE_WEBHOOK = /^\/webhooks\/(\d{17,20})\/([^/]+)\/messages\/(\d{17,20}|@original)$/;
const RE_BULK = /^\/channels\/(\d{17,20})\/messages\/bulk-delete$/;
const RE_CALLBACK = /^\/interactions\/(\d{17,20})\/([^/]+)\/callback$/;

/**
 * An interaction token ("aW50ZXJhY3Rpb246..." = base64 "interaction:<interaction id>:<secret>") as what is safe to
 * keep: the interaction id it names and a one-way key for it (sha256). The token itself is never returned or stored.
 * @returns {null | { interactionId: string|null, tokenKey: string }}
 */
export function interactionTokenInfo(token) {
    const t = String(token || '');
    if (!/^aW50ZXJhY3Rpb24/.test(t)) return null;   // base64("interaction")
    let interactionId = null;
    try {
        const decoded = Buffer.from(t.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('latin1');
        const m = decoded.match(/^interaction:(\d{17,20}):/);
        if (m) interactionId = m[1];
    } catch { interactionId = null; }
    return { interactionId, tokenKey: createHash('sha256').update(t).digest('hex').slice(0, 32) };
}

/**
 * The messages a REST request deletes, or null. Never keeps the route itself: a webhook route carries its token.
 * An interaction reply deleted as `@original` (interaction.deleteReply()) has no message id in the route: it comes
 * back with messageIds [] and `original: true`, plus the interaction id and token key to resolve it with
 * (core/rest-delete-hook.js). For an interaction token the webhook id is the application, i.e. the bot.
 * @returns {null | { kind: 'single'|'bulk'|'webhook'|'interaction', channelId: string|null, webhookId?: string,
 *                    messageIds: string[], original?: boolean, interactionId?: string|null, tokenKey?: string, appId?: string }}
 */
export function parseDeleteRequest(method, fullRoute, body) {
    const m = String(method || '').toUpperCase();
    const route = String(fullRoute || '').split('?')[0];
    if (m === 'DELETE') {
        let r = route.match(RE_SINGLE);
        if (r) return { kind: 'single', channelId: r[1], messageIds: [r[2]] };
        r = route.match(RE_WEBHOOK);
        if (r) {
            const original = r[3] === '@original';
            const it = interactionTokenInfo(r[2]);
            if (it) {
                return { kind: 'interaction', channelId: null, webhookId: r[1], appId: r[1], messageIds: original ? [] : [r[3]],
                    original, interactionId: it.interactionId, tokenKey: it.tokenKey };
            }
            if (original) return null;   // only interaction webhooks have an @original
            return { kind: 'webhook', channelId: null, webhookId: r[1], messageIds: [r[3]] };
        }
        return null;
    }
    if (m === 'POST') {
        const r = route.match(RE_BULK);
        if (!r) return null;
        let payload = body;
        if (typeof payload === 'string') { try { payload = JSON.parse(payload); } catch { payload = null; } }
        const ids = (Array.isArray(payload?.messages) ? payload.messages : []).map(String).filter((id) => SNOWFLAKE.test(id));
        return ids.length ? { kind: 'bulk', channelId: r[1], messageIds: ids.slice(0, 100) } : null;
    }
    return null;
}

/**
 * What an interaction-reply response tells us: which message an interaction token's `@original` is. Read from
 *   POST /interactions/:id/:token/callback   (with_response: resource.message; the route names the interaction)
 *   PATCH|GET /webhooks/:app/:token/messages/@original   (editReply / fetchReply return the message)
 * @returns {null | { tokenKey: string, interactionId: string|null, messageId: string|null, channelId: string|null }}
 */
export function parseReplyResponse(method, fullRoute, response) {
    const m = String(method || '').toUpperCase();
    const route = String(fullRoute || '').split('?')[0];
    let r = route.match(RE_CALLBACK);
    if (r && m === 'POST') {
        const it = interactionTokenInfo(r[2]);
        if (!it) return null;
        const msg = response?.resource?.message || null;
        return { tokenKey: it.tokenKey, interactionId: r[1], messageId: SNOWFLAKE.test(String(msg?.id ?? '')) ? String(msg.id) : null,
            channelId: msg?.channel_id ? String(msg.channel_id) : null };
    }
    r = route.match(RE_WEBHOOK);
    if (r && r[3] === '@original' && (m === 'PATCH' || m === 'GET')) {
        const it = interactionTokenInfo(r[2]);
        if (!it) return null;
        return { tokenKey: it.tokenKey, interactionId: it.interactionId,
            messageId: SNOWFLAKE.test(String(response?.id ?? '')) ? String(response.id) : null,
            channelId: response?.channel_id ? String(response.channel_id) : null };
    }
    return null;
}

/**
 * Which message an interaction's reply is, so `DELETE .../messages/@original` can be attributed by message id. Fed by
 * reply responses (parseReplyResponse) and by the reply's own MESSAGE_CREATE (message.interactionMetadata.id), in
 * this process's memory only (interaction tokens live 15 minutes). Holds no token: only its sha256 key.
 */
export function createReplyIndex({ ttlMs = RECORD_TTL_MS, max = 20_000, now = Date.now } = {}) {
    const map = new Map();   // 'k:<tokenKey>' | 'i:<interactionId>' -> { interactionId, messageId, channelId, exp }
    function put(key, val) {
        const prev = map.get(key);
        map.delete(key);
        map.set(key, { ...(prev && prev.exp >= now() ? prev : {}), ...Object.fromEntries(Object.entries(val).filter(([, v]) => v)), exp: now() + ttlMs });
        while (map.size > max) map.delete(map.keys().next().value);
    }
    function get(key) {
        const v = map.get(key);
        if (!v) return null;
        if (v.exp < now()) { map.delete(key); return null; }
        return v;
    }
    return {
        note({ tokenKey = null, interactionId = null, messageId = null, channelId = null } = {}) {
            if (tokenKey) put(`k:${tokenKey}`, { interactionId, messageId, channelId });
            if (interactionId && messageId) put(`i:${interactionId}`, { interactionId, messageId, channelId });
        },
        /** The reply message for a token key or interaction id, or null. */
        resolve({ tokenKey = null, interactionId = null } = {}) {
            const byToken = tokenKey ? get(`k:${tokenKey}`) : null;
            if (byToken?.messageId) return { messageId: byToken.messageId, channelId: byToken.channelId || null };
            const iid = interactionId || byToken?.interactionId || null;
            const byInteraction = iid ? get(`i:${iid}`) : null;
            return byInteraction?.messageId ? { messageId: byInteraction.messageId, channelId: byInteraction.channelId || null } : null;
        },
        _map: map,
    };
}

/** The bot user id from an Authorization header ("Bot <token>": the token's first part is the base64 user id). */
export function botIdFromAuthorization(header) {
    const m = String(header || '').match(/^Bot\s+([A-Za-z0-9_-]+)\./);
    if (!m) return null;
    try {
        const id = Buffer.from(m[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
        return SNOWFLAKE.test(id) ? id : null;
    } catch { return null; }
}

// ---------------------------------------------------------------- the stack -> which feature deleted it

const FEATURE_DIRS = ['core/', 'events/', 'commands/', 'jobs/', 'handlers/', 'interactions/', 'dashboard/', 'services/'];
// The hook itself and the plumbing every delete passes through say nothing about the feature.
const SKIP_FILES = new Set(['core/rest-delete-hook.js', 'core/delete-attribution.js', 'core/action-notes.js', 'core/bot-bridge/raw.js', 'core/bot-bridge/shadow.js']);

/** Friendly names for the files that delete most; anything else is named after its file. */
const LABELS = {
    'core/stream-manager.js': {
        '*': 'stream announcements',
        cleanupStaleAnnouncementsByAge: 'stale go-live cleanup',
        cleanupOrphanedAnnouncements: 'orphaned go-live cleanup',
        cleanupUntrackedDiscordMessages: 'untracked go-live cleanup',
        processUniqueStreamer: 'go-live ended',
    },
    'core/automod.js': { '*': 'automod' },
    'core/advanced-automod-manager.js': { '*': 'advanced automod' },
    'core/word-filter.js': { '*': 'word filter' },
    'core/link-filter.js': { '*': 'link filter' },
    'core/commission-spam-filter.js': { '*': 'commission spam filter' },
    'core/self-promo-handler.js': { '*': 'self-promo rules' },
    'core/channel-post-rules.js': { '*': 'channel post rules' },
    'core/staff-live-forward.js': { '*': 'staff live forward' },
    'core/image-blocklist.js': { '*': 'image blocklist' },
    'core/message-threats.js': { '*': 'anti-everyone / message threats' },
    'core/ai-moderation.js': { '*': 'AI moderation' },
    'core/phishing-detection-manager.js': { '*': 'phishing filter' },
    'core/counting-manager.js': { '*': 'counting game' },
    'core/server-transfer-manager.js': { '*': 'server transfer' },
    'core/orientation-manager.js': { '*': 'orientation' },
    'core/prefix-command-manager.js': { '*': 'prefix commands' },
    'core/starboard-manager.js': { '*': 'starboard' },
    'core/showcase-manager.js': { '*': 'creator showcase' },
    'core/verification.js': { '*': 'verification' },
    'core/nsfw-protection.js': { '*': 'NSFW protection' },
    'core/raid-detection-manager.js': { '*': 'raid protection' },
    'core/selfbot-detection-manager.js': { '*': 'selfbot detection' },
    'core/member-purge.js': { '*': 'member purge' },
    'events/messageCreate.js': { '*': 'message handler (auto-delete channel)' },
    'events/ready.js': { '*': 'startup cleanup' },
    'events/inviteLinkFilter.js': { '*': 'invite link filter' },
    'events/marketplaceFilter.js': { '*': 'marketplace filter' },
    'events/rickrollFilter.js': { '*': 'rickroll filter' },
    'events/imageOnlyChannels.js': { '*': 'image-only channel' },
    'jobs/purge-scheduler.js': { '*': 'scheduled purge' },
    'jobs/purge-rule-sweeper.js': { '*': 'purge rules' },
};

function words(name) {
    return String(name).replace(/\.js$/, '').replace(/-manager$|Manager$/, '')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ').trim().toLowerCase();
}

/** A friendly label for a repo file and function. */
export function featureLabel(file, fn) {
    if (!file) return 'unknown feature';
    const map = LABELS[file];
    if (map) return (fn && map[fn]) || map['*'];
    let r = file.match(/^commands\/(?:[^/]+\/)*([^/]+)\.js$/);
    if (r) return `/${r[1]} command`;
    if (file.startsWith('dashboard/')) return 'dashboard';
    if (file.startsWith('interactions/')) { r = file.match(/([^/]+)\.js$/); return `${words(r ? r[1] : file)} button`; }
    r = file.match(/([^/]+)\.js$/);
    return words(r ? r[1] : file) || file;
}

const FRAME = /^\s*at (?:async )?(?:(.*?) \()?(?:file:\/\/)?(\/[^()]+?):(\d+):\d+\)?\s*$/;

/**
 * The feature behind a delete, from a stack trace (Error().stack with async frames).
 * @returns {{ file: string|null, fn: string|null, line: number|null, label: string }}
 */
export function featureFromStack(stack, root = REPO_ROOT) {
    const rootSlash = root.endsWith('/') ? root : `${root}/`;
    let fallback = null;
    for (const raw of String(stack || '').split('\n')) {
        const m = raw.match(FRAME);
        if (!m) continue;
        const abs = m[2];
        if (!abs.startsWith(rootSlash) || abs.includes('/node_modules/')) continue;
        const file = abs.slice(rootSlash.length);
        if (SKIP_FILES.has(file)) continue;
        const fn = m[1] ? (m[1].replace(/^async /, '').split('.').pop().replace(/^<anonymous>$/, '') || null) : null;
        const frame = { file, fn, line: Number(m[3]) };
        if (FEATURE_DIRS.some((d) => file.startsWith(d))) return { ...frame, label: featureLabel(file, fn) };
        if (!fallback) fallback = frame;
    }
    if (fallback) return { ...fallback, label: featureLabel(fallback.file, fallback.fn) };
    return { file: null, fn: null, line: null, label: 'unknown feature' };
}

/** Capture a stack with enough frames (the default limit of 10 is used up inside discord.js). */
export function captureStack() {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 60;
    try { return new Error('delete-attribution').stack || ''; } finally { Error.stackTraceLimit = limit; }
}

// ---------------------------------------------------------------- the shared record of our bots' deletes

export const KEY_PREFIX = 'cf:msgdel:';
export const RECORD_TTL_MS = 15 * 60_000;

export function withTimeout(promise, ms) {
    let t;
    return Promise.race([
        promise,
        // Not unref'd: it is short and always cleared, and an unref'd one let a hanging Redis call strand the caller.
        new Promise((resolve) => { t = setTimeout(() => resolve(undefined), ms); }),
    ]).finally(() => clearTimeout(t));
}

/**
 * The record of deletes our bots asked for: this process's memory plus the shared Redis.
 * @param {object} deps
 * @param {() => Promise<object|null>} [deps.getRedis]  ioredis-shaped client (multi, mget) or null
 */
export function createDeleteStore({ getRedis = async () => null, ttlMs = RECORD_TTL_MS, localMax = 20_000, now = Date.now, timeoutMs = 400, log = null } = {}) {
    const local = new Map();   // messageId -> { rec, exp }
    const stats = { recorded: 0, redisWrites: 0, redisErrors: 0, localHits: 0, redisHits: 0, misses: 0 };

    function remember(id, rec) {
        local.delete(id);
        local.set(id, { rec, exp: now() + ttlMs });
        while (local.size > localMax) local.delete(local.keys().next().value);
    }

    async function redis() {
        try { return (await withTimeout(Promise.resolve(getRedis()), timeoutMs)) || null; } catch { return null; }
    }

    /** @param {{ messageIds: string[], channelId?: string|null, botId?: string|null, webhookId?: string|null, kind?: string, feature?: object, reason?: string|null, at?: number }} rec */
    async function record(rec) {
        let ids = (rec?.messageIds || []).map(String).filter((id) => SNOWFLAKE.test(id));
        // An interaction's @original nobody could resolve to a message id yet: keyed by the interaction instead
        // ('i:<interaction id>'); the delete log looks it up from the message's interactionMetadata.
        if (!ids.length && SNOWFLAKE.test(String(rec?.interactionId ?? ''))) ids = [`i:${rec.interactionId}`];
        if (!ids.length) return false;
        const compact = {
            k: rec.kind || 'single', c: rec.channelId || null, b: rec.botId || null, w: rec.webhookId || null,
            l: rec.feature?.label || null, f: rec.feature?.file || null, n: rec.feature?.fn || null,
            r: rec.reason ? String(rec.reason).slice(0, 300) : null, t: rec.at || now(), x: ids.length,
            ...(rec.forId ? { q: String(rec.forId) } : {}),
            ...(rec.interactionId ? { i: String(rec.interactionId) } : {}),
            ...(rec.original ? { o: 1 } : {}),
        };
        for (const id of ids) remember(id, compact);
        stats.recorded += ids.length;
        const r = await redis();
        if (!r) return true;
        try {
            const json = JSON.stringify(compact);
            const tx = r.multi();
            for (const id of ids) tx.set(KEY_PREFIX + id, json, 'PX', ttlMs);
            await withTimeout(tx['exec'](), timeoutMs);
            stats.redisWrites += ids.length;
        } catch (err) {
            stats.redisErrors++;
            log?.debug?.(`[DeleteAttribution] Redis write failed: ${err.message}`);
        }
        return true;
    }

    function fromLocal(id) {
        const hit = local.get(id);
        if (!hit) return null;
        if (hit.exp < now()) { local.delete(id); return null; }
        return hit.rec;
    }

    /** @returns {Promise<Map<string, object>>} messageId -> compact record */
    async function lookupMany(messageIds) {
        const out = new Map();
        const missing = [];
        for (const id of messageIds || []) {
            const rec = fromLocal(String(id));
            if (rec) { out.set(String(id), rec); stats.localHits++; } else missing.push(String(id));
        }
        if (!missing.length) return out;
        const r = await redis();
        if (r) {
            try {
                const vals = await withTimeout(r.mget(...missing.map((id) => KEY_PREFIX + id)), timeoutMs);
                (vals || []).forEach((v, i) => {
                    if (!v) return;
                    try { out.set(missing[i], JSON.parse(v)); stats.redisHits++; } catch { /* bad value */ }
                });
            } catch (err) {
                stats.redisErrors++;
                log?.debug?.(`[DeleteAttribution] Redis read failed: ${err.message}`);
            }
        }
        stats.misses += missing.filter((id) => !out.has(id)).length;
        return out;
    }

    async function lookup(messageId) {
        return (await lookupMany([messageId])).get(String(messageId)) || null;
    }

    return { record, lookup, lookupMany, stats, _local: local };
}

// ---------------------------------------------------------------- the audit log

export const AUDIT_MESSAGE_DELETE = 72;
export const AUDIT_MESSAGE_BULK_DELETE = 73;
export const AUDIT_MEMBER_BAN_ADD = 22;
export const AUDIT_FRESH_MS = 20_000;          // a new entry this young is a delete that just happened
export const AUDIT_UNSEEN_WINDOW_MS = 10 * 60_000;

/** A discord.js GuildAuditLogsEntry (or a raw-ish object) as the plain fields the matcher needs. */
export function normalizeAuditEntry(e) {
    const extra = e?.extra || e?.options || {};
    const channelId = extra.channel?.id ?? (typeof extra.channel === 'string' ? extra.channel : null) ?? extra.channel_id ?? null;
    return {
        id: String(e?.id ?? ''),
        action: e?.action ?? e?.action_type ?? null,
        executorId: e?.executorId ?? e?.executor?.id ?? e?.user_id ?? null,
        executorTag: e?.executor?.tag ?? e?.executor?.username ?? null,
        targetId: e?.targetId ?? e?.target?.id ?? e?.target_id ?? null,
        channelId,
        count: Number(extra.count ?? 1) || 1,
        createdTimestamp: Number(e?.createdTimestamp ?? snowflakeTime(e?.id) ?? 0),
        reason: e?.reason ?? null,
    };
}

/**
 * Turns successive audit-log fetches into "who deleted this one". Per guild it keeps each entry's last seen count and
 * the deletes that count accounts for but nobody has claimed yet (credits). A deletion claims one credit from an entry
 * for its author and channel.
 *   - an entry seen before whose count went up: +1 credit per increase (Discord's aggregation of repeated deletes)
 *   - a new entry created in the last AUDIT_FRESH_MS: credits = its count
 *   - the first fetch for a guild in this process: an older entry with count > 1 (younger than 10 min) may have just
 *     been incremented; it gets one UNCERTAIN credit, said so in the log
 */
export function createAuditMatcher({ now = Date.now, freshMs = AUDIT_FRESH_MS, unseenWindowMs = AUDIT_UNSEEN_WINDOW_MS, maxGuilds = 5000 } = {}) {
    const guilds = new Map();   // guildId -> Map(entryId -> state)

    function ingest(guildId, entries) {
        const first = !guilds.has(guildId);
        if (first) {
            guilds.set(guildId, new Map());
            if (guilds.size > maxGuilds) guilds.delete(guilds.keys().next().value);
        }
        const state = guilds.get(guildId);
        const t = now();
        for (const raw of entries || []) {
            const e = normalizeAuditEntry(raw);
            if (!e.id) continue;
            const prev = state.get(e.id);
            if (prev) {
                if (e.count > prev.count) { prev.credits += e.count - prev.count; prev.uncertain = false; }
                prev.count = e.count;
                continue;
            }
            const age = t - e.createdTimestamp;
            let credits = 0;
            let uncertain = false;
            if (age <= freshMs) credits = e.count;
            else if (first && e.count > 1 && age <= unseenWindowMs) { credits = 1; uncertain = true; }
            state.set(e.id, { ...e, credits, uncertain });
        }
        // Keep the newest 200 entries per guild (Discord returns the newest first; older ones stop aggregating).
        if (state.size > 200) for (const id of [...state.keys()].slice(0, state.size - 200)) state.delete(id);
    }

    /**
     * Claim one credit for a deletion.
     * @param {{ authorId?: string|null, channelId?: string|null, kind?: 'single'|'bulk' }} q
     */
    function take(guildId, { authorId = null, channelId = null, kind = 'single' } = {}) {
        const state = guilds.get(guildId);
        if (!state) return null;
        let best = null;
        for (const e of state.values()) {
            if (e.credits <= 0) continue;
            if (kind === 'bulk') {
                if (e.action !== null && e.action !== AUDIT_MESSAGE_BULK_DELETE) continue;
                if (channelId && e.targetId !== channelId) continue;
            } else {
                if (e.action !== null && e.action !== AUDIT_MESSAGE_DELETE) continue;
                if (channelId && e.channelId && e.channelId !== channelId) continue;
                if (authorId && e.targetId !== authorId) continue;
            }
            if (!best || (best.uncertain && !e.uncertain) || (best.uncertain === e.uncertain && e.createdTimestamp > best.createdTimestamp)) best = e;
        }
        if (!best) return null;
        best.credits--;
        return { executorId: best.executorId, executorTag: best.executorTag, reason: best.reason, entryId: best.id, count: best.count, uncertain: best.uncertain };
    }

    return { ingest, take, _guilds: guilds };
}

// ---------------------------------------------------------------- delete-log noise

/**
 * A bot's own short-lived reply that the same bot removed within this long of sending it (cooldown notices,
 * "needs a subcommand" hints, ephemeral-style cleanups) is stored with its attribution but gets no delete-log post.
 */
export const SELF_CLEANUP_WINDOW_MS = 60_000;

// Features whose posts are announcements: their deletions are always logged, however quickly they happen.
const ANNOUNCEMENT_FEATURE = /stream|announc|go-?live|cross-network|live|schedul|feed|shout-?out|showcase|giveaway|poll|starboard/i;
const ANNOUNCEMENT_TEXT = /\b(is (now )?live|went live|going live|live now|now live)\b/i;

/** True when a deleted message is (or was removed by) a go-live / announcement feature. */
export function isAnnouncementDeletion({ file = null, label = null, content = null, embedText = null } = {}) {
    if (file && ANNOUNCEMENT_FEATURE.test(file)) return true;
    if (label && ANNOUNCEMENT_FEATURE.test(label)) return true;
    return ANNOUNCEMENT_TEXT.test(String(content || '')) || ANNOUNCEMENT_TEXT.test(String(embedText || ''));
}

/**
 * Should the delete log stay quiet about this deletion? Only when ALL of these hold:
 *   - the author is a bot (not a person, not a channel webhook; an interaction reply's author is the bot itself)
 *   - that same bot deleted it: our REST record names the author as the deleter, or (another bot) the audit log has
 *     no moderator entry, so the author removed it
 *   - it was deleted within SELF_CLEANUP_WINDOW_MS of being sent
 *   - it is not a go-live or announcement post, and no announcement feature removed it
 * Anything a person deleted, anything unknown and anything older is always logged.
 * @returns {boolean}
 */
export function isSelfCleanup({ isBot = false, authorId = null, webhookId = null, attribution = null, sentAt = null, deletedAt = Date.now(),
    content = null, embedText = null, windowMs = SELF_CLEANUP_WINDOW_MS } = {}) {
    if (!isBot || !authorId || !attribution) return false;
    if (webhookId && webhookId !== authorId && webhookId !== attribution.byId) return false;   // a channel webhook's post
    const sameBot = (attribution.source === 'bot' && attribution.byId && attribution.byId === authorId)
        || (attribution.source === 'author' && !webhookId);
    if (!sameBot) return false;
    if (!Number.isFinite(sentAt) || !Number.isFinite(deletedAt)) return false;
    const age = deletedAt - sentAt;
    if (age < 0 || age > windowMs) return false;
    return !isAnnouncementDeletion({ file: attribution.file, label: attribution.label, content, embedText });
}

// ---------------------------------------------------------------- wording

/**
 * Why a deleted message has no stored copy. Order matters: the most certain reason first.
 * @param {object} o
 * @param {string} o.messageId
 * @param {number} [o.now]
 * @param {number|null} [o.botJoinedAt]       when the logging bot joined the server
 * @param {number} [o.retentionDays]
 * @param {number|null} [o.captureAllSince]   when every message (bots, webhooks, commands) started being stored
 * @param {number|null} [o.processStartedAt]  when this bot process started (it reads back the last 100 per channel)
 * @param {boolean} [o.channelReadable]       whether the bot can read this channel's history now
 * @returns {{ code: string, text: string }}
 */
export function whyNotStored({ messageId, now = Date.now(), botJoinedAt = null, retentionDays = null, formerRetention = null, captureAllSince = null, processStartedAt = null, channelReadable = true } = {}) {
    const sent = snowflakeTime(messageId);
    const ts = (ms, style = 'f') => `<t:${Math.floor(ms / 1000)}:${style}>`;
    if (!sent) return { code: 'unknown', text: 'Not stored: the message id is not valid, so its send time is unknown.' };
    if (botJoinedAt && sent < botJoinedAt) {
        return { code: 'before_join', text: `Not stored: sent ${ts(sent)}, before CertiFried joined this server (${ts(botJoinedAt, 'D')}).` };
    }
    // retentionDays null/0 = no time limit (message_logs since migration 488, unless the server set a shorter window)
    if (retentionDays && now - sent > retentionDays * 86_400_000) {
        return { code: 'retention', text: `Not stored: sent ${ts(sent, 'D')}, older than the ${retentionDays}-day message retention, so the copy was already removed.` };
    }
    // Copies were deleted after 90 days until the limit was dropped (formerRetention = { days, until }).
    if (formerRetention?.days && formerRetention?.until && sent < formerRetention.until - formerRetention.days * 86_400_000) {
        return { code: 'former_retention', text: `Not stored: sent ${ts(sent, 'D')}; copies were deleted after ${formerRetention.days} days until ${ts(formerRetention.until, 'D')}, so this one was already removed.` };
    }
    if (!channelReadable) {
        return { code: 'no_access', text: `Not stored: sent ${ts(sent)}; CertiFried cannot read message history in this channel, so it never saw it.` };
    }
    if (captureAllSince && sent < captureAllSince) {
        return { code: 'before_capture_all', text: `Not stored: sent ${ts(sent)}, before ${ts(captureAllSince, 'D')}, when CertiFried did not yet store bot, webhook or command messages.` };
    }
    if (processStartedAt && sent < processStartedAt) {
        return { code: 'offline', text: `Not stored: sent ${ts(sent)}, while this bot was offline or restarting, and it was not among the last 100 messages read back at startup (${ts(processStartedAt)}).` };
    }
    return { code: 'not_received', text: `Not stored: sent ${ts(sent)}, but this bot never received it (Discord did not deliver it, or saving it failed; see the bot logs).` };
}

/**
 * The "Deleted by" line.
 * @param {null|{ source: string, byTag?: string|null, byId?: string|null, label?: string|null, file?: string|null, reason?: string|null, forId?: string|null, byBot?: boolean, uncertain?: boolean, why?: string|null }} a
 */
export function describeDeleter(a) {
    if (!a) return 'Unknown';
    const who = a.byTag || (a.byId ? `<@${a.byId}>` : null);
    const reason = a.reason ? `\nReason: ${String(a.reason).slice(0, 200)}` : '';
    switch (a.source) {
        case 'bot': {
            const short = a.file ? a.file.replace(/^.*\//, '').replace(/\.js$/, '') : null;
            const feature = a.label ? (short ? `${a.label} — ${short}` : a.label) : null;
            return `${who || 'a CertiFried bot'}${feature ? ` (${feature})` : ''}${a.forId ? `, for <@${a.forId}>` : ''}${reason}`;
        }
        case 'moderator':
            return `${who || 'a moderator'}${a.byId && a.byTag ? ` (${a.byId})` : ''}${a.byBot ? ' · bot' : ''}${a.uncertain ? ' (most likely; from an earlier audit-log entry)' : ''}${reason}`;
        case 'author':
            return a.why ? `The author (self-delete; ${a.why})` : 'The author (self-delete)';
        default:
            return `Unknown${a.why ? ` (${a.why})` : ''}`;
    }
}
