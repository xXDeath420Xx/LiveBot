/**
 * Server backup restore engine (register H-801, rebuilt 2026-11-20).
 *
 * The old /admin backup restore deleted every channel and role first and then read snapshot.roles,
 * which weekly and dashboard backups keep under snapshot.discord, so it rebuilt nothing. This engine
 * replaces both the command and the dashboard restore:
 *
 *   1. normalizeSnapshot()  reads every backup kind (v5 weekly/dashboard snapshots, older flat
 *                           snapshots, and the v2.0 format /admin backup create used to write) into
 *                           one shape.
 *   2. readGuildState()     reads the live server.
 *   3. planRestore()        matches backup items to live ones (saved id first, then name) and returns
 *                           ordered steps: create/update roles, categories, channels, order, settings,
 *                           emojis, stickers, member roles, bans, bot settings, and only when asked
 *                           (removeExtras) the deletes, which always come last, so nothing is deleted
 *                           before its replacement exists. Deletes are skipped if any earlier step failed.
 *                           What people had deleted since stays deleted, and nobody who is muted, in
 *                           quarantine or shut out is let back in (core/backup-guards.js).
 *   4. summarizePlan()      the preview: what would be created, changed and deleted.
 *   5. executePlan()        runs the steps one at a time with pacing and retries on 429/5xx, records
 *                           each finished step in a run file (data/backup-restore-runs/<guild>.json)
 *                           so an interrupted run can be resumed; re-planning is idempotent, finished
 *                           work shows up as already matching. One restore per server at a time, over all
 *                           processes: core/long-jobs.js holds the place and the sign of life.
 *
 * Nothing here imports the database pool at load time (tests stay free of open handles); it is loaded
 * when first needed, or passed as `pool` in deps.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import logger from '../utils/logger.js';
import { publicFetch } from '../utils/safe-fetch.js';
import { everyone } from './all-members.js';
import { channelName, isHiddenChannel, isPlaceholderCopy } from './hidden-channels.js';
import { SETTINGS_TABLES, followIds, panelsNaming, readGuards, restoreSettings } from './backup-settings.js';
import { deletedSince, guardLines, heldBack, leaveOut } from './backup-guards.js';
import { banMany } from './mass-moderation.js';
import { staffRolesHeldBack } from './back-after-removal.js';

const REASON = 'Backup restore';
const JOB = 'backup-restore';
const BUSY = 'A restore is already running for this server.';
const CREATABLE_CHANNEL_TYPES = new Set([0, 2, 5, 13, 15, 16]);
const CATEGORY = 4;
const MAX_ROLES = 250;
const MAX_CHANNELS = 500;
const SEND_MESSAGES = 1n << 11n;
const TYPE_NAMES = { 0: 'text', 2: 'voice', 4: 'category', 5: 'announcement', 13: 'stage', 15: 'forum', 16: 'media' };

let RUN_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'backup-restore-runs');
/** Tests point the run files at a temp folder. */
export function setRunDir(dir) { RUN_DIR = dir; }

// ───────────────────────────── helpers ─────────────────────────────

