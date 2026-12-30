/*
 * Echoes of what CertiFried sent as the streamer (reply-as-streamer, owner-approved 2026-12-10).
 *
 * A streamer can link their channel's OWN account as the "own bot account" (bot-accounts.js): replies, timers and automations then
 * post as the streamer. Chat from a separate bot account is ignored outright (the loop guard), but the streamer's own lines must
 * still work, so for a self link only the echoes of CertiFried's own sends are dropped:
 *   (a) by id: the message id Twitch (POST /helix/chat/messages → data[0].message_id) or Kick (POST /public/v1/chat →
 *       data.message_id) returned for the send, matched against the incoming line's id (Twitch tags.id / EventSub message_id,
 *       Kick message id) or, for a Twitch shared-chat copy, its source message id. Kept for 2 minutes (5000 at most; the
 *       oldest go first).
 *   Every own-bot send is noted, a separate bot account's too (its lines are ignored anyway): a self-linked account can also
 *   post into the profile's other channel, where it is not that channel's own account.
 *   (b) by text, for an echo that arrives before the send's answer (or a send that returned no id): a pending record made BEFORE
 *       the HTTP call (platform, channel, sender, exact text), 15 s, matched by one line. The same line seen again by another
 *       guard (the channel bot, the stream bot's ingest, the relay, the AI helper all check it) still matches through that line's
 *       id; a different line with the same text does not. When the send answers with an id, the unmatched text record is dropped
 *       and the id does the work, so the streamer typing the same words a moment later is not swallowed. Kick does not say that the
 *       id it answers is the id its chat event carries, so there the text record stays until a line with that id has come.
 *
 * Twitch shared chat: a user-token send reaches every channel of a shared session (Helix for_source_only is app-token only), and
 * each copy has its own message id plus the source message id and source channel, so both are checked.
 *
 * Cross-process: the bot process reads chat (tmi, Kick client, EventSub and Kick webhooks are BOT_ONLY at cf-edge), but sends can
 * start in cf-dashboard too (Studio Web: Live tools "say in chat", the developer API, wave H, economy). Every record is therefore
 * published on the cache bus (core/cache-bus.js, Redis cf:invalidate, name below) and applied in every other process; a process
 * that publishes never receives its own message. The record is published before the HTTP call, and Redis pub/sub is far faster
 * than a chat round trip, so the bot process has it before the echo comes back. No bus (CF_CACHE_BUS=0, no Redis): records stay
 * in the sending process, which is the bot process for everything chat-triggered (commands, timers, automations).
 *
 *   createSelfEcho({ now, publish, pendingMs, idMs, graceMs })
 *     .expect(platform, channelId, senderId, text) → ref     before the send
 *     .sent(ref, platform, messageId)                          after a send that worked (messageId may be null)
 *     .cancel(ref)                                             after a send that failed (the shared bot sends instead)
 *     .isEcho({ platform, channelId, userId, messageId, text, sourceMessageId, sourceChannelId }) → boolean   the guards
 *     .apply(msg)                                              a record from another process (the bus handler)
 *   selfEchoes                                                 the process-wide registry (registered on the bus)
 *   echoLine(ev)                                               the line fields from a normalised or published chat event
 * Tested in tests/reply-as-streamer.test.js.
 */
import crypto from 'node:crypto';
import { registerInvalidator, publishInvalidate } from '../../cache-bus.js';

export const BUS_NAME = 'core/stream-bot/channel-basics/self-echo.js#note';
const PENDING_MS = 15_000;
const ID_MS = 120_000;
const GRACE_MS = 5_000;
const MAX_PENDING = 500;
const MAX_IDS = 5000;
const PRUNE_EVERY_MS = 1000;
const TEXT_UNTIL_ID_SEEN = new Set(['kick']);

