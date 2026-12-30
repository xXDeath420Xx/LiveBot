/*
 * Anti-nuke rules (2026-11-22). Pure: core/anti-nuke-manager.js does the Discord and database side.
 *
 *   thresholdsFrom(config)   the per-server limits (anti_nuke_config; migration 496 added max_webhook_creates,
 *                            555 max_message_deletes: anti-purge, counted in messages, 651 max_channel_creates and
 *                            max_role_creates)
 *   forCreations(config)     the settings to act on when channels or roles are created in bulk
 *   exemptReason(...)        why an actor is never counted: the server owner, the bot owner, one of our bots,
 *                            the server's anti-nuke trusted list
 *   planStrip(...)           which of the actor's roles carry dangerous permissions and what the bot can do about
 *                            each: remove it from them, or (for a bot's own managed role, which cannot be removed)
 *                            take the dangerous permissions off the role
 *   effectiveConfig(...)     a server with no row is off, except servers owned by the bot owner (BOT_OWNER_ID),
 *                            which are protected by default
 */

// Permissions that let one account wreck a server in seconds. Roles carrying any of these are what the strip removes.
export const DANGEROUS_PERMISSIONS = Object.freeze({
    Administrator: 1n << 3n,
    ManageGuild: 1n << 5n,
    ManageChannels: 1n << 4n,
    ManageRoles: 1n << 28n,
    ManageWebhooks: 1n << 29n,
    BanMembers: 1n << 2n,
    KickMembers: 1n << 1n,
    ModerateMembers: 1n << 40n,
    ManageMessages: 1n << 13n,
    MentionEveryone: 1n << 17n,
    ManageGuildExpressions: 1n << 30n,
});
export const DANGEROUS_MASK = Object.values(DANGEROUS_PERMISSIONS).reduce((a, b) => a | b, 0n);

export const DEFAULT_LIMITS = Object.freeze({ channelDeletes: 3, roleDeletes: 3, bans: 3, webhookCreates: 5, messageDeletes: 100, channelCreates: 50, roleCreates: 50 });
// Messages are counted one by one (a bulk delete of 100 counts 100), so their limit has its own range.
export const MESSAGE_DELETE_LIMITS = Object.freeze({ min: 10, max: 10000 });
// How many a server can have at all (Discord's own limits).
export const CREATE_LIMITS = Object.freeze({ channels: 500, roles: 250 });
export const WINDOW_MS = 5 * 60 * 1000;

const limit = (v, fallback, min = 1, max = 100) => {
    const n = Number(v);
    return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};

/** The limits for a stored config row (a missing or broken value takes the default). */
export function thresholdsFrom(config = {}) {
    return {
        channelDeletes: limit(config?.max_channel_deletes, DEFAULT_LIMITS.channelDeletes),
        roleDeletes: limit(config?.max_role_deletes, DEFAULT_LIMITS.roleDeletes),
        bans: limit(config?.max_kick_bans, DEFAULT_LIMITS.bans),
        webhookCreates: limit(config?.max_webhook_creates, DEFAULT_LIMITS.webhookCreates),
        messageDeletes: limit(config?.max_message_deletes, DEFAULT_LIMITS.messageDeletes, MESSAGE_DELETE_LIMITS.min, MESSAGE_DELETE_LIMITS.max),
        channelCreates: limit(config?.max_channel_creates, DEFAULT_LIMITS.channelCreates, 1, CREATE_LIMITS.channels),
        roleCreates: limit(config?.max_role_creates, DEFAULT_LIMITS.roleCreates, 1, CREATE_LIMITS.roles),
    };
}

/**
 * The settings to act on when channels or roles are created in bulk. Servers that had anti-nuke before it counted those
 * (migration 651, and a server without that column yet) only get an alert until they choose more.
 */
export function forCreations(config) {
    return config?.create_action === 'same' ? config : { ...config, action_on_trigger: 'alert', lockdown_on_trigger: 0 };
}

