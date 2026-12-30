/*
 * Server tune-up, the rules (2026-12-28). Pure: no Discord, no database. core/tune-up/tune-up-model.js reads a live
 * server into the plain model these functions take, core/tune-up/tune-up-apply.js carries a chosen finding out and
 * records how to put it back.
 *
 *   findings(model, evidence) -> [{ id, kind, severity, recommended, ownerOnly, title, target, before, after,
 *                                   reason, evidence: [text], params, fp }]
 *
 * Every finding says why, from what this server's own data shows: message counts per channel (the insight rollups,
 * up to 90 days), who holds each role, what the holders of an Administrator role actually did in the audit log, and
 * which channels and roles CertiFried's own settings point at (those are never suggested for archiving or deleting).
 * Nothing here changes anything; `fp` is a fingerprint of before + after, so an apply refuses a finding that changed
 * after the admin looked at it.
 *
 * Permission bitfields travel as decimal strings (BigInt-safe), names are discord.js PermissionFlagsBits keys.
 */
import crypto from 'node:crypto';

export const DAY_MS = 86_400_000;
export const ACTIVITY_DAYS = 90;          // the rollup keeps 90 days of per-channel counts
export const MIN_ACTIVITY_DAYS = 30;      // below this much tracking, no channel is called silent
export const NEW_ROLE_DAYS = 7;           // a role made this week may be about to be handed out
export const NOTIFY_MEMBERS = 50;         // "all messages" notifications only matter on a server this big
export const UNCATEGORISED_MIN = 3;

// Channel kinds (discord.js ChannelType numbers).
export const T = Object.freeze({ TEXT: 0, VOICE: 2, CATEGORY: 4, ANNOUNCEMENT: 5, STAGE: 13, FORUM: 15, MEDIA: 16 });
export const POSTABLE = new Set([T.TEXT, T.ANNOUNCEMENT, T.FORUM, T.MEDIA]);
export const VOICE_LIKE = new Set([T.VOICE, T.STAGE]);

// Permission bits used here (discord.js PermissionFlagsBits values), so the logic needs no Discord import.
export const P = Object.freeze({
    CreateInstantInvite: 1n << 0n, KickMembers: 1n << 1n, BanMembers: 1n << 2n, Administrator: 1n << 3n,
    ManageChannels: 1n << 4n, ManageGuild: 1n << 5n, AddReactions: 1n << 6n, ViewAuditLog: 1n << 7n,
    ViewChannel: 1n << 10n, SendMessages: 1n << 11n, ManageMessages: 1n << 13n, MentionEveryone: 1n << 17n,
    MuteMembers: 1n << 22n, DeafenMembers: 1n << 23n, MoveMembers: 1n << 24n, ManageNicknames: 1n << 27n,
    ManageRoles: 1n << 28n, ManageWebhooks: 1n << 29n, ManageGuildExpressions: 1n << 30n, ManageEvents: 1n << 33n,
    ManageThreads: 1n << 34n, ModerateMembers: 1n << 40n, PinMessages: 1n << 51n,
});
export const PERM_LABEL = Object.freeze({
    CreateInstantInvite: 'Create invites', KickMembers: 'Kick members', BanMembers: 'Ban members', Administrator: 'Administrator',
    ManageChannels: 'Manage channels', ManageGuild: 'Manage server', ViewAuditLog: 'View audit log', ManageMessages: 'Manage messages',
    MentionEveryone: 'Mention @everyone', MuteMembers: 'Mute members', DeafenMembers: 'Deafen members', MoveMembers: 'Move members',
    ManageNicknames: 'Manage nicknames', ManageRoles: 'Manage roles', ManageWebhooks: 'Manage webhooks',
    ManageGuildExpressions: 'Manage emoji and stickers', ManageEvents: 'Manage events', ManageThreads: 'Manage threads',
    ModerateMembers: 'Time out members', PinMessages: 'Pin messages',
});
/** Powers @everyone should never hold: any member could wreck or take over the server with them. */
export const DANGEROUS = Object.freeze(['Administrator', 'ManageGuild', 'ManageRoles', 'ManageChannels', 'BanMembers', 'KickMembers', 'ManageWebhooks', 'ManageMessages', 'ModerateMembers']);

