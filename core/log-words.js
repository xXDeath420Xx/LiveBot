/*
 * What changed, in words (2026-12-29): the lines of a log card, kept in the row as metadata.changes, for channels, roles,
 * threads and the server. "**Permissions:** @Members may send messages now", not "role override". Pure: takes the
 * discord.js objects before and after, asks Discord nothing.
 *
 * Every line is "**What:** words"; the Action log and its CSV show it without the asterisks (core/audit-words.js).
 */
import { PermissionFlagsBits } from 'discord.js';
import { goneName } from './gone-names.js';

/** What a permission lets somebody do: "... may <this> now". A test keeps it complete (tests/log-words.test.js). */
export const PERMISSION_WORDS = Object.freeze({
    CreateInstantInvite: 'create invites', KickMembers: 'kick members', BanMembers: 'ban members', Administrator: 'do everything (Administrator)',
    ManageChannels: 'manage channels', ManageGuild: 'manage the server', AddReactions: 'add reactions', ViewAuditLog: 'read the audit log',
    PrioritySpeaker: 'speak with priority', Stream: 'share video', ViewChannel: 'see channels', SendMessages: 'send messages',
    SendTTSMessages: 'send spoken messages', ManageMessages: 'manage messages', EmbedLinks: 'embed links', AttachFiles: 'attach files',
    ReadMessageHistory: 'read message history', MentionEveryone: 'mention everyone', UseExternalEmojis: 'use emoji from other servers',
    ViewGuildInsights: 'see server insights', Connect: 'join voice channels', Speak: 'speak', MuteMembers: 'mute members',
    DeafenMembers: 'deafen members', MoveMembers: 'move members', UseVAD: 'speak without push-to-talk', ChangeNickname: 'change their own nickname',
    ManageNicknames: 'change nicknames of others', ManageRoles: 'manage roles', ManageWebhooks: 'manage webhooks',
    ManageGuildExpressions: 'manage emoji, stickers and sounds', UseApplicationCommands: 'use bot commands', RequestToSpeak: 'ask to speak',
    ManageEvents: 'manage events', ManageThreads: 'manage threads', CreatePublicThreads: 'start public threads',
    CreatePrivateThreads: 'start private threads', UseExternalStickers: 'use stickers from other servers',
    SendMessagesInThreads: 'send messages in threads', UseEmbeddedActivities: 'start activities', ModerateMembers: 'time out members',
    ViewCreatorMonetizationAnalytics: 'see monetization analytics', UseSoundboard: 'use the soundboard',
    CreateGuildExpressions: 'add emoji, stickers and sounds', CreateEvents: 'create events', UseExternalSounds: 'use sounds from other servers',
    SendVoiceMessages: 'send voice messages', SetVoiceChannelStatus: 'set the voice channel status', SendPolls: 'create polls',
    UseExternalApps: 'use their own apps', PinMessages: 'pin messages', BypassSlowmode: 'write in spite of slow mode',
});
/** The same bit under its older name, so it is not said twice. */
const OLD_NAMES = new Set(['ManageEmojisAndStickers']);
/** In one channel these two mean that channel. */
const IN_CHANNEL = { ViewChannel: 'see the channel', Connect: 'join the channel', ManageChannels: 'manage the channel', ManageRoles: 'manage its permissions' };

const FLAGS = Object.entries(PermissionFlagsBits).filter(([name]) => !OLD_NAMES.has(name));
/** The words for every permission in a bitfield. A bit Discord added since has none yet and is counted. */
function permissionsIn(bits, inChannel = false) {
    let rest = BigInt(bits ?? 0);
    const out = [];
    for (const [name, bit] of FLAGS) {
        if ((rest & bit) !== bit) continue;
        rest &= ~bit;
        out.push((inChannel && IN_CHANNEL[name]) || PERMISSION_WORDS[name] || name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase());
    }
    if (rest) out.push('something new in Discord');
    return out;
}

/** "a", "a and b", "a, b and c" */
export function listOf(words) {
    return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}

const cut = (text, n = 50) => { const t = String(text ?? '') || '(none)'; return t.length > n ? `${t.substring(0, n)}...` : t; };
const line = (what, words) => `**${what}:** ${words}`;
const yes = (v) => (v ? 'Yes' : 'No');

/** Whose permissions a rule in a channel is about: "@Members", "@everyone", a member's name. */
function ruleOwner(guild, rule) {
    if (rule.type === 0 || guild?.roles?.cache?.has?.(rule.id)) {
        const name = guild?.roles?.cache?.get?.(rule.id)?.name ?? goneName(rule.id);
        return name ? (name.startsWith('@') ? name : `@${name}`) : 'a deleted role';
    }
    const member = guild?.members?.cache?.get?.(rule.id);
    return member?.displayName || member?.user?.username || guild?.client?.users?.cache?.get?.(rule.id)?.username || `member ${rule.id}`;
}

const MAX_OWNERS = 8;