/** Lower case, one space, no leading /me; Twitch threaded replies may come back with "@name " in front. */
export function normText(t) {
    return String(t ?? '').trim().replace(/^\/me\s+/i, '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 500);
}
const sameText = (want, got) => got === want || got.replace(/^@\S+\s+/, '') === want;

/**
 * The line the guards check, from a normalised event or a live-feed event: { channelId, messageId, text, sourceMessageId,
 * sourceChannelId }. Twitch shared chat: a copy shown in another channel of the session has its own message id plus the
 * source message id and source channel (EventSub source_message_id / source_broadcaster_user_id, IRC source-id /
 * source-room-id); both ids are checked.
 */
export function echoLine(ev) {
    const m = ev?.metadata || {};
    return { channelId: ev?.channelId ?? null, messageId: m.messageId || null, text: ev?.message ?? '',
        sourceMessageId: m.sourceMessageId || null, sourceChannelId: m.sourceChannelId || null };
}

export function createSelfEcho({ now = () => Date.now(), publish = null, pendingMs = PENDING_MS, idMs = ID_MS, graceMs = GRACE_MS,
    maxPending = MAX_PENDING, maxIds = MAX_IDS } = {}) {
    const pending = [];          // { ref, platform, channelId, senderId, text, at, matchedAt, lineIds, messageId? }
    const ids = new Map();       // 'platform:messageId' -> at, oldest first
    const send = (msg) => { try { publish?.(msg); } catch { /* the bus is best effort */ } };
    let prunedAt = -Infinity;

    // At most once a second; the checks below look at the ages themselves, so a late prune never makes an old record count.
    function prune() {
        const t = now();
        if (t - prunedAt < PRUNE_EVERY_MS) return;
        prunedAt = t;
        for (let i = pending.length - 1; i >= 0; i--) if (t - pending[i].at > pendingMs) pending.splice(i, 1);
        for (const [k, at] of ids) { if (t - at > idMs) ids.delete(k); else break; }   // oldest first: stop at the first young one
    }
    function noteId(platform, id) {
        if (!id) return;
        const k = `${platform}:${id}`;
        ids.delete(k);
        ids.set(k, now());
        while (ids.size > maxIds) ids.delete(ids.keys().next().value);   // evict the oldest, never all of them
    }
    const idSeen = (platform, id, t) => { if (!id) return false; const at = ids.get(`${platform}:${id}`); return at != null && t - at <= idMs; };

    // The local half of each operation (also what a record from another process runs).
    const local = {
        expect(ref, platform, channelId, senderId, text) {
            prune();
            if (pending.some((p) => p.ref === ref)) return;
            pending.push({ ref, platform: String(platform), channelId: String(channelId), senderId: String(senderId), text: normText(text), at: now(), matchedAt: null, lineIds: [] });
            if (pending.length > maxPending) pending.splice(0, pending.length - maxPending);
        },
        sent(ref, platform, messageId) {
            noteId(String(platform), messageId ? String(messageId) : null);
            const i = pending.findIndex((p) => p.ref === ref);
            if (i < 0 || !messageId || pending[i].matchedAt != null) return;
            // With an id the id does the matching; an unmatched text record would only swallow the streamer's own identical line.
            if (TEXT_UNTIL_ID_SEEN.has(String(platform))) pending[i].messageId = String(messageId); else pending.splice(i, 1);
        },
        cancel(ref) {
            const i = pending.findIndex((p) => p.ref === ref && p.matchedAt == null);
            if (i >= 0) pending.splice(i, 1);
        },
    };

    return {
        expect(platform, channelId, senderId, text) {
            const ref = crypto.randomBytes(8).toString('hex');
            local.expect(ref, platform, channelId, senderId, text);
            send({ k: 'expect', ref, platform: String(platform), channelId: String(channelId), senderId: String(senderId), text: String(text ?? '').slice(0, 500) });
            return ref;
        },
        sent(ref, platform, messageId = null) {
            local.sent(ref, platform, messageId);
            send({ k: 'sent', ref, platform: String(platform), messageId: messageId ? String(messageId) : null });
        },
        cancel(ref) {
            local.cancel(ref);
            send({ k: 'cancel', ref });
        },
        apply(msg) {
            if (!msg || typeof msg !== 'object' || typeof msg.ref !== 'string') return false;
            if (msg.k === 'expect' && msg.platform && msg.channelId && msg.senderId) local.expect(msg.ref, msg.platform, msg.channelId, msg.senderId, msg.text);
            else if (msg.k === 'sent') local.sent(msg.ref, msg.platform, msg.messageId || null);
            else if (msg.k === 'cancel') local.cancel(msg.ref);
            else return false;
            return true;
        },
        /**
         * line: { platform, channelId, userId, messageId, text, sourceMessageId, sourceChannelId }. A noted id matches the line's id
         * or its shared-chat source id; a pending text record matches in its channel or, for a shared-chat copy, the copy's source
         * channel (so the copy in another channel of the session is caught before the send's id is known).
         */
        isEcho({ platform, channelId, userId, messageId = null, text = '', sourceMessageId = null, sourceChannelId = null } = {}) {
            if (!platform || userId == null) return false;
            prune();
            const t = now();
            const mid = messageId ? String(messageId) : null;
            const sid = sourceMessageId ? String(sourceMessageId) : null;
            if (idSeen(platform, mid, t) || idSeen(platform, sid, t)) {
                const i = pending.findIndex((p) => p.messageId && p.platform === platform && (p.messageId === mid || p.messageId === sid));
                if (i >= 0) pending.splice(i, 1);
                return true;
            }
            if (!pending.length) return false;
            const got = normText(text);
            const chans = [channelId, sourceChannelId].filter((c) => c != null).map(String);
            for (const p of pending) {
                if (t - p.at > pendingMs) continue;
                if (p.platform !== platform || p.senderId !== String(userId) || (chans.length && !chans.includes(p.channelId))) continue;
                if (!sameText(p.text, got)) continue;
                if (p.matchedAt == null) {
                    p.matchedAt = t; p.lineIds = [mid, sid].filter(Boolean);
                    noteId(platform, mid); noteId(platform, sid);   // other guards, and the other copies of a shared-chat line
                    return true;
                }
                // Already matched: the same line again (another guard) without an id, within a few seconds.
                if (!mid && !sid && !p.lineIds.length && t - p.matchedAt < graceMs) return true;
            }
            return false;
        },
        size() { return { pending: pending.length, ids: ids.size }; },
    };
}

export const selfEchoes = createSelfEcho({ publish: (msg) => publishInvalidate(BUS_NAME, [msg]) });
registerInvalidator(BUS_NAME, (msg) => { selfEchoes.apply(msg); });

export default { createSelfEcho, selfEchoes, normText, echoLine, BUS_NAME };