/**
 * Audit-log action (discord.js AuditLogEvent number) -> the permission it needed. MemberUpdate (24) depends on what
 * changed and is handled in permsForEntry(). Actions anyone can take (making a thread) and actions whose "executor"
 * is the member acted on (AutoMod blocks) are left out.
 */
export const AUDIT_PERM = Object.freeze({
    1: 'ManageGuild', 10: 'ManageChannels', 11: 'ManageChannels', 12: 'ManageChannels',
    13: 'ManageRoles', 14: 'ManageRoles', 15: 'ManageRoles',
    20: 'KickMembers', 21: 'KickMembers', 22: 'BanMembers', 23: 'BanMembers',
    25: 'ManageRoles', 26: 'MoveMembers', 27: 'MoveMembers', 28: 'ManageGuild',
    30: 'ManageRoles', 31: 'ManageRoles', 32: 'ManageRoles',
    41: 'ManageGuild', 42: 'ManageGuild',
    50: 'ManageWebhooks', 51: 'ManageWebhooks', 52: 'ManageWebhooks',
    60: 'ManageGuildExpressions', 61: 'ManageGuildExpressions', 62: 'ManageGuildExpressions',
    72: 'ManageMessages', 73: 'ManageMessages', 74: 'PinMessages', 75: 'PinMessages',
    80: 'ManageGuild', 81: 'ManageGuild', 82: 'ManageGuild',
    83: 'ManageChannels', 84: 'ManageChannels', 85: 'ManageChannels',
    90: 'ManageGuildExpressions', 91: 'ManageGuildExpressions', 92: 'ManageGuildExpressions',
    100: 'ManageEvents', 101: 'ManageEvents', 102: 'ManageEvents',
    111: 'ManageThreads', 112: 'ManageThreads', 121: 'ManageGuild',
    130: 'ManageGuildExpressions', 131: 'ManageGuildExpressions', 132: 'ManageGuildExpressions',
    140: 'ManageGuild', 141: 'ManageGuild', 142: 'ManageGuild',
    163: 'ManageGuild', 164: 'ManageGuild', 165: 'ManageGuild', 166: 'ManageGuild', 167: 'ManageGuild',
    190: 'ManageGuild', 191: 'ManageGuild',
});
const MEMBER_UPDATE_KEYS = Object.freeze({ communication_disabled_until: 'ModerateMembers', nick: 'ManageNicknames', mute: 'MuteMembers', deaf: 'DeafenMembers' });

/** The permission names one audit entry ({ action, changes: [{ key }] }) shows its executor used. */
export function permsForEntry(entry) {
    const action = Number(entry?.action);
    if (action === 24) {
        const out = new Set();
        for (const c of entry.changes || []) if (MEMBER_UPDATE_KEYS[c.key]) out.add(MEMBER_UPDATE_KEYS[c.key]);
        return [...out];
    }
    return AUDIT_PERM[action] ? [AUDIT_PERM[action]] : [];
}

/**
 * Per role, what its holders used: { roleId: { PermName: count } }. entries: [{ executorId, action, changes }];
 * memberRoles: Map(userId -> Set(roleId)); roleIds: the roles to count for; botIds: executors to ignore.
 */
export function usageByRole(entries, memberRoles, roleIds, botIds = new Set()) {
    const want = new Set(roleIds);
    const out = {};
    for (const id of want) out[id] = {};
    for (const e of entries || []) {
        if (!e?.executorId || botIds.has(String(e.executorId))) continue;
        const perms = permsForEntry(e);
        if (!perms.length) continue;
        const held = memberRoles.get(String(e.executorId));
        if (!held) continue;
        for (const roleId of held) {
            if (!want.has(roleId)) continue;
            for (const p of perms) out[roleId][p] = (out[roleId][p] || 0) + 1;
        }
    }
    return out;
}

// ── helpers ────────────────────────────────────────────────────────────────

export const big = (v) => { try { return BigInt(v ?? 0); } catch { return 0n; } };
export const has = (bits, name) => (big(bits) & P[name]) === P[name];
export function namesIn(bits) { const b = big(bits); return Object.keys(PERM_LABEL).filter(n => (b & P[n]) === P[n]); }
export const labels = (names) => names.map(n => PERM_LABEL[n] || n);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function fingerprint(f) {
    return crypto.createHash('sha1').update(JSON.stringify({ k: f.kind, t: f.target?.id ?? null, b: f.before ?? null, a: f.after ?? null })).digest('hex').slice(0, 12);
}