/** Config to act on. A stored row wins; no row is "off" unless the bot owner owns the server. */
export function effectiveConfig(row, { ownerId = null, botOwnerId = null } = {}) {
    if (row) return row;
    if (botOwnerId && ownerId && String(ownerId) === String(botOwnerId)) {
        return {
            enabled: 1, max_channel_deletes: DEFAULT_LIMITS.channelDeletes, max_role_deletes: DEFAULT_LIMITS.roleDeletes,
            max_kick_bans: DEFAULT_LIMITS.bans, max_webhook_creates: DEFAULT_LIMITS.webhookCreates,
            max_message_deletes: DEFAULT_LIMITS.messageDeletes,
            action_on_trigger: 'strip', create_action: 'alert', alert_channel_id: null, lockdown_on_trigger: 0, notify_owner: 1, implicit: true,
        };
    }
    return null;
}

/**
 * Why this actor is never counted, or null when they are.
 * @param {{ actorId:string, ownerId?:string|null, botOwnerId?:string|null, fleetIds?:Set<string>, whitelisted?:boolean }} p
 */
export function exemptReason({ actorId, ownerId = null, botOwnerId = null, fleetIds = new Set(), whitelisted = false }) {
    if (!actorId) return 'unknown actor';
    if (ownerId && actorId === ownerId) return 'server owner';
    if (botOwnerId && actorId === botOwnerId) return 'bot owner';
    if (fleetIds.has(actorId)) return 'one of our bots';
    if (whitelisted) return 'anti-nuke trusted list';
    return null;
}

const toBig = (p) => {
    try { return typeof p === 'bigint' ? p : BigInt(p ?? 0); } catch { return 0n; }
};

/** Names of the dangerous permissions in a bitfield. */
export function dangerousIn(bits) {
    const b = toBig(bits);
    return Object.entries(DANGEROUS_PERMISSIONS).filter(([, f]) => (b & f) === f).map(([n]) => n);
}

/**
 * What to do with an actor's roles.
 * @param {{ roles: Array<{ id:string, name:string, position:number, managed?:boolean, permissions:bigint|string|number }>,
 *           botTop:number, everyoneId?:string|null, canManageRoles?:boolean }} p
 *        botTop: the position of the bot's highest role
 * @returns {{ remove: object[], neuter: object[], cannot: Array<{ role:object, why:string }>, dangerous: object[] }}
 *   remove: roles to take off the member; neuter: managed roles (a bot's own role) to strip the dangerous permissions
 *   from; cannot: dangerous roles the bot cannot touch, with the reason
 */
export function planStrip({ roles = [], botTop = 0, everyoneId = null, canManageRoles = true }) {
    const out = { remove: [], neuter: [], cannot: [], dangerous: [] };
    for (const role of roles) {
        if (!role || role.id === everyoneId) continue;
        if ((toBig(role.permissions) & DANGEROUS_MASK) === 0n) continue;
        out.dangerous.push(role);
        if (!canManageRoles) { out.cannot.push({ role, why: 'the bot lacks Manage Roles' }); continue; }
        if (role.position >= botTop) { out.cannot.push({ role, why: 'the role is at or above the bot\'s highest role' }); continue; }
        if (role.managed) out.neuter.push(role);
        else out.remove.push(role);
    }
    return out;
}

/** A role's permissions with the dangerous ones taken off (for a managed role). */
export const withoutDangerous = (bits) => toBig(bits) & ~DANGEROUS_MASK;

export const ACTION_TEXT = Object.freeze({
    strip: 'removed the roles with dangerous permissions',
    kick: 'kicked them',
    ban: 'banned them',
    alert: 'only alerted',
});

export default {
    DANGEROUS_PERMISSIONS, DANGEROUS_MASK, DEFAULT_LIMITS, MESSAGE_DELETE_LIMITS, CREATE_LIMITS, WINDOW_MS, thresholdsFrom, forCreations, effectiveConfig, exemptReason,
    dangerousIn, planStrip, withoutDangerous, ACTION_TEXT,
};
