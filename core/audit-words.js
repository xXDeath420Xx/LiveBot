/*
 * A row of the Action log in words (2026-12-29): who, what, where or whom, details. The page, its Show button and the CSV
 * all show these, so that a row reads like a sentence: "Alice | renamed a channel | #general | Name: chat → general".
 * The rows themselves keep codes and ids (audit_logs, written by core/log-manager.js); the oldest are from before the log
 * knew who did something, and then nobody is named. Pure: core/user-resolve.js puts the names to the ids.
 */
import { describeOptions, commandOf } from './command-words.js';

/*
 * What each kind of row says: with somebody who did it, and without. SELF: the member did it (or it happened to them by their own
 * doing), so `user_id` or `target_id` is who. A row with a moderator is always that moderator's doing, except a join, where
 * it is who invited them.
 */
const SELF = 'self';
const KINDS = {
    CHANNEL_CREATE: ['created a channel', 'channel created'],
    CHANNEL_UPDATE: ['changed a channel', 'channel changed'],
    CHANNEL_DELETE: ['deleted a channel', 'channel deleted'],
    CHANNEL_LOCK: ['locked a channel', 'channel locked'],
    CHANNEL_UNLOCK: ['unlocked a channel', 'channel unlocked'],
    CHANNEL_PINS_UPDATE: ['changed the pinned messages', 'pinned messages changed'],
    THREAD_CREATE: ['started a thread', 'thread started', SELF],
    THREAD_UPDATE: ['changed a thread', 'thread changed'],
    THREAD_DELETE: ['deleted a thread', 'thread deleted'],
    ROLE_CREATE: ['created a role', 'role created'],
    ROLE_UPDATE: ['changed a role', 'role changed'],
    ROLE_DELETE: ['deleted a role', 'role deleted'],
    GUILD_UPDATE: ['changed the server settings', 'server settings changed'],
    MEMBER_ROLES_ADDED: ['gave a role', 'role added'],
    MEMBER_ROLES_REMOVED: ['took a role away', 'role removed'],
    MEMBER_NICKNAME_UPDATE: ['changed a nickname', 'nickname changed'],
    MEMBER_AVATAR_UPDATE: ['changed their picture in this server', 'server picture changed', SELF],
    MEMBER_TIMEOUT: ['timed out a member', 'member timed out'],
    MEMBER_TIMEOUT_REMOVE: ['ended a timeout', 'timeout ended'],
    GUILD_MEMBER_JOIN: ['joined the server', 'member joined', SELF],
    GUILD_MEMBER_LEAVE: ['left the server', 'member left', SELF],
    GUILD_MEMBER_KICK: ['kicked a member', 'member kicked'],
    GUILD_BAN_ADD: ['banned a member', 'member banned'],
    GUILD_BAN_REMOVE: ['unbanned a member', 'member unbanned'],
    MESSAGE_BULK_DELETE: ['deleted many messages at once', 'many messages deleted at once'],
    REACTION_REMOVE_ALL: ['cleared the reactions of a message', 'reactions of a message cleared'],
    REACTION_REMOVE_EMOJI: ['cleared one reaction from a message', 'one reaction cleared from a message'],
    VOICE_JOIN: ['joined a voice channel', 'voice channel joined', SELF],
    VOICE_LEAVE: ['left a voice channel', 'voice channel left', SELF],
    VOICE_MOVE: ['changed to another voice channel', 'voice channel changed', SELF],
    VOICE_CHANNEL_EFFECT: ['sent a voice effect', 'voice effect sent', SELF],
    COMMAND_USAGE: ['used a command', 'command used', SELF],
    INVITE_CREATE: ['made an invite', 'invite made', SELF],
    INVITE_DELETE: ['deleted an invite', 'invite deleted or run out'],
    EMOJI_CREATE: ['added an emoji', 'emoji added'],
    EMOJI_UPDATE: ['renamed an emoji', 'emoji renamed'],
    EMOJI_DELETE: ['deleted an emoji', 'emoji deleted'],
    STICKER_CREATE: ['added a sticker', 'sticker added', SELF],
    STICKER_UPDATE: ['changed a sticker', 'sticker changed'],
    STICKER_DELETE: ['deleted a sticker', 'sticker deleted'],
    SOUNDBOARD_SOUND_CREATE: ['added a sound', 'sound added', SELF],
    SOUNDBOARD_SOUND_UPDATE: ['changed a sound', 'sound changed'],
    SOUNDBOARD_SOUND_DELETE: ['deleted a sound', 'sound deleted'],
    SCHEDULED_EVENT_CREATE: ['planned an event', 'event planned', SELF],
    SCHEDULED_EVENT_UPDATE: ['changed an event', 'event changed'],
    SCHEDULED_EVENT_DELETE: ['deleted an event', 'event deleted'],
    SCHEDULED_EVENT_USER_ADD: ['is interested in an event', 'interest in an event', SELF],
    SCHEDULED_EVENT_USER_REMOVE: ['is no longer interested in an event', 'no longer interested in an event', SELF],
    STAGE_INSTANCE_CREATE: ['started a stage', 'stage started'],
    STAGE_INSTANCE_UPDATE: ['changed a stage', 'stage changed'],
    STAGE_INSTANCE_DELETE: ['ended a stage', 'stage ended'],
    AUTOMOD_RULE_CREATE: ['created an AutoMod rule', 'AutoMod rule created', SELF],
    AUTOMOD_RULE_UPDATE: ['changed an AutoMod rule', 'AutoMod rule changed'],
    AUTOMOD_RULE_DELETE: ['deleted an AutoMod rule', 'AutoMod rule deleted'],
    AUTOMOD_ACTION: ['acted on a message', 'AutoMod acted on a message'],
    POLL_VOTE_ADD: ['voted in a poll', 'poll vote', SELF],
    POLL_VOTE_REMOVE: ['took back a poll vote', 'poll vote taken back', SELF],
    PRESENCE_UPDATE: ['changed their status', 'status changed', SELF],
    TYPING_START: ['started typing', 'typing', SELF],
    ENTITLEMENT_CREATE: ['started a subscription', 'subscription started', SELF],
    ENTITLEMENT_UPDATE: ['changed a subscription', 'subscription changed', SELF],
    ENTITLEMENT_DELETE: ['ended a subscription', 'subscription ended', SELF],
    WEBHOOK_UPDATE: ['changed the webhooks', 'webhooks changed'],
    INTEGRATION_UPDATE: ['changed the integrations', 'integrations changed'],
    GUILD_INTEGRATIONS_UPDATE: ['changed the integrations', 'integrations changed'],
    XP_ADJUSTED: ['changed the XP of a member', 'XP of a member changed'],
    XP_IMPORTED: ['brought levels over from another bot', 'levels brought over from another bot'],
    XP_EVENT_START: ['started an XP event', 'XP event started'],
    XP_EVENT_STOP: ['ended an XP event', 'XP event ended'],
    XP_REWARDS_GIVEN: ['gave out the level rewards', 'level rewards given out'],
    XP_RESET_ALL: ['reset all levels', 'all levels reset'],
    CONFESSION_SENDER_REVEALED: ['looked up who sent a confession', 'sender of a confession looked up'],
};

