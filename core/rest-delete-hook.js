/*
 * REST-layer delete hook (2026-11-22): records which of OUR bots deleted a message, and from which feature, without
 * touching the ~800 delete call sites. See core/delete-attribution.js for the why and the record format.
 *
 * Other changes (2026-12-29): a role given, a channel renamed, a member timed out ... leave a note the same way, with
 * for whom the bot did it (core/action-notes.js). Their request is not held up for it.
 *
 * Every discord.js client (gateway clients, the bot bridge's REST-only clients, WebhookClient) sends through an
 * @discordjs/rest REST instance, and every request passes REST#resolveRequest just before the rate-limit queue sends
 * it. The wrapper lets every other request through untouched; for a message delete it captures the stack at once (the
 * caller's frames are still on it), lets the original build the request, reads the bot id from the Authorization header
 * it built (never the token itself: only the base64 user-id part), and AWAITS the record (bounded: 400 ms for Redis)
 * before handing the request back, so the record exists before Discord can send the delete event.
 *
 * Interaction replies (2026-11-22, second pass): interaction.deleteReply() sends DELETE /webhooks/:app/:token/messages/@original,
 * with no message id and no Authorization header. The application id in the route is the bot, and the message id is
 * resolved from what this process already saw of that interaction: the reply's MESSAGE_CREATE (interaction_metadata.id,
 * noteInteractionMessage) or the reply responses (wrapped REST#request: callback with_response, editReply, fetchReply).
 * Unresolved, the record is kept under the interaction id instead, and the delete log looks it up from the message.
 * The token is never kept: only the interaction id it names and its sha256 key, in memory.
 *
 * installRestDeleteHook() is called once per process from index.js (bot process and custom-bot workers) and
 * services/dashboard/run.js. CF_DELETE_ATTRIBUTION=0 turns it off. Tested in tests/delete-attribution.test.js.
 */
import {
    parseDeleteRequest, parseReplyResponse, botIdFromAuthorization, featureFromStack, captureStack, createDeleteStore, createReplyIndex,
} from './delete-attribution.js';
import { changedBy, changeWords, createNoteStore } from './action-notes.js';
import { getRequester } from './correlation.js';

let redisPromise = null;
/** A small dedicated ioredis connection (same settings style as core/bot-session-lease.js), or null without Redis. */
async function sharedRedis() {
    if (!process.env.REDIS_HOST || process.env.CF_DELETE_ATTRIBUTION_REDIS === '0') return null;
    if (!redisPromise) {
        redisPromise = (async () => {
            const { default: Redis } = await import('ioredis');
            const r = new Redis({
                host: process.env.REDIS_HOST,
                port: Number(process.env.REDIS_PORT || 6379),
                username: process.env.REDIS_USERNAME || undefined,
                password: process.env.REDIS_PASSWORD || undefined,
                lazyConnect: true,
                enableOfflineQueue: false,
                maxRetriesPerRequest: 1,
                connectTimeout: 3000,
                commandTimeout: 1000,
            });
            r.on('error', () => { /* reported per call */ });
            await r.connect();
            return r;
        })().catch((err) => { redisPromise = null; throw err; });
    }
    return redisPromise;
}

/** The process-wide record of our bots' deletes (memory + Redis). */
export const deleteStore = createDeleteStore({ getRedis: sharedRedis });

/** The same for everything else our bots change (core/action-notes.js). */
export const actionNotes = createNoteStore({ getRedis: sharedRedis });

/** Bot user ids seen deleting through this hook (ours by definition), for the audit-log matcher to skip. */
export const ourDeletingBots = new Set();

/** Interaction token key / interaction id -> the reply message (this process; see createReplyIndex). */
export const replyIndex = createReplyIndex();

/** Counters for interaction-reply (@original) deletes, for the logs and tests. */
export const originalStats = { resolved: 0, pending: 0 };

/**
 * A message posted as an interaction reply (its MESSAGE_CREATE carries interaction_metadata.id): remember it, so a
 * later `DELETE /webhooks/:app/:token/messages/@original` for that interaction is attributed by message id. Called
 * from utils/message-cache.js#saveMessage, which sees every guild message. Never throws.
 */
export function noteInteractionMessage(message) {
    try {
        const iid = message?.interactionMetadata?.id ?? message?.interaction?.id ?? null;
        if (iid && message?.id) replyIndex.note({ interactionId: String(iid), messageId: String(message.id), channelId: message.channelId || message.channel?.id || null });
    } catch { /* best effort */ }
}

/**
 * Wrap one REST prototype. Idempotent.
 * @returns {boolean} true when it was wrapped now
 */
