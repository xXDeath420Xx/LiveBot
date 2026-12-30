/*
 * Server tune-up, the changing side (2026-12-28). Carries out the findings an admin ticked, and undoes a run.
 *
 *   applyFindings(guild, { db, selected: [{ id, fp }], by, byOwner })
 *       scans again, keeps only the ticked findings that are still suggested with the same fingerprint (nothing that
 *       changed after the admin looked is applied), takes a server backup (server_backups, the same snapshot the
 *       Backups page makes) and stops if that fails, then applies each one and records how to put it back.
 *   applyBuild(guild, { db, plan, by })      creates what a build plan lists (core/tune-up/build-layouts.js)
 *   undoRun(guild, { db, runId, by })        reverses exactly what that run changed, newest change first
 *
 * Runs live in server_tuneup_runs (migration 565). Undo restores only the bits a run changed: a permission it took
 * away is given back without touching any permission changed since; a channel it moved goes back to its old place.
 * Something a run created is removed by undo only while it is still unused (a channel with no messages, a role
 * nobody holds, a category with no channels); otherwise it is kept and the undo says so.
 */
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import logger from '../../utils/logger.js';
import { backupBefore } from '../../utils/backup-utils.js';
import { logFeatureEvent, userLabel } from '../feature-log.js';
import { scan } from './tune-up-model.js';
import { P, big } from './tune-up-logic.js';

const REASON = 'CertiFried server tune-up';
const UNDO_REASON = 'CertiFried server tune-up: undo';
const MAX_RUNS_LISTED = 50;

const parse = (v, fallback) => { if (v == null) return fallback; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return fallback; } };

/** discord.js overwrite options that set a channel overwrite to exactly these allow / deny bitfields. */
export function exactOverwrite(allow, deny) {
    const a = big(allow);
    const d = big(deny);
    const out = {};
    for (const [name, bit] of Object.entries(PermissionFlagsBits)) out[name] = (a & bit) === bit ? true : (d & bit) === bit ? false : null;
    return out;
}

/** The permissions a role should have after undoing a change that removed `removed` and added `added`. */
export function undoPermissions(current, removed, added) {
    return ((big(current) | big(removed)) & ~big(added)).toString();
}

export const saveBackupRow = (db, guild, by) => backupBefore(guild, { label: 'tune-up', by, db });

async function ensureCategory(guild, ctx, { categoryId, name }) {
    if (categoryId && guild.channels.cache.get(categoryId)) return categoryId;
    const key = String(name).toLowerCase();
    if (ctx.categories.has(key)) return ctx.categories.get(key);
    const existing = guild.channels.cache.find(c => c.type === ChannelType.GuildCategory && c.name.toLowerCase() === key);
    if (existing) { ctx.categories.set(key, existing.id); return existing.id; }
    const position = guild.channels.cache.filter(c => c.type === ChannelType.GuildCategory).size;
    const cat = await guild.channels.create({ name, type: ChannelType.GuildCategory, position, reason: REASON });
    ctx.categories.set(key, cat.id);
    ctx.items.push({ id: `create_category:${cat.id}`, kind: 'create_category', title: `Made the category ${name}`, status: 'applied', undo: { channelId: cat.id, name } });
    return cat.id;
}

