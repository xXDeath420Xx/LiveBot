/*
 * Who made the change a log is about (2026-12-29).
 *
 * Discord's gateway says that a channel was renamed, not by whom; the audit log says by whom. events/guildAuditLogEntryCreate.js
 * hands every entry to utils/audit-log-correlator.js, and here each kind of log says which entry is its own: by action, by
 * what was changed, and by the change itself (the new name, this role), so that of two changes in a row each is put down
 * to the person who made it. No request is made to Discord for it. An entry comes a moment before or after its event, so a
 * log waits for it, two seconds at most, beside the other work of the event.
 *
 *   const by = await whoDid(guild, asks.roleCreated(role));
 *   embed.addFields(whoFields(by));                       // "By: Alice", and the reason they gave
 *   await saveAuditLog(..., metadata, by);                // moderator_id, for_user_id, reason, metadata.by
 *
 * Where there is no entry (somebody left, picked a role in onboarding, the bot may not read the audit log) nobody is
 * named: whoFields is empty and the row has no moderator. One of our own bots says for whom it acted and through what, from
 * the note its request left (core/action-notes.js); that also covers what Discord writes no entry for (cleared reactions).
 *
 * Anti-nuke, the raid and priority cards and the purge read the same entries their own way and do not pass here.
 */
import { AuditLogEvent as A, PermissionFlagsBits } from 'discord.js';
import logger from '../utils/logger.js';
import { claimEntry, entriesNear } from '../utils/audit-log-correlator.js';
import { actionNotes } from './rest-delete-hook.js';
import { noteKeys, emojiKey } from './action-notes.js';
import { userLookup } from './user-lookup.js';

const WAIT_MS = 2000;
const VOICE_MS = 1200;        // somebody who moved or left by themselves makes no entry, so this is waited in full
const NOTE_ALONE_MS = 15_000; // a note without an entry stands for a change this soon after the request
const LOOKUP_MS = 1500;

const str = (v) => (v == null ? '' : String(v));
const changeOf = (entry, key) => (entry.changes || []).find((c) => c?.key === key) || null;
const changedAny = (entry, keys) => (entry.changes || []).some((c) => keys.includes(c?.key));
/** The entry changed this key to this value. */
const became = (entry, key, value) => { const c = changeOf(entry, key); return !!c && str(c.new) === str(value); };
const idsIn = (entry, key) => (changeOf(entry, key)?.new || []).map((r) => String(r?.id ?? r));

