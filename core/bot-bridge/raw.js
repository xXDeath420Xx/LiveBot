/*
 * Bot bridge: discord.js structures <-> Discord API ("raw") payloads (2026-11-21, reliability phase 2).
 *
 * The process that holds a bot's gateway session (the bot process, a custom-bot worker) serialises its cached guilds
 * into the same shape Discord sends in GUILD_CREATE. A process WITHOUT a gateway session (the dashboard app, or the
 * bot process for a bot that lives in a worker) feeds that payload to a REST-only discord.js client with
 * client.guilds._add(raw): discord.js builds real Guild / channel / role / member objects from it, so code that reads
 * guild.channels.cache, role.position, channel.permissionsFor(me) or calls channel.send() works unchanged (sends go
 * over REST with the bot's token). Deltas (a channel, role, member ... that changed) use the same converters.
 *
 * Only fields discord.js reads are written; undefined values are dropped. Tested in tests/bot-bridge.test.js by a
 * round trip: raw -> discord.js -> raw -> second client, comparing what the dashboard reads.
 */
import { Client, ClientUser, ClientApplication, Status, Options, Collection } from 'discord.js';
import { PEOPLE_ONLY } from '../ping-rules.js';

const iso = (ts) => (ts ? new Date(ts).toISOString() : null);
const bitsStr = (b) => (b?.bitfield ?? 0n).toString();
const bitsNum = (b) => Number(b?.bitfield ?? 0);
function clean(o) {
    for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
    return o;
}

export function rawUser(u) {
    if (!u) return null;
    return clean({
        id: u.id, username: u.username, global_name: u.globalName ?? null, discriminator: u.discriminator ?? '0',
        avatar: u.avatar ?? null, bot: !!u.bot, system: !!u.system, banner: u.banner, accent_color: u.accentColor,
        public_flags: u.flags ? bitsNum(u.flags) : undefined,
        avatar_decoration_data: u.avatarDecorationData ? { asset: u.avatarDecorationData.asset, sku_id: u.avatarDecorationData.skuId } : undefined,
    });
}

function rawRoleTags(t) {
    if (!t) return undefined;
    const o = {};
    if (t.botId) o.bot_id = t.botId;
    if (t.integrationId) o.integration_id = t.integrationId;
    if (t.premiumSubscriberRole) o.premium_subscriber = null;
    if (t.subscriptionListingId) o.subscription_listing_id = t.subscriptionListingId;
    if (t.availableForPurchase) o.available_for_purchase = null;
    if (t.guildConnections) o.guild_connections = null;
    return o;
}

export function rawRole(r) {
    return clean({
        id: r.id, name: r.name, color: r.color,
        colors: r.colors ? { primary_color: r.colors.primaryColor ?? 0, secondary_color: r.colors.secondaryColor ?? null, tertiary_color: r.colors.tertiaryColor ?? null } : undefined,
        hoist: r.hoist, icon: r.icon ?? null, unicode_emoji: r.unicodeEmoji ?? null, position: r.rawPosition,
        permissions: bitsStr(r.permissions), managed: r.managed, mentionable: r.mentionable, flags: bitsNum(r.flags), tags: rawRoleTags(r.tags),
    });
}

export function rawOverwrite(o) {
    return { id: o.id, type: o.type, allow: bitsStr(o.allow), deny: bitsStr(o.deny) };
}