/** Apply one finding; returns its undo record. Throws on failure. */
export async function applyOne(guild, f, ctx) {
    const p = f.params || {};
    const everyoneId = guild.roles.everyone.id;
    switch (f.kind) {
        case 'archive_channel': {
            const ch = guild.channels.cache.get(p.channelId);
            if (!ch) throw new Error('The channel no longer exists');
            const ow = ch.permissionOverwrites.cache.get(everyoneId);
            const undo = { channelId: ch.id, parentId: ch.parentId || null, position: ch.position, everyone: ow ? { allow: ow.allow.bitfield.toString(), deny: ow.deny.bitfield.toString() } : null };
            const catId = await ensureCategory(guild, ctx, { categoryId: p.archiveCategoryId, name: p.archiveName || 'Archive' });
            await ch.edit({ parent: catId, lockPermissions: false, reason: REASON });
            await ch.permissionOverwrites.edit(everyoneId, { SendMessages: false, SendMessagesInThreads: false, CreatePublicThreads: false, CreatePrivateThreads: false }, { reason: REASON, type: 0 });
            return undo;
        }
        case 'sort_channels': {
            const catId = await ensureCategory(guild, ctx, { categoryId: p.categoryId, name: p.categoryName });
            const moves = [];
            for (const id of p.channelIds || []) {
                const ch = guild.channels.cache.get(id);
                if (!ch || ch.parentId) continue;
                moves.push({ channelId: ch.id, parentId: null, position: ch.position });
                await ch.edit({ parent: catId, lockPermissions: false, reason: REASON });
            }
            if (!moves.length) throw new Error('Those channels were already moved');
            return { moves };
        }
        case 'delete_category': {
            const ch = guild.channels.cache.get(p.channelId);
            if (!ch) throw new Error('The category no longer exists');
            if (guild.channels.cache.some(c => c.parentId === ch.id)) throw new Error('A channel was put in it since the scan');
            const undo = { name: ch.name, position: ch.position, overwrites: [...ch.permissionOverwrites.cache.values()].map(o => ({ id: o.id, type: o.type, allow: o.allow.bitfield.toString(), deny: o.deny.bitfield.toString() })) };
            await ch.delete(REASON);
            return undo;
        }
        case 'delete_role': {
            const r = guild.roles.cache.get(p.roleId);
            if (!r) throw new Error('The role no longer exists');
            if (r.members.size) throw new Error('Someone was given the role since the scan');
            const undo = { name: r.name, color: r.color, hoist: r.hoist, mentionable: r.mentionable, permissions: r.permissions.bitfield.toString(), position: r.position, icon: r.icon || null, unicodeEmoji: r.unicodeEmoji || null };
            await r.delete(REASON);
            return undo;
        }
        case 'everyone_powers':
        case 'everyone_mentions':
        case 'admin_role': {
            const role = f.kind === 'admin_role' ? guild.roles.cache.get(p.roleId) : guild.roles.everyone;
            if (!role) throw new Error('The role no longer exists');
            const before = role.permissions.bitfield;
            let after = before;
            for (const n of p.remove || []) after &= ~P[n];
            if (f.kind === 'admin_role') { after &= ~P.Administrator; for (const n of p.add || []) after |= P[n]; }
            await role.setPermissions(after, REASON);
            return { roleId: role.id, removed: (before & ~after).toString(), added: (after & ~before).toString() };
        }
        case 'verification_level': { const undo = { value: guild.verificationLevel }; await guild.setVerificationLevel(p.value, REASON); return undo; }
        case 'content_filter': { const undo = { value: guild.explicitContentFilter }; await guild.setExplicitContentFilter(p.value, REASON); return undo; }
        case 'default_notifications': { const undo = { value: guild.defaultMessageNotifications }; await guild.setDefaultMessageNotifications(p.value, REASON); return undo; }
        case 'welcome_screen': {
            const after = f.after;
            const rules = String(guild.rulesChannelId || '');
            await guild.editWelcomeScreen({
                enabled: true, description: after.description,
                welcomeChannels: after.channels.map(c => ({ channel: c.channelId, description: c.description, emoji: c.channelId === rules ? '📜' : '💬' })),
            });
            return { before: f.before };
        }
        case 'automod_mentions':
        case 'automod_spam':
        case 'automod_slurs': {
            const meta = f.kind === 'automod_mentions' ? { mentionTotalLimit: 6, mentionRaidProtectionEnabled: true }
                : f.kind === 'automod_slurs' ? { presets: [3] } : undefined;
            const rule = await guild.autoModerationRules.create({
                name: f.kind === 'automod_mentions' ? 'Mention spam (CertiFried tune-up)' : f.kind === 'automod_spam' ? 'Suspected spam (CertiFried tune-up)' : 'Slurs (CertiFried tune-up)',
                eventType: 1, triggerType: p.triggerType, ...(meta ? { triggerMetadata: meta } : {}),
                actions: [{ type: 1, metadata: { customMessage: 'This message was blocked by the server\'s AutoMod.' } }],
                enabled: true, reason: REASON,
            });
            return { ruleId: rule.id };
        }
        default:
            throw new Error(`Unknown change ${f.kind}`);
    }
}

const isEmptyChannel = (ch) => !ch.lastMessageId && !(ch.threads?.cache?.size);

/** The picture of a role that was deleted, from Discord's own address for it. discord.js would look for a file of ours with the name we kept. */
async function roleIcon(roleId, hash) {
    if (!/^\d{17,20}$/.test(String(roleId)) || !/^(?:a_)?[0-9a-f]{32}$/.test(String(hash))) return null;
    try {
        const res = await fetch(`https://cdn.discordapp.com/role-icons/${roleId}/${hash}.png?size=256`, { signal: AbortSignal.timeout(10_000) });
        return res.ok ? Buffer.from(await res.arrayBuffer()) : null;
    } catch { return null; }
}

