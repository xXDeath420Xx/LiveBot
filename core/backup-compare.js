/*
 * What changed in a server since a backup: the Compare button on the Backups page. Read-only and pure.
 *
 * Roles, categories and channels are compared by name. A channel the bot cannot see now, or could not see when the
 * backup was made (core/hidden-channels.js), has no name to compare: it is counted in `hidden` and never called deleted,
 * new or renamed.
 */
import { isHiddenChannel, isPlaceholderCopy } from './hidden-channels.js';

const CATEGORY = 4;

export function compareBackup(snapshot, guild) {
    const disc = snapshot.discord || snapshot;
    const diff = { roles: { added: [], removed: [], changed: [] }, categories: { added: [], removed: [] }, channels: { added: [], removed: [] }, settings: [], bans: { added: 0, removed: 0 }, emojis: { added: 0, removed: 0 }, hidden: 0, summary: {} };

    // Role diff
    const currentRoles = guild.roles.cache.filter(r => !r.managed && r.name !== '@everyone');
    const backupRoleNames = new Set((disc.roles || []).map(r => r.name));
    for (const r of disc.roles || []) {
        const current = currentRoles.find(cr => cr.name === r.name);
        if (!current) { diff.roles.removed.push(r.name); continue; }
        const changes = [];
        if (current.hexColor !== r.color) changes.push(`color: ${r.color} → ${current.hexColor}`);
        if (current.permissions.bitfield.toString() !== r.permissions) changes.push('permissions changed');
        if (current.hoist !== r.hoist) changes.push(`hoist: ${r.hoist} → ${current.hoist}`);
        if (changes.length) diff.roles.changed.push({ name: r.name, changes });
    }
    for (const r of currentRoles.values()) if (!backupRoleNames.has(r.name)) diff.roles.added.push(r.name);

    // Categories and channels. Threads are conversations, not structure: a backup does not hold them.
    const current = [...guild.channels.cache.values()].filter(c => !c.isThread?.());
    const saved = [...(disc.categories || []).map(c => ({ ...c, type: CATEGORY })), ...(disc.channels || [])];
    const hidden = new Set([
        ...current.filter(isHiddenChannel).map(c => String(c.id)),
        ...[...saved.filter(isPlaceholderCopy), ...(disc.hiddenChannels || [])].map(c => String(c.id)).filter(id => guild.channels.cache.has(id)),
    ]);
    const isCategory = (c) => Number(c.type) === CATEGORY;
    for (const [out, test] of [[diff.categories, isCategory], [diff.channels, c => !isCategory(c)]]) {
        const now = current.filter(c => test(c) && !hidden.has(String(c.id)));
        const then = saved.filter(c => test(c) && !hidden.has(String(c.id)) && !isPlaceholderCopy(c));
        const nowNames = new Set(now.map(c => c.name));
        const thenNames = new Set(then.map(c => c.name));
        out.removed = then.filter(c => !nowNames.has(c.name)).map(c => c.name);
        out.added = now.filter(c => !thenNames.has(c.name)).map(c => c.name); // the page adds the # (H-809)
    }
    diff.hidden = hidden.size;

    // Settings diff
    if (disc.settings) {
        const s = disc.settings;
        if (s.verificationLevel !== undefined && s.verificationLevel !== guild.verificationLevel) diff.settings.push(`Verification level: ${s.verificationLevel} → ${guild.verificationLevel}`);
        if (s.explicitContentFilter !== undefined && s.explicitContentFilter !== guild.explicitContentFilter) diff.settings.push(`Content filter: ${s.explicitContentFilter} → ${guild.explicitContentFilter}`);
        if (s.name && s.name !== guild.name) diff.settings.push(`Server name: ${s.name} → ${guild.name}`);
    }

    // Emoji diff
    const backupEmojiNames = new Set((disc.emojis || []).map(e => e.name));
    const currentEmojiNames = new Set(guild.emojis.cache.filter(e => !e.managed).map(e => e.name));
    diff.emojis.removed = [...backupEmojiNames].filter(n => !currentEmojiNames.has(n)).length;
    diff.emojis.added = [...currentEmojiNames].filter(n => !backupEmojiNames.has(n)).length;

    const totalChanges = diff.roles.added.length + diff.roles.removed.length + diff.roles.changed.length +
        diff.categories.added.length + diff.categories.removed.length +
        diff.channels.added.length + diff.channels.removed.length +
        diff.settings.length + diff.emojis.added + diff.emojis.removed;
    diff.summary = { totalChanges, identical: totalChanges === 0, backupVersion: snapshot.version || '?', backupDate: snapshot.meta?.createdAt };
    return diff;
}
