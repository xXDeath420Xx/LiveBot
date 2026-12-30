/**
 * Shared backup utility — creates v5 server snapshots
 * Used by both the dashboard route and the auto-backup scheduler
 */

import pool from './db.js';
import logger from './logger.js';
import { everyone } from '../core/all-members.js';
import { SETTINGS_TABLES, readSettings } from '../core/backup-settings.js';
import { isHiddenChannel, isPlaceholderCopy } from '../core/hidden-channels.js';

/** This server's saved backups, newest first, one at a time (a big server's is over 1 MB). */
async function* earlierBackups(guildId) {
    const [rows] = await pool.execute('SELECT id, created_at FROM server_backups WHERE guild_id = ? ORDER BY created_at DESC, id DESC', [guildId]);
    for (const { id, created_at } of rows) {
        const [[row]] = await pool.execute('SELECT snapshot_json FROM server_backups WHERE id = ?', [id]);
        try { yield { createdAt: created_at, snapshot: JSON.parse(row.snapshot_json) }; } catch { /* unreadable, or deleted meanwhile */ }
    }
}

/**
 * What earlier backups know about channels and categories the bot cannot see now (core/hidden-channels.js): the newest
 * real copy of each, with `asOf`, the date it was saved. A copy that was carried over itself keeps its own date.
 * @param {Iterable<string>} ids
 * @param {AsyncIterable<{ createdAt: Date|string, snapshot: object }>} earlier  newest first
 * @returns {Promise<Map<string, object>>}
 */
export async function lastKnownCopies(ids, earlier) {
    const wanted = new Set([...ids].map(String));
    const found = new Map();
    if (!wanted.size) return found;
    for await (const { createdAt, snapshot } of earlier) {
        const d = snapshot?.discord ?? snapshot ?? {};
        for (const c of [...(d.categories || []), ...(d.channels || [])]) {
            const id = String(c?.id ?? '');
            if (!wanted.has(id) || !c.name || isPlaceholderCopy(c)) continue;
            found.set(id, { ...c, asOf: c.asOf || new Date(createdAt).toISOString() });
            wanted.delete(id);
        }
        if (!wanted.size) break;
    }
    return found;
}

/**
 * Create a v5 snapshot for a guild
 *
 * A channel the bot cannot see is never saved as the placeholder Discord sends for it: its last known name, permissions
 * and settings are taken over from the newest earlier backup that has them (`asOf` says from when), and a channel no
 * backup ever saw is only listed by id in discord.hiddenChannels, so that a restore leaves it alone.
 * @param {Guild} guild - Discord.js guild object
 * @param {{ earlier?: AsyncIterable, db?: object }} [opts] - this server's earlier backups, newest first (tests)
 * @returns {Object} snapshot object
 */