/** Reverse one applied item. Returns { status: 'undone' | 'kept' | 'gone', note }. */
export async function undoOne(guild, item) {
    const u = item.undo || {};
    const everyoneId = guild.roles.everyone.id;
    switch (item.kind) {
        case 'archive_channel': {
            const ch = guild.channels.cache.get(u.channelId);
            if (!ch) return { status: 'gone', note: 'The channel was deleted since' };
            await ch.edit({ parent: u.parentId && guild.channels.cache.get(u.parentId) ? u.parentId : null, lockPermissions: false, reason: UNDO_REASON });
            await ch.setPosition(u.position, { reason: UNDO_REASON }).catch(() => {});
            if (u.everyone) await ch.permissionOverwrites.edit(everyoneId, exactOverwrite(u.everyone.allow, u.everyone.deny), { reason: UNDO_REASON, type: 0 });
            else await ch.permissionOverwrites.delete(everyoneId, UNDO_REASON).catch(() => {});
            return { status: 'undone' };
        }
        case 'sort_channels': {
            let gone = 0;
            for (const m of u.moves || []) {
                const ch = guild.channels.cache.get(m.channelId);
                if (!ch) { gone++; continue; }
                await ch.edit({ parent: null, lockPermissions: false, reason: UNDO_REASON });
                await ch.setPosition(m.position, { reason: UNDO_REASON }).catch(() => {});
            }
            return { status: 'undone', note: gone ? `${gone} of the channels were deleted since` : undefined };
        }
        case 'create_category':
        case 'build_category': {
            const ch = guild.channels.cache.get(u.channelId);
            if (!ch) return { status: 'gone' };
            if (guild.channels.cache.some(c => c.parentId === ch.id)) return { status: 'kept', note: `${ch.name} has channels in it now, so it was kept` };
            await ch.delete(UNDO_REASON);
            return { status: 'undone' };
        }
        case 'delete_category': {
            await guild.channels.create({ name: u.name, type: ChannelType.GuildCategory, position: u.position,
                permissionOverwrites: (u.overwrites || []).filter(o => o.type === 1 || guild.roles.cache.has(o.id)).map(o => ({ id: o.id, type: o.type, allow: BigInt(o.allow), deny: BigInt(o.deny) })), reason: UNDO_REASON });
            return { status: 'undone' };
        }
        case 'delete_role': {
            const data = { name: u.name, color: u.color, hoist: u.hoist, mentionable: u.mentionable, permissions: BigInt(u.permissions || 0), position: u.position, reason: UNDO_REASON };
            const icon = await roleIcon(item.params?.roleId, u.icon);
            let role;
            try { role = await guild.roles.create({ ...data, ...(icon ? { icon } : {}), ...(u.unicodeEmoji ? { unicodeEmoji: u.unicodeEmoji } : {}) }); }
            catch { role = await guild.roles.create(data); }
            return { status: 'undone', note: `Made again (new ID ${role.id})${u.icon && !icon ? ', without its picture' : ''}` };
        }
        case 'everyone_powers':
        case 'everyone_mentions':
        case 'admin_role': {
            const role = guild.roles.cache.get(u.roleId);
            if (!role) return { status: 'gone', note: 'The role was deleted since' };
            await role.setPermissions(BigInt(undoPermissions(role.permissions.bitfield, u.removed, u.added)), UNDO_REASON);
            return { status: 'undone' };
        }
        case 'verification_level': await guild.setVerificationLevel(u.value, UNDO_REASON); return { status: 'undone' };
        case 'content_filter': await guild.setExplicitContentFilter(u.value, UNDO_REASON); return { status: 'undone' };
        case 'default_notifications': await guild.setDefaultMessageNotifications(u.value, UNDO_REASON); return { status: 'undone' };
        case 'welcome_screen': {
            const b = u.before || {};
            await guild.editWelcomeScreen({ enabled: !!b.enabled, description: b.description ?? null,
                welcomeChannels: (b.channels || []).filter(c => guild.channels.cache.has(c.channelId)).map(c => ({ channel: c.channelId, description: c.description, ...(c.emoji ? { emoji: c.emoji } : {}) })) });
            return { status: 'undone' };
        }
        case 'automod_mentions':
        case 'automod_spam':
        case 'automod_slurs': {
            const rule = await guild.autoModerationRules.fetch(u.ruleId).catch(() => null);
            if (!rule) return { status: 'gone', note: 'The rule was deleted since' };
            await rule.delete(UNDO_REASON);
            return { status: 'undone' };
        }
        case 'build_channel': {
            const ch = guild.channels.cache.get(u.channelId);
            if (!ch) return { status: 'gone' };
            if (!isEmptyChannel(ch)) return { status: 'kept', note: `#${ch.name} has messages now, so it was kept` };
            await ch.delete(UNDO_REASON);
            return { status: 'undone' };
        }
        case 'build_role': {
            const role = guild.roles.cache.get(u.roleId);
            if (!role) return { status: 'gone' };
            if (role.members.size) return { status: 'kept', note: `${role.name} has members now, so it was kept` };
            await role.delete(UNDO_REASON);
            return { status: 'undone' };
        }
        default:
            return { status: 'kept', note: `Nothing to undo for ${item.kind}` };
    }
}