/** A channel's @everyone overwrite as { allow, deny } strings, or null when it has none. */
export function everyoneOverwrite(channel, everyoneId) {
    const ow = (channel.overwrites || []).find(o => String(o.id) === String(everyoneId));
    return ow ? { allow: String(ow.allow ?? '0'), deny: String(ow.deny ?? '0') } : null;
}

/** Channels the server's own Discord settings name: never archived, moved or deleted. */
export function systemChannelIds(settings = {}) {
    return new Set(['rulesChannelId', 'systemChannelId', 'publicUpdatesChannelId', 'safetyAlertsChannelId', 'afkChannelId', 'widgetChannelId']
        .map(k => settings[k]).filter(Boolean).map(String));
}

/** How many days of message counts can be trusted for "silent": up to 90, never under 30. 0 = not enough yet. */
export function activityWindowDays(trackedSinceMs, now = Date.now()) {
    if (trackedSinceMs == null || !Number.isFinite(Number(trackedSinceMs))) return 0;
    const days = Math.floor((now - Number(trackedSinceMs)) / DAY_MS);
    if (days < MIN_ACTIVITY_DAYS) return 0;
    return Math.min(ACTIVITY_DAYS, days);
}

const isArchiveName = (name) => /^(archive|archived|archives)$/i.test(String(name || '').replace(/[^a-z]/gi, ''));
export function findArchiveCategory(channels) {
    return (channels || []).find(c => Number(c.type) === T.CATEGORY && isArchiveName(c.name)) || null;
}

/** Text-ish and voice-ish homes for channels outside any category: an existing category by name, else a new one. */
export function homeFor(channel, channels) {
    const cats = (channels || []).filter(c => Number(c.type) === T.CATEGORY);
    if (VOICE_LIKE.has(Number(channel.type))) {
        const hit = cats.find(c => /voice|vc|hangout|talk/i.test(c.name));
        return hit ? { categoryId: hit.id, categoryName: hit.name } : { categoryId: null, categoryName: 'Voice' };
    }
    const hit = cats.find(c => /^(text|chat|general|community|main|lounge)/i.test(String(c.name).replace(/[^a-z ]/gi, '').trim()));
    return hit ? { categoryId: hit.id, categoryName: hit.name } : { categoryId: null, categoryName: 'Chat' };
}

// ── the findings ───────────────────────────────────────────────────────────

/**
 * model: see core/tune-up/tune-up-model.js readModel(). evidence: { activity: { windowDays, counts: Map(channelId ->
 * messages) }, referenced: Set(id), now }.
 */
