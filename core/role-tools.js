/*
 * Role lookups: `/server role info` (what a role is) and `/server role members` (who has it).
 * Both are text commands (core/command-registration.js lists /server as a lookup), typed as
 * `/server role members Moderators, Helpers`, or `/role members ...` through the bare group name.
 *
 * Roles are given as mentions, IDs or names, separated by commas, so a list can be asked for without
 * pinging the role. The member list is one embed page at a time with Previous/Next buttons. The buttons
 * carry their whole state in the custom id (`rlist:<invoker>:<role ids>:<page>`, base 36), so they keep
 * working after a restart and every page is read fresh.
 *
 * The view builders are pure (plain embed and component JSON); loadMembers and the build* helpers take
 * a discord.js guild.
 */

import { escapeName } from './birthday-list.js';

export const MAX_ROLES = 5;              // keeps the button custom id inside Discord's 100 characters
export const PAGE_PREFIX = 'rlist:';
export const PAGE_LINES = 40;            // members per page at most
export const DESCRIPTION_MAX = 4096;     // Discord's embed description limit
const DESCRIPTION_BUDGET = 4000;         // what a page aims for, with headroom
const MEMBER_FETCH_MS = 30_000;          // a full member fetch gives up after this
const SNAPSHOT_MS = 2 * 60_000;          // page turns reuse one member fetch for this long

const NO_PINGS = Object.freeze({ parse: [], repliedUser: false });

// ── Snowflakes in base 36 (button state) ─────────────────────────────────────

export function toB36(id) {
    return BigInt(String(id)).toString(36);
}

export function fromB36(s) {
    if (!/^[0-9a-z]{1,14}$/.test(String(s))) return null;
    let n = 0n;
    for (const c of String(s)) n = n * 36n + BigInt(parseInt(c, 36));
    return n.toString();
}

/** The custom id of a page button. */
export function pageButtonId(invokerId, roleIds, page) {
    return `${PAGE_PREFIX}${toB36(invokerId)}:${roleIds.map(toB36).join('.')}:${page}`;
}

const PAGE_ID_RE = /^rlist:([0-9a-z]+):([0-9a-z.]+):(\d{1,5})$/;

/** { invokerId, roleIds, page } from a page button's custom id, or null when it is not one. */
export function parsePageButtonId(customId) {
    const m = String(customId ?? '').match(PAGE_ID_RE);
    if (!m) return null;
    const invokerId = fromB36(m[1]);
    const roleIds = m[2].split('.').map(fromB36);
    if (!invokerId || !roleIds.length || roleIds.length > MAX_ROLES || roleIds.some(r => !r)) return null;
    return { invokerId, roleIds, page: Number(m[3]) };
}

// ── Reading the roles a member typed ─────────────────────────────────────────

/**
 * Pick roles out of what was typed: `<@&id>` mentions, bare IDs and names, separated by commas.
 * A name matches exactly (any case) first, then as the start of a role name. A name that fits more
 * than one role is never guessed: it comes back in `ambiguous` with every role it fits, and only an
 * id (or mention) picks one of them. `everyone` / `@everyone` is the @everyone role.
 * @param {string} input
 * @param {Array<{id:string,name:string}>} roles - the server's roles
 * @returns {{ roles: object[], unknown: string[], ambiguous: Array<{input:string, matches:object[]}> }}
 *   roles in the order typed, no repeats
 */
export function parseRoleQuery(input, roles) {
    const list = [...(roles ?? [])];
    const byId = new Map(list.map(r => [r.id, r]));
    const found = [];
    const unknown = [];
    const ambiguous = [];
    const add = (r) => { if (r && !found.includes(r)) found.push(r); };
    const bare = r => String(r.name).toLowerCase().replace(/^@/, '');

    let rest = String(input ?? '');
    rest = rest.replace(/<@&(\d{17,20})>/g, (_, id) => {
        if (byId.has(id)) add(byId.get(id));
        else unknown.push(`<@&${id}>`);
        return ',';
    });
    for (const raw of rest.split(',')) {
        const part = raw.trim().replace(/^@/, '').trim();
        if (!part) continue;
        if (/^\d{17,20}$/.test(part)) {
            if (byId.has(part)) add(byId.get(part));
            else unknown.push(part);
            continue;
        }
        const needle = part.toLowerCase();
        const exact = list.filter(r => bare(r) === needle);
        const hits = exact.length ? exact : list.filter(r => bare(r).startsWith(needle));
        if (hits.length === 1) add(hits[0]);
        else if (hits.length > 1) ambiguous.push({ input: part, matches: sortByPosition(hits) });
        else unknown.push(part);
    }
    return { roles: found, unknown, ambiguous };
}