// ── runs ───────────────────────────────────────────────────────────────────

async function insertRun(db, { guildId, kind, by, backupId, items, summary }) {
    const [res] = await db.execute('INSERT INTO server_tuneup_runs (guild_id, kind, created_by, backup_id, items, summary) VALUES (?, ?, ?, ?, ?, ?)',
        [String(guildId), kind, by ? String(by) : null, backupId ?? null, JSON.stringify(items), summary ? JSON.stringify(summary) : null]);
    return res.insertId;
}

export function rowToRun(r) {
    const items = parse(r.items, []);
    return {
        id: Number(r.id), kind: r.kind, createdBy: r.created_by, backupId: r.backup_id ? Number(r.backup_id) : null,
        createdAt: r.created_at, undoneAt: r.undone_at || null, undoneBy: r.undone_by || null,
        summary: parse(r.summary, null), items, undoItems: parse(r.undo_items, null),
        applied: items.filter(i => i.status === 'applied').length,
    };
}

export async function listRuns(db, guildId, limit = MAX_RUNS_LISTED) {
    const [rows] = await db.query('SELECT * FROM server_tuneup_runs WHERE guild_id = ? ORDER BY id DESC LIMIT ?', [String(guildId), Number(limit)]);
    return rows.map(rowToRun);
}

/** The things an item changed, for "a newer run touched the same thing" checks. */
export function itemTargets(item) {
    const u = item.undo || {};
    const out = [];
    if (u.channelId) out.push(`c:${u.channelId}`);
    if (u.roleId) out.push(`r:${u.roleId}`);
    for (const m of u.moves || []) out.push(`c:${m.channelId}`);
    if (['verification_level', 'content_filter', 'default_notifications', 'welcome_screen'].includes(item.kind)) out.push(`s:${item.kind}`);
    return out;
}

/** A newer, not undone run that changed something this run also changed: undo that one first. */
export function blockingRun(run, newer) {
    const mine = new Set(run.items.filter(i => i.status === 'applied').flatMap(itemTargets));
    for (const n of newer) {
        if (n.undoneAt || n.id <= run.id) continue;
        if (n.items.filter(i => i.status === 'applied').flatMap(itemTargets).some(t => mine.has(t))) return n;
    }
    return null;
}

async function runItems(guild, list, ctx) {
    for (const f of list) {
        try {
            const undo = await applyOne(guild, f, ctx);
            ctx.items.push({ id: f.id, kind: f.kind, title: f.title, status: 'applied', undo });
        } catch (err) {
            ctx.items.push({ id: f.id, kind: f.kind, title: f.title, status: 'failed', error: String(err.message || err).slice(0, 300) });
        }
    }
}

