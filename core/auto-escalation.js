/*
 * Automatic escalation: the live side (rules and thresholds in core/auto-escalation-logic.js).
 *
 * Until a server switches it on, every detector only does what it did before (AI moderation, for one, only posts a
 * review card and leaves the message up). With it on, the bot acts by itself when:
 *   - a flagged message is part of a multi-channel wave (esc_multichannel_enabled), or
 *   - a message matches something already known to be bad (esc_signature_enabled), or
 *   - several new members post the same flagged or link-bearing content at once: a raid wave (esc_wave_enabled,
 *     migration 492), acted on as one, with one summary card and an optional slow mode / lock of the channels.
 * All are columns of phishing_config (migrations 490 and 492), shown on the dashboard's AI moderation page.
 *
 * WHERE IT HOOKS IN (extends the existing detectors, no parallel pipeline)
 *   events/messageCreate.js          onMessage(): records every post of a non-staff member in a server that has it
 *                                    on, and acts at once on a copy of a flagged post or of a confirmed scam
 *   core/ai-moderation.js            screenMessage: a card-level verdict goes through onFlag() before enforce()
 *   core/phishing-detection-manager  takeAction: known phishing domain (known) / scam text in an image (flag)
 *   core/image-blocklist.js          a blocklisted image (known)
 *   core/commission-spam-filter.js   a deleted commission ad (flag)
 *   core/message-threats.js enforce  obfuscated links, QR codes, image-text rules, AutoMod escalation (flag)
 *
 * WHAT IT DOES
 *   1. deletes the member's other matching messages of the window in every channel;
 *   2. applies the server's action through message-threats enforce() (holds, staff, the allowlist, the ban circuit
 *      breaker and "manual action needed" all apply), falling back ban/kick → timeout → delete only when a
 *      permission is missing, and saying so on the card;
 *   3. posts the card (what was done automatically and why, with an Undo button), edits the earlier review cards of
 *      that member so they no longer say "message left up" (also cards from before a restart: their reference is on
 *      the detection row), clears their review-queue rows;
 *   4. records ai_mod_labels 'confirmed' (source 'auto') for every detection involved, like a staff ban does, so the
 *      signatures and signal weights keep learning. Undo labels them 'fine' instead, and takes back the ban's
 *      signal to the global ban network (core/global-ban-manager.js withdrawBanSignal).
 *   Daily cap (esc_auto_daily_cap) and the breaker (breaker_tripped_at) are honoured: over the cap, or with the
 *   breaker tripped, the detectors behave exactly as without this feature.
 *
 * PICTURES (hash only): a message's images are fingerprinted (core/image-fingerprint.js, dHash + colour, computed
 * here, nothing sent anywhere) only when a detector flagged it, when it may be a copy of a flagged post (same member,
 * or a newcomer while a flagged picture is part of a possible wave), or when there are confirmed scam pictures to
 * compare with. Fingerprints live in memory with the post (at most 15 / 30 minutes); only a flagged message's keys are
 * written, on its detection (evidence.image_hashes), and only a confirmed one becomes a signature.
 *
 * Never: staff (Manage Messages or above, owner), allowlisted members or roles, the automod whitelist, bots,
 * webhooks, ignored channels.
 */
import logger from '../utils/logger.js';
import pool from '../utils/db.js';
import { attachmentKey } from './spam-similarity.js';
import { contentKey, fenceSafe } from './ai-moderation-logic.js';
import { imageAttachments } from './message-images.js';
import { messageImageFingerprints } from './image-fingerprint.js';
import { extractLinks } from './link-policy.js';
import { extractInviteCodes } from './link-intel-logic.js';
import { isSafeDomain } from './safe-domains.js';
import {
    T, BANNABLE, AUTO_ACTION_LABEL, TRIGGER_LABEL, PostTracker, autoEscFrom, decide, priorMatch, sampleShingles, harsher,
    escalationReasons, longEnoughForTextSignature, WaveTracker, decideWave, waveReasons, isNewcomer, WAVE_MAX_CHANNELS,
    WAVE_GUARD_LABEL,
} from './auto-escalation-logic.js';

const LOG = '[AutoEscalation]';
const tracker = new PostTracker();
const waves = new WaveTracker();
const activeWaves = new Map();   // guildId -> { id, at, users:Set, members:[], ref, channels:Set, guarded:Set, flagged, linked }
const locks = new Map();    // `${guildId}:${userId}` -> ms of the escalation
const daily = new Map();    // guildId -> { day, n, loaded }
const guardTimers = new Map();   // waveId -> timeout
const waveBusy = new Map();      // guildId -> promise of the wave being acted on (one at a time per server)
const SAMPLE_TTL = 10 * 60_000;
let samples = { at: 0, byGuild: new Map(), network: [], sharing: new Set(), loading: null };
let deps = null;

const dayKey = (now) => new Date(now).toISOString().slice(0, 10);
const VERB = { banned: 'banned', kicked: 'kicked', timeout: 'timed out', deleted: 'messages deleted', flagged: 'flagged (bans paused)', failed: 'could not act', staff: 'staff (left alone)', held: 'exempt (left alone)' };

// ── dependencies (tests replace them all; nothing below touches the DB or Discord in tests) ──