const upper = (type) => String(type || '').toUpperCase();
/** Plain words for a kind nobody has written down yet: SOME_NEW_THING is "some new thing". */
const plain = (text) => String(text || '').replace(/_/g, ' ').trim().toLowerCase();

/** What the filter calls a kind of event. */
export const kindLabel = (type) => { const words = KINDS[upper(type)]?.[1] || plain(type); return words.charAt(0).toUpperCase() + words.slice(1); };
/** The kinds in which the member themselves is who did it, for the "Done by" filter. */
export const SELF_KINDS = Object.freeze(Object.keys(KINDS).filter((k) => KINDS[k][2] === SELF));

const parsed = (v) => {
    if (v && typeof v === 'object') return v;
    try { const j = JSON.parse(v); return j && typeof j === 'object' ? j : null; } catch { return null; }
};
const text = (v) => (v == null ? '' : String(v));
const ID = /^\d{15,25}$/;
const idOf = (v) => (ID.test(text(v)) ? text(v) : null);

/** Kinds that happen to a member: whom they are about is the member, also when it was their own doing. */
const TO_A_MEMBER = /^(?:MEMBER_|GUILD_MEMBER_|GUILD_BAN_|VOICE_(?:JOIN|LEAVE|MOVE)|XP_ADJUSTED)/;