export async function createSnapshot(guild, { earlier = earlierBackups(guild.id), db = pool } = {}) {
    function serializeOverwrites(channel) {
        // Only guild channels carry overwrites; anything else contributes none rather than throwing.
        return (channel.permissionOverwrites?.cache ?? []).map(ow => ({
            id: ow.id, type: ow.type,
            allow: ow.allow.bitfield.toString(),
            deny: ow.deny.bitfield.toString()
        }));
    }

    // Every member, never the 200 in memory; complete is false when Discord did not send the list.
    const { members, complete: membersComplete } = await everyone(guild);

    // Active threads also sit in guild.channels.cache; they are conversations, not structure.
    const structure = guild.channels.cache.filter(c => !c.isThread?.());
    const hidden = structure.filter(isHiddenChannel);
    let known = new Map();
    try { known = await lastKnownCopies(hidden.keys(), earlier); } catch (error) {
        logger.warn('[Backup] Earlier backups could not be read for the channels the bot cannot see', { guildId: guild.id, error: error.message });
    }
    const leftOut = hidden.filter(c => !known.has(String(c.id)));
    const inBackup = structure.filter(c => !leftOut.has(c.id)).sort((a, b) => a.position - b.position);
    // Place and type are real on a hidden channel too; everything else is what the earlier backup knew.
    const lastKnown = (c) => ({ ...known.get(String(c.id)), id: c.id, type: c.type, parentId: c.parentId, position: c.position });

    const discord = {
        roles: guild.roles.cache
            .filter(r => !r.managed && r.name !== '@everyone')
            .sort((a, b) => b.position - a.position)
            .map(r => ({
                id: r.id, name: r.name, color: r.hexColor,
                position: r.position, permissions: r.permissions.bitfield.toString(),
                hoist: r.hoist, mentionable: r.mentionable,
                icon: r.icon || null, unicodeEmoji: r.unicodeEmoji || null
            })),
        everyonePermissions: guild.roles.everyone.permissions.bitfield.toString(),
        memberRoles: (() => {
            const map = {};
            for (const m of members.values()) {
                for (const r of m.roles.cache.values()) if (!r.managed && r.name !== '@everyone') (map[r.id] ??= []).push(m.id);
            }
            return map;
        })(),
        members: [...members.values()].map(m => ({
            id: m.id, username: m.user.username, displayName: m.displayName,
            nickname: m.nickname,
            roles: m.roles.cache.filter(r => r.name !== '@everyone' && !r.managed).map(r => r.id),
            joinedAt: m.joinedAt?.toISOString() || null
        })),
        categories: inBackup.filter(c => c.type === 4)
            .map(c => (isHiddenChannel(c) ? lastKnown(c) : { id: c.id, name: c.name, position: c.position, permissionOverwrites: serializeOverwrites(c) })),
        hiddenChannels: leftOut.map(c => ({ id: c.id, type: c.type, parentId: c.parentId ?? null, position: c.position })),
        channels: inBackup.filter(c => c.type !== 4)
            .map(c => {
                if (isHiddenChannel(c)) return lastKnown(c);
                const ch = {
                    id: c.id, name: c.name, type: c.type, parentId: c.parentId,
                    position: c.position, topic: c.topic || null, nsfw: c.nsfw || false,
                    bitrate: c.bitrate || null, userLimit: c.userLimit || null,
                    rateLimitPerUser: c.rateLimitPerUser || 0,
                    permissionOverwrites: serializeOverwrites(c),
                    defaultAutoArchiveDuration: c.defaultAutoArchiveDuration || null,
                    defaultThreadRateLimitPerUser: c.defaultThreadRateLimitPerUser || null,
                };
                if (c.type === 15) {
                    ch.availableTags = c.availableTags?.map(t => ({ id: t.id, name: t.name, moderated: t.moderated, emoji: t.emoji })) || [];
                    ch.defaultForumLayout = c.defaultForumLayout;
                    ch.defaultSortOrder = c.defaultSortOrder;
                    ch.defaultReactionEmoji = c.defaultReactionEmoji;
                }
                return ch;
            }),
        settings: {
            name: guild.name, description: guild.description || null,
            iconURL: guild.iconURL({ size: 512 }),
            bannerURL: guild.bannerURL({ size: 512 }) || null,
            splashURL: guild.splashURL({ size: 512 }) || null,
            verificationLevel: guild.verificationLevel,
            defaultMessageNotifications: guild.defaultMessageNotifications,
            explicitContentFilter: guild.explicitContentFilter,
            systemChannelId: guild.systemChannelId,
            systemChannelFlags: guild.systemChannelFlags?.bitfield || 0,
            rulesChannelId: guild.rulesChannelId,
            publicUpdatesChannelId: guild.publicUpdatesChannelId,
            afkChannelId: guild.afkChannelId,
            afkTimeout: guild.afkTimeout,
            preferredLocale: guild.preferredLocale,
            premiumProgressBarEnabled: guild.premiumProgressBarEnabled,
        },
        emojis: (() => { try { return guild.emojis.cache.filter(e => !e.managed).map(e => ({ id: e.id, name: e.name, animated: e.animated, url: e.imageURL({ size: 128, extension: e.animated ? 'gif' : 'png' }) })); } catch { return []; } })(),
        stickers: (() => { try { return guild.stickers.cache.map(s => ({ id: s.id, name: s.name, description: s.description || '', tags: s.tags || '', url: s.url })); } catch { return []; } })(),
    };

    let autoModRules = [];
    try { const rules = await guild.autoModerationRules.fetch(); autoModRules = rules.map(r => ({ name: r.name, eventType: r.eventType, triggerType: r.triggerType, triggerMetadata: r.triggerMetadata, actions: r.actions.map(a => ({ type: a.type, metadata: a.metadata })), enabled: r.enabled, exemptRoles: r.exemptRoles.map(er => er.id), exemptChannels: r.exemptChannels.map(ec => ec.id) })); } catch {}

    let scheduledEvents = [];
    try { const events = await guild.scheduledEvents.fetch(); scheduledEvents = events.map(e => ({ name: e.name, description: e.description || '', scheduledStartAt: e.scheduledStartAt?.toISOString(), scheduledEndAt: e.scheduledEndAt?.toISOString(), entityType: e.entityType, channelId: e.channelId, entityMetadata: e.entityMetadata, image: e.image })); } catch {}

    let webhooks = [];
    try { const wh = await guild.fetchWebhooks(); webhooks = wh.filter(w => w.owner?.id !== guild.client.user.id).map(w => ({ name: w.name, channelId: w.channelId, avatar: w.avatarURL({ size: 256 }) || null })); } catch {}

    let bans = [];
    try { const banList = await guild.bans.fetch(); bans = banList.map(b => ({ userId: b.user.id, username: b.user.username, reason: b.reason || null })); } catch {}

    const botConfig = {};
    for (const table of SETTINGS_TABLES) {
        try {
            const rows = await readSettings(db, guild.id, table);
            if (rows.length > 0) botConfig[table] = rows;
        } catch (error) {
            // A table missing from the snapshot is a hole in the backup; say which one.
            logger.warn('[Backup] Could not read config table for snapshot', { guildId: guild.id, table, code: error.code, error: error.message });
        }
    }

    return {
        version: 5,
        discord,
        autoModRules,
        scheduledEvents,
        webhooks,
        bans,
        botConfig,
        meta: {
            memberCount: guild.memberCount,
            membersComplete,
            hidden: { lastKnown: known.size, leftOut: leftOut.size },
            roleCount: guild.roles.cache.size,
            channelCount: guild.channels.cache.size,
            emojiCount: discord.emojis.length,
            stickerCount: discord.stickers.length,
            webhookCount: webhooks.length,
            banCount: bans.length,
            configTablesCount: Object.keys(botConfig).length,
            configRowsCount: Object.values(botConfig).reduce((s, r) => s + r.length, 0),
            createdAt: new Date().toISOString(),
            botId: guild.client.user.id
        }
    };
}