/** Which entry (and which note of our own bots) belongs to each kind of log. */
export const asks = {
    nickname: (member) => ({
        actions: [A.MemberUpdate], targetId: member.id, part: 'nick', notes: [noteKeys.member(member.guild.id, member.id, 'nick')],
        match: ((nick) => (e) => became(e, 'nick', nick))(member.nickname),
    }),
    /** @param {string[]} added  role ids  @param {string[]} removed */
    roles: (member, added, removed) => ({
        actions: [A.MemberRoleUpdate], targetId: member.id,
        match: (e) => { const [plus, minus] = [idsIn(e, '$add'), idsIn(e, '$remove')]; return added.some((id) => plus.includes(id)) || removed.some((id) => minus.includes(id)); },
        notes: [
            ...added.map((id) => noteKeys.role(member.guild.id, member.id, id, true)),
            ...removed.map((id) => noteKeys.role(member.guild.id, member.id, id, false)),
            noteKeys.member(member.guild.id, member.id, 'roles'),
        ],
    }),
    timeout: (member) => ({
        actions: [A.MemberUpdate, A.AutoModerationUserCommunicationDisabled], targetId: member.id, part: 'timeout',
        match: ((until) => (e) => {
            if (e.action !== A.MemberUpdate) return !!until;
            const c = changeOf(e, 'communication_disabled_until');
            return !!c && !!c.new === !!until;
        })(member.communicationDisabledUntilTimestamp),
        notes: [noteKeys.member(member.guild.id, member.id, 'timeout')],
    }),
    /** @param {'mute'|'deaf'} what  @param {boolean} on */
    voiceState: (guild, userId, what, on) => ({
        actions: [A.MemberUpdate], targetId: userId, part: what, match: (e) => became(e, what, on), waitMs: VOICE_MS,
        notes: [noteKeys.member(guild.id, userId, what)],
    }),
    channelCreated: (channel) => ({
        actions: [A.ChannelCreate], targetId: channel.id, notes: [noteKeys.made(channel.guild.id, 'channel', channel.name)],
    }),
    channelDeleted: (channel) => ({ actions: [A.ChannelDelete], targetId: channel.id, notes: [noteKeys.gone(channel.id)] }),
    /**
     * A channel's settings, its permissions, or both: one save makes one entry for the settings and one for each role or
     * member whose permissions changed.
     * @param {string[]} keys   Discord's names of the changed settings (name, topic, nsfw, ...)
     * @param {string[]} rules  ids of the roles and members whose permissions changed
     */
    channelChanged: (channel, keys, rules = []) => {
        const name = keys.includes('name') ? channel.name : null;
        const settings = keys.length ? [{
            actions: [A.ChannelUpdate], targetId: channel.id, notes: [noteKeys.thing(channel.id)],
            match: (e) => (name != null ? became(e, 'name', name) : changedAny(e, keys)),
        }] : [];
        return [...settings, ...rules.map((id) => ({
            actions: [A.ChannelOverwriteCreate, A.ChannelOverwriteUpdate, A.ChannelOverwriteDelete], targetId: channel.id,
            match: (e) => str(e.extra?.id) === str(id), notes: [noteKeys.rule(channel.id, id), noteKeys.thing(channel.id)],
        }))];
    },
    threadCreated: (thread) => ({
        actions: [A.ThreadCreate], targetId: thread.id, personId: thread.ownerId, notes: [noteKeys.made(thread.parentId, 'thread', thread.name)],
    }),
    threadDeleted: (thread) => ({ actions: [A.ThreadDelete], targetId: thread.id, notes: [noteKeys.gone(thread.id)] }),
    threadChanged: (thread, keys) => ({
        actions: [A.ThreadUpdate], targetId: thread.id, match: (e) => changedAny(e, keys), notes: [noteKeys.thing(thread.id)],
    }),
    serverChanged: (guild, keys) => ({ actions: [A.GuildUpdate], match: (e) => changedAny(e, keys), notes: [noteKeys.thing(guild.id)] }),
    roleCreated: (role) => ({ actions: [A.RoleCreate], targetId: role.id, notes: [noteKeys.made(role.guild.id, 'role', role.name)] }),
    roleDeleted: (role) => ({ actions: [A.RoleDelete], targetId: role.id, notes: [noteKeys.gone(role.id)] }),
    roleChanged: (role, keys) => ({ actions: [A.RoleUpdate], targetId: role.id, match: (e) => changedAny(e, keys), notes: [noteKeys.thing(role.id)] }),
    unbanned: (ban) => ({ actions: [A.MemberBanRemove], targetId: ban.user.id, notes: [noteKeys.member(ban.guild.id, ban.user.id, 'unban')] }),
    kicked: (member) => ({ actions: [A.MemberKick], targetId: member.id, notes: [noteKeys.member(member.guild.id, member.id, 'kick')] }),
    banned: (ban) => ({ actions: [A.MemberBanAdd], targetId: ban.user.id, notes: [noteKeys.member(ban.guild.id, ban.user.id, 'ban')] }),
    inviteCreated: (invite) => ({
        actions: [A.InviteCreate], match: (e) => became(e, 'code', invite.code), personId: invite.inviter?.id ?? null,
        notes: invite.channel?.id ? [noteKeys.made(invite.channel.id, 'invite')] : [],
    }),
    inviteDeleted: (invite) => ({
        actions: [A.InviteDelete], match: (e) => str(changeOf(e, 'code')?.old ?? e.target?.code) === invite.code, notes: [noteKeys.invite(invite.code)],
    }),
    /** Emoji, stickers, sounds, scheduled events, AutoMod rules: @param {'emoji'|'sticker'|'sound'|'event'|'automod'} kind  @param {'Create'|'Update'|'Delete'} did */
    thing: (guild, kind, did, id, { name = '', personId = null } = {}) => ({
        actions: [{ emoji: A[`Emoji${did}`], sticker: A[`Sticker${did}`], sound: A[`SoundboardSound${did}`], event: A[`GuildScheduledEvent${did}`], automod: A[`AutoModerationRule${did}`] }[kind]],
        targetId: id, personId,
        notes: [did === 'Create' ? noteKeys.made(guild.id, kind, name) : did === 'Delete' ? noteKeys.gone(id) : noteKeys.thing(id)],
    }),
    /** @param {'Create'|'Update'|'Delete'} did */
    stage: (stage, did) => ({
        actions: [A[`StageInstance${did}`]], match: (e) => str(e.extra?.channel?.id) === str(stage.channelId) || str(e.targetId) === str(stage.id),
        notes: [noteKeys.made(stage.channelId, 'stage')],
    }),
    pins: (channel) => ({
        actions: [A.MessagePin, A.MessageUnpin], match: (e) => str(e.extra?.channel?.id) === channel.id, notes: [noteKeys.pin(channel.id)],
    }),
    /** Discord writes no entry for cleared reactions: only our own bots are known. */
    reactionsCleared: (messageId, emoji = null) => ({ notes: [noteKeys.reactions(messageId, emoji ? emojiKey(emoji.id || emoji.name) : '')] }),
};