const sortByPosition = rs => [...rs].sort((a, b) => (b.position ?? 0) - (a.position ?? 0) || (a.id < b.id ? -1 : 1));

// What a member typed, shown back inside a code span (so a mention in it shows as text).
const typed = s => `\`${String(s).replace(/`/g, "'").slice(0, 60)}\``;

/**
 * The note on what could not be used: names that match nothing, and names that match several roles
 * (each listed with its id and position, to run it again with the id). '' when there is nothing.
 */
export function inputNotes({ unknown = [], ambiguous = [] } = {}) {
    const out = [];
    if (unknown.length) out.push(`Not found: ${unknown.slice(0, 10).map(typed).join(', ')}${unknown.length > 10 ? ', …' : ''}`);
    for (const a of ambiguous.slice(0, 5)) {
        out.push(`${typed(a.input)} matches ${a.matches.length} roles. Run it again with the ID of the one you mean:`);
        for (const r of a.matches.slice(0, 10)) out.push(`- \`<@&${r.id}>\` · ID ${r.id} · position ${r.position ?? '?'}`);
        if (a.matches.length > 10) out.push(`- …and ${a.matches.length - 10} more`);
    }
    if (out.length) out.push('An ID also works for a role whose name has a comma in it.');
    let text = out.join('\n');
    if (text.length > 1900) text = `${text.slice(0, 1890)}\n…`;
    return text;
}

// ── Members ──────────────────────────────────────────────────────────────────

// guild -> { until, timer, result }. Only compact rows are kept (id, names, role ids), never the members
// themselves, and each entry is dropped when its window ends.
const snapshots = new WeakMap();
const inflight = new WeakMap();
const FAILED_MS = 60_000;                // after a failed fetch, page turns use the cache for this long

/** The few fields a list needs, so a snapshot does not hold whole GuildMember objects. */
export function compactMember(m) {
    const e = memberEntry(m);
    const roleIds = Array.isArray(m._roles) ? [...m._roles] : [...(m.roles?.cache?.keys?.() ?? [])];
    return { ...e, roleIds };
}

function remember(guild, result, ms, now) {
    const prev = snapshots.get(guild);
    if (prev?.timer) clearTimeout(prev.timer);
    const entry = { until: now() + ms, result };
    entry.timer = setTimeout(() => { if (snapshots.get(guild) === entry) snapshots.delete(guild); }, ms);
    entry.timer.unref?.();
    snapshots.set(guild, entry);
}

/** Drop a guild's remembered member list (tests; or after a known change). */
export function forgetMembers(guild) {
    const prev = snapshots.get(guild);
    if (prev?.timer) clearTimeout(prev.timer);
    snapshots.delete(guild);
}

/**
 * Every member of the server: the cache when it already holds everyone, otherwise one gateway fetch
 * (given up after `timeoutMs`). Page turns within a couple of minutes reuse the same fetch. When the
 * fetch fails, what is cached is used and `complete` is false, and for a minute nobody waits on
 * another fetch.
 * @returns {Promise<{ members: object[], complete: boolean }>}
 */
export async function loadMembers(guild, { timeoutMs = MEMBER_FETCH_MS, now = Date.now } = {}) {
    const total = Number(guild.memberCount) || 0;
    if (guild.members.cache.size >= (total || Infinity)) {
        return { members: [...guild.members.cache.values()], complete: true };
    }
    const snap = snapshots.get(guild);
    if (snap) {
        if (now() < snap.until) return snap.result;
        forgetMembers(guild);
    }
    if (inflight.has(guild)) return inflight.get(guild);
    const p = (async () => {
        try {
            // The returned collection is complete even where the member cache is capped.
            const fetched = await guild.members.fetch({ time: timeoutMs });
            const result = { members: [...fetched.values()].map(compactMember), complete: true };
            remember(guild, result, SNAPSHOT_MS, now);
            return result;
        } catch {
            const members = [...guild.members.cache.values()].map(compactMember);
            const result = { members, complete: members.length >= total };
            remember(guild, result, FAILED_MS, now);
            return result;
        }
    })().finally(() => inflight.delete(guild));
    inflight.set(guild, p);
    return p;
}

