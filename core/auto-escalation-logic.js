/*
 * Automatic escalation: the pure rules (no Discord, DB or network; tests/auto-escalation.test.js).
 * The live side is core/auto-escalation.js.
 *
 * Two triggers, both OFF until a server switches them on (phishing_config esc_multichannel_enabled /
 * esc_signature_enabled, migration 490):
 *
 *   multiple channels  a message one of our detectors flagged (AI moderation at card level, phishing, scam text /
 *                      OCR, the scam-image blocklist, commission spam, the message-threat stages) AND the same
 *                      member posted the same or near-same content (spam-similarity, or the same attachment) in
 *                      at least `minChannels` channels inside the window, or two flagged posts in two channels.
 *                      A duplicate with no flag anywhere in it is never enough: that stays with adaptive spam.
 *   known signature    the message matches something already known to be bad, so it is acted on at first sight:
 *                      a confirmed text / domain / invite signature (ai_mod_signatures), a cached strong-model scam
 *                      verdict, a blocklisted image, a known phishing domain, or a near-copy of a message staff
 *                      confirmed as a scam (ai_mod_labels; other servers' only when they share and this one uses
 *                      the network list).
 *
 *   raid wave          (migration 492, esc_wave_enabled) several NEW members (joined within esc_wave_join_hours)
 *                      post the same or near-same content within esc_wave_window_seconds, and that content is
 *                      flagged by a detector or carries a link: all of them are acted on at once, with one summary
 *                      card. Several newcomers saying "hi" (no flag, no link) is never a wave.
 *
 * "Near-same" is the trigram containment of the text (spam-similarity), the same attachment (name, size,
 * dimensions), or the same picture under another name or size (core/image-fingerprint.js sameImage: dHash
 * Hamming <= 10 and colour <= 14). Pictures are only fingerprinted for messages a detector flagged, copies of a
 * flagged member's post, or when confirmed scam pictures exist to compare with (core/auto-escalation.js).
 *
 * The action is the server's choice (ban by default, kick or timeout), with a fallback when a permission is
 * missing: ban/kick → timeout → delete only. Every threshold is in T and WAVE_* below.
 */
import { normaliseForSimilarity, shingles, similarity, DEFAULT_SIMILARITY } from './spam-similarity.js';
import { anySameImage } from './image-fingerprint.js';

export const AUTO_ACTIONS = Object.freeze(['ban', 'kick', 'timeout']);
export const AUTO_ACTION_LABEL = Object.freeze({ ban: 'Ban', kick: 'Kick', timeout: 'Timeout', delete: 'Delete only' });
export const DEFAULTS = Object.freeze({ action: 'ban', windowSeconds: 120, minChannels: 2, timeoutMinutes: 1440, dailyCap: 50 });
export const LIMITS = Object.freeze({ windowSeconds: [30, 900], minChannels: [2, 10], timeoutMinutes: [1, 40320], dailyCap: [1, 500] });

/** AI moderation categories an automatic ban may follow (the ones whose maximum is ban). */
export const BANNABLE = Object.freeze(['scam', 'crypto_fraud', 'malicious_link', 'impersonation', 'spam_bot', 'raid']);

/** Every threshold, in one place (also in the report). */
export const T = Object.freeze({
    NEAR_DUP: DEFAULT_SIMILARITY,   // 0.65 containment of word trigrams (core/spam-similarity.js), or the same attachment
    AI_FLAG: 0.80,                  // an AI moderation verdict counts as a flag from this confidence (strong model)...
    AI_FLAG_WEAK: 0.90,             // ...or this when only the small model answered
    CACHED_VERDICT: 0.90,           // known signature: a cached strong-model scam verdict at this confidence...
    CACHED_MIN_SCORE: 3,            // ...on a message the cheap checks already found suspicious (the AI is never asked below 3)
    SIG_SIMILAR_CONF: 0.80,         // an embedding >= 0.92 to a confirmed scam counts only with an AI flag at this confidence
    PRIOR_JACCARD_GUILD: 0.60,      // near-copy of a scam staff confirmed in this server (Jaccard of word trigrams)
    PRIOR_JACCARD_NETWORK: 0.75,    // ...in a server that shares with the network
    PRIOR_MIN_SHINGLES: 8,          // both texts need at least this many word trigrams (about ten words)
    TEXT_SIG_MIN_CHARS: 20,         // an exact text signature acts at first sight only on a message this long...
    TEXT_SIG_MIN_WORDS: 4,          // ...with at least this many words ("hi" can never become a ban)
    LOCK_MS: 120_000,               // one escalation per member at a time; later posts in this time are just deleted
    KEEP_MS: 15 * 60_000,           // how long posts are remembered (the longest window allowed)
});

