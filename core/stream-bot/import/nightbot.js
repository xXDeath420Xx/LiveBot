/*
 * Stream bot import: Nightbot (Wave H, gap #24). Nightbot has no export button, so the page accepts the JSON Nightbot's own API
 * returns when the streamer saves it with their own Nightbot sign-in. CertiFried never signs in to Nightbot or calls its API.
 *
 *   isNightbot(obj)             any of the shapes below
 *   parseNightbot(obj)          → bundle (same shape as firebot.js / streamerbot.js; source 'nightbot')
 *
 * Accepted (one file each, or together as { nightbot: { commands, timers, regulars } }):
 *   GET /1/commands  { _total, status, commands: [{ _id, name, message, coolDown, userLevel, count, alias? }] }
 *   GET /1/timers    { _total, status, timers: [{ _id, name, message, interval: '<cron>', lines, enabled }] }
 *   GET /1/regulars  { _total, status, regulars: [{ _id, name, displayName, provider }] }
 *
 * userLevel: everyone, regular, subscriber, twitch_vip, moderator, owner. "Regular" has no Twitch role: the command becomes an
 * automation for moderators and VIPs, and the regulars list itself becomes the viewer group "regulars" (wave 4 groups), so the
 * streamer can add an "In a group" condition. Nightbot cooldowns are per channel ("global").
 */
import { translateNightbot } from './variables.js';
import { emptyBundle, commandEntry, cronMinutes, str, num, list } from './bot-common.js';

export const NIGHTBOT_LEVELS = Object.freeze({
    everyone: [], subscriber: ['subscriber'], twitch_vip: ['vip'], vip: ['vip'], regular: ['moderator', 'vip'], moderator: ['moderator'], owner: ['broadcaster'], admin: ['broadcaster'],
});

const isCmd = (c) => c && typeof c === 'object' && typeof c.name === 'string' && typeof c.message === 'string' && ('coolDown' in c || 'userLevel' in c);
const isTimer = (t) => t && typeof t === 'object' && typeof t.message === 'string' && typeof t.interval === 'string';
const isRegular = (r) => r && typeof r === 'object' && typeof r.name === 'string' && ('provider' in r || 'displayName' in r);

export function isNightbot(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    const o = obj.nightbot && typeof obj.nightbot === 'object' ? obj.nightbot : obj;
    return list(o.commands).some(isCmd) || list(o.timers).some(isTimer) || list(o.regulars).some(isRegular);
}

export function parseNightbot(obj) {
    const o = obj?.nightbot && typeof obj.nightbot === 'object' ? obj.nightbot : (obj || {});
    const bundle = emptyBundle('nightbot', 'api-json');
    for (const c of list(o.commands)) {
        if (!isCmd(c)) continue;
        const level = String(c.userLevel || 'everyone').toLowerCase();
        const roles = NIGHTBOT_LEVELS[level] ?? [];
        const notes = [];
        if (level === 'regular') notes.push('Nightbot regulars have no Twitch role: moderators and VIPs may use it here. Add an "In a group: regulars" condition to keep it to your regulars');
        if (!Object.hasOwn(NIGHTBOT_LEVELS, level)) notes.push(`Nightbot's "${str(level, 30)}" level was not kept: everyone may use it`);
        if (c.alias) notes.push(`In Nightbot it also ran ${str(c.alias, 60)}; that link was not kept`);
        const e = commandEntry({
            sourceId: c._id || c.name, name: c.name, reply: c.message, enabled: true, roles, cooldown: { global: num(c.coolDown, 0) },
            uses: c.count ?? null, notes, translate: translateNightbot, updatedAt: c.updatedAt,
        });
        if (!e) { bundle.dropped.push({ category: 'commands', name: str(c.name, 100), reason: 'Its name has a space or is empty, so it cannot be a chat command' }); continue; }
        bundle.commands.push(e.entry);
        bundle.counters.push(...e.counters);
    }
    for (const t of list(o.timers)) {
        if (!isTimer(t)) continue;
        const minutes = cronMinutes(t.interval);
        const tr = translateNightbot(String(t.message || ''));
        const notes = [...tr.changes];
        if (minutes == null) notes.push(`Nightbot's schedule "${str(t.interval, 40)}" became every 15 minutes`);
        const text = str(tr.text, 2000);
        bundle.timers.push({
            sourceId: String(t._id || t.name), name: str(t.name || 'Timer', 100), enabled: t.enabled !== false,
            intervalSeconds: (minutes ?? 15) * 60, chatLines: Math.max(0, num(t.lines, 0)), liveOnly: false,
            actions: text ? [{ type: 'chat.send', platform: 'event', text }] : [], gaps: [], notes, vars: tr.unsupported,
        });
    }
    for (const r of list(o.regulars)) {
        if (!isRegular(r)) continue;
        const provider = String(r.provider || 'twitch').toLowerCase();
        bundle.regulars.push({ platform: ['twitch', 'youtube'].includes(provider) ? provider : 'twitch', login: str(r.name, 40).toLowerCase(), name: str(r.displayName || r.name, 100) });
    }
    return bundle;
}

export default { isNightbot, parseNightbot, NIGHTBOT_LEVELS };