export function rawChannel(c) {
    const o = clean({
        id: c.id, type: c.type, name: c.name, guild_id: c.guildId, position: c.rawPosition, parent_id: c.parentId ?? null,
        flags: c.flags ? bitsNum(c.flags) : undefined, topic: c.topic, nsfw: c.nsfw, rate_limit_per_user: c.rateLimitPerUser,
        last_message_id: c.lastMessageId, bitrate: c.bitrate, user_limit: c.userLimit, rtc_region: c.rtcRegion,
        video_quality_mode: c.videoQualityMode, default_auto_archive_duration: c.defaultAutoArchiveDuration,
        default_thread_rate_limit_per_user: c.defaultThreadRateLimitPerUser, default_sort_order: c.defaultSortOrder,
        default_forum_layout: c.defaultForumLayout,
    });
    if (c.permissionOverwrites?.cache) o.permission_overwrites = [...c.permissionOverwrites.cache.values()].map(rawOverwrite);
    if (Array.isArray(c.availableTags)) {
        o.available_tags = c.availableTags.map((t) => ({ id: t.id, name: t.name, moderated: !!t.moderated, emoji_id: t.emoji?.id ?? null, emoji_name: t.emoji?.name ?? null }));
    }
    if (c.defaultReactionEmoji) o.default_reaction_emoji = { emoji_id: c.defaultReactionEmoji.id ?? null, emoji_name: c.defaultReactionEmoji.name ?? null };
    if (typeof c.isThread === 'function' && c.isThread()) {
        Object.assign(o, clean({
            owner_id: c.ownerId, message_count: c.messageCount, member_count: c.memberCount, total_message_sent: c.totalMessageSent,
            applied_tags: c.appliedTags,
            thread_metadata: clean({
                archived: !!c.archived, auto_archive_duration: c.autoArchiveDuration, archive_timestamp: iso(c.archiveTimestamp) || new Date(0).toISOString(),
                locked: !!c.locked, invitable: c.invitable, create_timestamp: iso(c.createdTimestamp),
            }),
        }));
    }
    return o;
}

export function rawEmoji(e) {
    return clean({ id: e.id, name: e.name, animated: !!e.animated, available: e.available, managed: e.managed, require_colons: e.requiresColons, roles: [...(e._roles || [])] });
}

export function rawSticker(s) {
    return clean({ id: s.id, name: s.name, description: s.description ?? null, tags: s.tags ?? '', format_type: s.format, type: s.type, available: s.available, guild_id: s.guildId, sort_value: s.sortValue });
}

export function rawMember(m) {
    return clean({
        user: rawUser(m.user), nick: m.nickname ?? null, avatar: m.avatar ?? null, banner: m.banner, roles: [...(m._roles || [])],
        joined_at: iso(m.joinedTimestamp), premium_since: iso(m.premiumSinceTimestamp), pending: m.pending,
        communication_disabled_until: iso(m.communicationDisabledUntilTimestamp), flags: m.flags ? bitsNum(m.flags) : undefined,
    });
}

const isThread = (c) => typeof c.isThread === 'function' && c.isThread();

/**
 * A GUILD_CREATE-shaped payload of a cached guild.
 * @param {import('discord.js').Guild} g
 * @param {{ members?: boolean }} [opts]  members: every cached member plus online presences; otherwise only the bot's
 *                                       own member (and the owner when cached), and no presences.
 */
export function rawGuild(g, { members = false } = {}) {
    const channels = [], threads = [];
    for (const c of g.channels.cache.values()) (isThread(c) ? threads : channels).push(rawChannel(c));
    const o = clean({
        id: g.id, name: g.name, icon: g.icon ?? null, splash: g.splash ?? null, discovery_splash: g.discoverySplash ?? null, banner: g.banner ?? null,
        description: g.description ?? null, owner_id: g.ownerId, afk_channel_id: g.afkChannelId ?? null, afk_timeout: g.afkTimeout,
        verification_level: g.verificationLevel, default_message_notifications: g.defaultMessageNotifications,
        explicit_content_filter: g.explicitContentFilter, mfa_level: g.mfaLevel, nsfw_level: g.nsfwLevel,
        system_channel_id: g.systemChannelId ?? null, system_channel_flags: g.systemChannelFlags ? bitsNum(g.systemChannelFlags) : 0,
        rules_channel_id: g.rulesChannelId ?? null, public_updates_channel_id: g.publicUpdatesChannelId ?? null,
        safety_alerts_channel_id: g.safetyAlertsChannelId ?? null, preferred_locale: g.preferredLocale, premium_tier: g.premiumTier,
        premium_subscription_count: g.premiumSubscriptionCount ?? 0, premium_progress_bar_enabled: g.premiumProgressBarEnabled,
        vanity_url_code: g.vanityURLCode ?? null, features: [...(g.features || [])], max_members: g.maximumMembers ?? undefined,
        max_video_channel_users: g.maxVideoChannelUsers ?? undefined, member_count: g.memberCount, large: g.large,
        joined_at: iso(g.joinedTimestamp), application_id: g.applicationId ?? null, widget_enabled: g.widgetEnabled ?? undefined,
        widget_channel_id: g.widgetChannelId ?? undefined, unavailable: false,
        roles: [...g.roles.cache.values()].map(rawRole),
        emojis: [...g.emojis.cache.values()].map(rawEmoji),
        stickers: [...(g.stickers?.cache?.values() || [])].map(rawSticker),
        channels, threads,
    });
    const me = g.members.me;
    if (members) {
        o.members = [...g.members.cache.values()].map(rawMember);
        o.presences = [];
        for (const p of g.presences?.cache?.values() || []) {
            if (p.status && p.status !== 'offline') o.presences.push({ user: { id: p.userId }, status: p.status, activities: [], client_status: {} });
        }
    } else {
        o.me = me ? rawMember(me) : null;
        const owner = g.members.cache.get(g.ownerId);
        o.owner = owner && owner !== me ? rawMember(owner) : null;
    }
    o.cachedMembers = g.members.cache.size;
    return o;
}