const clampInt = (v, [lo, hi], d) => {
    if (v == null || v === '') return d;
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};

/** phishing_config row → the escalation settings. Missing columns (migration 490 not run) read as off. */
export function autoEscFrom(row) {
    const r = row || {};
    return {
        multichannel: !!Number(r.esc_multichannel_enabled ?? 0),
        signature: !!Number(r.esc_signature_enabled ?? 0),
        action: AUTO_ACTIONS.includes(String(r.esc_auto_action)) ? String(r.esc_auto_action) : DEFAULTS.action,
        windowSeconds: clampInt(r.esc_auto_window_seconds, LIMITS.windowSeconds, DEFAULTS.windowSeconds),
        minChannels: clampInt(r.esc_auto_min_channels, LIMITS.minChannels, DEFAULTS.minChannels),
        timeoutMinutes: clampInt(r.esc_auto_timeout_minutes, LIMITS.timeoutMinutes, DEFAULTS.timeoutMinutes),
        dailyCap: clampInt(r.esc_auto_daily_cap, LIMITS.dailyCap, DEFAULTS.dailyCap),
        useNetwork: r.ai_mod_use_network == null ? true : !!Number(r.ai_mod_use_network),
        breakerTripped: !!r.breaker_tripped_at,
        migrated: !!row && Object.prototype.hasOwnProperty.call(row, 'esc_multichannel_enabled'),
        wave: waveFrom(row),
    };
}

// ── raid waves (migration 492) ───────────────────────────────────────────────

export const WAVE_GUARDS = Object.freeze(['off', 'slowmode', 'lock']);
export const WAVE_GUARD_LABEL = Object.freeze({ off: 'Off', slowmode: 'Slow mode', lock: 'Lock (members cannot post)' });
export const WAVE_DEFAULTS = Object.freeze({ minAccounts: 3, windowSeconds: 300, joinHours: 24, guard: 'off', guardMinutes: 10, slowmodeSeconds: 30 });
export const WAVE_LIMITS = Object.freeze({ minAccounts: [2, 20], windowSeconds: [60, 1800], joinHours: [1, 168], guardMinutes: [1, 60], slowmodeSeconds: [5, 21600] });
export const WAVE_MAX_CHANNELS = 5;      // a guard touches at most this many channels
export const WAVE_MAX_MEMBERS = 50;      // one wave acts on at most this many members

/** phishing_config row → the raid-wave settings. Missing columns (migration 492 not run) read as off. */
export function waveFrom(row) {
    const r = row || {};
    return {
        enabled: !!Number(r.esc_wave_enabled ?? 0),
        minAccounts: clampInt(r.esc_wave_min_accounts, WAVE_LIMITS.minAccounts, WAVE_DEFAULTS.minAccounts),
        windowSeconds: clampInt(r.esc_wave_window_seconds, WAVE_LIMITS.windowSeconds, WAVE_DEFAULTS.windowSeconds),
        joinHours: clampInt(r.esc_wave_join_hours, WAVE_LIMITS.joinHours, WAVE_DEFAULTS.joinHours),
        guard: WAVE_GUARDS.includes(String(r.esc_wave_guard)) ? String(r.esc_wave_guard) : WAVE_DEFAULTS.guard,
        guardMinutes: clampInt(r.esc_wave_guard_minutes, WAVE_LIMITS.guardMinutes, WAVE_DEFAULTS.guardMinutes),
        slowmodeSeconds: clampInt(r.esc_wave_slowmode_seconds, WAVE_LIMITS.slowmodeSeconds, WAVE_DEFAULTS.slowmodeSeconds),
        migrated: !!row && Object.prototype.hasOwnProperty.call(row, 'esc_wave_enabled'),
    };
}

/** Joined recently enough, at the time of the post, to count towards a wave. Unknown join time never counts. */
export function isNewcomer(joinedAt, at, joinHours = WAVE_DEFAULTS.joinHours) {
    return Number.isFinite(joinedAt) && joinedAt > 0 && at - joinedAt >= -60_000 && at - joinedAt <= joinHours * 3_600_000;
}

/**
 * Recent posts of newcomers, per server (the raid-wave check). Bounded per server and in servers.
 * A post: a PostTracker post plus { userId, joinedAt, links }.
 */