const hasRole = (m, id) => (m.roleIds ? m.roleIds.includes(id) : !!m.roles?.cache?.has(id));

/** Members holding ANY of the roles (the @everyone role matches everybody). */
export function membersWithAny(members, roleIds, guildId = null) {
    const ids = [...roleIds];
    if (guildId && ids.includes(guildId)) return [...members];
    return members.filter(m => ids.some(id => hasRole(m, id)));
}

/** { id, displayName, username } for one member, whatever shape it comes in. */
export function memberEntry(m) {
    const username = m.user?.username ?? m.username ?? '';
    return {
        id: m.id,
        displayName: m.displayName ?? m.nickname ?? m.user?.globalName ?? (username || m.id),
        username,
    };
}

/** Sorted by display name (case and accents ignored), then username, then id. */
export function sortMembers(entries) {
    const cmp = (a, b) => String(a).localeCompare(String(b), 'en', { sensitivity: 'base' });
    return [...entries].sort((a, b) => cmp(a.displayName, b.displayName) || cmp(a.username, b.username)
        || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// Zero-width and direction-control characters: a name could otherwise reorder or hide the rest of its line.
const INVISIBLE = /[​-‏‪-‮⁦-⁩]/g;

/** A name that cannot format, link, mention, ping or reorder anything. Discord links a bare address by itself, so :// is broken up. */
export function safeName(name, max = 80) {
    return escapeName(name == null ? name : String(name).replace(INVISIBLE, ''), max).replace(/</g, '\\<').replace(/:\/\//g, ':\u200b//').replace(/\r?\n/g, ' ');
}

export function memberLine(entry, n, width) {
    const name = safeName(entry.displayName);
    const user = entry.username && entry.username.toLowerCase() !== String(entry.displayName).toLowerCase()
        ? ` (${safeName(entry.username)})` : '';
    return `\`${String(n).padStart(width, ' ')}\` ${name}${user}`;
}

/** Lines split into pages of at most `maxLines` lines and `maxChars` characters. */
export function paginateLines(lines, { maxLines = PAGE_LINES, maxChars = DESCRIPTION_BUDGET } = {}) {
    const pages = [];
    let cur = [];
    let size = 0;
    for (const line of lines) {
        if (cur.length && (cur.length >= maxLines || size + 1 + line.length > maxChars)) {
            pages.push(cur);
            cur = [];
            size = 0;
        }
        size += (cur.length ? 1 : 0) + line.length;
        cur.push(line);
    }
    if (cur.length) pages.push(cur);
    return pages;
}

/**
 * One page of the member list: { embeds, components, allowedMentions }.
 * @param {object} o
 * @param {Array<{id,name,color?}>} o.roles
 * @param {object[]} o.members - the members to list (already filtered), any shape memberEntry reads
 * @param {number} o.page - 0-based; clamped into range
 * @param {boolean} o.complete - false when not every member could be checked
 * @param {number} o.checked - how many members were checked
 * @param {number} o.total - the server's member count
 * @param {string} o.invokerId - only this member can turn pages
 * @param {number} [o.color]
 */
export function memberListView({ roles, members, page = 0, complete = true, checked = 0, total = 0, invokerId, color = 0x5865F2 }) {
    const sorted = sortMembers(members.map(memberEntry));
    const count = sorted.length;
    const width = String(Math.max(count, 1)).length;
    const lines = sorted.map((e, i) => memberLine(e, i + 1, width));

    const roleText = roles.map(r => `<@&${r.id}>`).join(', ');
    const head = [
        roles.length === 1 ? `Role: ${roleText}` : `Any of: ${roleText}`,
        `**${count.toLocaleString('en-US')}** member${count === 1 ? '' : 's'}${complete ? '' : ' found so far'}`,
    ].join('\n');
    const pages = paginateLines(lines, { maxChars: DESCRIPTION_BUDGET - head.length - 2 });
    const last = Math.max(pages.length - 1, 0);
    const at = Math.min(Math.max(Number(page) || 0, 0), last);
    const body = pages[at]?.join('\n') ?? (roles.length === 1 ? 'Nobody has this role.' : 'Nobody has any of these roles.');

    const title = roles.length === 1
        ? `Members with ${roles[0].name}`
        : `Members with any of ${roles.length} roles`;
    const notes = [];
    if (pages.length > 1) notes.push(`Page ${at + 1} of ${pages.length}`);
    if (!complete) notes.push(`only ${checked.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} members could be checked`);

    const single = roles.length === 1 ? Number(roles[0].color) || 0 : 0;
    const embed = {
        color: single || color,
        title: title.slice(0, 256),
        description: `${head}\n\n${body}`.slice(0, DESCRIPTION_MAX),
        ...(notes.length ? { footer: { text: notes.join(' · ') } } : {}),
    };

    const components = [];
    if (pages.length > 1 && invokerId) {
        const ids = roles.map(r => r.id);
        components.push({
            type: 1,
            components: [
                { type: 2, style: 2, label: 'Previous', custom_id: pageButtonId(invokerId, ids, Math.max(at - 1, 0)), disabled: at === 0 },
                { type: 2, style: 2, label: `${at + 1} / ${pages.length}`, custom_id: `rlistpos:${at}`, disabled: true },
                { type: 2, style: 2, label: 'Next', custom_id: pageButtonId(invokerId, ids, Math.min(at + 1, last)), disabled: at === last },
            ],
        });
    }
    // content is always set, so a page turn clears a "Not found" note from the first reply.
    return { content: '', embeds: [embed], components, allowedMentions: NO_PINGS };
}

// ── Role info ────────────────────────────────────────────────────────────────

const hex = n => `#${Number(n).toString(16).padStart(6, '0').toUpperCase()}`;

/** "Default (no colour)", "#FF0000", or a gradient / holographic description. */
export function colourText(role) {
    const primary = role.colors?.primaryColor ?? role.color ?? 0;
    const secondary = role.colors?.secondaryColor ?? null;
    const tertiary = role.colors?.tertiaryColor ?? null;
    if (tertiary != null) return `Holographic (${hex(primary)}, ${hex(secondary ?? 0)}, ${hex(tertiary)})`;
    if (secondary != null) return `Gradient ${hex(primary)} to ${hex(secondary)}`;
    return primary ? hex(primary) : 'Default (no colour)';
}

/** What manages a managed role, from its tags. `botName` names the bot when tags.botId is set. */
export function managedText(role, botName = null) {
    const tags = role.tags ?? {};
    const botId = tags.botId ?? tags.bot_id ?? null;
    if (botId) return `Yes, by the bot ${botName ? `**${safeName(botName)}** ` : ''}(\`${botId}\`)`;
    if (tags.premiumSubscriberRole || 'premium_subscriber' in tags) return 'Yes, the Server Booster role';
    if (tags.subscriptionListingId ?? tags.subscription_listing_id) return 'Yes, a server subscription role';
    const integrationId = tags.integrationId ?? tags.integration_id ?? null;
    if (integrationId) return `Yes, by an integration (\`${integrationId}\`)`;
    return role.managed ? 'Yes' : 'No';
}

/** Created time of a snowflake, in ms. */
export function snowflakeTime(id) {
    return Number((BigInt(String(id)) >> 22n) + 1420070400000n);
}

function ordinal(n) {
    const s = ['th', 'st', 'nd', 'rd'];
    const v = n % 100;
    return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
}

/**
 * The role info embed: { embeds, allowedMentions }.
 * @param {object} role - a discord.js Role (or the same fields)
 * @param {object} o
 * @param {number} o.memberCount
 * @param {boolean} o.complete - false: the count is a lower bound
 * @param {number} o.rankFromTop - 1 for the highest role
 * @param {number} o.roleCount - roles in the server, @everyone included
 * @param {string} [o.botName]
 * @param {string} [o.iconUrl]
 * @param {number} [o.fallbackColor]
 */
export function roleInfoView(role, { memberCount = 0, complete = true, rankFromTop = null, roleCount = null, botName = null, iconUrl = null, fallbackColor = 0x5865F2 } = {}) {
    const created = Math.floor((role.createdTimestamp ?? snowflakeTime(role.id)) / 1000);
    const count = `${complete ? '' : 'at least '}${Number(memberCount).toLocaleString('en-US')}`;
    const position = rankFromTop && roleCount
        ? `${role.position} (${ordinal(rankFromTop)} from the top of ${roleCount})`
        : String(role.position);
    const embed = {
        color: Number(role.colors?.primaryColor ?? role.color) || fallbackColor,
        title: `Role: ${String(role.name)}`.slice(0, 256),
        description: `<@&${role.id}>${role.unicodeEmoji ? ` ${role.unicodeEmoji}` : ''}`,
        fields: [
            { name: 'ID', value: `\`${role.id}\``, inline: true },
            { name: 'Colour', value: colourText(role), inline: true },
            { name: 'Position', value: position, inline: true },
            { name: 'Hoisted', value: role.hoist ? 'Yes, shown separately in the member list' : 'No', inline: true },
            { name: 'Mentionable', value: role.mentionable ? 'Yes' : 'No', inline: true },
            { name: 'Managed', value: managedText(role, botName), inline: true },
            { name: 'Members', value: count, inline: true },
            { name: 'Created', value: `<t:${created}:D> (<t:${created}:R>)`, inline: true },
        ],
        ...(iconUrl ? { thumbnail: { url: iconUrl } } : {}),
        ...(complete ? {} : { footer: { text: 'Not every member could be checked, so the count may be low.' } }),
    };
    return { embeds: [embed], allowedMentions: NO_PINGS };
}

// ── Discord-facing helpers ───────────────────────────────────────────────────

/** Roles for what was typed, against the guild's role cache. */
export function resolveRoles(guild, input) {
    return parseRoleQuery(input, [...guild.roles.cache.values()]);
}

/** Highest first, @everyone last: the rank of a role from the top (1 = highest). */
export function rankOf(guild, role) {
    const sorted = [...guild.roles.cache.values()].sort((a, b) => b.position - a.position || (a.id < b.id ? -1 : 1));
    return { rankFromTop: sorted.findIndex(r => r.id === role.id) + 1, roleCount: sorted.length };
}

/** The view for one page of `roles`' members in `guild`. */
export async function buildMemberPage(guild, roles, { page = 0, invokerId, color } = {}) {
    const { members, complete } = await loadMembers(guild);
    const matched = membersWithAny(members, roles.map(r => r.id), guild.id);
    return memberListView({
        roles: roles.map(r => ({ id: r.id, name: r.name, color: r.colors?.primaryColor ?? r.color })),
        members: matched,
        page,
        complete,
        checked: members.length,
        total: Number(guild.memberCount) || members.length,
        invokerId,
        color,
    });
}

/**
 * The info view for up to MAX_ROLES roles in `guild`: one embed each (well inside the 10-embed and
 * 6,000-character message limits), one member load for all of them.
 */
export async function buildRoleInfo(guild, roles, { color } = {}) {
    const list = (Array.isArray(roles) ? roles : [roles]).slice(0, MAX_ROLES);
    const { members, complete } = await loadMembers(guild);
    const embeds = list.map((role) => {
        const everyone = role.id === guild.id;
        const memberCount = everyone
            ? Math.max(Number(guild.memberCount) || 0, members.length)
            : membersWithAny(members, [role.id]).length;
        const botId = role.tags?.botId ?? null;
        const bot = botId ? (guild.members.cache.get(botId)?.user ?? guild.client?.users?.cache?.get(botId) ?? null) : null;
        return roleInfoView(role, {
            memberCount,
            complete: complete || everyone,
            ...rankOf(guild, role),
            botName: bot?.username ?? null,
            iconUrl: typeof role.iconURL === 'function' ? role.iconURL({ size: 128 }) : null,
            fallbackColor: color,
        }).embeds[0];
    });
    return { content: '', embeds, allowedMentions: NO_PINGS };
}
