/*
 * The AutoMod queue (gap #7): messages Twitch's AutoMod held back (EventSub automod.message.hold v2, the "AutoMod held a
 * message" trigger) wait here with Allow / Deny in Studio Web, and the optional auto-deny: a held message that CertiFried's own
 * chat filters would remove anyway is denied at once (what other bots call "deny held messages our filters catch").
 *
 *   createAutomodQueue({ decide, resolveAt, filtersFor, log, now })
 *     .onHeld(profile, pub, { autoDeny })   a held message arrived; with autoDeny and a filter hit it is denied at once
 *     .onResolved(profileId, messageId, status)   someone resolved it elsewhere (EventSub automod.message.update): drop it
 *     .list(profileId)                       → waiting messages, oldest first
 *     .resolve(profile, messageId, allow, { actor })   → { ok, error }   Allow or Deny (POST /moderation/automod/message)
 *     .count(profileId)
 *   normaliseAutomodUpdate(subType, e)       the EventSub automod.message.update converter ('automod.resolved')
 *
 * decide(profileId, messageId, allow) is twitch-mod.js automodMessage (moderator:manage:automod). filtersFor(channelId) returns
 * { settings, channel } for the channel bot's chat filters on that Twitch channel (features_enabled.automod), or null.
 * Twitch lets a held message wait a few minutes, so entries older than 10 minutes are dropped. Twitch only: Kick and YouTube
 * have no AutoMod hold in their public APIs. Tested in tests/wave-b-automod-unban.test.js.
 */
import { evaluateMessage } from '../../../services/certifried-bot/kick-automod.js';

export const HELD_TTL_MS = 10 * 60_000;
const MAX_PER_PROFILE = 200;

export function normaliseAutomodUpdate(subType, e) {
    if (subType !== 'automod.message.update' || !e?.message_id) return null;
    return {
        platform: 'twitch', type: 'automod.resolved', channelId: e.broadcaster_user_id ?? null,
        user: e.user_id ? { id: String(e.user_id), login: e.user_login || null, name: e.user_name || e.user_login || null, roles: [] } : null,
        amount: null, currency: null, message: e.message?.text ?? null,
        metadata: { messageId: String(e.message_id).slice(0, 64), status: String(e.status || '').toLowerCase().slice(0, 20), moderator: e.moderator_user_name || e.moderator_user_login || null },
        raw: null, occurredAt: new Date(), dedupeKey: `tw:heldupd:${e.message_id}:${e.status || ''}`,
    };
}

export function createAutomodQueue({ decide, filtersFor = async () => null, log = { add: async () => null }, now = () => Date.now() } = {}) {
    const queues = new Map();   // profileId -> Map(messageId -> item)
    const q = (pid) => { const k = Number(pid); if (!queues.has(k)) queues.set(k, new Map()); return queues.get(k); };
    const sweepOld = (m) => { const t = now(); for (const [id, it] of m) if (t - it.at > HELD_TTL_MS) m.delete(id); };

    async function onHeld(profile, pub, { autoDeny = false } = {}) {
        const id = pub?.metadata?.messageId;
        if (pub?.platform !== 'twitch' || !id) return null;
        const item = {
            messageId: String(id), channelId: String(pub.channelId || ''), user: pub.user || null, text: String(pub.message || '').slice(0, 600),
            reason: pub.metadata?.reason || 'automod', category: pub.metadata?.category || null, level: pub.metadata?.level ?? null, at: now(),
        };
        if (autoDeny) {
            const f = await filtersFor(item.channelId).catch(() => null);
            const hit = f?.settings ? evaluateMessage(item.text, f.settings, { channel: f.channel }) : null;
            if (hit) {
                try {
                    await decide(profile.id, item.messageId, false);
                    await log.add(profile.id, { kind: 'automod', action: 'deny', actor: 'CertiFried (auto-deny)', platform: 'twitch', target: item.user,
                        detail: { text: item.text, rule: hit.rule, why: hit.reason } }).catch(() => null);
                    return { autoDenied: true, rule: hit.rule };
                } catch (err) {
                    item.autoDenyError = String(err?.message || 'failed').slice(0, 200);
                }
            }
        }
        const m = q(profile.id);
        sweepOld(m);
        m.set(item.messageId, item);
        while (m.size > MAX_PER_PROFILE) m.delete(m.keys().next().value);
        return { queued: true };
    }

    function onResolved(profileId, messageId) { q(profileId).delete(String(messageId)); }

    async function resolve(profile, messageId, allow, { actor = null } = {}) {
        const m = q(profile.id);
        const item = m.get(String(messageId));
        if (!item) return { ok: false, error: 'That message is no longer waiting (Twitch resolves held messages after a few minutes).' };
        try {
            await decide(profile.id, item.messageId, !!allow);
        } catch (err) {
            if (err?.status === 400 || err?.status === 404) m.delete(item.messageId);
            return { ok: false, error: err?.message || 'Twitch refused that.', err };
        }
        m.delete(item.messageId);
        await log.add(profile.id, { kind: 'automod', action: allow ? 'allow' : 'deny', actor, platform: 'twitch', target: item.user, detail: { text: item.text, category: item.category } }).catch(() => null);
        return { ok: true };
    }

    return {
        onHeld, onResolved, resolve,
        list(profileId) {
            const m = q(profileId);
            sweepOld(m);
            return [...m.values()].map((it) => ({ ...it, at: new Date(it.at).toISOString(), expiresAt: new Date(it.at + HELD_TTL_MS).toISOString() }));
        },
        count(profileId) { const m = q(profileId); sweepOld(m); return m.size; },
    };
}

export default { createAutomodQueue, normaliseAutomodUpdate, HELD_TTL_MS };