export class WaveTracker {
    constructor({ maxPostsPerGuild = 400, maxGuilds = 2000, keepMs = WAVE_LIMITS.windowSeconds[1] * 1000 } = {}) {
        this.maxPostsPerGuild = maxPostsPerGuild;
        this.maxGuilds = maxGuilds;
        this.keepMs = keepMs;
        this.guilds = new Map();   // guildId -> [post]
    }

    list(guildId, now = Date.now()) {
        const live = (this.guilds.get(guildId) || []).filter(p => now - p.at <= this.keepMs);
        if (live.length) this.guilds.set(guildId, live); else this.guilds.delete(guildId);
        return live;
    }

    find(guildId, messageId) { return (this.guilds.get(guildId) || []).find(p => p.messageId === String(messageId)) || null; }

    /** Record a newcomer's post (idempotent per message id). */
    add(guildId, post) {
        const existing = this.find(guildId, post.messageId);
        if (existing) return existing;
        if (!this.guilds.has(guildId)) {
            if (this.guilds.size >= this.maxGuilds) this.guilds.delete(this.guilds.keys().next().value);
            this.guilds.set(guildId, []);
        }
        const list = this.guilds.get(guildId);
        list.push(post);
        while (list.length > this.maxPostsPerGuild) list.shift();
        return post;
    }

    /** A flagged newcomer post with pictures in the window (then other newcomers' pictures are worth comparing). */
    hasFlaggedImages(guildId, now, windowMs) {
        return this.list(guildId, now).some(p => now - p.at <= windowMs && p.flags.length && p.imgs?.length);
    }

    clear() { this.guilds.clear(); }
}

/**
 * Is `target` part of a raid wave? Newcomers' posts in the window that are the same or near-same as it, from at
 * least `minAccounts` different members, with a detector's flag on at least one of them or a link in the content.
 * @param {Array} posts     WaveTracker.list() for the server
 * @param {object} target   the post just recorded or flagged
 * @param {object} wcfg     waveFrom()
 * @param {Set<string>} [done]  members a wave already acted on (they count, but are never acted on twice)
 * @returns {null | { trigger:'wave', users:string[], fresh:string[], posts:object[], channels:string[], spanMs:number,
 *                    flagged:boolean, linked:boolean, detections:number[] }}
 */
export function decideWave(posts, target, wcfg, now = Date.now(), done = new Set()) {
    if (!wcfg?.enabled || !target) return null;
    const windowMs = wcfg.windowSeconds * 1000;
    const live = (posts || []).filter(p => now - p.at <= windowMs && isNewcomer(p.joinedAt, p.at, wcfg.joinHours));
    if (!live.includes(target)) {
        if (!isNewcomer(target.joinedAt, target.at, wcfg.joinHours)) return null;
        live.push(target);
    }
    const cluster = live.filter(p => sameContent(p, target));
    const users = [...new Set(cluster.map(p => p.userId))];
    if (users.length < wcfg.minAccounts) return null;
    const flagged = cluster.some(p => p.flags?.length);
    const linked = cluster.some(p => p.links);
    if (!flagged && !linked) return null;   // "hi" from several newcomers: no flag, no link, not a wave
    const ats = cluster.map(p => p.at);
    return {
        trigger: 'wave', users, fresh: users.filter(u => !done.has(u)).slice(0, WAVE_MAX_MEMBERS), posts: cluster,
        channels: [...new Set(cluster.map(p => p.channelId))], spanMs: Math.max(...ats) - Math.min(...ats), flagged, linked,
        detections: [...new Set(cluster.flatMap(p => (p.flags || []).map(f => f.detectionId)).filter(id => Number.isInteger(id) && id > 0))],
    };
}