function realDeps() {
    const mt = () => import('./message-threats.js');
    const ai = () => import('./ai-moderation.js');
    return {
        now: () => Date.now(),
        row: async (guildId) => (await (await mt()).getSettings(guildId)).row,
        isStaff: async (member) => (await mt()).isStaffMember(member),
        isExempt: async (member) => (await (await import('./protection-exempt.js')).isExempt(member)).exempt,
        isIgnoredChannel: async (channel) => (await import('./protection-exempt.js')).isIgnoredChannel(channel),
        isWhitelisted: async (guildId, userId) => (await import('../utils/automod-whitelist.js')).isWhitelisted(guildId, userId),
        optedOut: async (userId) => (await import('./privacy-settings.js')).isMessageLoggingOptedOut(userId),
        enforce: async (d) => (await mt()).enforce(d),
        supersede: async (guild, ids, opts) => (await mt()).supersedeCards(guild, ids, opts),
        label: async (guild, id, label, opts) => (await ai()).labelDetection(guild, id, label, opts),
        knownText: async (guildId, text, useNetwork) => (await ai()).knownTextSignature(guildId, text, useNetwork),
        knownImage: async (guildId, fps, useNetwork) => (await ai()).knownImageSignature(guildId, fps, useNetwork),
        hasImageSigs: async (guildId, useNetwork) => (await ai()).hasImageSignatures(guildId, useNetwork),
        imageFingerprints: (message) => messageImageFingerprints(message),
        priorSamples: (guildId, useNetwork) => loadSamples(guildId, useNetwork),
        countToday: async (guildId, now) => {
            const since = new Date(`${dayKey(now)}T00:00:00Z`);
            const [[r]] = await pool.execute(
                `SELECT COUNT(*) AS n FROM phishing_detections WHERE guild_id = ? AND created_at >= ? AND evidence LIKE '%"auto_escalation":{%'`, [guildId, since]);
            return Number(r?.n || 0);
        },
        fetchMember: async (guild, userId) => guild.members?.cache?.get(userId) || await guild.members?.fetch?.(userId).catch(() => null) || null,
        // raid waves (table raid_waves, migration 492)
        waveCreate: async (guildId, w) => {
            const [res] = await pool.execute(
                'INSERT INTO raid_waves (guild_id, trigger_kind, channels, members, guard_mode) VALUES (?, ?, ?, ?, ?)',
                [guildId, w.trigger, JSON.stringify(w.channels), '[]', w.guardMode || 'off']);
            return res.insertId;
        },
        waveUpdate: async (id, w) => {
            await pool.execute(
                `UPDATE raid_waves SET members = ?, channels = ?, card_channel_id = COALESCE(?, card_channel_id), card_message_id = COALESCE(?, card_message_id),
                        guard_mode = ?, guard_until = COALESCE(?, guard_until), guard_state = COALESCE(?, guard_state) WHERE id = ?`,
                [JSON.stringify(w.members), JSON.stringify(w.channels), w.ref?.channelId ?? null, w.ref?.messageId ?? null, w.guardMode || 'off',
                    w.guard?.until ? new Date(w.guard.until) : null, w.guard ? JSON.stringify(w.guard) : null, id]);
        },
        waveCard: async (guild, payload) => (await mt()).postWaveCard(guild, payload),
        waveCardEdit: async (guild, ref, opts) => (await mt()).editWaveCard(guild, ref, opts),
        guardApply: (guild, channelIds, wcfg, waveId) => applyGuard(guild, channelIds, wcfg, waveId),
        scheduleRelease: (guild, waveId, until) => scheduleRelease(guild, waveId, until),
    };
}

/** Tests only: replace every dependency (and forget all state). */
export function _setDeps(d) {
    deps = d ? { ...realDeps(), ...d } : null;
    tracker.clear(); waves.clear(); activeWaves.clear(); waveBusy.clear(); locks.clear(); daily.clear();
    samples = { at: 0, byGuild: new Map(), network: [], sharing: new Set(), loading: null };
}
const D = () => deps || (deps = realDeps());

// ── settings ─────────────────────────────────────────────────────────────────

export async function getConfig(guildId) {
    try { return autoEscFrom(await D().row(guildId)); } catch { return autoEscFrom(null); }
}

/** Cases the escalation never touches. */
async function eligible(d, message) {
    if (!message?.guild || !message.author || message.author.bot || message.webhookId || message.system) return false;
    if (message.member && await d.isStaff(message.member)) return false;
    if (message.member && await d.isExempt(message.member)) return false;
    if (await d.isWhitelisted(message.guild.id, message.author.id)) return false;
    if (message.channel && await d.isIgnoredChannel(message.channel)) return false;
    return true;
}

function postFrom(message, now) {
    const atts = message.attachments?.size ? [...message.attachments.values()] : [];
    return {
        messageId: message.id, channelId: message.channel?.id ?? message.channelId,
        content: message.content || '', attKey: atts.length ? attachmentKey(atts) : null,
        at: message.createdTimestamp && now - message.createdTimestamp < T.KEEP_MS ? message.createdTimestamp : now,
    };
}

/** A link to somewhere that is not one of the big platforms (core/safe-domains.js), or a server invite. */
export function carriesLink(text) {
    const t = String(text || '');
    if (!t) return false;
    if (extractInviteCodes(t).length) return true;
    return extractLinks(t).some(l => !isSafeDomain(l.host));
}

const hasImages = (message) => { try { return imageAttachments(message).length > 0; } catch { return false; } };

async function fingerprintPost(d, message, post) {
    if (post.imgs || !hasImages(message)) return post.imgs || null;
    post.imgs = await Promise.resolve().then(() => d.imageFingerprints(message)).catch(() => []);
    return post.imgs;
}

// ── confirmed scams staff removed (ai_mod_labels), for the near-copy check ──

async function loadSamples(guildId, useNetwork) {
    const now = Date.now();
    if (now - samples.at > SAMPLE_TTL && !samples.loading) {
        samples.loading = (async () => {
            try {
                const [share] = await pool.query('SELECT guild_id FROM phishing_config WHERE ai_mod_share_network = 1');
                const sharing = new Set(share.map(r => String(r.guild_id)));
                const [rows] = await pool.query(
                    `SELECT guild_id, detection_id, text_sample, category FROM ai_mod_labels
                      WHERE label = 'confirmed' AND text_sample IS NOT NULL AND platform = 'discord'
                        AND category IN (${BANNABLE.map(() => '?').join(',')}) AND created_at > NOW() - INTERVAL 180 DAY
                      ORDER BY id DESC LIMIT 4000`, [...BANNABLE]);
                const byGuild = new Map();
                const network = [];
                for (const r of rows) {
                    const s = { guildId: String(r.guild_id), detectionId: r.detection_id ?? null, category: r.category, shingles: sampleShingles(r.text_sample) };
                    if (s.shingles.size < T.PRIOR_MIN_SHINGLES) continue;
                    const l = byGuild.get(s.guildId) || [];
                    if (l.length < 1000) l.push(s);
                    byGuild.set(s.guildId, l);
                    if (sharing.has(s.guildId) && network.length < 2000) network.push(s);
                }
                samples = { at: Date.now(), byGuild, network, sharing, loading: null };
            } catch (err) {
                logger.debug(`${LOG} confirmed samples not loaded: ${err.message}`);
                samples = { ...samples, at: Date.now() - SAMPLE_TTL + 60_000, loading: null };
            }
        })();
    }
    if (samples.loading && !samples.at) await samples.loading;
    const own = samples.byGuild.get(guildId) || [];
    return useNetwork ? [...own, ...samples.network.filter(s => s.guildId !== guildId)] : own;
}