export async function applyFindings(guild, { db, selected = [], by = null, byOwner = false, scanFn = scan, backupFn = saveBackupRow } = {}) {
    const fresh = await scanFn(guild, { db });
    const byId = new Map(fresh.findings.map(f => [f.id, f]));
    const toApply = [];
    const skipped = [];
    for (const s of selected) {
        const f = byId.get(s.id);
        if (!f) { skipped.push({ id: s.id, status: 'skipped', error: 'No longer suggested: it was fixed or changed since the scan' }); continue; }
        if (s.fp && s.fp !== f.fp) { skipped.push({ id: f.id, kind: f.kind, title: f.title, status: 'skipped', error: 'It changed since you looked. Scan again to see it as it is now.' }); continue; }
        if (f.blocked) { skipped.push({ id: f.id, kind: f.kind, title: f.title, status: 'skipped', error: f.blocked }); continue; }
        if (f.ownerOnly && !byOwner) { skipped.push({ id: f.id, kind: f.kind, title: f.title, status: 'skipped', error: 'Only the server owner can apply this one' }); continue; }
        toApply.push(f);
    }
    if (!toApply.length) return { runId: null, backupId: null, items: skipped };
    let backupId;
    try { backupId = await backupFn(db, guild, by); }
    catch (err) {
        logger.warn(`[TuneUp] backup before tune-up failed for ${guild.id}: ${err.message}`);
        throw new Error('The backup taken before any change failed, so nothing was changed. Try again in a minute.');
    }
    const ctx = { items: [], categories: new Map() };
    await runItems(guild, toApply, ctx);
    const items = [...ctx.items, ...skipped];
    const applied = ctx.items.filter(i => i.status === 'applied' && i.kind !== 'create_category').length;
    const runId = await insertRun(db, { guildId: guild.id, kind: 'tuneup', by, backupId, items, summary: { applied, failed: ctx.items.filter(i => i.status === 'failed').length, skipped: skipped.length } });
    void logFeatureEvent(() => guild, 'system.tuneUpApplied', () => ({
        title: 'Server tune-up applied',
        description: ctx.items.filter(i => i.status === 'applied' && i.kind !== 'create_category').map(i => `• ${i.title}`).join('\n').slice(0, 3500) || 'Nothing changed',
        fields: [['By', userLabel(by)], ['Backup', `#${backupId}`], ['Undo', 'Dashboard → Server tune-up → History']],
    }));
    return { runId, backupId, items };
}

export async function applyBuild(guild, { db, plan, by = null, backupFn = saveBackupRow } = {}) {
    if (!plan?.create?.length) return { runId: null, backupId: null, items: [] };
    let backupId;
    try { backupId = await backupFn(db, guild, by); }
    catch (err) { throw new Error('The backup taken before building failed, so nothing was built. Try again in a minute.'); }
    const items = [];
    const roleIds = new Map();       // plan role key -> id (made now, or existing)
    const catIds = new Map();
    for (const r of plan.existingRoles || []) roleIds.set(r.key, r.id);
    for (const c of plan.existingCategories || []) catIds.set(c.key, c.id);
    const everyoneId = guild.roles.everyone.id;
    const overwritesFor = (access) => {
        const staff = (access?.staff || []).map(k => roleIds.get(k)).filter(Boolean);
        if (access?.mode === 'staff') return [{ id: everyoneId, deny: [PermissionFlagsBits.ViewChannel] }, ...staff.map(id => ({ id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages] }))];
        if (access?.mode === 'readonly') return [{ id: everyoneId, deny: [PermissionFlagsBits.SendMessages, PermissionFlagsBits.CreatePublicThreads, PermissionFlagsBits.CreatePrivateThreads] }, ...staff.map(id => ({ id, allow: [PermissionFlagsBits.SendMessages] }))];
        return [];
    };
    const TYPE = { text: ChannelType.GuildText, voice: ChannelType.GuildVoice, forum: ChannelType.GuildForum, announcement: ChannelType.GuildAnnouncement, stage: ChannelType.GuildStageVoice };
    for (const step of plan.create) {
        try {
            if (step.type === 'role') {
                const role = await guild.roles.create({ name: step.name, color: step.color || 0, hoist: !!step.hoist, mentionable: !!step.mentionable, permissions: BigInt(step.permissions || 0), reason: REASON });
                roleIds.set(step.key, role.id);
                items.push({ id: `build_role:${role.id}`, kind: 'build_role', title: `Made the role ${step.name}`, status: 'applied', undo: { roleId: role.id } });
            } else if (step.type === 'category') {
                const cat = await guild.channels.create({ name: step.name, type: ChannelType.GuildCategory, permissionOverwrites: overwritesFor(step.access), reason: REASON });
                catIds.set(step.key, cat.id);
                items.push({ id: `build_category:${cat.id}`, kind: 'build_category', title: `Made the category ${step.name}`, status: 'applied', undo: { channelId: cat.id } });
            } else {
                let kind = TYPE[step.channelType] ?? ChannelType.GuildText;
                // Announcement and forum channels need a community server; fall back to text there.
                if ((kind === ChannelType.GuildAnnouncement || kind === ChannelType.GuildForum || kind === ChannelType.GuildStageVoice) && !(guild.features || []).includes('COMMUNITY')) kind = kind === ChannelType.GuildStageVoice ? ChannelType.GuildVoice : ChannelType.GuildText;
                const ch = await guild.channels.create({
                    name: step.name, type: kind, parent: step.category ? catIds.get(step.category) : undefined,
                    ...(step.topic && kind !== ChannelType.GuildVoice && kind !== ChannelType.GuildStageVoice ? { topic: step.channelType === 'forum' && kind === ChannelType.GuildText ? step.topic.replace(/, one post each$/, '') : step.topic } : {}),
                    permissionOverwrites: overwritesFor(step.access), reason: REASON,
                });
                items.push({ id: `build_channel:${ch.id}`, kind: 'build_channel', title: `Made #${step.name}`, status: 'applied', undo: { channelId: ch.id } });
            }
        } catch (err) {
            items.push({ id: `build:${step.key}`, kind: `build_${step.type === 'role' ? 'role' : step.type === 'category' ? 'category' : 'channel'}`, title: `Make ${step.name}`, status: 'failed', error: String(err.message || err).slice(0, 300) });
        }
    }
    const applied = items.filter(i => i.status === 'applied').length;
    const runId = await insertRun(db, { guildId: guild.id, kind: 'build', by, backupId, items, summary: { applied, failed: items.length - applied, layout: plan.layoutName || null } });
    void logFeatureEvent(() => guild, 'system.tuneUpApplied', () => ({
        title: `Server layout built${plan.layoutName ? `: ${plan.layoutName}` : ''}`,
        description: items.filter(i => i.status === 'applied').map(i => `• ${i.title}`).join('\n').slice(0, 3500) || 'Nothing made',
        fields: [['By', userLabel(by)], ['Backup', `#${backupId}`], ['Undo', 'Dashboard → Server tune-up → History']],
    }));
    return { runId, backupId, items };
}