/** The "Why" lines of the wave's summary card. */
export function waveReasons(plan, wcfg) {
    const lines = [
        `Raid wave: ${plan.users.length} members who joined in the last ${wcfg.joinHours} h posted the same or almost the same content within ${seconds(plan.spanMs)} (needs ${wcfg.minAccounts} within ${Math.round(wcfg.windowSeconds / 60)} min)`,
        plan.flagged ? 'At least one copy was caught by a filter' : 'The content carries a link',
        `Channels: ${plan.channels.map(id => `<#${id}>`).join(', ')}`,
    ];
    if (plan.detections?.length) lines.push(`Earlier detection${plan.detections.length === 1 ? '' : 's'}: ${plan.detections.map(id => `#${id}`).join(', ')}`);
    return lines;
}

// ── what counts as a flag ────────────────────────────────────────────────────

/**
 * An AI moderation result → a flag for the escalation, or null.
 * strength 'known' (with `signature`, a plain-words description) when it matched something already known to be bad.
 * @param {object} p
 * @param {{catch:boolean, category:string|null, confidence:number}} p.decision   decideAction()
 * @param {object|null} [p.classification]   the model's answer (weak = only the small model answered)
 * @param {boolean} [p.cached]                the answer came from the verdict cache
 * @param {number} [p.score]                  weighted cheap score
 * @param {Array<{id:string, detail?:string}>} [p.signals]
 * @param {boolean} [p.known]                 an exact confirmed signature matched (band 'known')
 * @param {string} [p.text]                   the message text (for the first-sight length guard on text signatures)
 */
export function aiFlagFrom({ decision, classification = null, cached = false, score = 0, signals = [], known = false, text = '' }) {
    if (!decision?.catch || !BANNABLE.includes(decision.category)) return null;
    const ids = new Set((signals || []).map(s => s.id));
    const weak = !!classification?.weak;
    const conf = Number(decision.confidence) || 0;
    let signature = null;
    if ((known || ids.has('signature_exact')) && longEnoughForTextSignature(text)) signature = 'a confirmed scam message (exact text signature)';
    else if (ids.has('signature_domain')) signature = 'a domain confirmed as a scam';
    else if (ids.has('signature_invite')) signature = 'an invite to a server confirmed as a scam';
    else if (ids.has('link_phishing_listed')) signature = 'a known phishing domain';
    else if (cached && !weak && conf >= T.CACHED_VERDICT && score >= T.CACHED_MIN_SCORE) signature = `the same text was already judged a scam (${Math.round(conf * 100)}%, cached verdict)`;
    else if (ids.has('signature_similar_high') && !weak && conf >= T.SIG_SIMILAR_CONF) signature = 'very close to a confirmed scam (embedding similarity 0.92 or more)';
    const counts = !!signature || (weak ? conf >= T.AI_FLAG_WEAK : conf >= T.AI_FLAG);
    if (!counts) return null;
    return { detector: 'ai_moderation', strength: signature ? 'known' : 'flag', signature, category: decision.category, confidence: conf };
}

/** First-sight guard for exact text signatures: long enough that a common phrase can never match. */
export function longEnoughForTextSignature(text) {
    const n = normaliseForSimilarity(text);
    return n.replace(/\s/g, '').length >= T.TEXT_SIG_MIN_CHARS && n.split(' ').filter(Boolean).length >= T.TEXT_SIG_MIN_WORDS;
}

// ── near-copies of confirmed scams ───────────────────────────────────────────

export function jaccard(A, B) {
    if (!A?.size || !B?.size) return 0;
    let inter = 0;
    const [small, large] = A.size <= B.size ? [A, B] : [B, A];
    for (const s of small) if (large.has(s)) inter++;
    return inter / (A.size + B.size - inter);
}

/** A stored text sample ("message [image text] ocr") → the shingles of the message part. */
export function sampleShingles(sample) {
    const text = String(sample || '').split(' [image text] ')[0];
    return shingles(normaliseForSimilarity(text));
}

/**
 * The best near-copy of a confirmed scam, or null.
 * @param {string} text
 * @param {Array<{ guildId:string, detectionId:number|null, shingles:Set<string>, category:string }>} samples
 * @param {string} guildId   this server (its own samples use the lower bar)
 */
export function priorMatch(text, samples, guildId) {
    const sh = shingles(normaliseForSimilarity(text));
    if (sh.size < T.PRIOR_MIN_SHINGLES) return null;
    let best = null;
    for (const s of samples || []) {
        if (!s?.shingles || s.shingles.size < T.PRIOR_MIN_SHINGLES) continue;
        const own = s.guildId === guildId;
        const j = jaccard(sh, s.shingles);
        if (j >= (own ? T.PRIOR_JACCARD_GUILD : T.PRIOR_JACCARD_NETWORK) && (!best || j > best.similarity)) best = { ...s, own, similarity: Number(j.toFixed(3)) };
    }
    return best;
}

// ── the posts a member made recently ─────────────────────────────────────────

/**
 * Recent posts per (guild, member), with the flags our detectors put on them. Bounded: a fixed number of posts per
 * member and of members, evicted oldest first.
 */
export class PostTracker {
    constructor({ maxPostsPerUser = 25, maxUsers = 5000, keepMs = T.KEEP_MS } = {}) {
        this.maxPostsPerUser = maxPostsPerUser;
        this.maxUsers = maxUsers;
        this.keepMs = keepMs;
        this.users = new Map();   // "guild:user" -> [post]
    }

    static postOf({ messageId, channelId, content = '', attKey = null, at, imgs = null }) {
        return { messageId: String(messageId), channelId: String(channelId), shingles: shingles(normaliseForSimilarity(content)), attKey: attKey || null, imgs: imgs || null, at, flags: [], deleted: false };
    }

    list(guildId, userId, now = Date.now()) {
        const k = `${guildId}:${userId}`;
        const live = (this.users.get(k) || []).filter(p => now - p.at <= this.keepMs);
        if (live.length) this.users.set(k, live); else this.users.delete(k);
        return live;
    }

    find(guildId, userId, messageId) {
        return (this.users.get(`${guildId}:${userId}`) || []).find(p => p.messageId === String(messageId)) || null;
    }

    /** Record a post (idempotent per message id). */
    add(guildId, userId, post) {
        const k = `${guildId}:${userId}`;
        const existing = this.find(guildId, userId, post.messageId);
        if (existing) return existing;
        if (!this.users.has(k)) {
            if (this.users.size >= this.maxUsers) this.users.delete(this.users.keys().next().value);
            this.users.set(k, []);
        }
        const list = this.users.get(k);
        const p = post.shingles ? post : PostTracker.postOf(post);
        list.push(p);
        while (list.length > this.maxPostsPerUser) list.shift();
        return p;
    }

    /** Put a detector's flag on a post (recording the post first when it was not seen). */
    mark(guildId, userId, post, flag) {
        const p = this.add(guildId, userId, post);
        if (flag && !p.flags.some(f => f.detector === flag.detector && f.detectionId === flag.detectionId && f.strength === flag.strength)) p.flags.push(flag);
        return p;
    }

    forget(guildId, userId) { this.users.delete(`${guildId}:${userId}`); }
    clear() { this.users.clear(); }
}

/**
 * Same or near-same content: the same attachment, the same picture under another name or size (when both posts'
 * pictures were fingerprinted), or 0.65+ containment of the text.
 */
export function sameContent(a, b, threshold = T.NEAR_DUP) {
    if (a === b) return true;
    if (a.attKey && b.attKey && a.attKey === b.attKey) return true;
    if (a.imgs?.length && b.imgs?.length && anySameImage(a.imgs, b.imgs)) return true;
    if (!a.shingles?.size || !b.shingles?.size) return false;
    return similarity(a.shingles, b.shingles) >= threshold;
}

/**
 * Decide whether to escalate, from the member's recent posts and the one just seen / flagged.
 * @param {Array} posts      PostTracker.list() for the member
 * @param {object} target    the post just recorded or flagged (one of `posts`)
 * @param {object} cfg       autoEscFrom()
 * @returns {null | { trigger:'multichannel'|'signature', signature:string|null, channels:string[], posts:object[],
 *                    flagged:object[], spanMs:number, detections:number[] }}
 */
export function decide(posts, target, cfg, now = Date.now()) {
    if (!target || (!cfg?.multichannel && !cfg?.signature)) return null;
    const windowMs = (cfg.windowSeconds || DEFAULTS.windowSeconds) * 1000;
    // Posts a detector (or an earlier sweep) already removed still count: they were posted.
    const live = (posts || []).filter(p => now - p.at <= windowMs);
    if (!live.includes(target)) live.push(target);
    const dup = live.filter(p => sameContent(p, target));
    const flagged = live.filter(p => p.flags.length);
    const evidence = [...new Set([...dup, ...flagged])];
    const result = (trigger, signature, set) => {
        const ats = set.map(p => p.at);
        return {
            trigger, signature, channels: [...new Set(set.map(p => p.channelId))], posts: set, flagged: set.filter(p => p.flags.length),
            spanMs: ats.length ? Math.max(...ats) - Math.min(...ats) : 0,
            detections: [...new Set(set.flatMap(p => p.flags.map(f => f.detectionId)).filter(id => Number.isInteger(id) && id > 0))],
        };
    };

    if (cfg.signature) {
        // The target itself matched something known, or it is a copy of a post that did a moment ago.
        const own = target.flags.find(f => f.strength === 'known');
        const copied = own ? null : dup.filter(p => p !== target).flatMap(p => p.flags).find(f => f.strength === 'known');
        const hit = own || copied;
        if (hit) return result('signature', copied ? `a copy of a message just removed for matching ${hit.signature}` : hit.signature, evidence);
    }
    if (cfg.multichannel) {
        // The target must be tied to a flag: flagged itself, or a near-copy of a flagged post. Pure duplicates never are.
        const tied = target.flags.length > 0 || dup.some(p => p !== target && p.flags.length);
        if (!tied) return null;
        const channels = new Set(evidence.map(p => p.channelId));
        if (channels.size >= (cfg.minChannels || DEFAULTS.minChannels)) return result('multichannel', null, evidence);
    }
    return null;
}

// ── the action ───────────────────────────────────────────────────────────────

const RANK = { review: 0, log: 0, delete: 1, timeout: 2, kick: 3, ban: 4 };
/** The harsher of two actions (the server's escalation action vs what the detector already chose). */
export function harsher(a, b) { return (RANK[b] ?? -1) > (RANK[a] ?? -1) ? b : a; }

export function fallbackChain(action) {
    return { ban: ['ban', 'timeout', 'delete'], kick: ['kick', 'timeout', 'delete'], timeout: ['timeout', 'delete'] }[action] || ['delete'];
}

const VERB = { ban: 'ban them', kick: 'kick them', timeout: 'time them out' };
/**
 * The first action of the fallback chain the bot can carry out. Delete only is the floor (its own failure is
 * reported as "manual action needed" like any other).
 * @param {string} action
 * @param {(action:string) => string|null} cannot   why the bot cannot do it, or null
 * @returns {{ action:string, fellBack:boolean, notes:string[], first:{action:string, why:string}|null }}
 */
export function pickAction(action, cannot) {
    const notes = [];
    let first = null;
    for (const a of fallbackChain(action)) {
        const why = a === 'delete' ? null : cannot(a);
        if (!why) {
            if (a !== action) notes.push(`So it ${a === 'delete' ? 'only deleted the messages' : `fell back to a ${AUTO_ACTION_LABEL[a].toLowerCase()}`}.`);
            return { action: a, fellBack: a !== action, notes, first };
        }
        if (!first) first = { action: a, why };
        notes.push(`Could not ${VERB[a] || a}: ${String(why).replace(/\*\*/g, '')}`);
    }
    return { action: 'delete', fellBack: true, notes, first };
}

const seconds = (ms) => (ms < 90_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`);

/** The "Why" lines of the card for an automatic action. */
export function escalationReasons(plan, { removedOthers = 0, windowSeconds = DEFAULTS.windowSeconds } = {}) {
    const lines = [];
    const chans = plan.channels.map(id => `<#${id}>`).join(', ');
    if (plan.trigger === 'multichannel') {
        lines.push(`Acted automatically: flagged content posted in ${plan.channels.length} channels within ${seconds(plan.spanMs)} (window ${windowSeconds} s): ${chans}`);
    } else {
        lines.push(`Acted automatically on first sight: matches ${plan.signature}${plan.channels.length > 1 ? ` (seen in ${chans})` : ''}`);
    }
    if (plan.detections?.length) lines.push(`Earlier detection${plan.detections.length === 1 ? '' : 's'}: ${plan.detections.map(id => `#${id}`).join(', ')}`);
    const flaggedBy = [...new Set((plan.flagged || []).flatMap(p => p.flags.map(f => f.label || f.detector)))].filter(Boolean);
    if (flaggedBy.length) lines.push(`Flagged by: ${flaggedBy.join(', ').replace(/_/g, ' ')}`);
    if (removedOthers) lines.push(`Removed ${removedOthers} other matching message${removedOthers === 1 ? '' : 's'} by them.`);
    return lines;
}

export const TRIGGER_LABEL = Object.freeze({ multichannel: 'posted in several channels', signature: 'known scam', wave: 'raid wave' });

export default {
    AUTO_ACTIONS, AUTO_ACTION_LABEL, DEFAULTS, LIMITS, BANNABLE, T, TRIGGER_LABEL,
    WAVE_GUARDS, WAVE_GUARD_LABEL, WAVE_DEFAULTS, WAVE_LIMITS, WAVE_MAX_CHANNELS, WAVE_MAX_MEMBERS,
    waveFrom, isNewcomer, WaveTracker, decideWave, waveReasons,
    autoEscFrom, aiFlagFrom, longEnoughForTextSignature, jaccard, sampleShingles, priorMatch, PostTracker, sameContent, decide,
    harsher, fallbackChain, pickAction, escalationReasons,
};