export function findings(model, evidence = {}) {
    const now = evidence.now ?? Date.now();
    const referenced = evidence.referenced || new Set();
    const out = [];
    const push = (f) => { f.id = `${f.kind}:${f.target?.id ?? 'server'}`; f.fp = fingerprint(f); out.push(f); };
    const everyoneId = model.everyone?.id ?? model.guildId;
    const channels = model.channels || [];
    const roles = model.roles || [];
    const sysChannels = systemChannelIds(model.settings);
    const byId = new Map(channels.map(c => [String(c.id), c]));
    // Channels the bot cannot see (core/hidden-channels.js) keep a category from being empty; nothing is suggested for
    // them, and which roles they use is not known.
    const seen = channels.filter(c => !c.hidden);
    const hiddenCount = channels.length - seen.length;
    const canManageChannels = model.bot?.perms ? has(model.bot.perms, 'ManageChannels') || has(model.bot.perms, 'Administrator') : true;

    // 1. Channels nobody has posted in.
    const win = evidence.activity?.windowDays || 0;
    if (win) {
        const counts = evidence.activity.counts || new Map();
        const per = new Map();
        for (const [id, n] of counts) {
            let c = byId.get(String(id));
            if (c && c.threadParentId) c = byId.get(String(c.threadParentId)) || c;
            if (!c) continue;
            per.set(String(c.id), (per.get(String(c.id)) || 0) + (Number(n) || 0));
        }
        const archive = findArchiveCategory(seen);
        const since = now - win * DAY_MS;
        for (const c of seen) {
            if (!POSTABLE.has(Number(c.type)) || c.viewable === false) continue;
            if (per.get(String(c.id)) > 0) continue;
            if (Number(c.createdAt) > since) continue;
            if (archive && String(c.parentId) === String(archive.id)) continue;
            if (sysChannels.has(String(c.id)) || referenced.has(String(c.id))) continue;
            const parent = c.parentId ? byId.get(String(c.parentId)) : null;
            const ow = everyoneOverwrite(c, everyoneId);
            push({
                kind: 'archive_channel', severity: 'low', recommended: true, ownerOnly: false,
                title: `Archive #${c.name}`,
                target: { type: 'channel', id: String(c.id), name: c.name },
                before: { parentId: c.parentId ? String(c.parentId) : null, parentName: parent?.name ?? null, position: Number(c.position) || 0, everyone: ow },
                after: { parentName: archive?.name ?? 'Archive', readOnly: true },
                reason: 'Nobody has posted here. Moving it to an archive category and making it read-only for @everyone tidies the channel list and keeps every message. Undo puts it back where it was.',
                evidence: [`0 messages in the last ${win} days`, `Created ${Math.floor((now - Number(c.createdAt)) / DAY_MS)} days ago`],
                params: { channelId: String(c.id), archiveCategoryId: archive ? String(archive.id) : null, archiveName: archive?.name ?? 'Archive' },
                blocked: canManageChannels ? null : 'The bot needs Manage Channels.',
            });
        }
    }

    // 2. Channels outside any category, grouped by where they would go.
    const hasCategories = channels.some(c => Number(c.type) === T.CATEGORY);
    const loose = seen.filter(c => !c.parentId && Number(c.type) !== T.CATEGORY && !c.threadParentId && (POSTABLE.has(Number(c.type)) || VOICE_LIKE.has(Number(c.type))) && !sysChannels.has(String(c.id)));
    if (hasCategories && loose.length >= UNCATEGORISED_MIN) {
        const groups = new Map();
        for (const c of loose) {
            const home = homeFor(c, seen);
            const key = home.categoryId || `new:${home.categoryName}`;
            if (!groups.has(key)) groups.set(key, { home, list: [] });
            groups.get(key).list.push(c);
        }
        for (const [key, { home, list }] of groups) {
            if (!list.length) continue;
            push({
                kind: 'sort_channels', severity: 'low', recommended: false, ownerOnly: false,
                title: `Move ${plural(list.length, 'channel')} into ${home.categoryName}`,
                target: { type: 'category', id: key, name: home.categoryName },
                before: { channels: list.map(c => ({ id: String(c.id), name: c.name, position: Number(c.position) || 0 })) },
                after: { categoryName: home.categoryName, newCategory: !home.categoryId },
                reason: `These channels sit above every category. Putting them in ${home.categoryId ? `the existing ${home.categoryName} category` : `a new ${home.categoryName} category`} keeps their own permissions (they are not synced to the category).`,
                evidence: [`${plural(loose.length, 'channel')} outside a category`, list.slice(0, 6).map(c => `#${c.name}`).join(', ') + (list.length > 6 ? ` and ${list.length - 6} more` : '')],
                params: { channelIds: list.map(c => String(c.id)), categoryId: home.categoryId ? String(home.categoryId) : null, categoryName: home.categoryName },
                blocked: canManageChannels ? null : 'The bot needs Manage Channels.',
            });
        }
    }

    // 3. Empty categories.
    for (const c of seen) {
        if (Number(c.type) !== T.CATEGORY) continue;
        if (channels.some(x => String(x.parentId) === String(c.id))) continue;
        if (referenced.has(String(c.id)) || Number(c.createdAt) > now - NEW_ROLE_DAYS * DAY_MS) continue;
        push({
            kind: 'delete_category', severity: 'low', recommended: true, ownerOnly: false,
            title: `Delete the empty category ${c.name}`,
            target: { type: 'category', id: String(c.id), name: c.name },
            before: { name: c.name, position: Number(c.position) || 0, overwrites: (c.overwrites || []).map(o => ({ id: String(o.id), type: Number(o.type) || 0, allow: String(o.allow ?? '0'), deny: String(o.deny ?? '0') })) },
            after: null,
            reason: 'It holds no channels. Undo makes it again with the same name, place and permissions.',
            evidence: ['0 channels in it'],
            params: { channelId: String(c.id) },
            blocked: canManageChannels ? null : 'The bot needs Manage Channels.',
        });
    }

    // 4. Roles nobody holds.
    const usedInOverwrites = new Set();
    for (const c of channels) for (const o of c.overwrites || []) if (Number(o.type) === 0) usedInOverwrites.add(String(o.id));
    const botTop = Number(model.bot?.topPosition ?? Infinity);
    const canManageRoles = model.bot?.perms ? has(model.bot.perms, 'ManageRoles') || has(model.bot.perms, 'Administrator') : true;
    if (model.membersComplete) {
        for (const r of roles) {
            if (String(r.id) === String(everyoneId) || r.managed || r.special) continue;
            if (Number(r.members) !== 0) continue;
            if (referenced.has(String(r.id)) || usedInOverwrites.has(String(r.id))) continue;
            if (Number(r.createdAt) > now - NEW_ROLE_DAYS * DAY_MS) continue;
            const blocked = !canManageRoles ? 'The bot needs Manage Roles.' : Number(r.position) >= botTop ? 'This role is above the bot\'s highest role.' : null;
            push({
                kind: 'delete_role', severity: 'low', recommended: !has(r.permissions, 'Administrator') && !hiddenCount, ownerOnly: false,
                title: `Delete the role ${r.name}`,
                target: { type: 'role', id: String(r.id), name: r.name },
                before: { name: r.name, color: r.color ?? 0, hoist: !!r.hoist, mentionable: !!r.mentionable, permissions: String(r.permissions ?? '0'), position: Number(r.position) || 0, icon: r.icon ?? null, unicodeEmoji: r.unicodeEmoji ?? null },
                after: null,
                reason: `Nobody has it, no channel permission ${hiddenCount ? `the bot can see ` : ''}uses it and none of the bot's settings point at it. Undo makes it again with the same name, colour and permissions (Discord gives it a new ID).`
                    + (hiddenCount ? ` ${plural(hiddenCount, 'channel is', 'channels are')} hidden from the bot: check that none of them needs this role.` : ''),
                evidence: ['0 members', `Made ${Math.floor((now - Number(r.createdAt)) / DAY_MS)} days ago`],
                params: { roleId: String(r.id) },
                blocked,
            });
        }
    }

    // 5. What @everyone may do.
    const everyonePerms = big(model.everyone?.permissions);
    const canEditEveryone = canManageRoles;
    const dangerous = DANGEROUS.filter(n => (everyonePerms & P[n]) === P[n]);
    if (dangerous.length) {
        let after = everyonePerms;
        for (const n of dangerous) after &= ~P[n];
        push({
            kind: 'everyone_powers', severity: 'high', recommended: true, ownerOnly: true,
            title: `Take ${labels(dangerous).join(', ')} away from @everyone`,
            target: { type: 'role', id: String(everyoneId), name: '@everyone' },
            before: { permissions: everyonePerms.toString() }, after: { permissions: after.toString() },
            reason: 'Every member, including someone who joined a minute ago, has these. Staff keep them through their own roles.',
            evidence: [`@everyone has: ${labels(dangerous).join(', ')}`],
            params: { remove: dangerous },
            blocked: canEditEveryone ? null : 'The bot needs Manage Roles.',
        });
    }
    if (has(everyonePerms, 'MentionEveryone') && !has(everyonePerms, 'Administrator')) {
        push({
            kind: 'everyone_mentions', severity: 'medium', recommended: true, ownerOnly: false,
            title: 'Stop @everyone from pinging @everyone and @here',
            target: { type: 'role', id: `${everyoneId}:mention`, name: '@everyone' },
            before: { permissions: everyonePerms.toString() }, after: { permissions: (everyonePerms & ~P.MentionEveryone).toString() },
            reason: 'Any member can ping the whole server. Staff and announcement roles keep it through their own roles.',
            evidence: [`${plural(Number(model.memberCount) || 0, 'member')} can be pinged at once by anyone`],
            params: { remove: ['MentionEveryone'] },
            blocked: canEditEveryone ? null : 'The bot needs Manage Roles.',
        });
    }

    // 6. Roles with Administrator: what their holders actually used.
    const audit = model.audit || { available: false };
    for (const r of roles) {
        if (String(r.id) === String(everyoneId) || r.managed || r.special || !has(r.permissions, 'Administrator')) continue;
        if (!(Number(r.members) > 0)) continue;
        const used = audit.available ? (audit.byRole?.[r.id] || {}) : null;
        if (!used) continue;   // without the audit log there is nothing to base a narrower set on
        const usedNames = Object.keys(used).filter(n => P[n]);
        let after = big(r.permissions) & ~P.Administrator;
        for (const n of usedNames) after |= P[n];
        const total = Object.values(used).reduce((s, n) => s + n, 0);
        const blocked = !canManageRoles ? 'The bot needs Manage Roles.' : Number(r.position) >= botTop ? 'This role is above the bot\'s highest role.' : null;
        push({
            kind: 'admin_role', severity: 'high', recommended: false, ownerOnly: true,
            title: `Replace Administrator on ${r.name} with what it uses`,
            target: { type: 'role', id: String(r.id), name: r.name },
            before: { permissions: String(r.permissions) }, after: { permissions: after.toString() },
            reason: 'Administrator bypasses every channel permission and cannot be limited. The new set is what this role already had, plus every power its members used in the audit log. Members lose access to private channels their other roles do not open.',
            evidence: [
                `${plural(Number(r.members), 'member')} hold it`,
                total ? `Used in the last ${audit.days} days: ${usedNames.map(n => `${PERM_LABEL[n]} (${used[n]})`).join(', ')}` : `No staff actions by its members in the last ${audit.days} days`,
            ],
            params: { roleId: String(r.id), add: usedNames },
            blocked,
        });
    }

    // 7. Server settings.
    const s = model.settings || {};
    const canManageGuild = model.bot?.perms ? has(model.bot.perms, 'ManageGuild') || has(model.bot.perms, 'Administrator') : true;
    const guildBlock = canManageGuild ? null : 'The bot needs Manage Server.';
    if (Number(s.verificationLevel) === 0) {
        push({
            kind: 'verification_level', severity: 'medium', recommended: true, ownerOnly: false,
            title: 'Require a verified email to chat', target: { type: 'server', id: 'verification', name: 'Verification level' },
            before: { value: 0 }, after: { value: 1 },
            reason: 'With no verification, a brand-new account without an email can post straight away, which is how most spam raids start.',
            evidence: ['Verification level: None'], params: { value: 1 }, blocked: guildBlock,
        });
    }
    if (Number(s.explicitContentFilter) === 0) {
        push({
            kind: 'content_filter', severity: 'medium', recommended: true, ownerOnly: false,
            title: 'Scan images from all members for explicit content', target: { type: 'server', id: 'content-filter', name: 'Explicit image filter' },
            before: { value: 0 }, after: { value: 2 },
            reason: 'Discord blocks explicit images before anyone sees them. It is off on this server.',
            evidence: ['Explicit image filter: off'], params: { value: 2 }, blocked: guildBlock,
        });
    }
    if (Number(s.defaultMessageNotifications) === 0 && Number(model.memberCount) >= NOTIFY_MEMBERS) {
        push({
            kind: 'default_notifications', severity: 'low', recommended: true, ownerOnly: false,
            title: 'Notify new members of mentions only', target: { type: 'server', id: 'notifications', name: 'Default notifications' },
            before: { value: 0 }, after: { value: 1 },
            reason: 'New members get a notification for every message, so many mute the whole server and then miss announcements. Members who changed it themselves keep their choice.',
            evidence: [`Default notifications: all messages, ${plural(Number(model.memberCount), 'member')}`], params: { value: 1 }, blocked: guildBlock,
        });
    }

    // 8. Welcome screen (community servers): offer the busiest channels.
    if (model.community && model.welcomeScreen && !model.welcomeScreen.enabled) {
        const counts = evidence.activity?.counts || new Map();
        const everyoneCanSee = (c) => { const ow = everyoneOverwrite(c, everyoneId); return !(ow && (big(ow.deny) & P.ViewChannel)); };
        const picks = seen.filter(c => POSTABLE.has(Number(c.type)) && c.viewable !== false && everyoneCanSee(c) && !sysChannels.has(String(c.id)) || String(c.id) === String(s.rulesChannelId))
            .map(c => ({ c, n: String(c.id) === String(s.rulesChannelId) ? Infinity : Number(counts.get(String(c.id)) || 0) }))
            .filter(x => x.n > 0).sort((a, b) => b.n - a.n).slice(0, 3)
            .map(({ c }) => ({ channelId: String(c.id), name: c.name, description: String(c.topic || (String(c.id) === String(s.rulesChannelId) ? 'Read the rules first' : `Chat in #${c.name}`)).replace(/\s+/g, ' ').slice(0, 42), emoji: null }));
        if (picks.length) {
            push({
                kind: 'welcome_screen', severity: 'low', recommended: true, ownerOnly: false,
                title: 'Turn on the welcome screen', target: { type: 'server', id: 'welcome-screen', name: 'Welcome screen' },
                before: { enabled: false, description: model.welcomeScreen.description || null, channels: model.welcomeScreen.channels || [] },
                after: { enabled: true, description: model.welcomeScreen.description || `Welcome to ${model.name}!`, channels: picks },
                reason: 'New members see a short list of where to go first. These are the busiest channels everyone can open.',
                evidence: picks.map(p => `#${p.name}`), params: {}, blocked: guildBlock,
            });
        }
    }

    // 9. Discord AutoMod: the rules Discord runs itself, even when the bot is offline.
    if (Array.isArray(model.automod)) {
        const hasType = (t) => model.automod.some(r => Number(r.triggerType) === t);
        const make = (kind, triggerType, title, reason, ev) => push({
            kind, severity: 'medium', recommended: true, ownerOnly: false, title,
            target: { type: 'automod', id: kind, name: title }, before: null, after: { triggerType },
            reason, evidence: [ev], params: { triggerType }, blocked: guildBlock,
        });
        if (!hasType(5)) make('automod_mentions', 5, 'Block messages that mention more than 6 people', 'Mass-mention raids ping everyone in the server. Discord blocks the message before it is sent and raid protection is switched on.', 'No mention-spam rule in Discord AutoMod');
        if (!hasType(3)) make('automod_spam', 3, 'Block messages Discord flags as spam', 'Discord\'s own spam model, the one behind its "suspected spam" warnings.', 'No spam rule in Discord AutoMod');
        if (!hasType(4)) make('automod_slurs', 4, 'Block slurs (Discord\'s word list)', 'Discord keeps the list up to date in every language it supports. Swearing is not on it.', 'No word-list rule in Discord AutoMod');
    }

    const order = { high: 0, medium: 1, low: 2 };
    return out.sort((a, b) => order[a.severity] - order[b.severity] || a.kind.localeCompare(b.kind) || String(a.target?.name).localeCompare(String(b.target?.name)));
}