/** How the permissions of a channel changed: { ids: whose, lines }. Both are discord.js overwrite collections. */
export function ruleChanges(guild, before, after) {
    const ids = [...new Set([...(before?.keys?.() ?? []), ...(after?.keys?.() ?? [])])].filter((id) => {
        const [a, b] = [before.get(id), after.get(id)];
        return !a || !b || a.allow.bitfield !== b.allow.bitfield || a.deny.bitfield !== b.deny.bitfield;
    });
    const lines = [];
    for (const id of ids.slice(0, MAX_OWNERS)) {
        const [a, b] = [before.get(id), after.get(id)];
        const [allowed, denied, wasAllowed, wasDenied] = [b?.allow.bitfield ?? 0n, b?.deny.bitfield ?? 0n, a?.allow.bitfield ?? 0n, a?.deny.bitfield ?? 0n];
        const who = ruleOwner(guild, b || a);
        const now = permissionsIn(allowed & ~wasAllowed, true);
        const not = permissionsIn(denied & ~wasDenied, true);
        const back = permissionsIn((wasAllowed | wasDenied) & ~(allowed | denied), true);
        if (now.length) lines.push(line('Permissions', `${who} may ${listOf(now)} now`));
        if (not.length) lines.push(line('Permissions', `${who} may no longer ${listOf(not)}`));
        if (back.length) lines.push(line('Permissions', `back to what their roles allow for ${who}: ${listOf(back)}`));
        if (!now.length && !not.length && !back.length) lines.push(line('Permissions', a ? `an empty rule for ${who} was removed` : `an empty rule for ${who} was added`));
    }
    if (ids.length > MAX_OWNERS) lines.push(line('Permissions', `and for ${ids.length - MAX_OWNERS} more roles or members`));
    return { ids, lines };
}

// Discord's names for the settings its audit log tells of, and how each reads.
const CHANNEL_SETTINGS = [
    ['name', 'name', 'Name', (v) => v],
    ['topic', 'topic', 'Topic', (v) => cut(v)],
    ['nsfw', 'nsfw', 'NSFW', yes],
    ['rateLimitPerUser', 'rate_limit_per_user', 'Slowmode', (v) => (v ? `${v}s` : 'off')],
    ['bitrate', 'bitrate', 'Bitrate', (v) => `${v / 1000}kbps`],
    ['userLimit', 'user_limit', 'User Limit', (v) => v || 'Unlimited'],
    ['defaultAutoArchiveDuration', 'default_auto_archive_duration', 'Auto-Archive', (v) => (v ? `${v}min` : 'default')],
];

/**
 * What changed about a channel. Moving it (category, position) is left out: Discord sends that for every channel that
 * moved along. Who reordered them is one line of its own (channelReorder, events/guildAuditLogEntryCreate.js).
 * @returns {{ lines: string[], keys: string[], rules: string[] }}  keys: Discord's names of the changed settings; rules: whose permissions
 */
export function channelChanges(before, after) {
    const lines = [];
    const keys = [];
    for (const [prop, key, what, say] of CHANNEL_SETTINGS) {
        if (!(prop in before) || !(prop in after) || (before[prop] ?? null) === (after[prop] ?? null)) continue;
        if (prop === 'topic' && !before.topic && !after.topic) continue;
        lines.push(line(what, `${say(before[prop])} → ${say(after[prop])}`));
        keys.push(key);
    }
    const [a, b] = [before.permissionOverwrites?.cache, after.permissionOverwrites?.cache];
    const rules = a && b ? ruleChanges(after.guild, a, b) : { ids: [], lines: [] };
    return { lines: [...lines, ...rules.lines], keys, rules: rules.ids };
}

/** What changed about a role. Its place in the list is left out for the same reason (roleReorder). */
export function roleChanges(before, after) {
    const lines = [];
    const keys = [];
    if (before.name !== after.name) { lines.push(line('Name', `${before.name} → ${after.name}`)); keys.push('name'); }
    if (before.hexColor !== after.hexColor) { lines.push(line('Color', `${before.hexColor} → ${after.hexColor}`)); keys.push('color', 'colors'); }
    const [a, b] = [before.permissions.bitfield, after.permissions.bitfield];
    if (a !== b) {
        const now = permissionsIn(b & ~a);
        const not = permissionsIn(a & ~b);
        if (now.length) lines.push(line('Permissions', `may ${listOf(now)} now`));
        if (not.length) lines.push(line('Permissions', `may no longer ${listOf(not)}`));
        keys.push('permissions');
    }
    return { lines, keys };
}

export function threadChanges(before, after) {
    const lines = [];
    const keys = [];
    if (before.name !== after.name) { lines.push(line('Name', `${before.name} → ${after.name}`)); keys.push('name'); }
    if (before.archived !== after.archived) { lines.push(line('Archived', `${yes(before.archived)} → ${yes(after.archived)}`)); keys.push('archived'); }
    if (before.locked !== after.locked) { lines.push(line('Locked', `${yes(before.locked)} → ${yes(after.locked)}`)); keys.push('locked'); }
    return { lines, keys };
}

/** Discord's own names for its two levels (Server Settings, Safety Setup). */
export const VERIFICATION_LEVELS = Object.freeze(['none', 'low', 'medium', 'high', 'highest']);
export const CONTENT_FILTERS = Object.freeze(['off', 'members without a role', 'all members']);

export function serverChanges(before, after) {
    const lines = [];
    const keys = [];
    const level = (names, v) => names[v] ?? String(v);
    if (before.name !== after.name) { lines.push(line('Name', `${before.name} → ${after.name}`)); keys.push('name'); }
    if (before.iconURL() !== after.iconURL()) {
        lines.push(line('Icon', !after.iconURL() ? 'removed' : before.iconURL() ? 'replaced' : 'added'));
        keys.push('icon_hash');
    }
    if (before.verificationLevel !== after.verificationLevel) {
        lines.push(line('Verification level', `${level(VERIFICATION_LEVELS, before.verificationLevel)} → ${level(VERIFICATION_LEVELS, after.verificationLevel)}`));
        keys.push('verification_level');
    }
    if (before.explicitContentFilter !== after.explicitContentFilter) {
        lines.push(line('Content filter', `${level(CONTENT_FILTERS, before.explicitContentFilter)} → ${level(CONTENT_FILTERS, after.explicitContentFilter)}`));
        keys.push('explicit_content_filter');
    }
    return { lines, keys };
}