export async function undoRun(guild, { db, runId, by = null } = {}) {
    const [[row]] = await db.query('SELECT * FROM server_tuneup_runs WHERE id = ? AND guild_id = ?', [Number(runId), String(guild.id)]);
    if (!row) { const e = new Error('No such run on this server'); e.status = 404; throw e; }
    const run = rowToRun(row);
    if (run.undoneAt) { const e = new Error('That run was already undone'); e.status = 409; throw e; }
    const [newerRows] = await db.query('SELECT * FROM server_tuneup_runs WHERE guild_id = ? AND id > ? AND undone_at IS NULL', [String(guild.id), run.id]);
    const blocker = blockingRun(run, newerRows.map(rowToRun));
    if (blocker) { const e = new Error(`A newer run (#${blocker.id}) changed some of the same things. Undo that one first.`); e.status = 409; throw e; }
    // Claim the run first, so two clicks cannot undo it twice.
    const [claim] = await db.execute('UPDATE server_tuneup_runs SET undone_at = CURRENT_TIMESTAMP, undone_by = ? WHERE id = ? AND undone_at IS NULL', [by ? String(by) : null, run.id]);
    if (!claim.affectedRows) { const e = new Error('That run was already undone'); e.status = 409; throw e; }
    const results = [];
    for (const item of [...run.items].reverse()) {
        if (item.status !== 'applied') continue;
        try { results.push({ id: item.id, title: item.title, ...(await undoOne(guild, item)) }); }
        catch (err) { results.push({ id: item.id, title: item.title, status: 'failed', note: String(err.message || err).slice(0, 300) }); }
    }
    await db.execute('UPDATE server_tuneup_runs SET undo_items = ? WHERE id = ?', [JSON.stringify(results), run.id]);
    void logFeatureEvent(() => guild, 'system.tuneUpUndone', () => ({
        title: `Server tune-up #${run.id} undone`,
        description: results.map(r => `• ${r.title}: ${r.status}${r.note ? ` (${r.note})` : ''}`).join('\n').slice(0, 3500) || 'Nothing to undo',
        fields: [['By', userLabel(by)]],
    }));
    return { runId: run.id, results };
}

export default { applyFindings, applyBuild, undoRun, listRuns, applyOne, undoOne, exactOverwrite, undoPermissions, blockingRun, itemTargets };
