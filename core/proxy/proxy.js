/**
 * Proxy members in chat: a message that matches one of the sender's members (brackets, or autoproxy) is posted again
 * through a channel webhook under that member's name and avatar, and the original is deleted. Runs from
 * events/messageCreate.js after every filter has passed the message; the reactions from events/proxyReaction.js.
 *
 *   handleProxy(message)            → true when the message was reposted (the caller stops handling it)
 *   wasProxyDeleted(messageId)      the delete event of an original we removed (no delete log, no AI learning)
 *   handleProxyReaction(reaction, user)  ❌ on your own repost (or as a moderator) deletes it; ❓ DMs you who sent it
 *   whoSent(messageId)              the proxy_messages row of a repost, or null
 *   editProxied(client, row, text)  edit a repost's text (the reply line stays)
 *
 * Off in a server until its dashboard turns it on (guild_feature_config 'proxy'). Needs Manage Webhooks and Manage
 * Messages in the channel; without them the message is left alone. The repost never pings: the original already did.
 * The original is deleted only after the repost is up, so a failed send loses nothing.
 */
import { PermissionFlagsBits, MessageFlags, MessageType } from 'discord.js';
import logger from '../../utils/logger.js';
import { channelIn } from '../../utils/guild-channel.js';
import { getConfig, isEnabledValue, normaliseIdList } from '../feature-config.js';
import webhookRegistry from '../webhook-registry.js';
import { threadUnderPost } from '../post-threads.js';
import * as store from './store.js';
import { decideProxy, webhookName, chunkContent, replyLine } from './logic.js';
import { avatarUrl } from './avatars.js';
import { noteWords } from '../word-alerts.js';

export const WEBHOOK_NAME = 'CertiFried Proxy';
const DELETE_ICONS = new Set(['❌', '🗑️', '🗑']);
const WHO_ICONS = new Set(['❓', '❔']);

const deleted = new Map();   // original message id -> time we deleted it
export function wasProxyDeleted(id) {
    const at = deleted.get(String(id));
    return !!at && Date.now() - at < 120_000;
}
function markDeleted(id) {
    deleted.set(String(id), Date.now());
    if (deleted.size > 5000) for (const [k, t] of deleted) { if (Date.now() - t > 120_000) deleted.delete(k); }
}

// One queue per channel keeps reposts in the order they were typed.
const queues = new Map();
function serial(key, fn) {
    const prev = queues.get(key) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    queues.set(key, tail);
    tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
    return run;
}

const hooks = new Map();   // host channel id -> Promise<Webhook|null>
async function resolveWebhook(host, client) {
    const hooksNow = await host.fetchWebhooks();
    const mine = hooksNow.find((h) => h.owner?.id === client.user.id && h.name === WEBHOOK_NAME && h.token);
    if (mine) return mine;
    if (!(await webhookRegistry.mayCreate(host.guild.id))) return null;
    const created = await host.createWebhook({ name: WEBHOOK_NAME, reason: 'Proxy members: reposts under a member\'s name and avatar' });
    webhookRegistry.register({ guildId: host.guild.id, channelId: host.id, webhook: created, name: WEBHOOK_NAME }).catch(() => {});
    return created;
}
export function webhookFor(host, client) {
    if (!hooks.has(host.id)) {
        hooks.set(host.id, resolveWebhook(host, client).catch((err) => {
            logger.warn(`[Proxy] No webhook in ${host.id}: ${err.message}`);
            setTimeout(() => hooks.delete(host.id), 5 * 60_000).unref?.();
            return null;
        }));
    }
    return hooks.get(host.id);
}

function hostOf(channel) { return channel?.isThread?.() ? channel.parent : channel; }

function canProxyIn(channel) {
    const host = hostOf(channel);
    const me = channel?.guild?.members?.me;
    if (!host?.fetchWebhooks || !me) return false;
    const perms = channel.permissionsFor(me);
    const hostPerms = host.permissionsFor(me);
    return !!(perms?.has(PermissionFlagsBits.ManageMessages) && hostPerms?.has(PermissionFlagsBits.ManageWebhooks));
}