export function wrapRestPrototype(proto, { store = deleteStore, notes = actionNotes, replies = replyIndex, onError = null, now = Date.now, root = undefined } = {}) {
    if (!proto || typeof proto.resolveRequest !== 'function' || proto.__cfDeleteHook) return false;
    const original = proto.resolveRequest;
    proto.resolveRequest = function resolveRequest(request) {
        let target = null;
        let changes = false;
        try { target = parseDeleteRequest(request?.method, request?.fullRoute, request?.body); } catch { target = null; }
        try { changes = !target && !!changedBy(request?.method, request?.fullRoute, request?.body, '0'); } catch { changes = false; }
        if (!target && !changes) return original.call(this, request);
        const stack = captureStack();
        const requester = getRequester();
        if (changes) {
            return Promise.resolve(original.call(this, request)).then((resolved) => {
                try {
                    const headers = resolved?.fetchOptions?.headers || {};
                    const botId = botIdFromAuthorization(headers.Authorization ?? headers.authorization);
                    const keys = botId ? changedBy(request.method, request.fullRoute, request.body, botId) : null;
                    if (keys) {
                        notes.put(keys, {
                            botId, ...changeWords(featureFromStack(stack, root), requester),
                            reason: typeof request?.reason === 'string' ? request.reason : null,
                        });
                    }
                } catch (err) {
                    try { onError?.(err); } catch { /* never break a change */ }
                }
                return resolved;
            });
        }
        return Promise.resolve(original.call(this, request)).then(async (resolved) => {
            try {
                const headers = resolved?.fetchOptions?.headers || {};
                // Interaction webhooks send no Authorization header: the application in the route is the bot.
                const botId = botIdFromAuthorization(headers.Authorization ?? headers.authorization) || target.appId || null;
                if (botId) ourDeletingBots.add(botId);
                let { messageIds, channelId } = target;
                if (target.original) {
                    const hit = replies?.resolve({ tokenKey: target.tokenKey, interactionId: target.interactionId });
                    if (hit?.messageId) { messageIds = [hit.messageId]; channelId = channelId || hit.channelId; originalStats.resolved++; } else originalStats.pending++;
                }
                const { tokenKey: _drop, ...safe } = target;   // the token key stays in this process
                await store.record({
                    ...safe,
                    messageIds,
                    channelId,
                    botId,
                    feature: featureFromStack(stack, root),
                    reason: typeof request?.reason === 'string' ? request.reason : null,
                    forId: requester?.userId || null,
                    at: now(),
                });
            } catch (err) {
                try { onError?.(err); } catch { /* never break a delete */ }
            }
            return resolved;
        });
    };
    // Interaction-reply responses say which message an interaction's @original is (reply with_response, editReply,
    // fetchReply). Only those routes are looked at; the response is returned untouched.
    if (typeof proto.request === 'function') {
        const originalRequest = proto.request;
        proto.request = function request(options) {
            const m = String(options?.method || '').toUpperCase();
            const route = String(options?.fullRoute || '');
            if (!((m === 'POST' && route.startsWith('/interactions/')) || ((m === 'PATCH' || m === 'GET') && route.endsWith('/messages/@original')))) {
                return originalRequest.call(this, options);
            }
            return Promise.resolve(originalRequest.call(this, options)).then((response) => {
                try {
                    const seen = parseReplyResponse(m, route, response);
                    if (seen) replies?.note(seen);
                } catch (err) {
                    try { onError?.(err); } catch { /* never break a request */ }
                }
                return response;
            });
        };
    }
    Object.defineProperty(proto, '__cfDeleteHook', { value: true });
    return true;
}

let installed = false;
/**
 * Wrap the REST class discord.js uses: the one it re-exports is the CommonJS @discordjs/rest build its clients and
 * WebhookClient construct (nothing in the app imports @discordjs/rest directly, and it is not a declared dependency).
 * Safe to call more than once.
 */
export async function installRestDeleteHook({ log = null } = {}) {
    if (process.env.CF_DELETE_ATTRIBUTION === '0') return 0;
    if (installed) return 0;
    installed = true;
    const onError = (err) => log?.debug?.(`[DeleteAttribution] record failed: ${err.message}`);
    let n = 0;
    try {
        const { REST } = await import('discord.js');
        if (wrapRestPrototype(REST?.prototype, { onError })) n++;
    } catch (err) { log?.warn?.(`[DeleteAttribution] could not wrap the REST class: ${err.message}`); }
    log?.info?.(`[DeleteAttribution] REST delete hook ${n ? 'installed' : 'NOT installed'}`);
    return n;
}
