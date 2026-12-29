/*
 * Server tune-up, the reading side (2026-12-28): a live server and this server's rows in the database, as the plain
 * model and evidence core/tune-up/tune-up-logic.js findings() takes. Read-only.
 *
 *   readModel(guild)                  roles (with member counts), channels (with overwrites), @everyone, server
 *                                     settings, welcome screen, Discord AutoMod rules, audit-log usage by role
 *   readEvidence(db, guildId)         messages per channel over up to 90 days (guild_channel_daily, migration 495),
 *                                     and every channel / role / category id the bot's own settings mention
 *   scan(guild, { db })               both, then findings() and notes()
 */
import logger from '../../utils/logger.js';
import { BACKUP_CONFIG_TABLES } from '../../utils/backup-utils.js';
import { findings, notes, usageByRole, activityWindowDays, ACTIVITY_DAYS, DAY_MS } from './tune-up-logic.js';

const AUDIT_PAGES = 10;            // 1000 entries: Discord keeps 45 days of them
const MEMBER_FETCH_LIMIT = 250_000;
const SNOWFLAKE = /\b\d{17,20}\b/g;

const str = (v) => (v == null ? null : String(v));
const bits = (p) => { try { return p?.bitfield != null ? p.bitfield.toString() : String(p ?? '0'); } catch { return '0'; } };

/** Every role-holder mapping, from the member cache. Complete only when the fetch succeeded. */
async function loadMembers(guild) {
    if (guild.members.cache.size >= (guild.memberCount || 0)) return true;
    if ((guild.memberCount || 0) > MEMBER_FETCH_LIMIT) return false;
    try { await guild.members.fetch({ time: 60_000 }); return guild.members.cache.size >= (guild.memberCount || 0) * 0.98; } catch { return false; }
}

async function readAudit(guild, adminRoleIds) {
    const me = guild.members.me;
    if (!me?.permissions?.has?.('ViewAuditLog')) return { available: false };
    if (!adminRoleIds.length) return { available: true, days: 0, byRole: {} };
    const entries = [];
    let before;
    let oldest = Date.now();
    try {
        for (let page = 0; page < AUDIT_PAGES; page++) {
            const res = await guild.fetchAuditLogs({ limit: 100, ...(before ? { before } : {}) });
            const list = [...res.entries.values()];
            for (const e of list) {
                entries.push({ executorId: str(e.executorId), action: Number(e.action), changes: (e.changes || []).map(c => ({ key: c.key })) });
                oldest = Math.min(oldest, Number(e.createdTimestamp) || oldest);
            }
            if (list.length < 100) break;
            before = list[list.length - 1].id;
        }
    } catch (err) {
        logger.debug(`[TuneUp] audit log read failed for ${guild.id}: ${err.message}`);
        return { available: false };
    }
    const memberRoles = new Map();
    for (const m of guild.members.cache.values()) memberRoles.set(String(m.id), new Set(m.roles.cache.keys()));
    const botIds = new Set([...guild.members.cache.values()].filter(m => m.user?.bot).map(m => String(m.id)));
    const days = Math.max(1, Math.min(45, Math.ceil((Date.now() - oldest) / DAY_MS)));
    return { available: true, days, entries: entries.length, byRole: usageByRole(entries, memberRoles, adminRoleIds, botIds) };
}