/**
 * Save a snapshot to the database
 * @returns {Promise<number>} the backup's id
 */
export async function saveBackup(guildId, snapshotName, snapshot, createdById, db = pool) {
    const [res] = await db.execute(
        'INSERT INTO server_backups (guild_id, snapshot_name, snapshot_json, created_by_id) VALUES (?, ?, ?, ?)',
        [guildId, snapshotName, JSON.stringify(snapshot), createdById]
    );
    return res.insertId;
}

/**
 * Save the server before a tool changes it: "Before <label> <time>". Throws when that fails, and the tool then changes
 * nothing. With `withinMs`, the last backup with the same label is enough while it is younger than that.
 * @param {Guild} guild
 * @param {{ label: string, by?: string|null, withinMs?: number, db?: object, snapshotOf?: Function }} p
 * @returns {Promise<number>} the backup's id
 */
export async function backupBefore(guild, { label, by = null, withinMs = 0, db = pool, snapshotOf = createSnapshot }) {
    try {
        if (withinMs) {
            const [[last]] = await db.execute(
                'SELECT id FROM server_backups WHERE guild_id = ? AND snapshot_name LIKE ? AND created_at > FROM_UNIXTIME(?) ORDER BY id DESC LIMIT 1',
                [String(guild.id), `Before ${label} %`, Math.floor((Date.now() - withinMs) / 1000)]);
            if (last) return last.id;
        }
        const name = `Before ${label} ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`;
        return await saveBackup(String(guild.id), name, await snapshotOf(guild), String(by || guild.client?.user?.id || '0'), db);
    } catch (err) {
        logger.warn(`[Backup] The backup before ${label} failed for ${guild.id}, so nothing was changed: ${err.message}`);
        throw Object.assign(new Error('The backup taken before any change failed, so nothing was changed. Try again in a minute.'), { status: 503, forPeople: true });
    }
}

const WEEK_MS = 7 * 24 * 60 * 60_000;
/** Before "Replace other bots" changes a server. It runs over several days, so one from the last week still counts. */
export const backupBeforeTakeover = (guild, by = null) => backupBefore(guild, { label: 'replacing other bots', by, withinMs: WEEK_MS });
