/*
 * Permission drift (2026-11-22): what the features a server turned on need from the bot, compared with what the bot
 * can actually do there. Pure; core/perm-drift.js collects the needs from the database and the bot's state from
 * Discord, and stores the result.
 *
 * A need is one of
 *   { kind: 'channel', id, feature, perms: [...] }   a configured log, alert or feed channel
 *   { kind: 'role', id, feature }                    a role the bot must give or take (verification, rewards, ...)
 *   { kind: 'guild', feature, perms: [...] }         server-wide permissions (Ban Members for anti-nuke, ...)
 *   { kind: 'setup', key, feature, text, fix }      a feature that is on but not set up (logging with no channel, ...);
 *                                                    passed through as a quiet problem (dashboard only, never posted)
 * and a problem is { key, feature, text, fix }. `key` is stable across runs, so a problem that was already there
 * yesterday is not announced again (newProblems).
 */

export const PERM_LABEL = Object.freeze({
    ViewChannel: 'View Channel', SendMessages: 'Send Messages', EmbedLinks: 'Embed Links', AttachFiles: 'Attach Files',
    ReadMessageHistory: 'Read Message History', ManageMessages: 'Manage Messages', ManageRoles: 'Manage Roles',
    ManageChannels: 'Manage Channels', ManageWebhooks: 'Manage Webhooks', BanMembers: 'Ban Members', KickMembers: 'Kick Members',
    ModerateMembers: 'Timeout Members', ViewAuditLog: 'View Audit Log', ManageGuild: 'Manage Server', SendMessagesInThreads: 'Send Messages in Threads',
});
const label = (p) => PERM_LABEL[p] || p;

export const CHANNEL_PERMS = Object.freeze(['ViewChannel', 'SendMessages', 'EmbedLinks']);

/**
 * @param {object[]} needs
 * @param {{ has:(perm:string)=>boolean,                     server-wide permission of the bot
 *           channel:(id:string)=>({ name:string, has:(perm:string)=>boolean }|null),
 *           role:(id:string)=>({ name:string, position:number, managed:boolean }|null),
 *           botTop:number, botRoleName?:string }} bot
 * @returns {{ key:string, feature:string, text:string, fix:string }[]}
 */
export function findProblems(needs, bot) {
    const out = new Map();
    const add = (p) => { if (!out.has(p.key)) out.set(p.key, p); };
    const roleFeatures = new Map();
    for (const n of needs || []) {
        if (!n) continue;
        if (n.kind === 'setup') {
            // Something the server turned on is not configured (no log channel, no announcement channel). Shown on the
            // dashboard banner only (quiet: never announced in the server).
            if (n.key) add({ key: String(n.key), feature: n.feature, text: n.text, fix: n.fix, quiet: true });
        } else if (n.kind === 'guild') {
            for (const perm of n.perms || []) {
                if (!bot.has(perm)) add({ key: `guild:${perm}`, feature: n.feature, text: `The bot is missing **${label(perm)}**, which ${n.feature} needs.`, fix: `Give the bot's role ${label(perm)} in Server Settings, Roles.` });
            }
        } else if (n.kind === 'channel') {
            if (!n.id) continue;
            const ch = bot.channel(String(n.id));
            if (!ch) { add({ key: `channel:${n.id}:missing`, feature: n.feature, text: `The ${n.feature} channel no longer exists (<#${n.id}>).`, fix: `Pick another channel for ${n.feature}.` }); continue; }
            const missing = (n.perms || CHANNEL_PERMS).filter((perm) => !ch.has(perm));
            if (missing.length) {
                add({ key: `channel:${n.id}:${missing.join('+')}`, feature: n.feature,
                    text: `The bot cannot ${missing.map(label).join(', ')} in <#${n.id}> (#${ch.name}), the ${n.feature} channel.`,
                    fix: `Allow ${missing.map(label).join(', ')} for the bot in that channel's permissions (check the category and its overwrites too).` });
            }
        } else if (n.kind === 'role') {
            if (!n.id) continue;
            const list = roleFeatures.get(String(n.id)) || [];
            if (!list.includes(n.feature)) list.push(n.feature);
            roleFeatures.set(String(n.id), list);
        }
    }
    if (roleFeatures.size && !bot.has('ManageRoles')) {
        const features = [...new Set([...roleFeatures.values()].flat())];
        add({ key: 'guild:ManageRoles', feature: features.join(', '), text: `The bot is missing **Manage Roles**, which ${features.join(', ')} need${features.length === 1 ? 's' : ''}.`, fix: 'Give the bot\'s role Manage Roles in Server Settings, Roles.' });
    }
    for (const [id, features] of roleFeatures) {
        const role = bot.role(id);
        const f = features.join(', ');
        if (!role) { add({ key: `role:${id}:missing`, feature: f, text: `A role ${f} uses no longer exists (${id}).`, fix: `Pick another role for ${f}.` }); continue; }
        if (role.managed) { add({ key: `role:${id}:managed`, feature: f, text: `@${role.name} (used by ${f}) belongs to an integration, so no bot can give it.`, fix: `Pick a normal role for ${f}.` }); continue; }
        if (role.position >= bot.botTop) {
            add({ key: `role:${id}:above`, feature: f, text: `@${role.name} (used by ${f}) is at or above the bot's highest role${bot.botRoleName ? ` @${bot.botRoleName}` : ''}, so the bot cannot give or remove it.`,
                fix: 'Drag the bot\'s role above it in Server Settings, Roles.' });
        }
    }
    return [...out.values()];
}

/** Problems whose key was not in the previous run. Pure. */
export function newProblems(problems, previousKeys = []) {
    const prev = new Set(previousKeys || []);
    return (problems || []).filter((p) => !prev.has(p.key));
}

/** Snowflakes in a stored list: JSON array, comma or space separated text. Pure. */
export function idsIn(value) {
    if (value === null || value === undefined) return [];
    return [...new Set(String(Array.isArray(value) ? value.join(',') : value).match(/\d{17,20}/g) || [])];
}

export default { findProblems, newProblems, idsIn, PERM_LABEL, CHANNEL_PERMS };