function perm(v) {
    try { return BigInt(v ?? 0).toString(); } catch { return '0'; }
}
function toColorInt(c) {
    if (typeof c === 'number' && Number.isFinite(c)) return c;
    if (typeof c === 'string') {
        const hex = c.replace(/^#/, '');
        if (/^[0-9a-f]{1,6}$/i.test(hex)) return parseInt(hex, 16);
    }
    return 0;
}
const str = (v) => (v === undefined || v === null ? null : String(v));

// ───────────────────────────── 1. normalize ─────────────────────────────

/**
 * Which kind of backup this is.
 * 'v5'   weekly and dashboard backups: everything under snapshot.discord, items carry ids.
 * 'flat' older dashboard snapshots: the v5 shape at the top level.
 * 'v2'   /admin backup create before 2026-11-20: no ids, channels nested in categories, no overwrites.
 */
export function detectFormat(s) {
    if (!s || typeof s !== 'object') return 'unknown';
    if (s.discord && typeof s.discord === 'object') return 'v5';
    const hasLists = Array.isArray(s.roles) || Array.isArray(s.categories) || Array.isArray(s.channels);
    if (!hasLists) return 'unknown';
    const hasIds = (s.roles || []).some(r => r && r.id) || (s.channels || []).some(c => c && c.id) || (s.categories || []).some(c => c && c.id);
    return hasIds ? 'flat' : 'v2';
}

/**
 * One shape for every backup kind.
 * overwrites: null means "the backup does not know" (v2): those are never touched.
 * Overwrite targets: {kind:'everyone'} | {kind:'role', key} | {kind:'raw', id} (a role outside the
 * backup, e.g. a bot's managed role) | {kind:'member', id}.
 * unseen: ids of channels and categories the bot could not see when the backup was made, so it holds nothing of them
 * (core/hidden-channels.js). Backups from before 29 December 2026 saved Discord's placeholder instead; it is never
 * restored. parentKey undefined: the category is one of those, so where the channel belongs is not known.
 */
export function normalizeSnapshot(snapshot, { guildId } = {}) {
    const format = detectFormat(snapshot);
    const out = {
        format, roles: [], everyonePermissions: null, categories: [], channels: [],
        settings: null, emojis: [], stickers: [], members: [], bans: [], botConfig: null,
        webhookCount: 0, warnings: [], unseen: new Set(),
    };
    if (format === 'unknown') { out.warnings.push('This backup has no server layout in a format the restore understands.'); return out; }

    if (format === 'v2') {
        const s = snapshot;
        const roleKeyByName = new Map();
        (s.roles || []).forEach((r, i) => {
            if (!r || !r.name || r.name === '@everyone') return;
            const key = `role:n:${i}`;
            if (!roleKeyByName.has(r.name)) roleKeyByName.set(r.name, key);
            out.roles.push({ key, sourceId: null, name: String(r.name), color: toColorInt(r.color), hoist: !!r.hoist,
                mentionable: !!r.mentionable, permissions: perm(r.permissions), position: Number(r.position) || 0 });
        });
        const catKeyByName = new Map();
        const pushChannel = (c, parentKey, i) => {
            if (!c || !c.name) return;
            const type = Number(c.type);
            if (!CREATABLE_CHANNEL_TYPES.has(type)) { out.warnings.push(`#${c.name}: channel type ${type} cannot be re-created, skipped`); return; }
            out.channels.push({ key: `ch:n:${out.channels.length}:${i}`, sourceId: null, name: String(c.name), type, parentKey,
                position: Number(c.position) || 0, topic: c.topic ?? null, nsfw: !!c.nsfw, rateLimitPerUser: Number(c.rateLimitPerUser) || 0,
                bitrate: c.bitrate || null, userLimit: c.userLimit || null, overwrites: null });
        };
        (s.categories || []).forEach((c, i) => {
            if (!c || !c.name) return;
            const key = `cat:n:${i}`;
            if (!catKeyByName.has(c.name)) catKeyByName.set(c.name, key);
            out.categories.push({ key, sourceId: null, name: String(c.name), position: Number(c.position) || 0, overwrites: null });
            (c.channels || []).forEach((ch, j) => pushChannel(ch, key, j));
        });
        (s.channels || []).forEach((ch, j) => pushChannel(ch, ch.parentName ? (catKeyByName.get(ch.parentName) || null) : null, j));
        out.emojis = (s.emoji || s.emojis || []).filter(e => e && e.name && e.url).map(e => ({ name: e.name, url: e.url }));
        out.stickers = (s.stickers || []).filter(x => x && x.name && x.url).map(x => ({ name: x.name, url: x.url, tags: x.tags || 'custom', description: x.description || '' }));
        out.members = (s.memberRoles || []).filter(m => m && m.userId).map(m => ({
            id: String(m.userId), nickname: null,
            roles: (m.roles || []).map(n => roleKeyByName.get(n)).filter(Boolean),
        }));
        out.webhookCount = (s.webhooks || []).length;
        return out;
    }

    // v5 and flat
    const d = format === 'v5' ? snapshot.discord : snapshot;
    const gid = str(guildId);
    const roleKeyById = new Map();
    for (const r of d.roles || []) {
        if (!r || !r.name || r.name === '@everyone' || (gid && str(r.id) === gid)) continue;
        const key = r.id ? `role:${r.id}` : `role:n:${out.roles.length}`;
        if (r.id) roleKeyById.set(str(r.id), key);
        out.roles.push({ key, sourceId: str(r.id), name: String(r.name), color: toColorInt(r.color), hoist: !!r.hoist,
            mentionable: !!r.mentionable, permissions: perm(r.permissions), position: Number(r.position) || 0 });
    }
    if (d.everyonePermissions !== undefined && d.everyonePermissions !== null) out.everyonePermissions = perm(d.everyonePermissions);

    const normOw = (list) => (Array.isArray(list) ? list : null)?.map(ow => {
        const id = str(ow.id); const type = Number(ow.type);
        let target;
        if (type === 0) {
            if (gid && id === gid) target = { kind: 'everyone' };
            else if (roleKeyById.has(id)) target = { kind: 'role', key: roleKeyById.get(id) };
            else target = { kind: 'raw', id };
        } else target = { kind: 'member', id };
        return { target, type, allow: perm(ow.allow), deny: perm(ow.deny) };
    }) ?? null;

    for (const c of [...(d.hiddenChannels || []), ...[...(d.categories || []), ...(d.channels || [])].filter(isPlaceholderCopy)]) if (c?.id) out.unseen.add(str(c.id));
    const catKeyById = new Map();
    for (const c of d.categories || []) {
        if (!c || !c.name || isPlaceholderCopy(c)) continue;
        const key = c.id ? `cat:${c.id}` : `cat:n:${out.categories.length}`;
        if (c.id) catKeyById.set(str(c.id), key);
        out.categories.push({ key, sourceId: str(c.id), name: String(c.name), position: Number(c.position) || 0, overwrites: normOw(c.permissionOverwrites), asOf: c.asOf || null });
    }
    for (const c of d.channels || []) {
        if (!c || !c.name || isPlaceholderCopy(c)) continue;
        const type = Number(c.type);
        if (type === CATEGORY) continue;
        if (!CREATABLE_CHANNEL_TYPES.has(type)) { out.warnings.push(`#${c.name}: channel type ${type} cannot be re-created, skipped`); continue; }
        const ch = {
            key: c.id ? `ch:${c.id}` : `ch:n:${out.channels.length}`, sourceId: str(c.id), name: String(c.name), type,
            parentKey: c.parentId ? (catKeyById.get(str(c.parentId)) || (out.unseen.has(str(c.parentId)) ? undefined : null)) : null,
            position: Number(c.position) || 0, topic: c.topic ?? null, nsfw: !!c.nsfw, rateLimitPerUser: Number(c.rateLimitPerUser) || 0,
            bitrate: c.bitrate || null, userLimit: c.userLimit || null, defaultAutoArchiveDuration: c.defaultAutoArchiveDuration || null,
            overwrites: normOw(c.permissionOverwrites), asOf: c.asOf || null,
        };
        if (type === 15 || type === 16) {
            if (Array.isArray(c.availableTags)) ch.availableTags = c.availableTags.map(t => ({ name: t.name, moderated: !!t.moderated, emoji: t.emoji || null }));
            if (c.defaultForumLayout !== undefined) ch.defaultForumLayout = c.defaultForumLayout;
            if (c.defaultSortOrder !== undefined) ch.defaultSortOrder = c.defaultSortOrder;
        }
        out.channels.push(ch);
    }
    const chKeyById = new Map(out.channels.map(c => [c.sourceId, c.key]));
    if (d.settings && typeof d.settings === 'object') {
        const s = d.settings;
        const chRef = (id) => (id ? (chKeyById.get(str(id)) || null) : null);
        out.settings = {
            description: s.description ?? undefined,
            verificationLevel: s.verificationLevel, defaultMessageNotifications: s.defaultMessageNotifications,
            explicitContentFilter: s.explicitContentFilter, afkTimeout: s.afkTimeout,
            premiumProgressBarEnabled: s.premiumProgressBarEnabled,
            systemChannelFlags: s.systemChannelFlags,
            afkChannelKey: chRef(s.afkChannelId), systemChannelKey: chRef(s.systemChannelId),
            rulesChannelKey: chRef(s.rulesChannelId), publicUpdatesChannelKey: chRef(s.publicUpdatesChannelId),
        };
    }
    out.emojis = (d.emojis || []).filter(e => e && e.name && e.url).map(e => ({ name: e.name, url: e.url }));
    out.stickers = (d.stickers || []).filter(x => x && x.name && x.url).map(x => ({ name: x.name, url: x.url, tags: x.tags || 'custom', description: x.description || '' }));
    if (Array.isArray(d.members) && d.members.length) {
        out.members = d.members.filter(m => m && m.id).map(m => ({
            id: str(m.id), nickname: m.nickname ?? null,
            roles: (m.roles || []).map(id => roleKeyById.get(str(id))).filter(Boolean),
        }));
    } else if (d.memberRoles && typeof d.memberRoles === 'object' && !Array.isArray(d.memberRoles)) {
        const byMember = new Map();
        for (const [rid, ids] of Object.entries(d.memberRoles)) {
            const key = roleKeyById.get(str(rid));
            if (!key) continue;
            for (const id of ids || []) {
                if (!byMember.has(str(id))) byMember.set(str(id), []);
                byMember.get(str(id)).push(key);
            }
        }
        out.members = [...byMember].map(([id, roles]) => ({ id, nickname: null, roles }));
    }
    out.bans = (snapshot.bans || []).filter(b => b && b.userId).map(b => ({ userId: str(b.userId), username: b.username || null, reason: b.reason || null }));
    if (snapshot.botConfig && typeof snapshot.botConfig === 'object') out.botConfig = snapshot.botConfig;
    out.webhookCount = (snapshot.webhooks || []).length;
    return out;
}

// ───────────────────────────── 2. live state ─────────────────────────────

const owOut = (ow) => ({ id: str(ow.id), type: Number(ow.type), allow: perm(ow.allow?.bitfield ?? ow.allow), deny: perm(ow.deny?.bitfield ?? ow.deny) });

/**
 * Plain description of the live server. Fetches every member when it can (needs the GuildMembers intent): the ones in
 * memory are at most 200 in the bot's process (core/all-members.js).
 */
export async function readGuildState(guild, { fetchMembers = true } = {}) {
    const present = fetchMembers ? (await everyone(guild)).members : guild.members?.cache;
    const me = guild.members?.me;
    const botTop = me?.roles?.highest?.position ?? 0;
    const roles = [...guild.roles.cache.values()].map(r => ({
        id: str(r.id), name: r.name, color: Number(r.color) || 0, hoist: !!r.hoist, mentionable: !!r.mentionable,
        permissions: perm(r.permissions?.bitfield ?? r.permissions), position: Number(r.position) || 0,
        managed: !!r.managed, everyone: str(r.id) === str(guild.id),
        editable: !r.managed && str(r.id) !== str(guild.id) && (Number(r.position) || 0) < botTop,
    }));
    const all = [...guild.channels.cache.values()].filter(c => !(typeof c.isThread === 'function' && c.isThread()));
    const chan = (c) => ({
        id: str(c.id), name: channelName(c), hidden: isHiddenChannel(c), type: Number(c.type), parentId: str(c.parentId),
        position: Number(c.rawPosition ?? c.position) || 0,
        topic: c.topic ?? null, nsfw: !!c.nsfw, rateLimitPerUser: Number(c.rateLimitPerUser) || 0,
        bitrate: c.bitrate || null, userLimit: c.userLimit || null,
        overwrites: [...(c.permissionOverwrites?.cache?.values?.() ?? [])].map(owOut),
    });
    const members = new Map();
    for (const m of present?.values?.() ?? []) {
        members.set(str(m.id), new Set([...(m.roles?.cache?.keys?.() ?? [])].map(str)));
    }
    return {
        guildId: str(guild.id), botTop,
        everyonePermissions: perm(guild.roles.everyone?.permissions?.bitfield ?? guild.roles.everyone?.permissions),
        roles,
        categories: all.filter(c => Number(c.type) === CATEGORY).map(chan),
        channels: all.filter(c => Number(c.type) !== CATEGORY).map(chan),
        emojiNames: new Set([...(guild.emojis?.cache?.values?.() ?? [])].map(e => e.name)),
        stickerNames: new Set([...(guild.stickers?.cache?.values?.() ?? [])].map(s => s.name)),
        members,
        settings: {
            description: guild.description ?? null, verificationLevel: guild.verificationLevel,
            defaultMessageNotifications: guild.defaultMessageNotifications, explicitContentFilter: guild.explicitContentFilter,
            afkTimeout: guild.afkTimeout, premiumProgressBarEnabled: guild.premiumProgressBarEnabled,
            systemChannelFlags: Number(guild.systemChannelFlags?.bitfield ?? guild.systemChannelFlags ?? 0),
            afkChannelId: str(guild.afkChannelId), systemChannelId: str(guild.systemChannelId),
            rulesChannelId: str(guild.rulesChannelId), publicUpdatesChannelId: str(guild.publicUpdatesChannelId),
        },
    };
}

// ───────────────────────────── 3. plan ─────────────────────────────

/** Overwrite target → live id, or null when it cannot be resolved (yet). */
function resolveTarget(t, idMap, state) {
    if (t.kind === 'everyone') return state.guildId;
    if (t.kind === 'role') return idMap[t.key] || null;
    if (t.kind === 'raw') return state.roles.some(r => r.id === t.id) ? t.id : null;
    if (t.kind === 'member') return state.members.size === 0 || state.members.has(t.id) ? t.id : null;
    return null;
}

/**
 * The overwrite list to write, or null when nothing needs to change.
 * merge (default): backup entries are written, live entries for anyone else are kept.
 * exact (removeExtras): the list becomes the backup's.
 * In both, what holds somebody back now stays: the entries of the roles in state.held (muted, in quarantine), a deny for
 * one person, and in a locked channel that nobody can write. lift: without that, to see whether it makes a difference.
 */
export function desiredOverwrites(backupList, liveList, idMap, state, { exact = false, locked = false, lift = false } = {}) {
    if (backupList === null || backupList === undefined) return null;
    const want = new Map();
    for (const ow of backupList) {
        const id = resolveTarget(ow.target, idMap, state);
        if (id) want.set(id, { id, type: ow.type, allow: ow.allow, deny: ow.deny });
    }
    const result = new Map(exact ? [] : (liveList || []).map(o => [o.id, o]));
    for (const [id, o] of want) result.set(id, o);
    for (const o of lift ? [] : liveList || []) {
        const r = result.get(o.id);
        const held = !!state.held?.ids.has(o.id);
        if (held && !r) { result.set(o.id, o); continue; }
        const deny = held || o.type === 1 ? big(o.deny) : locked && o.id === state.guildId ? big(o.deny) & SEND_MESSAGES : 0n;
        if (deny) result.set(o.id, { id: o.id, type: o.type, allow: perm(big(r?.allow) & ~deny), deny: perm(big(r?.deny) | deny) });
    }
    const list = [...result.values()];
    return overwriteSig(list) === overwriteSig(liveList) ? null : list;
}
const overwriteSig = (list) => (list || []).map(o => `${o.id}:${o.type}:${o.allow}:${o.deny}`).sort().join('|');

function matchAll(backupItems, liveItems, { prior, sameKind = () => true, nameKey }) {
    const used = new Set();
    const match = new Map(); // backup key -> live id
    const byId = new Map(liveItems.map(l => [l.id, l]));
    const take = (b, l) => { match.set(b.key, l.id); used.add(l.id); };
    // pass 1: the id recorded by an earlier (interrupted) run, then the id saved in the backup
    for (const b of backupItems) {
        for (const id of [prior?.[b.key], b.sourceId]) {
            const l = id && byId.get(id);
            if (l && !used.has(l.id) && sameKind(b, l)) { take(b, l); break; }
        }
    }
    // pass 2: same name (and the stricter key first, e.g. same parent)
    for (const strict of [true, false]) {
        for (const b of backupItems) {
            if (match.has(b.key)) continue;
            const l = liveItems.find(x => !used.has(x.id) && !x.hidden && sameKind(b, x) && nameKey(b, x, strict));
            if (l) take(b, l);
        }
    }
    return match;
}

/**
 * Build the ordered steps. Pure: the live state is not changed.
 * options: removeExtras, restoreBotConfig, restoreBans, priorIdMap
 */
export function planRestore(norm, state, options = {}) {
    const opts = { removeExtras: false, restoreBotConfig: true, restoreBans: false, priorIdMap: {}, ...options };
    const steps = [];
    const skipped = [];
    const notes = [...(norm.warnings || [])];
    const kept = { roles: [], categories: [], channels: [] };
    const idMap = {};
    // Channels the bot cannot see now are left alone: Discord refuses every change to them, and what we have of them is
    // a placeholder. hiddenNotes() says so in the preview.
    const hiddenNow = new Set([...state.categories, ...state.channels].filter(c => c.hidden).map(c => c.id));
    const unseen = norm.unseen || new Set();
    // Who is held back now stays held back (core/backup-guards.js), and the preview says so.
    const held = state.held || { people: new Set(), role: null, ids: new Set(), locked: new Set() };
    const protection = [];
    let heldIn = 0;
    const overwritesFor = (backup, live) => {
        const ids = { ...idMap, ...pendingRoleIds(steps) };
        const how = { exact: opts.removeExtras, locked: held.locked.has(live.id) };
        const list = desiredOverwrites(backup, live.overwrites, ids, state, how);
        if (overwriteSig(list || live.overwrites) !== overwriteSig(desiredOverwrites(backup, live.overwrites, ids, state, { ...how, lift: true }) || live.overwrites)) heldIn++;
        return list;
    };
    const liveRoles = state.roles.filter(r => !r.everyone && !r.managed);

    // roles
    const roleMatch = matchAll(norm.roles, liveRoles, { prior: opts.priorIdMap, nameKey: (b, l) => b.name === l.name });
    for (const [k, v] of roleMatch) idMap[k] = v;
    let roleCount = state.roles.length;
    for (const r of [...norm.roles].sort((a, b) => b.position - a.position)) {
        const liveId = roleMatch.get(r.key);
        if (!liveId) {
            if (roleCount >= MAX_ROLES) { skipped.push(`Role "${r.name}": the server already has ${MAX_ROLES} roles`); continue; }
            roleCount++;
            steps.push({ id: `createRole:${r.key}`, kind: 'createRole', phase: 'create', label: `Create role "${r.name}"`, key: r.key,
                spec: { name: r.name, color: r.color, hoist: r.hoist, mentionable: r.mentionable, permissions: r.permissions } });
            continue;
        }
        const live = state.roles.find(x => x.id === liveId);
        const changes = {};
        if (live.name !== r.name) changes.name = r.name;
        if (live.color !== r.color) changes.color = r.color;
        if (live.hoist !== r.hoist) changes.hoist = r.hoist;
        if (live.mentionable !== r.mentionable) changes.mentionable = r.mentionable;
        if (live.permissions !== r.permissions) changes.permissions = r.permissions;
        if (!Object.keys(changes).length) continue;
        if (!live.editable) { skipped.push(`Role "${live.name}": it is above the bot's highest role, so it cannot be changed`); continue; }
        steps.push({ id: `updateRole:${r.key}`, kind: 'updateRole', phase: 'update', label: `Update role "${live.name}" (${Object.keys(changes).join(', ')})`, key: r.key, changes });
    }
    if (norm.everyonePermissions !== null && norm.everyonePermissions !== state.everyonePermissions) {
        steps.push({ id: 'updateEveryone', kind: 'updateEveryone', phase: 'update', label: 'Update @everyone permissions', permissions: norm.everyonePermissions });
    }
    // role order: needed when a role is created or the matched roles are out of order
    const matchedEditable = norm.roles.filter(r => roleMatch.has(r.key)).map(r => ({ r, live: state.roles.find(x => x.id === roleMatch.get(r.key)) })).filter(x => x.live.editable);
    const backupOrder = [...matchedEditable].sort((a, b) => b.r.position - a.r.position).map(x => x.live.id);
    const liveOrder = [...matchedEditable].sort((a, b) => b.live.position - a.live.position).map(x => x.live.id);
    if (steps.some(s => s.kind === 'createRole') || backupOrder.join() !== liveOrder.join()) {
        steps.push({ id: 'orderRoles', kind: 'orderRoles', phase: 'order', label: 'Put roles back in the backup\'s order' });
    }

    // categories
    const catMatch = matchAll(norm.categories, state.categories, { prior: opts.priorIdMap, nameKey: (b, l) => b.name === l.name });
    for (const [k, v] of catMatch) idMap[k] = v;
    let channelCount = state.categories.length + state.channels.length;
    for (const c of [...norm.categories].sort((a, b) => a.position - b.position)) {
        const liveId = catMatch.get(c.key);
        if (!liveId) {
            if (channelCount >= MAX_CHANNELS) { skipped.push(`Category "${c.name}": the server already has ${MAX_CHANNELS} channels`); continue; }
            channelCount++;
            steps.push({ id: `createCategory:${c.key}`, kind: 'createCategory', phase: 'create', label: `Create category "${c.name}"`, key: c.key, name: c.name, overwrites: c.overwrites });
            continue;
        }
        const live = state.categories.find(x => x.id === liveId);
        if (live.hidden) continue;
        const changes = {};
        if (live.name !== c.name) changes.name = c.name;
        // overwrites are resolved at run time (new roles get their ids then); the plan only records the intent
        const ow = overwritesFor(c.overwrites, live);
        if (!Object.keys(changes).length && !ow) continue;
        steps.push({ id: `updateCategory:${c.key}`, kind: 'updateCategory', phase: 'update',
            label: `Update category "${live.name}"${changes.name ? ` (rename to "${c.name}")` : ''}${ow ? ' (permissions)' : ''}`,
            key: c.key, changes, overwrites: ow ? c.overwrites : null });
    }

    // channels
    const parentOf = (b) => (b.parentKey ? (idMap[b.parentKey] || `pending:${b.parentKey}`) : null);
    const chMatch = matchAll(norm.channels, state.channels, {
        prior: opts.priorIdMap,
        sameKind: (b, l) => b.type === l.type || (isTextLike(b.type) && isTextLike(l.type)),
        nameKey: (b, l, strict) => b.name === l.name && (!strict || parentOf(b) === l.parentId),
    });
    for (const [k, v] of chMatch) idMap[k] = v;
    for (const c of [...norm.channels].sort((a, b) => a.position - b.position)) {
        const liveId = chMatch.get(c.key);
        if (!liveId) {
            if (channelCount >= MAX_CHANNELS) { skipped.push(`#${c.name}: the server already has ${MAX_CHANNELS} channels`); continue; }
            channelCount++;
            steps.push({ id: `createChannel:${c.key}`, kind: 'createChannel', phase: 'create', label: `Create ${TYPE_NAMES[c.type] || 'channel'} channel #${c.name}`, key: c.key, channel: c });
            continue;
        }
        const live = state.channels.find(x => x.id === liveId);
        if (live.hidden) continue;
        const changes = {};
        if (live.name !== c.name) changes.name = c.name;
        if (isTextLike(c.type) && (live.topic ?? null) !== (c.topic ?? null) && c.topic !== undefined) changes.topic = c.topic;
        if (live.nsfw !== c.nsfw) changes.nsfw = c.nsfw;
        if ((c.type === 0 || c.type === 15 || c.type === 16) && live.rateLimitPerUser !== c.rateLimitPerUser) changes.rateLimitPerUser = c.rateLimitPerUser;
        if ((c.type === 2 || c.type === 13) && c.bitrate && live.bitrate !== c.bitrate) changes.bitrate = c.bitrate;
        if ((c.type === 2 || c.type === 13) && (live.userLimit || 0) !== (c.userLimit || 0)) changes.userLimit = c.userLimit || 0;
        const wantParent = parentOf(c);
        if (c.parentKey !== undefined && wantParent !== live.parentId && !hiddenNow.has(wantParent)) changes.parentKey = c.parentKey;
        const ow = overwritesFor(c.overwrites, live);
        if (!Object.keys(changes).length && !ow) continue;
        const what = Object.keys(changes).map(k => (k === 'parentKey' ? 'category' : k));
        if (ow) what.push('permissions');
        steps.push({ id: `updateChannel:${c.key}`, kind: 'updateChannel', phase: 'update', label: `Update #${live.name} (${what.join(', ')})`, key: c.key, changes, overwrites: ow ? c.overwrites : null });
    }
    const layoutChanges = steps.some(s => s.kind === 'createCategory' || s.kind === 'createChannel' || (s.kind === 'updateChannel' && 'parentKey' in s.changes));
    if (layoutChanges || channelOrderUpdates(norm, state, idMap, { resolvedOnly: true }).length) {
        steps.push({ id: 'orderChannels', kind: 'orderChannels', phase: 'order', label: 'Put categories and channels back in the backup\'s order' });
    }

    // server settings
    if (norm.settings) {
        const s = norm.settings; const live = state.settings;
        const changes = {};
        for (const f of ['description', 'verificationLevel', 'defaultMessageNotifications', 'explicitContentFilter', 'afkTimeout', 'premiumProgressBarEnabled', 'systemChannelFlags']) {
            if (s[f] !== undefined && s[f] !== null && s[f] !== live[f]) changes[f] = s[f];
        }
        for (const [f, name] of [['verificationLevel', 'verification level'], ['explicitContentFilter', 'content filter']]) {
            if (changes[f] < live[f]) { delete changes[f]; protection.push(`Discord's ${name} for this server is stricter now than in the backup, and stays so.`); }
        }
        for (const [k, liveField] of [['afkChannelKey', 'afkChannelId'], ['systemChannelKey', 'systemChannelId'], ['rulesChannelKey', 'rulesChannelId'], ['publicUpdatesChannelKey', 'publicUpdatesChannelId']]) {
            if (s[k] && idMap[s[k]] !== live[liveField]) changes[k] = s[k];
        }
        if (Object.keys(changes).length) steps.push({ id: 'updateSettings', kind: 'updateSettings', phase: 'update', label: `Update server settings (${Object.keys(changes).map(k => k.replace(/Key$/, '')).join(', ')})`, changes });
    }

    // emojis, stickers
    for (const e of norm.emojis) if (!state.emojiNames.has(e.name)) steps.push({ id: `createEmoji:${e.name}`, kind: 'createEmoji', phase: 'create', label: `Add emoji :${e.name}:`, emoji: e });
    for (const s of norm.stickers) if (!state.stickerNames.has(s.name)) steps.push({ id: `createSticker:${s.name}`, kind: 'createSticker', phase: 'create', label: `Add sticker "${s.name}"`, sticker: s });

    // member roles: only adds, for members who are in the server now
    let memberAdds = 0;
    let waiting = 0;
    const createdRoleKeys = new Set(steps.filter(s => s.kind === 'createRole').map(s => s.key));
    for (const m of norm.members) {
        const have = state.members.get(m.id);
        if (!have) continue;
        const missing = m.roles.filter(k => createdRoleKeys.has(k) || (idMap[k] && !have.has(idMap[k]) && state.roles.find(r => r.id === idMap[k])?.editable));
        if (!missing.length) continue;
        if (held.people.has(m.id) || have.has(held.role)) { waiting++; continue; }
        memberAdds += missing.length;
        steps.push({ id: `memberRoles:${m.id}`, kind: 'memberRoles', phase: 'members', label: `Give ${missing.length} role(s) back to member ${m.id}`, memberId: m.id, roleKeys: missing, quiet: true });
    }

    // bans (opt-in: someone unbanned since the backup would be banned again)
    if (opts.restoreBans && norm.bans.length) {
        steps.push({ id: 'bans', kind: 'bans', phase: 'members', label: `Ban again anyone in the backup's ban list who is not banned now (${norm.bans.length} in the backup)`, bans: norm.bans });
    }

    // bot settings. Roles and channels that are made again get new ids, and every setting that names them follows, also when
    // the settings themselves are not restored.
    const creates = steps.some(s => /^create(Role|Category|Channel)$/.test(s.kind));
    const otherIds = creates || newIds(norm, idMap).size > 0;
    const tables = opts.restoreBotConfig && norm.botConfig ? Object.entries(norm.botConfig).filter(([, rows]) => Array.isArray(rows)) : [];
    if (otherIds) steps.push({ id: 'settingsIds', kind: 'settingsIds', phase: 'config', label: "Point the bot's settings at the roles and channels that are made again", quiet: !creates });
    for (const [table, rows] of tables) {
        steps.push({ id: `botConfig:${table}`, kind: 'botConfig', phase: 'config', label: `Bot settings: ${table} (${rows.length} row${rows.length === 1 ? '' : 's'})`, table, rows, replace: !!opts.removeExtras });
    }
    if (otherIds || tables.length) steps.push({ id: 'settingsUse', kind: 'settingsUse', phase: 'config', label: "Use the bot's settings as they are now", quiet: true });

    // extras: in the server now, not in the backup
    const matchedRoleIds = new Set(roleMatch.values());
    const matchedCatIds = new Set(catMatch.values());
    const matchedChIds = new Set(chMatch.values());
    for (const r of liveRoles) if (!matchedRoleIds.has(r.id)) kept.roles.push(r);
    // A channel the bot could not see then, or cannot see now, is no extra: the backup does not say it was not there.
    for (const c of state.categories) if (!matchedCatIds.has(c.id) && !c.hidden && !unseen.has(c.id)) kept.categories.push(c);
    for (const c of state.channels) if (!matchedChIds.has(c.id) && !c.hidden && !unseen.has(c.id)) kept.channels.push(c);

    if (opts.removeExtras) {
        const inUse = [...kept.roles, ...kept.channels].filter(x => held.ids.has(x.id));
        if (inUse.length) protection.push(`Not in the backup, but needed for mutes, quarantine, verification or flags, and therefore kept: ${inUse.map(x => (kept.roles.includes(x) ? `role "${x.name}"` : `#${x.name}`)).join(', ')}.`);
        for (const kind of ['roles', 'channels']) kept[kind] = kept[kind].filter(x => !inUse.includes(x));
        // Never empty a kind the backup holds none of: a backup without channels is not a request to delete them all.
        if (norm.channels.length) for (const c of kept.channels) steps.push({ id: `deleteChannel:${c.id}`, kind: 'deleteChannel', phase: 'delete', label: `Delete #${c.name} (not in the backup)`, liveId: c.id });
        else if (kept.channels.length) notes.push('The backup has no channels, so no channels are removed.');
        if (norm.categories.length) {
            for (const c of kept.categories) {
                if (state.channels.some(x => x.hidden && x.parentId === c.id)) { skipped.push(`Category "${c.name}" is not in the backup but holds channels the bot cannot see, so it stays`); continue; }
                steps.push({ id: `deleteCategory:${c.id}`, kind: 'deleteCategory', phase: 'delete', label: `Delete category "${c.name}" (not in the backup)`, liveId: c.id });
            }
        } else if (kept.categories.length) notes.push('The backup has no categories, so no categories are removed.');
        if (norm.roles.length) {
            for (const r of kept.roles) {
                if (!r.editable) { skipped.push(`Role "${r.name}" is not in the backup but is above the bot's highest role, so it stays`); continue; }
                steps.push({ id: `deleteRole:${r.id}`, kind: 'deleteRole', phase: 'delete', label: `Delete role "${r.name}" (not in the backup)`, liveId: r.id });
            }
        } else if (kept.roles.length) notes.push('The backup has no roles, so no roles are removed.');
    }
    if (heldIn) protection.push(`In ${heldIn} channel${heldIn === 1 ? '' : 's'} a mute, a lock or a deny for one person stays.`);
    if (waiting) protection.push(waiting === 1 ? '1 member is in quarantine and gets no roles back before the release.' : `${waiting} members are in quarantine and get no roles back before their release.`);
    if (norm.format === 'v2') notes.push('This backup was made with the old /admin backup create: it has no channel permissions, so channels it re-creates start with default permissions, and existing permissions are left as they are.');
    notes.push(...hiddenNotes(norm, state, idMap));
    if (steps.some(s => s.kind === 'createChannel')) notes.push('What was posted in a channel that is made again is gone, also the bot\'s own panels (roles, tickets, verification). Post those again on their pages.');
    if (norm.webhookCount) notes.push(`${norm.webhookCount} webhook(s) in the backup are not re-created: a new webhook gets a new address, so the services using the old one would need the new one anyway.`);

    const PHASES = ['create', 'update', 'order', 'members', 'config', 'delete'];
    // stable sort by phase; within a phase the order above (roles, categories, channels...) is kept
    const ordered = steps.map((s, i) => ({ s, i })).sort((a, b) => (PHASES.indexOf(a.s.phase) - PHASES.indexOf(b.s.phase)) || (a.i - b.i)).map(x => x.s);
    const plan = { steps: ordered, skipped, notes, protection, kept, idMap, options: opts, memberAdds, format: norm.format };
    plan.hash = planHash(plan);
    return plan;
}

function isTextLike(t) { return t === 0 || t === 5; }

/** What the preview says about channels the bot could not see when the backup was made, or cannot see now. */
function hiddenNotes(norm, state, idMap) {
    const some = (n, one, more) => (n ? [n === 1 ? `1 private channel ${one}` : `${n} private channels ${more}`] : []);
    const live = new Map([...state.categories, ...state.channels].map(c => [c.id, c]));
    const unseen = [...(norm.unseen || [])];
    const left = new Set([...unseen, ...live.keys()].filter(id => live.has(id) && (live.get(id).hidden || norm.unseen?.has(id)))).size;
    const gone = unseen.filter(id => !live.has(id)).length;
    const old = [...norm.categories, ...norm.channels].filter(c => c.asOf && !live.get(idMap[c.key])?.hidden);
    return [
        ...some(left, 'stays as it is: the bot cannot see it now, or could not when the backup was made.',
            'stay as they are: the bot cannot see them now, or could not when the backup was made.'),
        ...some(gone, 'was deleted since and cannot be brought back: the bot could not see it, so the backup has no name for it.',
            'were deleted since and cannot be brought back: the bot could not see them, so the backup has no names for them.'),
        ...some(old.length, 'is restored as an earlier backup had it, because the bot could not see it when this one was made:',
            'are restored as an earlier backup had them, because the bot could not see them when this one was made:')
            .map(t => `${t} ${old.slice(0, 5).map(c => `${c.name} (${String(c.asOf).slice(0, 10)})`).join(', ')}${old.length > 5 ? ` and ${old.length - 5} more` : ''}`),
    ];
}

/**
 * Position updates that put categories, and the channels inside each category, in the backup's order.
 * Channels not in the backup keep their relative order after the backup's. resolvedOnly (planning):
 * channels whose category does not exist yet are left out.
 * A channel the bot cannot see keeps its position (Discord refuses to move it, and the whole request with it): the
 * others are put in order on the places they have between them.
 */
export function channelOrderUpdates(norm, state, idMap, { resolvedOnly = false } = {}) {
    const updates = [];
    const order = (backupList, liveList) => {
        const mapped = [...backupList].sort((a, b) => a.position - b.position).map(b => liveList.find(l => l.id === idMap[b.key])).filter(Boolean);
        const mappedIds = new Set(mapped.map(l => l.id));
        const rest = liveList.filter(l => !mappedIds.has(l.id)).sort((a, b) => a.position - b.position);
        const wanted = [...mapped, ...rest].filter(l => !l.hidden);
        const slots = wanted.map((_, i) => i);
        if (wanted.length < liveList.length) {
            wanted.map(l => l.position).sort((a, b) => a - b).forEach((p, i) => { slots[i] = i ? Math.max(p, slots[i - 1] + 1) : p; });
        }
        wanted.forEach((l, i) => { if (l.position !== slots[i]) updates.push({ id: l.id, position: slots[i] }); });
    };
    order(norm.categories, state.categories);
    const groups = new Map();
    for (const c of norm.channels) {
        if (resolvedOnly && c.parentKey && !idMap[c.parentKey]) continue;
        const pid = c.parentKey ? idMap[c.parentKey] || null : null;
        if (!groups.has(pid)) groups.set(pid, []);
        groups.get(pid).push(c);
    }
    for (const [pid, list] of groups) order(list, state.channels.filter(l => (l.parentId || null) === pid));
    return updates;
}

/** Id in the backup -> id now, for everything that has another one. */
function newIds(norm, idMap) {
    const out = new Map();
    for (const x of [...norm.roles, ...norm.categories, ...norm.channels]) if (x.sourceId && idMap[x.key] && idMap[x.key] !== x.sourceId) out.set(x.sourceId, idMap[x.key]);
    return out;
}
function pendingRoleIds(steps) {
    // roles about to be created resolve at run time; for planning, mark them resolvable so overwrite diffs include them
    const o = {};
    for (const s of steps) if (s.kind === 'createRole') o[s.key] = `pending:${s.key}`;
    return o;
}

export function planHash(plan) {
    // member-role steps change whenever someone joins or gets a role; they are not part of what the admin confirms
    const basis = plan.steps.filter(s => !s.quiet).map(s => [s.id, s.changes ? Object.keys(s.changes).sort().join(',') : '', s.overwrites ? 'ow' : ''].join('/')).join('\n');
    return crypto.createHash('sha256').update(basis + '|' + JSON.stringify({ r: !!plan.options.removeExtras, c: !!plan.options.restoreBotConfig, b: !!plan.options.restoreBans })).digest('hex').slice(0, 16);
}

// ───────────────────────────── 4. preview ─────────────────────────────

export function summarizePlan(plan) {
    const pick = (phase) => plan.steps.filter(s => s.phase === phase && !s.quiet && s.kind !== 'botConfig').map(s => s.label);
    const settings = plan.steps.filter(s => s.kind === 'botConfig').reduce((n, s) => n + s.rows.length, 0);
    const count = (kind) => plan.steps.filter(s => s.kind === kind).length;
    return {
        hash: plan.hash,
        format: plan.format,
        create: pick('create'),
        update: [...pick('update'), ...pick('order'), ...pick('members'), ...pick('config'),
            ...(settings ? [`Set the bot's settings back to the backup's (${settings} entries)${plan.options.removeExtras ? ', and remove those it does not have, except what protects the server' : ''}`] : []),
            ...(plan.memberAdds ? [`Give ${plan.memberAdds} role assignment(s) back to members who are in the server now`] : [])],
        remove: pick('delete'),
        protection: plan.protection,
        skipped: plan.skipped,
        notes: plan.notes,
        keptNotInBackup: plan.options.removeExtras ? null : {
            roles: plan.kept.roles.map(r => r.name), categories: plan.kept.categories.map(c => c.name), channels: plan.kept.channels.map(c => c.name),
        },
        counts: {
            createRoles: count('createRole'), createCategories: count('createCategory'), createChannels: count('createChannel'),
            updates: plan.steps.filter(s => s.phase === 'update').length, memberRoleAdds: plan.memberAdds,
            deletes: plan.steps.filter(s => s.phase === 'delete').length, total: plan.steps.length,
        },
        options: { removeExtras: !!plan.options.removeExtras, restoreBotConfig: !!plan.options.restoreBotConfig, restoreBans: !!plan.options.restoreBans },
    };
}

// ───────────────────────────── 5. run ─────────────────────────────

export function isRetryable(err) {
    const status = err?.status ?? err?.httpStatus;
    return status === 429 || (status >= 500 && status < 600) || ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(err?.code);
}

export async function withRetry(fn, { attempts = 4, sleep = (ms) => new Promise(r => setTimeout(r, ms)), onRetry } = {}) {
    for (let i = 1; ; i++) {
        try { return await fn(); } catch (err) {
            if (!isRetryable(err) || i >= attempts) throw err;
            const ra = Number(err?.retryAfter ?? err?.rawError?.retry_after);
            const wait = Math.min(30000, Number.isFinite(ra) && ra > 0 ? (ra > 100 ? ra : ra * 1000) : 1000 * 2 ** (i - 1));
            onRetry?.(err, wait, i);
            await sleep(wait);
        }
    }
}

const big = (v) => BigInt(v ?? 0);

/** A picture of the backup as bytes. discord.js would open any text it is given, a file of ours as well, and send on whatever came back. */
export async function pictureOf(url, { get = publicFetch } = {}) {
    const res = await get(url, { maxBytes: 1024 * 1024 });
    if (!res.ok) throw new Error(`Its picture is no longer there (HTTP ${res.status}).`);
    return Buffer.from(await res.arrayBuffer());
}

/** discord.js calls used by the run, in one place (the fake guild in tests implements the same surface). */
function ops(guild, { picture = pictureOf } = {}) {
    const role = (id) => guild.roles.cache.get(id);
    const ch = (id) => guild.channels.cache.get(id);
    return {
        createRole: async (s) => (await guild.roles.create({ name: s.name, color: s.color, hoist: s.hoist, mentionable: s.mentionable, permissions: big(s.permissions), reason: REASON })).id,
        editRole: (id, c) => role(id).edit({ ...c, ...(c.permissions !== undefined ? { permissions: big(c.permissions) } : {}), reason: REASON }),
        deleteRole: (id) => role(id)?.delete(REASON),
        setRolePositions: (list) => guild.roles.setPositions(list.map(x => ({ role: x.id, position: x.position }))),
        editEveryone: (p) => guild.roles.everyone.edit({ permissions: big(p), reason: REASON }),
        createChannel: async (spec) => (await guild.channels.create({ ...spec, reason: REASON })).id,
        editChannel: (id, c) => ch(id).edit({ ...c, reason: REASON }),
        setOverwrites: (id, list) => ch(id).permissionOverwrites.set(list.map(o => ({ id: o.id, type: o.type, allow: big(o.allow), deny: big(o.deny) })), REASON),
        deleteChannel: (id) => ch(id)?.delete(REASON),
        setChannelPositions: (list) => guild.channels.setPositions(list.map(x => ({ channel: x.id, position: x.position }))),
        editGuild: (c) => guild.edit({ ...c, reason: REASON }),
        createEmoji: async (e) => guild.emojis.create({ attachment: await picture(e.url), name: e.name, reason: REASON }),
        createSticker: async (s) => guild.stickers.create({ file: await picture(s.url), name: s.name, tags: s.tags || 'custom', description: s.description || '', reason: REASON }),
        fetchBans: () => guild.bans.fetch(),
        ban: (userId, reason) => guild.members.ban(userId, { reason }),
        banMany: (ids, reason, one) => banMany(guild, ids, { reason, one }),
        addMemberRoles: async (memberId, roleIds) => {
            const m = guild.members.cache.get(memberId) || await guild.members.fetch(memberId).catch(() => null);
            if (!m) return false;
            await m.roles.add(roleIds, REASON);
            return true;
        },
    };
}

// run files ---------------------------------------------------------------

function runPath(guildId) { return path.join(RUN_DIR, `${String(guildId).replace(/\D/g, '') || 'x'}.json`); }
export function loadRun(guildId) {
    try { return JSON.parse(fs.readFileSync(runPath(guildId), 'utf8')); } catch { return null; }
}
export function saveRun(run) {
    try {
        fs.mkdirSync(RUN_DIR, { recursive: true });
        const p = runPath(run.guildId); const tmp = `${p}.${process.pid}.tmp`;
        run.updatedAt = new Date().toISOString();
        fs.writeFileSync(tmp, JSON.stringify(run));
        fs.renameSync(tmp, p);
    } catch (err) { logger.warn('[Backup Restore] Could not save run state', { guildId: run.guildId, error: err.message }); }
}

const active = new Map(); // guildId -> run (this process)
const activeRun = (guildId) => active.get(String(guildId)) || null;
/** core/long-jobs.js and the database, loaded when first needed; tests pass their own. */
const jobsOf = async (deps = {}) => deps.jobs || import('./long-jobs.js');
const poolOf = async (deps = {}) => deps.pool || (await import('../utils/db.js')).default;

/** Is a restore running for this server, in this process or another? */
export async function isRestoring(guildId, deps) {
    return !!activeRun(guildId) || !!(await (await jobsOf(deps)).jobState(JOB, guildId))?.running;
}

/** The last run for this server. One that says 'running' without a sign of life was interrupted (a restart). */
export async function runStatus(guildId, deps) {
    const run = activeRun(guildId) || loadRun(guildId);
    if (run?.status === 'running' && !(await isRestoring(guildId, deps))) return { ...run, status: 'interrupted' };
    return run;
}

function channelSpec(c, idMap, state, guildId) {
    const spec = { name: c.name, type: c.type };
    if (c.parentKey && idMap[c.parentKey] && !state.categories.find(x => x.id === idMap[c.parentKey])?.hidden) spec.parent = idMap[c.parentKey];
    if (c.topic && (isTextLike(c.type) || c.type === 15 || c.type === 16)) spec.topic = c.topic;
    if (c.nsfw) spec.nsfw = true;
    if (c.rateLimitPerUser && (c.type === 0 || c.type === 15 || c.type === 16)) spec.rateLimitPerUser = c.rateLimitPerUser;
    if (c.bitrate && (c.type === 2 || c.type === 13)) spec.bitrate = c.bitrate;
    if (c.userLimit && (c.type === 2 || c.type === 13)) spec.userLimit = c.userLimit;
    if (c.defaultAutoArchiveDuration) spec.defaultAutoArchiveDuration = c.defaultAutoArchiveDuration;
    if (c.availableTags) spec.availableTags = c.availableTags;
    if (c.defaultForumLayout !== undefined) spec.defaultForumLayout = c.defaultForumLayout;
    if (c.defaultSortOrder !== undefined && c.defaultSortOrder !== null) spec.defaultSortOrder = c.defaultSortOrder;
    if (c.overwrites) {
        const list = desiredOverwrites(c.overwrites, [], idMap, { ...state, guildId }, { exact: true });
        if (list?.length) spec.permissionOverwrites = list.map(o => ({ id: o.id, type: o.type, allow: big(o.allow), deny: big(o.deny) }));
    }
    return spec;
}

/**
 * Run the plan. Each finished step is recorded in `run` and saved, so resume skips it. The bot's settings are the
 * exception: a role that could only be made after the resume is named in them, so they are written again.
 * deps: { pool, pace (ms between Discord calls), sleep, onProgress, lost, refreshPanel }
 */
export async function executePlan(guild, plan, norm, run, deps = {}) {
    const sleep = deps.sleep || ((ms) => new Promise(r => setTimeout(r, ms)));
    const pace = deps.pace ?? 350;
    const api = deps.ops || ops(guild, deps);
    const idMap = run.idMap = { ...plan.idMap, ...(run.idMap || {}) };
    const done = new Set(run.completed || []);
    run.completed = [...done];
    run.failed = run.failed || [];
    run.log = run.log || [];
    run.total = plan.steps.length;
    const say = (line) => { run.log.push(`${new Date().toISOString().slice(11, 19)} ${line}`); if (run.log.length > 400) run.log.splice(0, run.log.length - 400); };
    let state = deps.state || await readGuildState(guild, { fetchMembers: false });
    const stateFresh = async () => { state = { ...await readGuildState(guild, { fetchMembers: false }), members: state.members, held: state.held }; return state; };
    const byKey = (list) => new Map(list.map(x => [x.key, x]));
    const roles = byKey(norm.roles); const cats = byKey(norm.categories); const chans = byKey(norm.channels);
    let failedBeforeDelete = 0;

    for (const step of plan.steps) {
        // Its place is gone (core/long-jobs.js): stop before the next step rather than run beside another one.
        if (deps.lost?.()) throw new Error('The restore lost its place: the database did not answer for a minute, or it was started again elsewhere. Look at the server, then resume it');
        if (done.has(step.id) && step.phase !== 'config') continue;
        if (step.phase === 'delete' && failedBeforeDelete) {
            run.failed.push({ id: step.id, label: step.label, error: 'Skipped: an earlier step failed, so nothing is deleted' });
            say(`Skipped ${step.label}: an earlier step failed`);
            continue;
        }
        try {
            await withRetry(() => runStep(step), { sleep, onRetry: (err, wait) => say(`Discord asked to slow down (${err.status || err.code}); waiting ${Math.round(wait / 1000)} s`) });
            if (!done.has(step.id)) { done.add(step.id); run.completed.push(step.id); }
            if (!step.quiet) say(`Done: ${step.label}`);
        } catch (err) {
            if (step.phase !== 'delete') failedBeforeDelete++;
            run.failed.push({ id: step.id, label: step.label, error: String(err?.message || err).slice(0, 300) });
            say(`Failed: ${step.label}: ${String(err?.message || err).slice(0, 200)}`);
            logger.warn('[Backup Restore] Step failed', { guildId: run.guildId, step: step.id, error: err?.message });
        }
        run.done = run.completed.length;
        saveRun(run);
        deps.onProgress?.(run, step);
        if (pace) await sleep(pace);
    }
    return run;

    async function runStep(step) {
        switch (step.kind) {
            case 'createRole': idMap[step.key] = await api.createRole(step.spec); return;
            case 'updateRole': return api.editRole(idMap[step.key], step.changes);
            case 'updateEveryone': return api.editEveryone(step.permissions);
            case 'orderRoles': {
                await stateFresh();
                const items = [...roles.values()].map(r => ({ r, live: state.roles.find(x => x.id === idMap[r.key]) })).filter(x => x.live?.editable);
                const slots = items.map(x => x.live.position).sort((a, b) => b - a);
                const want = [...items].sort((a, b) => b.r.position - a.r.position).map((x, i) => ({ id: x.live.id, position: slots[i] }));
                // equal slots (a role created at the bottom shares position 1) need distinct numbers
                for (let i = want.length - 2; i >= 0; i--) if (want[i].position <= want[i + 1].position) want[i].position = want[i + 1].position + 1;
                if (want.length && want[0].position >= state.botTop) throw new Error('Not enough room below the bot\'s highest role to order the roles; move the bot\'s role higher and resume');
                const changed = want.filter(w => state.roles.find(x => x.id === w.id)?.position !== w.position);
                if (changed.length) await api.setRolePositions(want);
                return;
            }
            case 'createCategory': {
                const spec = { name: step.name, type: CATEGORY };
                const c = cats.get(step.key);
                if (c?.overwrites) {
                    const list = desiredOverwrites(c.overwrites, [], idMap, state, { exact: true });
                    if (list?.length) spec.permissionOverwrites = list.map(o => ({ id: o.id, type: o.type, allow: big(o.allow), deny: big(o.deny) }));
                }
                idMap[step.key] = await api.createChannel(spec);
                return;
            }
            case 'updateCategory':
            case 'updateChannel': {
                const id = idMap[step.key];
                const ch = { ...step.changes };
                if ('parentKey' in ch) { const p = ch.parentKey ? idMap[ch.parentKey] : null; delete ch.parentKey; if (p !== undefined) ch.parent = p; }
                if (Object.keys(ch).length) await api.editChannel(id, ch);
                if (step.overwrites) {
                    await stateFresh();
                    const live = [...state.categories, ...state.channels].find(x => x.id === id);
                    const list = desiredOverwrites(step.overwrites, live?.overwrites || [], idMap, state, { exact: !!plan.options.removeExtras, locked: !!state.held?.locked.has(id) });
                    if (list) await api.setOverwrites(id, list);
                }
                return;
            }
            case 'createChannel': {
                const c = chans.get(step.key);
                idMap[step.key] = await api.createChannel(channelSpec(c, idMap, state, state.guildId));
                return;
            }
            case 'orderChannels': {
                await stateFresh();
                const updates = channelOrderUpdates(norm, state, idMap);
                if (updates.length) await api.setChannelPositions(updates);
                return;
            }
            case 'updateSettings': {
                const c = {};
                for (const [k, v] of Object.entries(step.changes)) {
                    if (k.endsWith('ChannelKey')) { const id = idMap[v]; if (id) c[k.replace(/Key$/, '')] = id; } else c[k] = v;
                }
                if (Object.keys(c).length) await api.editGuild(c);
                return;
            }
            case 'createEmoji': return api.createEmoji(step.emoji);
            case 'createSticker': return api.createSticker(step.sticker);
            case 'memberRoles': {
                const ids = step.roleKeys.map(k => idMap[k]).filter(Boolean);
                if (ids.length) await api.addMemberRoles(step.memberId, ids);
                return;
            }
            case 'bans': {
                const current = await api.fetchBans().catch(() => new Map());
                // Many go in one request, which has one reason for all: together with those who had the same, so each keeps theirs.
                const byReason = new Map();
                for (const b of step.bans) {
                    if (current.has?.(b.userId)) continue;
                    const reason = b.reason ? `${REASON}: ${b.reason}`.slice(0, 500) : REASON;
                    if (!byReason.has(reason)) byReason.set(reason, []);
                    byReason.get(reason).push(String(b.userId));
                }
                let n = 0;
                for (const [reason, ids] of byReason) {
                    // One ban failing does not stop the rest.
                    const { banned } = await api.banMany(ids, reason, async (id) => {
                        try { await withRetry(() => api.ban(id, reason), { sleep }); } finally { if (pace) await sleep(pace); }
                    });
                    n += banned.length;
                }
                say(`Bans applied again: ${n}`);
                return;
            }
            case 'settingsIds': {
                const remap = newIds(norm, idMap);
                let changed = 0;
                // Also the roles somebody in quarantine gets back on release.
                for (const table of [...SETTINGS_TABLES, 'quarantined_users']) {
                    const r = await followIds(deps.pool, run.guildId, table, remap);
                    changed += r.changed;
                    if (r.stuck) say(`${table}: ${r.stuck} row(s) still name a role or channel that is gone`);
                }
                say(`${changed} row(s) of the bot's settings name the new roles and channels`);
                return;
            }
            case 'botConfig': {
                const r = await restoreSettings(deps.pool, run.guildId, step.table, step.rows, {
                    replace: step.replace, remap: newIds(norm, idMap), backupId: run.backupId, broughtBack: run.broughtBack?.[step.table],
                    exists: (id) => guild.roles.cache.has(id) || guild.channels.cache.has(id),
                });
                if (r.own === 'back') run.broughtBack = { ...run.broughtBack, [step.table]: Date.now() };
                if (r.skipped) say(`Skipped ${step.table}: ${r.skipped}`);
                if (r.ignored?.length) say(`${step.table}: ignored columns no longer in the database: ${r.ignored.join(', ')}`);
                if (r.own === 'left') say(`${step.table}: left as the members have it now`);
                if (r.orphans) say(`${step.table}: ${r.orphans} row(s) belong to a panel or form that was made again since; it keeps what it has now`);
                return;
            }
            case 'settingsUse': {
                (await import('./cache-bus.js')).invalidateServer(run.guildId);
                // The buttons of a role panel carry the ids of its roles.
                const refresh = deps.refreshPanel || (await import('./reaction-role-manager.js')).refreshPanelMessage;
                for (const panel of await panelsNaming(deps.pool, run.guildId, [...newIds(norm, idMap).values()])) {
                    const result = await refresh({ guildId: run.guildId, panelId: panel.id, botClient: guild.client });
                    if (result === 'message_gone') say(`The role panel "${panel.name}" is not in its channel any more. Post it again on the Reaction roles page.`);
                    else if (result === 'failed') say(`The role panel "${panel.name}" could not be updated. Open and save it on the Reaction roles page.`);
                    if (pace) await sleep(pace);
                }
                return;
            }
            case 'deleteChannel':
            case 'deleteCategory': return api.deleteChannel(step.liveId);
            case 'deleteRole': return api.deleteRole(step.liveId);
            default: throw new Error(`Unknown step ${step.kind}`);
        }
    }
}

// ───────────────────────────── orchestration ─────────────────────────────

/** Read one backup row of this server. */
export async function loadBackupRow(pool, guildId, backupId) {
    const [rows] = await pool.execute('SELECT id, snapshot_name, snapshot_json, created_at FROM server_backups WHERE id = ? AND guild_id = ?', [backupId, guildId]);
    return rows[0] || null;
}

function parseSnapshot(row) {
    try { return JSON.parse(row.snapshot_json); } catch { return null; }
}

/** Dry run: nothing on the server changes. */
export async function previewRestore({ guild, backupRow, options = {}, deps = {} }) {
    const snapshot = parseSnapshot(backupRow);
    if (!snapshot) return { ok: false, error: 'This backup cannot be read.' };
    const norm = normalizeSnapshot(snapshot, { guildId: guild.id });
    if (norm.format === 'unknown') return { ok: false, error: norm.warnings[0] };
    if (options.restoreBotConfig === false) norm.botConfig = null;
    const pool = await poolOf(deps);
    const leftOut = leaveOut(norm, await deletedSince(pool, guild.id, backupRow.id), loadRun(guild.id)?.broughtBack);
    const guards = await readGuards(pool, guild.id);
    const state = await readGuildState(guild);
    state.held = await heldBack(pool, guild.id, guards);
    const plan = planRestore(norm, state, options);
    const live = new Set([...state.roles, ...state.channels].map(x => x.id));
    plan.protection.unshift(...guardLines(guards, norm.botConfig || {}, (id) => live.has(id)));
    plan.notes.unshift(...leftOut);
    return { ok: true, plan, norm, state, summary: summarizePlan(plan), backupName: backupRow.snapshot_name };
}

/**
 * Start (or resume) a restore. Resolves when the run has been set up; `done` resolves when it finishes.
 * expectedHash: the preview the admin confirmed. If the server changed since, the admin sees a new preview.
 */
export async function startRestore({ guild, backupRow, options = {}, by, source, expectedHash, graceDays = 0, deps = {}, resume = false }) {
    const guildId = String(guild.id);
    if (await isRestoring(guildId, deps)) return { ok: false, error: BUSY };
    const prior = resume ? loadRun(guildId) : null;
    if (resume && (!prior || prior.status === 'done')) return { ok: false, error: 'There is no unfinished restore to resume.' };
    if (resume) options = { ...prior.options };
    const pv = await previewRestore({ guild, backupRow, options: { ...options, priorIdMap: prior?.idMap || {} }, deps });
    if (!pv.ok) return pv;
    if (!resume && expectedHash && expectedHash !== pv.plan.hash) {
        return { ok: false, error: 'The server changed since the preview. Look at the new preview before restoring.', summary: pv.summary };
    }
    const run = resume ? { ...prior, status: 'running', resumedAt: new Date().toISOString(), failed: [] } : {
        runId: crypto.randomUUID(), guildId, backupId: backupRow.id, backupName: backupRow.snapshot_name,
        by: by ? { id: String(by.id || ''), name: String(by.username || by.name || '') } : null, source,
        options: { removeExtras: !!options.removeExtras, restoreBotConfig: options.restoreBotConfig !== false, restoreBans: !!options.restoreBans },
        graceDays, planHash: pv.plan.hash, status: 'running', startedAt: new Date().toISOString(), completed: [], failed: [], idMap: {}, log: [],
        broughtBack: loadRun(guildId)?.broughtBack,
    };
    run.total = pv.plan.steps.length;
    // The preview took a moment, and two people may confirm at once: only one of them gets the place.
    const job = await (await jobsOf(deps)).claimJob(JOB, guildId);
    if (!job) return { ok: false, error: BUSY };
    active.set(guildId, run);
    saveRun(run);
    logger.warn(`[Backup Restore] ${resume ? 'Resuming' : 'Starting'} restore of "${run.backupName}" (${pv.plan.steps.length} steps, removeExtras=${run.options.removeExtras}) for ${guild.name} (${guildId}) by ${run.by?.name || '?'} via ${source}`);

    const done = (async () => {
        try {
            deps.onStart?.(run, pv.summary);
            const pool = await poolOf(deps);
            await executePlan(guild, pv.plan, pv.norm, run, { ...deps, pool, state: pv.state, lost: job.lost });
            if (graceDays > 0) await storeRejoinRoles(pool, guild, pv.norm, run, graceDays, new Date(backupRow.created_at).getTime() || 0).catch(err => run.log.push(`Rejoin roles not stored: ${err.message}`));
            run.status = run.failed.length ? 'done_with_errors' : 'done';
        } catch (err) {
            run.status = 'failed';
            run.error = String(err?.message || err).slice(0, 300);
            logger.error('[Backup Restore] Run stopped', { guildId, error: err?.message, stack: err?.stack });
        } finally {
            run.finishedAt = new Date().toISOString();
            if (!job.lost()) saveRun(run);   // else the file is the other run's now
            active.delete(guildId);
            await job.finish(run.status);
            logger.info(`[Backup Restore] ${run.status}: "${run.backupName}" for ${guildId}: ${run.completed.length}/${run.total} steps, ${run.failed.length} failed`);
            deps.onFinish?.(run);
        }
        return run;
    })();
    return { ok: true, run, summary: pv.summary, done };
}

/** Members who are not in the server now get their roles back if they rejoin within the window (giveRolesBack). */
async function storeRejoinRoles(pool, guild, norm, run, graceDays, since) {
    // since: they were here with these roles when the backup was made, so whatever took them out came after that
    const pending = norm.members
        .map(m => ({ since, userId: m.id, nickname: m.nickname, roles: m.roles.map(k => run.idMap[k]).filter(id => id && guild.roles.cache.has(id)) }))
        .filter(m => m.roles.length);
    if (!pending.length) return;
    await pool.execute(
        `INSERT INTO guild_settings (guild_id, backup_restore_data, backup_restore_expires)
         VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? DAY))
         ON DUPLICATE KEY UPDATE backup_restore_data = VALUES(backup_restore_data), backup_restore_expires = VALUES(backup_restore_expires)`,
        [String(guild.id), JSON.stringify(pending), Math.min(Math.max(Number(graceDays) || 0, 1), 365)]);
    run.log.push(`Stored roles for ${pending.length} member(s) who get them back if they rejoin within ${graceDays} days`);
}

/** Somebody joined (events/guildMemberAdd.js): give them the roles and the nickname a restored backup keeps for them. */
export async function giveRolesBack(member, pool) {
    const guildId = String(member.guild.id);
    const [[kept]] = await pool.execute(
        'SELECT backup_restore_data AS list, backup_restore_expires AS until FROM guild_settings WHERE guild_id = ? AND backup_restore_data IS NOT NULL', [guildId]);
    if (!kept?.until) return;
    if (new Date(kept.until) <= new Date()) {
        await pool.execute('UPDATE guild_settings SET backup_restore_data = NULL, backup_restore_expires = NULL WHERE guild_id = ?', [guildId]);
        return;
    }
    const mine = JSON.parse(kept.list).find(m => m.userId === member.id);
    const kept4them = (mine?.roles || []).map(id => member.guild.roles.cache.get(id)).filter(r => r && !r.managed);
    if (!kept4them.length) return;
    // Somebody in quarantine gets their roles back on release, not by leaving and coming back.
    const [held] = await pool.execute('SELECT 1 FROM quarantined_users WHERE guild_id = ? AND user_id = ?', [guildId, member.id]);
    if (held.length) return;
    const { held: staffRoles, why } = await staffRolesHeldBack(member.guild, member.id, kept4them, mine.since || 0);
    if (staffRoles.length) logger.info(`[Backup Restore] ${guildId} ${member.id}: ${staffRoles.length} role(s) with staff rights stay back, ${why}`);
    const roles = kept4them.filter(r => !staffRoles.includes(r.id));
    if (!roles.length) return;
    await member.roles.add(roles, 'Backup restore — member rejoin');
    if (mine.nickname) await member.setNickname(mine.nickname, 'Backup restore').catch(() => {});
    logger.info(`[Backup Restore] Auto-restored ${roles.length} roles for ${member.user.username} in ${member.guild.name} (rejoin within restore window)`);
}