const NOBODY = Object.freeze({ id: null, bot: false, ours: false, forId: null, how: null, name: null, reason: null, entry: null });
const INTEGRATIONS = { twitch: 'Twitch subscriber roles', youtube: 'YouTube member roles', guild_subscription: 'Discord server subscriptions' };

function mayReadAuditLog(guild) {
    try { return guild?.members?.me?.permissions?.has?.(PermissionFlagsBits.ViewAuditLog) ?? true; } catch { return true; }
}

/** Is this account a bot? From what is in memory, and for somebody nobody here knows from the shared, cached user lookup. */
export async function isBotAccount(guild, id, user = null) {
    for (const known of [user, guild.members?.cache?.get?.(id)?.user, guild.client?.users?.cache?.get?.(id)]) {
        if (typeof known?.bot === 'boolean') return known.bot;
    }
    if (id === guild.client?.user?.id || guild.roles?.cache?.some?.((role) => role.tags?.botId === id)) return true;
    const { found = {} } = await userLookup.request(guild.client, [id], { waitMs: LOOKUP_MS }).catch(() => ({}));
    return !!found[id]?.bot;
}

async function fromEntry(guild, entry, notes) {
    if (entry.action === A.AutoModerationUserCommunicationDisabled) {   // its executor is the member who set the rule off
        const rule = entry.extra?.autoModerationRuleName;
        return { ...NOBODY, name: 'Discord AutoMod', reason: rule ? `Rule: ${rule}` : null, entry };
    }
    const id = entry.executorId ?? entry.executor?.id ?? null;
    if (!id) return { ...NOBODY, name: INTEGRATIONS[entry.extra?.integrationType] || null, reason: entry.reason || null, entry };
    const bot = await isBotAccount(guild, id, entry.executor);
    const note = bot ? await actionNotes.find(notes, { botId: id, reason: entry.reason ?? null }) : null;
    return { ...NOBODY, id, bot, ...fromNote(note), ours: !!note || id === guild.client?.user?.id, reason: entry.reason || note?.r || null, entry };
}

// "/admin mod mute"; "server tune-up, dashboard"; "level reward". A command says enough by itself, a place does not.
function howOf(note) {
    if (note.v !== 'dashboard' && note.v !== 'website') return note.v || note.l || null;
    return note.l && note.l !== 'dashboard' ? `${note.l}, ${note.v}` : note.v;
}
const fromNote = (note) => (note ? { ours: true, forId: note.q || null, how: howOf(note) } : {});

/**
 * Who made one change.
 * @param {object} guild
 * @param {object|object[]} ask     from `asks` (several for a save that makes several entries: the first to answer names them)
 * @param {object} [o]
 * @param {object} [o.entry]        the entry, when the event has read it already
 * @param {number} [o.waitMs]
 * @returns {Promise<{ at: number, id: string|null, bot: boolean, ours: boolean, forId: string|null, how: string|null, name: string|null, reason: string|null, entry: object|null }>}
 *   `id` null: nobody is named. `how`: the command or feature one of our bots acted through. `name`: words for what has no
 *   account (Discord AutoMod). `at`: when this was asked, which is when it happened.
 */
export async function whoDid(guild, ask, { entry = null, waitMs = WAIT_MS } = {}) {
    const at = Date.now();
    const list = Array.isArray(ask) ? ask : [ask];
    const notes = [...new Set(list.flatMap((a) => a.notes || []))];
    try {
        const readable = mayReadAuditLog(guild);
        const logged = list.filter((a) => a.actions?.length);
        const found = entry || await firstOf(logged.map((a) => claimEntry(guild, { ...a, waitMs: readable ? Math.min(waitMs, a.waitMs ?? waitMs) : 0 })));
        if (found) return { ...await fromEntry(guild, found, notes), at };
        // A note without an entry is enough only where there can be none: Discord writes none for it, or the bot may not read them.
        const note = !readable || !logged.length ? await actionNotes.find(notes, { freshMs: NOTE_ALONE_MS }) : null;
        if (note?.b) return { ...NOBODY, id: note.b, bot: true, ...fromNote(note), reason: note.r || null, at };
        const personId = list.find((a) => a.personId)?.personId || null;   // the event names them: who made the invite, the event
        if (personId) return { ...NOBODY, id: personId, bot: await isBotAccount(guild, personId), at };
    } catch (error) {
        logger.debug(`[LogWho] nobody named in ${guild?.id}: ${error.message}`);
    }
    return { ...NOBODY, at };
}