/** The live server as the plain model findings() reads. */
export async function readModel(guild) {
    const membersComplete = await loadMembers(guild);
    const counts = new Map();
    if (membersComplete) for (const m of guild.members.cache.values()) for (const id of m.roles.cache.keys()) counts.set(id, (counts.get(id) || 0) + 1);
    const me = guild.members.me;
    const roles = [...guild.roles.cache.values()].map(r => ({
        id: String(r.id), name: r.name, position: r.position, permissions: bits(r.permissions), managed: !!r.managed,
        // Roles Discord hands out itself (booster, linked, subscription) are never "empty": they fill on their own.
        special: !!(r.tags?.premiumSubscriberRole || r.tags?.guildConnections || r.tags?.subscriptionListingId || r.tags?.availableForPurchase || r.tags?.integrationId || r.tags?.botId),
        members: membersComplete ? (counts.get(r.id) || 0) : null,
        color: r.color, hoist: r.hoist, mentionable: r.mentionable, icon: r.icon || null, unicodeEmoji: r.unicodeEmoji || null,
        createdAt: r.createdTimestamp || 0,
    }));
    const channels = [];
    for (const c of guild.channels.cache.values()) {
        const thread = typeof c.isThread === 'function' && c.isThread();
        let viewable = true;
        try { viewable = c.viewable !== false; } catch { viewable = true; }
        channels.push({
            id: String(c.id), name: c.name, type: Number(c.type), parentId: thread ? null : str(c.parentId), threadParentId: thread ? str(c.parentId) : null,
            position: Number(c.position) || 0, createdAt: c.createdTimestamp || 0, viewable, topic: c.topic || null,
            overwrites: thread ? [] : [...(c.permissionOverwrites?.cache?.values?.() || [])].map(o => ({ id: String(o.id), type: Number(o.type), allow: bits(o.allow), deny: bits(o.deny) })),
        });
    }
    const community = (guild.features || []).includes('COMMUNITY');
    let welcomeScreen = null;
    if (community) {
        try {
            const w = await guild.fetchWelcomeScreen();
            welcomeScreen = { enabled: !!w.enabled, description: w.description || null, channels: [...(w.welcomeChannels?.values?.() || [])].map(x => ({ channelId: String(x.channelId), description: x.description, emoji: x.emoji?.id || x.emoji?.name || null })) };
        } catch { welcomeScreen = null; }
    }
    let automod = null;
    try { automod = [...(await guild.autoModerationRules.fetch()).values()].map(r => ({ id: String(r.id), triggerType: Number(r.triggerType), name: r.name, enabled: !!r.enabled })); } catch { automod = null; }
    const adminRoleIds = roles.filter(r => !r.managed && !r.special && r.id !== String(guild.id) && (BigInt(r.permissions) & 8n) === 8n && r.members > 0).map(r => r.id);
    const audit = membersComplete ? await readAudit(guild, adminRoleIds) : { available: false };
    return {
        guildId: String(guild.id), name: guild.name, ownerId: str(guild.ownerId), memberCount: guild.memberCount || 0,
        community, membersComplete,
        everyone: { id: String(guild.id), permissions: bits(guild.roles.everyone?.permissions) },
        bot: me ? { id: String(me.id), topPosition: me.roles?.highest?.position ?? 0, perms: bits(me.permissions) } : null,
        roles, channels,
        settings: {
            verificationLevel: guild.verificationLevel, explicitContentFilter: guild.explicitContentFilter,
            defaultMessageNotifications: guild.defaultMessageNotifications,
            rulesChannelId: str(guild.rulesChannelId), systemChannelId: str(guild.systemChannelId),
            publicUpdatesChannelId: str(guild.publicUpdatesChannelId), safetyAlertsChannelId: str(guild.safetyAlertsChannelId),
            afkChannelId: str(guild.afkChannelId), widgetChannelId: str(guild.widgetChannelId),
        },
        welcomeScreen, automod, audit,
    };
}

/** Every id mentioned in a row of the bot's own settings for this server, so findings never touch what a feature uses. */
export async function referencedIds(db, guildId, tables = BACKUP_CONFIG_TABLES) {
    const out = new Set();
    const add = (v) => { for (const m of String(v ?? '').matchAll(SNOWFLAKE)) out.add(m[0]); };
    for (const t of [...tables, 'guild_feature_config']) {
        if (!/^[a-z0-9_]+$/.test(t)) continue;
        try {
            // The tune-up's own record of what it last reported is not a feature's setting.
            const own = t === 'guild_feature_config' ? " AND feature_key <> 'tune_up'" : '';
            const [rows] = await db.query(`SELECT * FROM \`${t}\` WHERE guild_id = ?${own}`, [String(guildId)]);
            for (const r of rows) for (const [k, v] of Object.entries(r)) if (k !== 'guild_id' && v != null) add(typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v);
        } catch { /* a table without guild_id, or not on this database: skip it */ }
    }
    out.delete(String(guildId));
    return out;
}

/** Messages per channel over the longest window the rollup covers (up to 90 days). */
export async function readActivity(db, guildId, now = Date.now()) {
    const g = String(guildId);
    const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
    let trackedSinceMs = null;
    try {
        const [[first]] = await db.query("SELECT DATE_FORMAT(MIN(day), '%Y-%m-%d') AS d FROM guild_channel_daily WHERE guild_id = ?", [g]);
        if (first?.d) trackedSinceMs = Date.parse(`${first.d}T00:00:00Z`);
        // The rollup started before this server joined CertiFried's count only if there are rows that old; a server
        // whose first row is the rollup's own first day was tracked from then.
    } catch { return { windowDays: 0, counts: new Map(), trackedSinceMs: null }; }
    const windowDays = activityWindowDays(trackedSinceMs, now);
    const counts = new Map();
    const [rows] = await db.query('SELECT channel_id, SUM(messages) AS messages FROM guild_channel_daily WHERE guild_id = ? AND day >= ? GROUP BY channel_id',
        [g, iso(now - (windowDays || ACTIVITY_DAYS) * DAY_MS)]).catch(() => [[]]);
    for (const r of rows) counts.set(String(r.channel_id), Number(r.messages) || 0);
    return { windowDays, counts, trackedSinceMs };
}

export async function readEvidence(db, guildId, now = Date.now()) {
    const [activity, referenced] = await Promise.all([readActivity(db, guildId, now), referencedIds(db, guildId)]);
    return { activity, referenced, now };
}

/** One full scan: { findings, notes, summary }. */
export async function scan(guild, { db }) {
    const [model, evidence] = await Promise.all([readModel(guild), readEvidence(db, guild.id)]);
    return {
        model,
        findings: findings(model, evidence),
        notes: notes(model, evidence),
        summary: {
            scannedAt: new Date().toISOString(),
            activityDays: evidence.activity.windowDays,
            auditDays: model.audit?.available ? model.audit.days : null,
            membersComplete: model.membersComplete,
            channels: model.channels.filter(c => !c.threadParentId).length,
            roles: model.roles.length,
        },
    };
}

export default { readModel, readEvidence, referencedIds, readActivity, scan };