/** Drop the cached samples (a new staff verdict just landed). */
export function invalidateSamples() { samples.at = 0; }

// ── daily cap ────────────────────────────────────────────────────────────────

async function takeCap(d, guildId, cap) {
    const now = d.now();
    const day = dayKey(now);
    let m = daily.get(guildId);
    if (!m || m.day !== day) {
        m = { day, n: 0 };
        try { m.n = await d.countToday(guildId, now); } catch { m.n = 0; }
        daily.set(guildId, m);
    }
    if (m.n >= cap) return false;
    m.n++;
    return true;
}

/** For the dashboard, which runs apart from the bots: counted from the stored catches, because the running count is in the bot's memory. */
export async function usedToday(guildId) {
    try { return await D().countToday(guildId, D().now()); } catch { return 0; }
}

// ── entry points ─────────────────────────────────────────────────────────────

/**
 * events/messageCreate.js, for every message that reaches the moderation filters. Records the post, and acts at once
 * when it is a copy of a flagged post (in another channel), of a confirmed scam, or the latest copy of a raid wave.
 * @returns {Promise<boolean>} true when the message was removed (stop processing it)
 */
export async function onMessage(message) {
    try {
        if (!message?.guild || !message.author || message.author.bot || message.webhookId) return false;
        const d = D();
        const cfg = await getConfig(message.guild.id);
        if (!cfg.multichannel && !cfg.signature && !cfg.wave.enabled) return false;
        if (!(await eligible(d, message))) return false;
        const now = d.now();
        const g = message.guild.id;
        const u = message.author.id;
        const post = tracker.add(g, u, postFrom(message, now));
        const newcomer = cfg.wave.enabled && isNewcomer(message.member?.joinedTimestamp ?? null, post.at, cfg.wave.joinHours);

        // Pictures are compared only where it can matter (see PICTURES above).
        if (hasImages(message)) {
            const want = (cfg.signature && await Promise.resolve().then(() => d.hasImageSigs(g, cfg.useNetwork)).catch(() => false))
                || ((cfg.multichannel || cfg.signature) && tracker.list(g, u, now).some(p => p !== post && p.flags.length && p.imgs?.length))
                || (newcomer && waves.hasFlaggedImages(g, now, cfg.wave.windowSeconds * 1000));
            if (want) await fingerprintPost(d, message, post);
        }

        if (cfg.signature) {
            const flag = await firstSight(d, message, cfg, post);
            if (flag) tracker.mark(g, u, post, flag);
        }

        // A raid wave first: it deals with every newcomer at once (this one included).
        if (newcomer) {
            Object.assign(post, { userId: u, joinedAt: message.member.joinedTimestamp, links: carriesLink(message.content), text: (message.content || '').slice(0, 500) });
            waves.add(g, post);
            const w = await maybeWave(d, message, post, cfg);
            if (w?.acted) return !!w.removed;
        }

        if (!cfg.multichannel && !cfg.signature) return false;
        const plan = decide(tracker.list(g, u, now), post, cfg, now);
        if (!plan) return false;
        const out = await act(d, message, post, plan, cfg, {});
        return !!out.removed;
    } catch (err) {
        logger.warn(`${LOG} onMessage failed: ${err.message}`);
        return false;
    }
}