/** The first of these that finds something; null once all have come back empty. The others go on taking what is theirs. */
function firstOf(waiting) {
    if (!waiting.length) return Promise.resolve(null);
    return new Promise((resolve) => {
        let open = waiting.length;
        for (const p of waiting) p.then((hit) => { if (hit) resolve(hit); else if (!--open) resolve(null); });
    });
}

/** Members who changed or left voice in the last seconds, to tell whether an entry can only mean one of them. */
let voiceMoves = [];

/**
 * Who moved or disconnected a member in voice. Discord's entry names neither the member nor each of several, and somebody
 * who goes by themselves makes none, so a name is given only when the entry can mean nobody else.
 * @param {string|null} toChannelId  where they were moved to; null when they were disconnected
 */
export async function whoMoved(guild, userId, toChannelId, { waitMs = VOICE_MS } = {}) {
    const at = Date.now();
    const readable = mayReadAuditLog(guild);
    const key = `${guild.client?.user?.id}:${guild.id}:${toChannelId || ''}`;
    voiceMoves = voiceMoves.filter((v) => at - v.at < 10_000);
    voiceMoves.push({ key, at });
    const notes = [noteKeys.member(guild.id, userId, 'channel')];
    try {
        if (readable) {
            await new Promise((resolve) => { setTimeout(resolve, waitMs); });
            const entries = entriesNear(guild, [toChannelId ? A.MemberMove : A.MemberDisconnect], at, waitMs)
                .filter((e) => !toChannelId || str(e.extra?.channel?.id) === str(toChannelId));
            // Twice the span: the entry of a move just outside this one's may have come inside it.
            const others = voiceMoves.filter((v) => v.key === key && Math.abs(v.at - at) <= 2 * waitMs).length;
            const people = new Set(entries.map((e) => e.executorId ?? e.executor?.id));
            if (people.size === 1 && entries.reduce((n, e) => n + (Number(e.extra?.count) || 1), 0) >= others) return { ...await fromEntry(guild, entries[0], notes), at };
        }
        const note = readable ? null : await actionNotes.find(notes, { freshMs: NOTE_ALONE_MS });
        if (note?.b) return { ...NOBODY, id: note.b, bot: true, ...fromNote(note), reason: note.r || null, at };
    } catch (error) {
        logger.debug(`[LogWho] nobody named for a voice change in ${guild?.id}: ${error.message}`);
    }
    return { ...NOBODY, at };
}

/** The same shape for a deletion, which core/delete-attribution-live.js has traced already. null when nobody is known. */
export function whoDeleted(attribution) {
    if (!attribution?.byId) return null;
    const ours = attribution.source === 'bot';
    return { ...NOBODY, id: attribution.byId, bot: ours || !!attribution.byBot, ours, forId: attribution.forId || null, how: ours ? attribution.label || null : null, reason: attribution.reason || null };
}

/**
 * For a card: "Alice", "Counter Bot · bot", "CertiFried · bot (for Alice, /mod timeout)", "CertiFried · bot (level reward)". The mentions
 * become names when the card is sent (core/embed-user-names.js). null when nobody is known.
 * @param {string|null} [aboutId]  whom the card is about: "for Alice" is not said about Alice
 */
export function whoText(who, aboutId = null) {
    if (!who?.id) return who?.name || null;
    const how = [who.forId && who.forId !== aboutId && who.forId !== who.id ? `for <@${who.forId}>` : null, who.how].filter(Boolean).join(', ');
    return `<@${who.id}>${who.bot ? ' · bot' : ''}${how ? ` (${how})` : ''}`;
}

/** The same on a moderation card, which writes the account's name and id out: "alice (100000000000000001)". "Unknown" when nobody is known. */
export function whoNamed(who) {
    const account = who?.entry?.executor;
    const text = whoText(who);
    return account?.tag ? text.replace(`<@${who.id}>`, `${account.tag} (${who.id})`) : text || 'Unknown';
}

/** The card's fields: who, and the reason they gave in Discord. None when nobody is known. */
export function whoFields(who, { label = 'By', aboutId = null } = {}) {
    const text = whoText(who, aboutId);
    if (!text) return [];
    return [
        { name: label, value: text.slice(0, 1024), inline: true },
        ...(who.reason ? [{ name: 'Reason', value: String(who.reason).slice(0, 1024), inline: false }] : []),
    ];
}

/** The row's metadata.by: what the ids alone do not say. Nothing for a person. */
export function whoMeta(who) {
    const by = { ...(who?.bot ? { bot: true } : {}), ...(who?.ours ? { ours: true } : {}), ...(who?.how ? { how: who.how } : {}), ...(who?.name ? { name: who.name } : {}) };
    return Object.keys(by).length ? { by } : {};
}

export default { asks, whoDid, whoMoved, whoDeleted, whoText, whoNamed, whoFields, whoMeta, isBotAccount };