// ---------------------------------------------------------------- consumer side: REST-only clients

/**
 * A discord.js client that never logs in to the gateway: REST with the bot's token, caches filled from snapshots.
 * isReady() is true while the owning process reports the bot connected; ws.ping is the owner's ping.
 */
export function createRestClient({ token, user, applicationId, botId, botName, isDefaultBot = false, assignedGuilds = [] }) {
    const client = new Client({
        intents: [],
        allowedMentions: PEOPLE_ONLY,   // the same default as the bot's own client (core/bot-manager.js createClient)
        // members/users come from snapshots; keep discord.js from sweeping them
        makeCache: Options.cacheWithLimits({ ...Options.DefaultMakeCacheSettings }),
    });
    if (token) { client.token = token; client.rest.setToken(token); }
    if (user) client.user = new ClientUser(client, user);
    if (applicationId) client.application = new ClientApplication(client, { id: applicationId, flags: 0 });
    const remote = { status: Status.Ready, ping: -1, readyAt: Date.now(), owner: null };
    client.remote = remote;
    client.isRemote = true;
    client.ws.status = Status.Ready;
    Object.defineProperty(client.ws, 'ping', { configurable: true, get: () => remote.ping });
    client.readyTimestamp = remote.readyAt;
    client.botId = botId;
    client.botName = botName;
    client.isDefaultBot = isDefaultBot;
    client.assignedGuilds = assignedGuilds;
    // The gateway lives elsewhere: never let anything here open a second session for this token.
    client.login = async () => { throw new Error(`bot ${botId} is a bridge client; its gateway session is in ${remote.owner || 'another process'}`); };
    return client;
}

/** Reflect the owner's view of the bot (connected or not, ping) on a REST-only client. */
export function setRemoteStatus(client, { connected, ping, owner, shards }) {
    client.remote.status = connected ? Status.Ready : Status.Disconnected;
    client.ws.status = client.remote.status;
    // the last ping the owner reported stays (cached) while the owner is unreachable
    if (typeof ping === 'number') client.remote.ping = ping;
    if (owner) client.remote.owner = owner;
    // the owner's shards, for the status pages (id, status, ping); kept as the last known while unreachable
    if (Array.isArray(shards)) {
        client.ws.shards.clear();
        for (const s of shards) client.ws.shards.set(s.id, { id: s.id, status: connected ? s.status : Status.Disconnected, ping: s.ping });
    } else if (!connected) {
        for (const s of client.ws.shards.values()) s.status = Status.Disconnected;
    }
}

/** A client created before the owner reported the bot (placeholder): take its user and application now. */
export function adoptIdentity(client, { user, applicationId }) {
    if (!client.user && user) client.user = new ClientUser(client, user);
    if (!client.application && applicationId) client.application = new ClientApplication(client, { id: applicationId, flags: 0 });
}

/**
 * Bulk member fetches over REST on a bridge client (audit B-6, 2026-11-22).
 *
 * discord.js serves guild.members.fetch() with no argument, with { user: [ids] }, with { query } and with any
 * { limit / withPresences } through the GATEWAY (opcode 8, REQUEST_GUILD_MEMBERS). A REST-only client has no shard, so
 * every such call threw "Cannot read properties of undefined (reading 'send')": the daily unverified-member kicks,
 * the Steam-library departure sweep and every other job that lists members broke for each server whose bot moved to a
 * cf-bots worker. On these clients the same calls now go over REST with the bot's own token:
 *   no user list / empty query   GET /guilds/{id}/members?limit=1000&after=..., paged (needs the Server Members intent,
 *                                 which the gateway fetch needed too)
 *   { user: [ids] }              one GET /guilds/{id}/members/{user} per id, 4 at a time; Unknown Member is skipped,
 *                                 like the gateway leaves out ids that are not in the server
 *   { query }                    GET /guilds/{id}/members/search
 * Presences cannot come over REST and are left out. Single-member fetches were REST already and are untouched.
 */