/** Known at first sight: an exact confirmed signature, a near-copy of a confirmed scam, or a confirmed scam picture. */
async function firstSight(d, message, cfg, post = null) {
    const text = message.content || '';
    if (text.trim() && longEnoughForTextSignature(text)) {
        const sig = await d.knownText(message.guild.id, text, cfg.useNetwork).catch(() => null);
        if (sig && BANNABLE.includes(sig.category)) {
            return { detector: 'signature', strength: 'known', signature: `a confirmed scam message (signature #${sig.id}${sig.scope === '0' ? ', network list' : ''})`, category: sig.category, label: 'confirmed signature' };
        }
    }
    if (post?.imgs?.length) {
        const img = await Promise.resolve().then(() => d.knownImage(message.guild.id, post.imgs, cfg.useNetwork)).catch(() => null);
        if (img && BANNABLE.includes(img.category)) {
            return {
                detector: 'image_signature', strength: 'known', category: img.category, label: 'confirmed scam picture',
                signature: `a scam picture staff confirmed (image signature #${img.id}${img.scope === '0' ? ', network list' : ''}; ${img.distance} of 64 bits apart, so the same picture under another name or size)`,
            };
        }
    }
    if (!text.trim()) return null;
    const list = await d.priorSamples(message.guild.id, cfg.useNetwork).catch(() => []);
    const m = priorMatch(text, list, message.guild.id);
    if (m) {
        const where = m.own ? 'in this server' : 'in another server of the network';
        return {
            detector: 'prior_scam', strength: 'known', category: m.category, label: 'near-copy of a confirmed scam',
            signature: `a scam staff confirmed ${where}${m.detectionId && m.own ? ` (detection #${m.detectionId})` : ''}, ${Math.round(m.similarity * 100)}% the same`,
        };
    }
    return null;
}

/**
 * A detector flagged a message (after doing its own thing). Records the flag and escalates when a trigger fires.
 * @param {import('discord.js').Message} message
 * @param {object} flag   { detector, strength:'flag'|'known', signature?, category?, confidence?, detectionId?, label?, removed? }
 * @param {object} [opts]
 * @param {object} [opts.base]   enforce() arguments the caller would have used (AI moderation): kept, with the action raised
 * @returns {Promise<{ acted:boolean, removed?:boolean, outcome?:string, trigger?:string, capped?:boolean, breaker?:boolean, plan?:object }>}
 */
export async function onFlag(message, flag, { base = null } = {}) {
    try {
        if (!message?.guild || !message.author || !flag) return { acted: false };
        const d = D();
        const cfg = await getConfig(message.guild.id);
        if (!cfg.multichannel && !cfg.signature && !cfg.wave.enabled) return { acted: false };
        if (!(await eligible(d, message))) return { acted: false };
        const now = d.now();
        const g = message.guild.id;
        const u = message.author.id;
        const post = tracker.mark(g, u, postFrom(message, now), { ...flag, removed: undefined });
        if (flag.removed) post.deleted = true;
        // A flagged message's pictures are fingerprinted, so copies under another name or size are recognised.
        await fingerprintPost(d, message, post);

        if (cfg.wave.enabled && isNewcomer(message.member?.joinedTimestamp ?? null, post.at, cfg.wave.joinHours)) {
            Object.assign(post, { userId: u, joinedAt: message.member.joinedTimestamp, links: post.links ?? carriesLink(message.content), text: post.text ?? (message.content || '').slice(0, 500) });
            waves.add(g, post);
            const w = await maybeWave(d, message, post, cfg);
            if (w?.acted) return { acted: true, removed: !!w.removed, outcome: w.outcome, trigger: 'wave', waveId: w.waveId };
        }

        if (!cfg.multichannel && !cfg.signature) return { acted: false };
        const plan = decide(tracker.list(g, u, now), post, cfg, now);
        if (!plan) return { acted: false };
        return await act(d, message, post, plan, cfg, { base, alreadyRemoved: !!flag.removed });
    } catch (err) {
        logger.warn(`${LOG} onFlag failed: ${err.message}`);
        return { acted: false };
    }
}

/**
 * The detector recorded its detection after onFlag() said "not now" (AI moderation posts its card then): remember the
 * id on that flag, so a later escalation can name it, label it and update its card.
 */
export function noteDetection(message, detector, detectionId) {
    if (!message?.guild || !message.author || !Number.isInteger(detectionId) || detectionId <= 0) return;
    const p = tracker.find(message.guild.id, message.author.id, message.id);
    const f = p?.flags.find(x => x.detector === detector && !x.detectionId);
    if (f) f.detectionId = detectionId;
}

async function deletePost(guild, p) {
    if (p.deleted) return false;
    try {
        const ch = guild.channels?.cache?.get(p.channelId) || await guild.channels?.fetch?.(p.channelId).catch(() => null);
        if (!ch?.messages?.delete) return false;
        await ch.messages.delete(p.messageId);
        p.deleted = true;
        return true;
    } catch { return false; }
}

/** Carry out a plan: sweep, enforce (with fallback), labels, earlier cards. */
async function act(d, message, post, plan, cfg, { base = null, alreadyRemoved = false }) {
    const guild = message.guild;
    const key = `${guild.id}:${message.author.id}`;
    const now = d.now();

    // Already being dealt with (an escalation for this member a moment ago): just remove this copy.
    const lockedAt = locks.get(key);
    if (lockedAt && now - lockedAt < T.LOCK_MS) {
        const removed = alreadyRemoved || await deletePost(guild, post);
        return { acted: true, removed, outcome: 'deleted', trigger: plan.trigger, locked: true };
    }
    if (cfg.breakerTripped) {
        logger.info(`${LOG} ${guild.id} ${message.author.id}: ${plan.trigger} trigger, but the ban circuit breaker is tripped; left to the detector`);
        return { acted: false, breaker: true, plan };
    }
    if (!(await takeCap(d, guild.id, cfg.dailyCap))) {
        logger.info(`${LOG} ${guild.id}: daily limit of ${cfg.dailyCap} automatic actions reached; left to the detector`);
        return { acted: false, capped: true, plan };
    }
    locks.set(key, now);
    if (locks.size > 5000) locks.delete(locks.keys().next().value);

    // 1. The member's other matching messages, every channel.
    let removedOthers = 0;
    for (const p of plan.posts) {
        if (p === post || p.messageId === message.id) continue;
        if (await deletePost(guild, p)) removedOthers++;
    }

    // 2. The action, through enforce().
    const action = harsher(cfg.action, base?.action === 'ban' ? 'ban' : null);
    const flags = post.flags;
    const category = base?.evidence?.ai_mod?.category || flags.find(f => f.category)?.category || 'scam';
    const why = escalationReasons(plan, { removedOthers, windowSeconds: cfg.windowSeconds });
    const optedOut = await Promise.resolve().then(() => d.optedOut(message.author.id)).catch(() => true);
    const text = message.content || '';
    const auto = {
        trigger: plan.trigger, signature: plan.signature, channels: plan.channels, span_ms: plan.spanMs, related: plan.detections,
        removed_others: removedOthers, action_wanted: action, posts: plan.posts.map(p => ({ channel: p.channelId, message: p.messageId })).slice(0, 30),
        flagged_by: [...new Set(plan.flagged.flatMap(p => p.flags.map(f => f.detector)))],
    };
    const evidence = base?.evidence?.ai_mod
        ? { ...base.evidence, auto_escalation: auto }
        : { ...(base?.evidence || {}), auto_escalation: auto, ai_mod: {
            category, confidence: flags.find(f => f.confidence)?.confidence ?? null, action, labels: [], reason: plan.signature || TRIGGER_LABEL[plan.trigger],
            provider: 'auto_escalation', model: null, tier: null, score: null, band: plan.trigger, platform: 'discord',
            signals: [`auto:${plan.trigger}`, ...new Set(flags.map(f => `detector:${f.detector}`))],
            key: text.trim() ? contentKey(`${text}\n`) : null, sample: optedOut ? null : (fenceSafe(text, 500) || null),
        } };
    const res = await d.enforce({
        guild, member: message.member, user: message.author, message: alreadyRemoved ? null : message, messageId: message.id, channel: message.channel,
        content: text.slice(0, 1500), label: `Auto-enforcement (${TRIGGER_LABEL[plan.trigger]})`, reasonExtra: TRIGGER_LABEL[plan.trigger],
        attachments: message.attachments?.size ? [...message.attachments.values()].slice(0, 4).map(a => ({ name: a.name, url: a.url })) : undefined,
        source: 'auto_escalation',
        ...(base || {}),
        action, fallback: true, alreadyRemoved, undo: true, timeoutMinutes: cfg.timeoutMinutes, reasonKind: 'auto_escalation',
        reasons: [...why, ...(base?.reasons || [])], evidence,
        ...(post.imgs?.length ? { imageHashes: post.imgs.map(f => f.key).filter(Boolean) } : {}),
        escalation: { trigger: plan.trigger, label: TRIGGER_LABEL[plan.trigger] },
    });
    const outcome = res?.outcome || 'failed';
    logger.warn(`${LOG} ${guild.id} ${message.author.id}: ${plan.trigger} → ${outcome} (${plan.channels.length} channels, ${removedOthers} other messages removed${plan.detections.length ? `, detections ${plan.detections.join(',')}` : ''})`);

    // 3 + 4. Learning and the earlier cards (this process's, and the member's open cards from before a restart).
    const acted = ['banned', 'kicked', 'timeout', 'deleted', 'flagged'].includes(outcome);
    const ids = [...new Set([...plan.detections, res?.detectionId].filter(id => Number.isInteger(id) && id > 0))];
    if (acted) {
        for (const id of ids) await d.label(guild, id, 'confirmed', { by: guild.client?.user?.id ?? null, source: 'auto' }).catch(() => {});
        invalidateSamples();
    }
    const earlier = plan.detections.filter(id => id !== res?.detectionId);
    if (earlier.length || acted) {
        await d.supersede(guild, earlier, {
            userId: message.author.id, outcome, byId: guild.client?.user?.id ?? null, detectionId: res?.detectionId ?? null,
            text: `${AUTO_ACTION_LABEL[action] || action} automatically (${TRIGGER_LABEL[plan.trigger]}): ${VERB[outcome] || outcome}${res?.detectionId ? `, see detection #${res.detectionId}` : ''}.`,
        }).catch(() => {});
    }
    return { acted: true, removed: alreadyRemoved || !!res?.removed, outcome, trigger: plan.trigger, detectionId: res?.detectionId ?? null, plan };
}

// ── raid waves ───────────────────────────────────────────────────────────────

/** The wave this post belongs to, if any, and act on its members not yet dealt with. */
async function maybeWave(d, message, post, cfg) {
    const g = message.guild.id;
    // A copy arriving while the wave is being dealt with waits for it, so it joins that wave instead of starting another.
    for (let i = 0; i < 3 && waveBusy.has(g); i++) await waveBusy.get(g).catch(() => {});
    let release;
    const busy = new Promise(r => { release = r; });
    waveBusy.set(g, busy);
    try { return await waveStep(d, message, post, cfg); } finally { if (waveBusy.get(g) === busy) waveBusy.delete(g); release(); }
}

async function waveStep(d, message, post, cfg) {
    const g = message.guild.id;
    const now = d.now();
    const wcfg = cfg.wave;
    const active = activeWaves.get(g);
    const live = active && now - active.at <= wcfg.windowSeconds * 1000 ? active : null;
    const plan = decideWave(waves.list(g, now), post, wcfg, now, live ? live.users : new Set());
    if (!plan) return null;
    if (!plan.fresh.length) {
        // Everyone in it was already dealt with (a copy that was in flight): just remove it.
        const removed = post.deleted || await deletePost(message.guild, post);
        return { acted: true, removed, outcome: 'deleted', waveId: live?.id ?? null };
    }
    return actWave(d, message.guild, plan, cfg, live, post);
}

async function applyGuard(guild, channelIds, wcfg, waveId) {
    const { lockChannel } = await import('./lockdown-manager.js');
    const until = Date.now() + wcfg.guardMinutes * 60_000;
    const channels = [];
    const problems = [];
    for (const id of channelIds.slice(0, WAVE_MAX_CHANNELS)) {
        const ch = guild.channels?.cache?.get(id) || await guild.channels?.fetch?.(id).catch(() => null);
        if (!ch) { problems.push(`<#${id}> not found`); continue; }
        try {
            if (wcfg.guard === 'slowmode') {
                if (typeof ch.setRateLimitPerUser !== 'function') { problems.push(`<#${id}>: slow mode does not apply here`); continue; }
                const prev = Number(ch.rateLimitPerUser || 0);
                if (prev >= wcfg.slowmodeSeconds) { channels.push({ id, mode: 'slowmode', prev, set: null }); continue; }   // already as slow or slower
                await ch.setRateLimitPerUser(wcfg.slowmodeSeconds, `Raid wave #${waveId}: slow mode for ${wcfg.guardMinutes} min`);
                channels.push({ id, mode: 'slowmode', prev, set: wcfg.slowmodeSeconds });
            } else if (wcfg.guard === 'lock') {
                if (!ch.permissionOverwrites || ch.isThread?.()) { problems.push(`<#${id}>: cannot be locked (thread or no permissions)`); continue; }
                const r = await lockChannel(ch, guild.client.user, `Raid wave #${waveId} (${wcfg.guardMinutes} min)`);
                channels.push({ id, mode: 'lock', locked: r.status === 'locked' });
            }
        } catch (err) { problems.push(`<#${id}>: ${String(err.message).slice(0, 120)}`); }
    }
    return { mode: wcfg.guard, until, minutes: wcfg.guardMinutes, slowmodeSeconds: wcfg.slowmodeSeconds, channels, problems };
}

/**
 * Put the guarded channels back (slow mode to what it was, unless someone changed it since; unlock what the wave
 * locked, through core/lockdown-manager.js unlockChannel, which restores the exact @everyone state). Claimed first,
 * so the timer and the minute sweep never both do it.
 */
async function releaseGuard(guild, waveId, why = 'expired') {
    const t = guardTimers.get(waveId);
    if (t) { clearTimeout(t); guardTimers.delete(waveId); }
    const [claim] = await pool.execute('UPDATE raid_waves SET guard_released_at = NOW() WHERE id = ? AND guild_id = ? AND guard_released_at IS NULL', [waveId, guild.id]);
    if (!claim?.affectedRows) return { released: false };
    const [[row]] = await pool.execute('SELECT guard_state FROM raid_waves WHERE id = ?', [waveId]);
    let state = null;
    try { state = JSON.parse(row?.guard_state || 'null'); } catch { state = null; }
    const done = [];
    const { unlockChannel } = await import('./lockdown-manager.js');
    for (const c of state?.channels || []) {
        const ch = guild.channels?.cache?.get(c.id) || await guild.channels?.fetch?.(c.id).catch(() => null);
        if (!ch) continue;
        try {
            if (c.mode === 'slowmode' && c.set != null && Number(ch.rateLimitPerUser || 0) === Number(c.set)) {
                await ch.setRateLimitPerUser(Number(c.prev) || 0, `Raid wave #${waveId}: ${why === 'undo' ? 'undone' : 'over'}`);
                done.push(c.id);
            } else if (c.mode === 'lock' && c.locked) {
                await unlockChannel(ch, guild.client.user);
                done.push(c.id);
            }
        } catch (err) { logger.warn(`${LOG} could not restore <#${c.id}> after raid wave #${waveId}: ${err.message}`); }
    }
    logger.info(`${LOG} ${guild.id}: raid wave #${waveId} channel guard released (${why}): ${done.length} channel(s) restored`);
    return { released: true, channels: done };
}

function scheduleRelease(guild, waveId, until) {
    if (guardTimers.has(waveId)) return;
    const t = setTimeout(() => { guardTimers.delete(waveId); releaseGuard(guild, waveId, 'expired').catch(err => logger.warn(`${LOG} guard release failed: ${err.message}`)); },
        Math.max(1000, until - Date.now()));
    t.unref?.();
    guardTimers.set(waveId, t);
}

/** jobs/timed-moderation-job.js, every minute: release guards whose time is up (a restart lost the timer). */
export async function sweepWaveGuards() {
    let rows = [];
    try {
        [rows] = await pool.execute("SELECT id, guild_id FROM raid_waves WHERE guard_released_at IS NULL AND guard_mode <> 'off' AND guard_until IS NOT NULL AND guard_until <= NOW() LIMIT 50");
    } catch { return 0; }   // migration 492 not run
    let n = 0;
    for (const r of rows) {
        const client = global.botManager?.getClientForGuild?.(r.guild_id);
        const guild = client?.isReady?.() ? client.guilds.cache.get(r.guild_id) : null;
        if (!guild) continue;
        const out = await releaseGuard(guild, r.id, 'expired').catch(() => ({ released: false }));
        if (out.released) n++;
    }
    return n;
}

const memberLine = (m) => `<@${m.user}> ${VERB[m.outcome] || m.outcome}`;
function guardText(guard) {
    if (!guard || guard.mode === 'off') return null;
    const set = guard.channels.filter(c => c.set != null || c.locked);
    const what = guard.mode === 'slowmode' ? `Slow mode ${guard.slowmodeSeconds} s` : 'Locked';
    const lines = [];
    if (set.length) lines.push(`${what} for ${guard.minutes} min in ${set.map(c => `<#${c.id}>`).join(', ')} (ends <t:${Math.floor(guard.until / 1000)}:R>, then put back as it was)`);
    const already = guard.channels.filter(c => c.mode === 'slowmode' && c.set == null);
    if (already.length) lines.push(`Already as slow or slower: ${already.map(c => `<#${c.id}>`).join(', ')}`);
    if (guard.problems?.length) lines.push(`Could not: ${guard.problems.join('; ')}`);
    return lines.join('\n') || `${WAVE_GUARD_LABEL[guard.mode]}: nothing changed`;
}

/**
 * Act on every newcomer of a wave not dealt with yet: delete their copies, apply the server's action to each through
 * enforce() (quietly: the wave has one card), label, rewrite their earlier cards, guard the channels, post or update
 * the summary card. Honours the breaker and the daily cap (each member is one automatic action).
 */
async function actWave(d, guild, plan, cfg, live, target = null) {
    const g = guild.id;
    const wcfg = cfg.wave;
    const now = d.now();
    if (cfg.breakerTripped) {
        logger.info(`${LOG} ${g}: raid wave of ${plan.users.length}, but the ban circuit breaker is tripped; left to the detectors`);
        return { acted: false, breaker: true };
    }
    const action = cfg.action;
    const bot = guild.client?.user?.id ?? null;
    let waveId = live?.id ?? null;
    if (!waveId) {
        try { waveId = await d.waveCreate(g, { trigger: plan.flagged ? 'flag' : 'link', channels: plan.channels, guardMode: wcfg.guard }); } catch (err) {
            waveId = null;
            logger.warn(`${LOG} ${g}: raid wave not recorded (${err.message})`);
        }
        // No record means no card and no Undo: leave the members to the detectors rather than act unseen.
        if (!waveId) return { acted: false };
    }
    const wave = live || { id: waveId, at: now, users: new Set(), members: [], ref: null, channels: new Set(), guarded: new Set(), guard: null, skipped: [] };
    if (!live) activeWaves.set(g, wave);
    if (activeWaves.size > 2000) activeWaves.delete(activeWaves.keys().next().value);
    for (const c of plan.channels) wave.channels.add(c);
    const why = waveReasons(plan, wcfg);
    const trig = plan.posts.find(p => p.text) || plan.posts[0];
    let capped = 0;

    for (const u of plan.fresh) {
        wave.users.add(u);
        const posts = plan.posts.filter(p => p.userId === u);
        const member = await Promise.resolve().then(() => d.fetchMember(guild, u)).catch(() => null);
        if (member && (await d.isStaff(member) || await d.isExempt(member))) { wave.skipped.push({ user: u, why: 'staff or exempt' }); continue; }
        if (!(await takeCap(d, g, cfg.dailyCap))) { capped++; wave.skipped.push({ user: u, why: 'daily limit' }); continue; }
        locks.set(`${g}:${u}`, now);
        for (const p of posts) await deletePost(guild, p);
        const first = posts[0];
        const channel = guild.channels?.cache?.get(first.channelId) || null;
        const optedOut = await Promise.resolve().then(() => d.optedOut(u)).catch(() => true);
        const text = first.text || '';
        const related = [...new Set(posts.flatMap(p => p.flags.map(f => f.detectionId)).filter(id => Number.isInteger(id) && id > 0))];
        const flags = posts.flatMap(p => p.flags);
        const category = flags.find(f => f.category)?.category || 'raid';
        const res = await d.enforce({
            guild, member, user: member?.user || { id: u, username: u }, message: null, messageId: first.messageId, channel,
            content: text.slice(0, 1500), label: 'Auto-enforcement (raid wave)', reasonExtra: 'raid wave', source: 'auto_escalation',
            action, fallback: true, alreadyRemoved: true, undo: false, quiet: true, queue: false, timeoutMinutes: cfg.timeoutMinutes, reasonKind: 'auto_escalation',
            reasons: why,
            imageHashes: posts.flatMap(p => (p.imgs || []).map(f => f.key)).filter(Boolean).slice(0, 4),
            evidence: {
                auto_escalation: {
                    trigger: 'wave', wave_id: waveId, channels: plan.channels, span_ms: plan.spanMs, related, members: plan.users.length,
                    action_wanted: action, posts: posts.map(p => ({ channel: p.channelId, message: p.messageId })).slice(0, 10),
                    flagged_by: [...new Set(flags.map(f => f.detector))], linked: plan.linked,
                },
                ai_mod: {
                    category, confidence: flags.find(f => f.confidence)?.confidence ?? null, action, labels: [], reason: 'raid wave',
                    provider: 'auto_escalation', model: null, tier: null, score: null, band: 'wave', platform: 'discord',
                    signals: ['auto:wave', ...new Set(flags.map(f => `detector:${f.detector}`))],
                    key: text.trim() ? contentKey(`${text}\n`) : null, sample: optedOut ? null : (fenceSafe(text, 500) || null),
                },
            },
            escalation: { trigger: 'wave', label: TRIGGER_LABEL.wave },
        });
        const outcome = res?.outcome || 'failed';
        wave.members.push({ user: u, detection: res?.detectionId ?? null, outcome });
        const acted = ['banned', 'kicked', 'timeout', 'deleted', 'flagged'].includes(outcome);
        if (acted) {
            for (const id of [...related, res?.detectionId].filter(id => Number.isInteger(id) && id > 0)) {
                await d.label(guild, id, 'confirmed', { by: bot, source: 'auto' }).catch(() => {});
            }
            await d.supersede(guild, related, {
                userId: u, outcome, byId: bot, detectionId: res?.detectionId ?? null,
                text: `Acted on automatically as part of raid wave${waveId ? ` #${waveId}` : ''}: ${VERB[outcome] || outcome}.`,
            }).catch(() => {});
        }
    }
    const removedTarget = target ? !!target.deleted : plan.posts.some(p => p.deleted);
    invalidateSamples();

    // Channel guard: the channels the wave hit that are not guarded yet.
    if (wcfg.guard !== 'off' && waveId) {
        const todo = [...wave.channels].filter(c => !wave.guarded.has(c)).slice(0, Math.max(0, WAVE_MAX_CHANNELS - wave.guarded.size));
        if (todo.length) {
            const g2 = await Promise.resolve().then(() => d.guardApply(guild, todo, wcfg, waveId)).catch(err => ({ mode: wcfg.guard, until: now + wcfg.guardMinutes * 60_000, minutes: wcfg.guardMinutes, slowmodeSeconds: wcfg.slowmodeSeconds, channels: [], problems: [err.message] }));
            for (const c of todo) wave.guarded.add(c);
            wave.guard = wave.guard ? { ...wave.guard, channels: [...wave.guard.channels, ...g2.channels], problems: [...(wave.guard.problems || []), ...(g2.problems || [])] } : g2;
            if (g2.channels.some(c => c.set != null || c.locked)) d.scheduleRelease(guild, waveId, wave.guard.until);
        }
    }

    // The one card: posted for a new wave, updated when more members join it.
    const counts = {};
    for (const m of wave.members) counts[m.outcome] = (counts[m.outcome] || 0) + 1;
    const headline = Object.entries(counts).map(([o, n]) => `${n} ${VERB[o] || o}`).join(', ') || 'nobody acted on';
    const title = `🛡️ Raid wave: ${wave.members.length} new member${wave.members.length === 1 ? '' : 's'} acted on automatically (${headline})`;
    const sample = trig?.text ? '```\n' + String(trig.text).replace(/```/g, "'''").slice(0, 600) + '\n```' : null;
    const fields = [
        { name: 'Members', value: wave.members.slice(0, 25).map(memberLine).join('\n') + (wave.members.length > 25 ? `\n… and ${wave.members.length - 25} more` : '') },
        { name: 'Why', value: why.map(l => `• ${l}`).join('\n') },
        { name: 'Channels', value: guardText(wave.guard) },
        { name: 'Left alone', value: wave.skipped.length ? wave.skipped.slice(0, 15).map(s => `<@${s.user}> (${s.why})`).join(', ') : null },
        { name: 'Action', value: `${AUTO_ACTION_LABEL[action] || action}, with the fallback to a timeout or delete only when a permission is missing. Undo reverses every member's action and puts the channels back.` },
    ];
    if (capped) fields.push({ name: 'Daily limit', value: `${capped} member${capped === 1 ? ' was' : 's were'} not acted on: the daily limit of ${cfg.dailyCap} automatic actions is used up.` });
    if (!wave.ref) {
        wave.ref = waveId ? await Promise.resolve().then(() => d.waveCard(guild, { waveId, title, description: sample, fields, undo: true })).catch(() => null) : null;
    } else {
        await Promise.resolve().then(() => d.waveCardEdit(guild, wave.ref, { title, fields })).catch(() => {});
    }
    if (waveId) await Promise.resolve().then(() => d.waveUpdate(waveId, { members: wave.members, channels: [...wave.channels], ref: wave.ref, guardMode: wcfg.guard, guard: wave.guard })).catch(err => logger.warn(`${LOG} raid wave #${waveId} not saved: ${err.message}`));
    logger.warn(`${LOG} ${g}: raid wave #${waveId ?? '?'} → ${headline} (${plan.users.length} members, ${plan.channels.length} channels${wave.guard ? `, ${wave.guard.mode}` : ''})`);
    return { acted: true, removed: removedTarget, outcome: 'wave', waveId };
}

/**
 * Undo a whole raid wave (the summary card's button): every member's automatic action is reversed through
 * undoAutoAction (unban / lift timeout, labels 'fine', the network signal taken back), and the channels are put back.
 * @param {{ mayUnban?: boolean }} who  whether that person has Ban Members: without it a wave with a ban in it stays as it is
 */
export async function undoWave(guild, waveId, actorId, { mayUnban = false } = {}) {
    const [[row]] = await pool.execute('SELECT id, members, undone_by FROM raid_waves WHERE id = ? AND guild_id = ?', [waveId, guild.id]);
    if (!row) return { ok: false, error: 'No such raid wave in this server.' };
    if (row.undone_by) return { ok: false, error: 'That wave was already undone.' };
    let members = [];
    try { members = JSON.parse(row.members || '[]'); } catch { members = []; }
    if (!mayUnban && members.some((m) => m.outcome === 'banned')) return { ok: false, error: `Somebody in this wave was banned. ${NEEDS_BAN}` };
    const results = [];
    for (const m of members) {
        if (!m.detection) { results.push({ user: m.user, ok: false, done: 'no record' }); continue; }
        const out = await undoAutoAction(guild, Number(m.detection), actorId, { mayUnban }).catch(err => ({ ok: false, error: err.message }));
        results.push({ user: m.user, ok: !!out.ok, done: out.ok ? out.done : out.error, network: out.network || null });
    }
    const guard = await releaseGuard(guild, waveId, 'undo').catch(() => ({ released: false }));
    await pool.execute('UPDATE raid_waves SET undone_by = ?, undone_at = NOW() WHERE id = ? AND guild_id = ?', [String(actorId), waveId, guild.id]).catch(() => {});
    const a = activeWaves.get(guild.id);
    if (a?.id === waveId) activeWaves.delete(guild.id);
    logger.info(`${LOG} ${guild.id}: raid wave #${waveId} undone by ${actorId} (${results.filter(r => r.ok).length}/${results.length} members)`);
    return { ok: true, results, guard };
}

// ── Undo (the card's button, interactions/buttons/message_threats.js) ───────

const NEEDS_BAN = 'Lifting a ban needs the Ban Members permission.';

/**
 * Reverse an automatic action: unban / lift the timeout, label every detection behind it 'fine' (the signals and the
 * signatures it taught count for less), take back the ban's signal to the global ban network (and switch off an
 * automatic network entry it was needed for), mark the card. A kick cannot be reversed by the bot; it is still marked.
 * @param {{ mayUnban?: boolean }} who  whether that person has Ban Members, as in Discord; without it a ban stays
 * @returns {Promise<{ ok:boolean, userId?:string, done?:string, network?:string, error?:string }>}
 */
export async function undoAutoAction(guild, detectionId, actorId, { mayUnban = false } = {}) {
    const [[row]] = await pool.execute('SELECT id, user_id, action_taken, evidence, created_at FROM phishing_detections WHERE id = ? AND guild_id = ?', [detectionId, guild.id]);
    if (!row) return { ok: false, error: 'No such detection in this server.' };
    let ev = {};
    try { ev = JSON.parse(row.evidence || '{}'); } catch { ev = {}; }
    const auto = ev.auto_escalation;
    if (!auto) return { ok: false, error: 'That card was not an automatic action.' };
    if (auto.undone_by) return { ok: false, error: 'That was already undone.' };
    if (row.action_taken === 'banned' && !mayUnban) return { ok: false, error: NEEDS_BAN };
    const reason = `Undo of automatic action #${row.id} by ${actorId}`.slice(0, 500);
    let done = 'marked as a mistake';
    try {
        if (row.action_taken === 'banned') { await guild.members.unban(row.user_id, reason); done = 'unbanned'; }
        else if (row.action_taken === 'timeout') {
            const member = await guild.members.fetch(row.user_id).catch(() => null);
            if (member) { await member.timeout(null, reason); done = 'timeout lifted'; }
        } else if (row.action_taken === 'kicked') done = 'marked as a mistake (a kick cannot be undone; they can rejoin with an invite)';
    } catch (err) {
        if (!(row.action_taken === 'banned' && /unknown ban/i.test(String(err.message)))) return { ok: false, error: `Discord refused: ${err.message}` };
        done = 'already unbanned';
    }
    // The global ban network: the ban was ingested as this server's signal (events/guildBanAdd.js → ingestBan).
    let network = null;
    if (row.action_taken === 'banned') {
        const mgr = guild.client?.globalBanManager;
        const out = mgr?.withdrawBanSignal
            ? await mgr.withdrawBanSignal(guild, row.user_id, { since: row.created_at, by: String(actorId), why: `undo of automatic ban #${row.id}` }).catch(() => null)
            : null;
        network = !out ? 'global ban network not reachable from this bot; nothing changed there'
            : out.entry === 'withdrawn' ? 'global ban network: the signal from this ban was withdrawn and the automatic network entry it created was switched off'
                : out.entry === 'lowered' ? 'global ban network: the signal from this ban was withdrawn; the network entry stays on other servers\' signals, with lower confidence'
                    : out.entry === 'kept' ? 'global ban network: the signal from this ban was withdrawn; a curated network entry for them is unchanged'
                        : out.entry === 'error' ? 'global ban network: could not withdraw the signal (see the logs)'
                            : out.removed ? 'global ban network: the signal from this ban was withdrawn (no network entry had been created)'
                                : 'global ban network: no signal had been recorded from this ban';
    }
    const label = async (id) => (await import('./ai-moderation.js')).labelDetection(guild, id, 'fine', { by: actorId, source: 'card' }).catch(() => {});
    for (const id of [row.id, ...(auto.related || [])]) await label(id);
    invalidateSamples();
    await pool.execute(
        "UPDATE phishing_detections SET evidence = JSON_SET(evidence, '$.auto_escalation.undone_by', ?, '$.auto_escalation.undone_at', ?, '$.auto_escalation.undo_network', ?) WHERE id = ? AND guild_id = ?",
        [String(actorId), new Date().toISOString(), network, row.id, guild.id]).catch(() => {});
    await pool.execute(
        "UPDATE name_filter_reviews SET status = 'overturned', decided_by = ?, decided_at = NOW() WHERE guild_id = ? AND user_id = ? AND kind = 'message'",
        [String(actorId), guild.id, row.user_id]).catch(() => {});
    tracker.forget(guild.id, row.user_id);
    locks.delete(`${guild.id}:${row.user_id}`);
    logger.info(`${LOG} ${guild.id}: automatic action #${row.id} undone by ${actorId} (${done}${network ? `; ${network}` : ''})`);
    return { ok: true, userId: row.user_id, done, network };
}

/** Tests only: the channel guard's two halves. */
export const _guard = { applyGuard, releaseGuard };

export default { onMessage, onFlag, noteDetection, getConfig, undoAutoAction, undoWave, sweepWaveGuards, usedToday, invalidateSamples, carriesLink, _setDeps };