/** The people in a row: who did it, for whom one of our bots did it, to whom, and who invited them. */
export function peopleIn(log) {
    const type = upper(log.event_type);
    const self = KINDS[type]?.[2] === SELF;
    const joined = type === 'GUILD_MEMBER_JOIN';
    // Bulk deletes kept the name among the values until every row had its own place for it.
    const mod = joined ? null : idOf(log.moderator_id) || (type === 'MESSAGE_BULK_DELETE' ? idOf(parsed(log.new_value)?.deletedBy) : null);
    const member = TO_A_MEMBER.test(type) ? idOf(log.target_id) || idOf(log.user_id) : null;
    const who = mod || (self ? idOf(log.user_id) || member : null);
    const whom = type === 'AUTOMOD_ACTION' ? idOf(log.user_id)
        : type === 'COMMAND_USAGE' ? (parsed(log.metadata)?.contextMenu === 'user' ? idOf(log.target_id) : null)
            : self && member === who ? null : member;   // "Ben left the server", and not: "Ben"
    return { who, forId: idOf(log.for_user_id), whom, inviter: joined ? idOf(log.moderator_id) : null };
}

const quoted = (name) => (name ? `"${name}"` : null);
const NAMED = [[/^CHANNEL_/, (n) => `#${n}`], [/^ROLE_/, (n) => (n.startsWith('@') ? n : `@${n}`)], [/^EMOJI_/, (n) => `:${n}:`], [/^(?:THREAD|STICKER|SOUNDBOARD|SCHEDULED_EVENT|AUTOMOD_RULE|STAGE)_/, quoted]];
/** The name a row keeps of something that may be gone: "#old-channel", "@Old role", "\"Quiz night\"". */
function keptName(type, log) {
    const values = [log.new_value, log.old_value].map((v) => parsed(v)?.name ?? (parsed(v) ? null : text(v))).filter(Boolean);
    const say = NAMED.find(([re]) => re.test(type))?.[1];
    return say && values[0] ? say(values[0]) : null;
}

/** "**Name:** a → b" as a person reads it, and the lines from before with their words. */
const OLD_LINES = {
    'Permissions Added: role override': 'Permissions: a role got its own rules in this channel',
    'Permissions Added: member override': 'Permissions: a member got their own rules in this channel',
    'Permissions Removed: override removed': 'Permissions: the own rules of a role or member were removed',
    'Permissions Modified: override updated': 'Permissions: the own rules of a role or member were changed',
    'permissions changed': 'Permissions: changed',
};
const OLD_LEVELS = ['none', 'low', 'medium', 'high', 'highest'];
function changeLine(line) {
    const clean = text(line).replace(/\*\*/g, '').trim();
    if (OLD_LINES[clean]) return OLD_LINES[clean];
    const level = clean.match(/^verification: (\d) → (\d)$/);
    if (level) return `Verification level: ${OLD_LEVELS[level[1]]} → ${OLD_LEVELS[level[2]]}`;
    const flag = clean.match(/^(archived|locked): (true|false|null|undefined) → (true|false)$/);
    if (flag) return `${flag[1] === 'archived' ? 'Archived' : 'Locked'}: ${flag[2] === 'true' ? 'yes' : 'no'} → ${flag[3] === 'true' ? 'yes' : 'no'}`;
    return clean.charAt(0).toUpperCase() + clean.slice(1);
}