/** Findings shown but not applied: duplicate role names, and why nothing was said about silent channels. */
export function notes(model, evidence = {}) {
    const out = [];
    const counts = new Map();
    for (const r of model.roles || []) {
        if (r.managed || String(r.id) === String(model.everyone?.id)) continue;
        const k = String(r.name).trim().toLowerCase();
        counts.set(k, [...(counts.get(k) || []), r]);
    }
    for (const list of counts.values()) {
        if (list.length > 1) out.push({ kind: 'duplicate_roles', text: `${plural(list.length, 'role')} are called "${list[0].name}". Members and staff cannot tell them apart; check which one to keep in Roles.` });
    }
    if (!evidence.activity?.windowDays) out.push({ kind: 'no_activity', text: `CertiFried has counted messages here for under ${MIN_ACTIVITY_DAYS} days, so no channel is called silent yet.` });
    if (!model.membersComplete) out.push({ kind: 'members', text: 'The bot could not load the full member list, so no role is called empty.' });
    if (!model.audit?.available) out.push({ kind: 'audit', text: 'The bot cannot read the audit log (View Audit Log), so roles with Administrator are not checked.' });
    return out;
}

/** The keys a weekly re-scan compares against the last one: kind + target, not the details. */
export const findingKeys = (list) => [...new Set((list || []).map(f => f.id))].sort();
export function newFindings(list, previousKeys = []) {
    const seen = new Set(previousKeys);
    return (list || []).filter(f => !seen.has(f.id));
}

export default { findings, notes, fingerprint, permsForEntry, usageByRole, activityWindowDays, findingKeys, newFindings };