export const REST_LIST_PAGE = 1000;
export async function restFetchMany(manager, { users, query, limit = 0 } = {}) {
    const out = new Collection();
    if (Array.isArray(users) && users.length) {
        const ids = [...new Set(users.filter(Boolean).map(String))];
        let next = 0;
        const worker = async () => {
            while (next < ids.length) {
                const id = ids[next++];
                try {
                    const m = await manager._fetchSingle({ user: id, cache: true, force: true });
                    if (m) out.set(m.id, m);
                } catch (err) {
                    if (err?.code !== 10007 && err?.code !== 10013) throw err;   // Unknown Member / Unknown User: not in the server
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
        return out;
    }
    if (typeof query === 'string' && query.length) {
        return manager.search({ query, limit: Math.min(1000, Math.max(1, Number(limit) || 1000)), cache: true });
    }
    const cap = Number(limit) > 0 ? Number(limit) : Infinity;
    let after = '0';
    for (;;) {
        const page = await manager.list({ limit: REST_LIST_PAGE, after, cache: true });
        let max = after;
        for (const [id, m] of page) {
            if (out.size >= cap) break;
            out.set(id, m);
            if (BigInt(id) > BigInt(max)) max = id;
        }
        if (page.size < REST_LIST_PAGE || out.size >= cap || max === after) break;
        after = max;
    }
    return out;
}

/** Point one GuildMemberManager's gateway-only bulk fetch at restFetchMany (idempotent). */
export function installRestMemberFetch(manager) {
    if (!manager || manager.restBulkFetch) return manager;
    manager._fetchMany = (opts = {}) => restFetchMany(manager, opts);
    manager.restBulkFetch = true;
    return manager;
}

/** Load (or refresh) one guild from a rawGuild() payload. Channels/roles/emojis that vanished are removed. */
export function hydrateGuild(client, raw) {
    const { me, owner, cachedMembers, ...payload } = raw;
    const existing = client.guilds.cache.get(raw.id);
    if (existing) {
        const keep = new Set([...(payload.channels || []), ...(payload.threads || [])].map((c) => c.id));
        for (const id of existing.channels.cache.keys()) if (!keep.has(id)) client.channels._remove(id);
    }
    const guild = client.guilds._add(payload);
    if (me) guild.members._add(me);
    if (owner) guild.members._add(owner);
    installRestMemberFetch(guild.members);
    // The owner sends the members it has in memory: everyone in a small server, a sample of a larger one.
    guild.bridgeMembersComplete = Array.isArray(payload.members) && payload.members.length >= (payload.member_count || 0);
    guild.bridgeHydratedAt = Date.now();
    return guild;
}

/** Apply one delta from the owning process (see core/bot-bridge/server.js publishDelta). Returns false when it needs a refetch. */
export function applyDelta(client, d) {
    const guild = d.guildId ? client.guilds.cache.get(d.guildId) : null;
    switch (d.op) {
        case 'channel': if (!guild) return false; client.channels._add(d.raw, guild); return true;
        case 'channel-gone': client.channels._remove(d.id); return true;
        case 'role': if (!guild) return false; guild.roles._add(d.raw); return true;
        case 'role-gone': guild?.roles.cache.delete(d.id); return true;
        case 'emoji': if (!guild) return false; guild.emojis._add(d.raw); return true;
        case 'emoji-gone': guild?.emojis.cache.delete(d.id); return true;
        case 'member':
            if (!guild) return false;
            if (guild.bridgeMembersComplete || guild.members.cache.has(d.raw.user.id) || d.raw.user.id === client.user?.id) guild.members._add(d.raw);
            if (typeof d.memberCount === 'number') guild.memberCount = d.memberCount;
            return true;
        case 'member-gone':
            guild?.members.cache.delete(d.id);
            if (guild && typeof d.memberCount === 'number') guild.memberCount = d.memberCount;
            return true;
        case 'guild-gone': client.guilds.cache.delete(d.guildId); return true;
        default: return false;   // 'guild' and anything new: refetch the snapshot
    }
}