const minutes = (s) => (s >= 86400 ? `${Math.round(s / 86400)} days` : s >= 3600 ? `${Math.round(s / 3600)} hours` : `${Math.round(s / 60)} minutes`);
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What there is to say about a row beyond who, what and whom, one line each. Times stay <t:...>: the page shows them in the reader's time. */
function detailsOf(type, log, meta, names) {
    if (Array.isArray(meta.changes) && meta.changes.length) return meta.changes.map(changeLine);
    const [before, after] = [log.old_value, log.new_value];
    switch (type) {
        case 'MEMBER_ROLES_ADDED': return [text(after)];
        case 'MEMBER_ROLES_REMOVED': return [text(before)];
        case 'MEMBER_NICKNAME_UPDATE': return [`${text(before) || 'None'} → ${text(after) || 'None'}`];
        case 'MEMBER_AVATAR_UPDATE': return [text(after) === 'None' ? 'Removed' : text(before) === 'None' ? 'Added' : 'Replaced'];
        case 'MEMBER_TIMEOUT': { const until = Number(parsed(after)?.timeoutUntil); return until ? [`Until <t:${Math.floor(until / 1000)}:f>`] : []; }
        case 'CHANNEL_CREATE': case 'CHANNEL_DELETE': return meta.typeName ? [meta.typeName] : [];
        case 'GUILD_MEMBER_JOIN': return [
            names.inviter || meta.invitedBy ? `Invited by ${names.inviter || meta.invitedBy}` : null, meta.inviteCode ? `Invite ${meta.inviteCode}` : null, meta.joinMethod || null].filter(Boolean);
        case 'INVITE_CREATE': return [`Invite ${text(after) || text(log.target_id)}`, meta.maxUses ? `For ${count(meta.maxUses, 'use')}` : 'Any number of uses', meta.maxAge ? `Runs out after ${minutes(meta.maxAge)}` : 'Never runs out'];
        case 'INVITE_DELETE': return [`Invite ${text(before) || text(log.target_id)}`, meta.uses ? `Used ${count(meta.uses, 'time')}` : null].filter(Boolean);
        case 'MESSAGE_BULK_DELETE': { const v = parsed(after); return v?.messageCount ? [count(v.messageCount, 'message')] : []; }
        case 'REACTION_REMOVE_EMOJI': return [text(before)];
        case 'VOICE_MOVE': return [`${text(before)} → ${text(after)}`];
        case 'COMMAND_USAGE': return describeOptions(log.action, meta.options);
        case 'EMOJI_UPDATE': return [`:${text(before)}: → :${text(after)}:`];
        case 'AUTOMOD_ACTION': return [text(log.action), meta.matchedKeyword ? `Matched "${meta.matchedKeyword}"` : null, meta.content ? `Message: ${meta.content}` : null, meta.textHidden ? 'What it said is not shown: you cannot read this channel in Discord.' : null].filter(Boolean);
        case 'SCHEDULED_EVENT_CREATE': return meta.startTime ? [`Starts <t:${Math.floor(Date.parse(meta.startTime) / 1000)}:f>`] : [];
        case 'ROLE_CREATE': case 'ROLE_DELETE': return meta.color && meta.color !== '#000000' ? [`Color ${meta.color}`] : [];
        // Their value is the name, which is said already; a presence or a message id says nothing to a reader.
        case 'EMOJI_CREATE': case 'EMOJI_DELETE': case 'STICKER_CREATE': case 'STICKER_DELETE': case 'THREAD_CREATE': case 'THREAD_DELETE': case 'VOICE_JOIN': case 'VOICE_LEAVE':
        case 'SOUNDBOARD_SOUND_CREATE': case 'SOUNDBOARD_SOUND_DELETE': case 'SCHEDULED_EVENT_DELETE': case 'STAGE_INSTANCE_CREATE': case 'STAGE_INSTANCE_DELETE':
        case 'AUTOMOD_RULE_CREATE': case 'AUTOMOD_RULE_DELETE': return [];
        default: return fromTo(before, after);
    }
}

/** "a → b" for plain values; a JSON value as "name: a → b" for each part that changed. */
function fromTo(before, after) {
    const [a, b] = [parsed(before), parsed(after)];
    if (a || b) {
        const say = (v) => (v == null || v === '' ? 'none' : typeof v === 'object' ? JSON.stringify(v) : String(v));
        return [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])].filter((k) => say(a?.[k]) !== say(b?.[k]))
            .map((k) => `${plain(k).replace(/^./, (c) => c.toUpperCase())}: ${a && b ? `${say(a[k])} → ` : ''}${say((b || a)[k])}`);
    }
    if (text(before) && text(after)) return [`${text(before)} → ${text(after)}`];
    return text(before) || text(after) ? [text(before) || text(after)] : [];
}