async function referenceFor(message) {
    if (message.type !== MessageType.Reply || !message.reference?.messageId) return null;
    try {
        const ref = await message.fetchReference();
        return { authorId: ref.author?.id, authorName: ref.member?.displayName || ref.author?.displayName || ref.author?.username,
            isWebhook: !!ref.webhookId, content: ref.content, url: ref.url };
    } catch { return null; }
}

export async function handleProxy(message) {
    try {
        if (!message.guild || !message.author || message.author.bot || message.webhookId || message.system) return false;
        if (message.type !== MessageType.Default && message.type !== MessageType.Reply) return false;
        if (message.stickers?.size || message.poll || message.flags?.has?.(MessageFlags.IsVoiceMessage)) return false;
        const sys = await store.loadSystem(message.author.id);
        if (!sys) return false;
        const cfg = await getConfig('proxy', message.guild.id);
        if (!isEnabledValue(cfg?.enabled)) return false;
        const ignored = new Set(normaliseIdList(cfg?.ignored_channels));
        if (ignored.has(message.channel.id) || (message.channel.parentId && ignored.has(message.channel.parentId))) return false;
        const decision = decideProxy({ content: message.content, members: sys.members, system: sys.system, fronters: sys.fronters,
            hasFiles: message.attachments.size > 0 });
        if (decision?.skip === 'clear_latch') { if (sys.system?.latch_member_id) await store.setLatch(message.author.id, null); return false; }
        if (!decision?.member) return false;
        if (decision.via === 'autoproxy' && cfg?.allow_autoproxy === false) return false;
        if (!canProxyIn(message.channel)) return false;
        return await serial(message.channel.id, () => repost(message, sys, decision));
    } catch (err) {
        logger.warn(`[Proxy] Could not proxy ${message?.id}: ${err.message}`);
        return false;
    }
}

async function repost(message, sys, decision, retried = false) {
    const host = hostOf(message.channel);
    const hook = await webhookFor(host, message.client);
    if (!hook) return false;
    const member = decision.member;
    const quote = replyLine(await referenceFor(message));
    const body = quote ? `${quote}\n${decision.content}` : decision.content;
    const chunks = chunkContent(body);
    const files = [...message.attachments.values()].map((a) => ({ attachment: a.url, name: a.name, description: a.description || undefined }));
    const base = {
        username: webhookName(member, sys.system),
        avatarURL: avatarUrl(member.avatar_file) || undefined,
        allowedMentions: { parse: [] },
        ...(message.channel.isThread?.() ? { threadId: message.channel.id } : {}),
        ...(message.flags?.has?.(MessageFlags.SuppressEmbeds) ? { flags: MessageFlags.SuppressEmbeds } : {}),
    };
    const sent = [];
    try {
        for (let i = 0; i < chunks.length; i++) {
            const last = i === chunks.length - 1;
            if (!chunks[i] && !(last && files.length)) continue;
            sent.push(await hook.send({ ...base, content: chunks[i] || undefined, ...(last && files.length ? { files } : {}) }));
        }
    } catch (err) {
        if (err?.code === 10015 && !retried) {   // someone deleted the webhook: make a new one, once
            hooks.delete(host.id);
            return repost(message, sys, decision, true);
        }
        logger.warn(`[Proxy] Repost failed in ${message.channel.id}: ${err.message}`);
        return false;
    }
    if (!sent.length) return false;
    for (const s of sent) {
        await store.recordMessage({ messageId: s.id, guildId: message.guild.id, channelId: host.id,
            threadId: message.channel.isThread?.() ? message.channel.id : null, webhookId: hook.id, userId: message.author.id,
            memberId: member.id, memberName: member.display_name || member.name, originalId: message.id }).catch(() => {});
    }
    store.bumpMember(member.id).catch(() => {});
    if (decision.latch && Number(sys.system?.latch_member_id) !== Number(member.id)) store.setLatch(message.author.id, member.id).catch(() => {});
    if (message.type === MessageType.Default) threadUnderPost(sent[0]);   // the post that stays; the original's thread goes with it
    markDeleted(message.id);
    await message.delete().catch((err) => logger.debug(`[Proxy] Could not delete original ${message.id}: ${err.message}`));
    // Word alerts name the member it was posted under, never the account behind it.
    void noteWords({ guild: message.guild, channel: message.channel, id: sent[0].id, content: decision.content, authorId: message.author.id, name: base.username });
    return true;
}