/** The verb of a row where the kind alone says too little. */
function whatOf(type, log, meta, known) {
    if (type === 'COMMAND_USAGE') {
        const menu = text(log.action).match(/^\[(?:user|message) menu\] (.+)$/)?.[1];
        return menu ? `used the menu "${menu}"` : `used ${commandOf(log.action, meta.options)}`;
    }
    if (type === 'CHANNEL_UPDATE' && meta.changes?.length === 1 && /^\*\*Name:/.test(meta.changes[0])) return known ? 'renamed a channel' : 'channel renamed';
    if (type === 'CHANNEL_PINS_UPDATE' && meta.did) return known ? `${meta.did} a message` : `message ${meta.did}`;
    if (known && log.moderator_id && type === 'VOICE_LEAVE') return 'disconnected a member from voice';
    if (known && log.moderator_id && type === 'VOICE_MOVE') return 'moved a member to another voice channel';
    const words = KINDS[type];
    if (words) return words[known ? 0 : 1];
    return plain(log.action) || plain(type);
}

const IN_CHANNEL = /^(?:VOICE_|COMMAND_USAGE|REACTION_|POLL_VOTE|TYPING|INVITE_|AUTOMOD_ACTION|THREAD_|STAGE_)/;
const A_THING = /^(?:CHANNEL_|THREAD_|ROLE_|EMOJI_|STICKER_|SOUNDBOARD_|SCHEDULED_EVENT_|STAGE_|AUTOMOD_RULE_|WEBHOOK_)/;

/**
 * One row in words.
 * @param {object} log
 * @param {object} names  texts from core/user-resolve.js withNames: { who, for, whom, inviter } for the ids of peopleIn(), `channel`
 *                        for its channel, `thing` for what it is about when that is a channel, role or emoji
 * @returns {{ who: string|null, whoNote: string|null, what: string, whom: string|null, where: string|null, details: string[], reason: string|null, messageId: string|null }}
 *   who: null when nobody is known. whoNote: "for Alice, /mod timeout". whom: a person or a thing. where: "#general".
 */
export function describeLog(log, names = {}) {
    const type = upper(log.event_type);
    const meta = parsed(log.metadata) || {};
    const { who, whom, forId } = peopleIn(log);
    const by = meta.by || {};
    const known = !!who || !!by.name || type === 'AUTOMOD_ACTION';
    const thing = names.thing || keptName(type, log);
    const note = [forId && forId !== who && forId !== whom ? `for ${names.for || forId}` : null, by.how || (type === 'MESSAGE_BULK_DELETE' ? parsed(log.new_value)?.deleteFeature : null)].filter(Boolean).join(', ');
    const messageId = /^REACTION_/.test(type) ? idOf(log.target_id) : idOf(meta.messageId);
    const about = whom ? names.whom || whom : A_THING.test(type) ? (type.startsWith('SCHEDULED_EVENT_USER') ? quoted(meta.eventName) : thing) : null;
    // A voice channel that is gone is still named in the row.
    const last = log.new_value || log.old_value;
    const kept = (type === 'VOICE_JOIN' || type === 'VOICE_LEAVE') && !parsed(last) ? text(last) || null : null;
    const where = type === 'MESSAGE_BULK_DELETE' ? names.thing || names.channel || null : IN_CHANNEL.test(type) ? names.channel || kept : null;
    return {
        who: who ? names.who || who : by.name || (type === 'AUTOMOD_ACTION' ? 'Discord AutoMod' : null),
        whoNote: note || null,
        what: whatOf(type, log, meta, known),
        whom: about,
        where: where === about ? null : where,
        details: detailsOf(type, log, meta, names).filter(Boolean),
        reason: text(log.reason) || null,
        messageId,
    };
}