export async function whoSent(messageId) {
    return store.findMessage(messageId);
}

/** Edit a repost (row from proxy_messages). Keeps the "replying to" line. Returns the edited message. */
export async function editProxied(client, row, text) {
    const channel = await channelIn(client, row.guild_id, row.thread_id || row.channel_id);
    const host = hostOf(channel);
    if (!host) throw new Error('That channel is gone.');
    const hook = await webhookFor(host, client);
    if (!hook || hook.id !== row.webhook_id) throw new Error('CertiFried can no longer edit that message (its webhook was replaced).');
    const opts = row.thread_id ? { threadId: row.thread_id } : {};
    const current = await hook.fetchMessage(row.message_id, opts).catch(() => null);
    if (!current) throw new Error('That message is gone.');
    const first = String(current.content || '').split('\n')[0];
    const quote = first.startsWith('-# ↪ ') ? first : '';
    const content = (quote ? `${quote}\n${text}` : String(text)).slice(0, 2000);
    return hook.editMessage(row.message_id, { content, allowedMentions: { parse: [] }, ...opts });
}

const whoAsked = new Map();   // reactor id -> last DM time
export async function handleProxyReaction(reaction, user) {
    if (!user || user.bot) return;
    const icon = reaction?.emoji?.name;
    if (!DELETE_ICONS.has(icon) && !WHO_ICONS.has(icon)) return;
    if (reaction.partial) { try { await reaction.fetch(); } catch { return; } }
    const message = reaction.message;
    if (message?.partial) { try { await message.fetch(); } catch { return; } }
    if (!message?.guild || !message.webhookId) return;
    const row = await store.findMessage(message.id);
    if (!row) return;
    const me = message.guild.members.me;
    const canManage = !!message.channel.permissionsFor(me)?.has(PermissionFlagsBits.ManageMessages);
    if (DELETE_ICONS.has(icon)) {
        let allowed = String(user.id) === String(row.user_id);
        if (!allowed) {
            const reactor = await message.guild.members.fetch(user.id).catch(() => null);
            allowed = !!reactor && !!message.channel.permissionsFor(reactor)?.has(PermissionFlagsBits.ManageMessages);
        }
        if (!allowed) return;
        await message.delete().catch(() => {});
        await store.forgetMessage(message.id).catch(() => {});
        return;
    }
    if (canManage) reaction.users.remove(user.id).catch(() => {});
    const last = whoAsked.get(user.id) || 0;
    if (Date.now() - last < 5000) return;
    whoAsked.set(user.id, Date.now());
    if (whoAsked.size > 5000) whoAsked.delete(whoAsked.keys().next().value);
    const sender = await message.client.users.fetch(row.user_id).catch(() => null);
    const text = `That message in <#${message.channel.id}> (${message.url}) was sent by <@${row.user_id}>`
        + `${sender ? ` (${sender.username})` : ''} as **${String(row.member_name).replace(/[*_`~|]/g, '')}**.`;
    await user.send({ content: text, allowedMentions: { parse: [] } }).catch(() => {});
}

export default { WEBHOOK_NAME, handleProxy, wasProxyDeleted, handleProxyReaction, whoSent, editProxied, webhookFor };
