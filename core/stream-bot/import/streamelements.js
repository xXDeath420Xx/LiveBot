/*
 * Stream bot import: StreamElements (Wave H, gap #24). The page accepts the JSON StreamElements' own API returns when the
 * streamer saves it with their own StreamElements sign-in, and a loyalty CSV. CertiFried never signs in to StreamElements, never
 * calls its API and never keeps its JWT (a token in the file is stripped before anything is read; import/secrets.js).
 *
 *   isStreamElements(obj)       any of the shapes below
 *   parseStreamElements(obj)    → bundle (source 'streamelements')
 *   parseLoyaltyCsv(text)       → bundle with only viewers (username, points, watch minutes or hours)
 *
 * Accepted (one file each, or together as { streamelements: { commands, timers, points, watchtime, quotes } }):
 *   GET /kappa/v2/bot/commands/:channel         [{ _id, command, reply, aliases[], keywords[], cooldown: { user, global },
 *                                                  accessLevel, enabled, enabledOnline, enabledOffline, type, cost }]
 *   GET /kappa/v2/bot/timers/:channel           [{ _id, name, enabled, chatLines, messages[], interval: { online, offline },
 *                                                  onlineEnabled, offlineEnabled }]
 *   GET /kappa/v2/points/:channel/alltime|top   { _total, users: [{ username, points }] }
 *   GET /kappa/v2/points/:channel/watchtime     { _total, users: [{ username, minutes }] }
 *   quotes                                      [{ _id, quote | message | text, author | createdBy, game, createdAt }]
 *
 * accessLevel: 100 everyone, 250 subscriber, 300 regular, 400 VIP, 500 moderator, 1000 super moderator, 1500 broadcaster.
 * type (say, mention, reply, whisper) and enabledOnline / enabledOffline are the command options "How it answers" and "When it works"
 * here (services/certifried-bot/command-options.js); a command that is off in both is imported as off.
 * Points and watch time go to Viewers by name (apply.js importViewersByLogin). They replace what an earlier import of the same
 * viewer added instead of adding to it (core/stream-bot/viewers/store.js importRows keeps the imported part apart), so
 * importing the same file twice never doubles anyone's points. A YouTube viewer is given no points.
 */
import { translateStreamElements } from './variables.js';
import { emptyBundle, commandEntry, str, num, list, loyaltyViewers, loyaltyCsvRows } from './bot-common.js';

export function seRoles(level) {
    const n = num(level, 100);
    if (n >= 1500) return { roles: ['broadcaster'], notes: [] };
    if (n >= 500) return { roles: ['moderator'], notes: n >= 1000 ? ['StreamElements super moderators became moderators'] : [] };
    if (n >= 400) return { roles: ['vip'], notes: [] };
    if (n >= 300) return { roles: ['moderator', 'vip'], notes: [], regulars: true };
    if (n >= 250) return { roles: ['subscriber'], notes: [] };
    return { roles: [], notes: [] };
}

const isCmd = (c) => c && typeof c === 'object' && typeof c.command === 'string' && typeof c.reply === 'string';
const optionsOf = (c) => {
    const reply = ['mention', 'reply', 'whisper'].includes(c.type) ? c.type : 'plain';
    const when = c.enabledOnline === false ? 'offline' : c.enabledOffline === false ? 'live' : 'any';
    return reply === 'plain' && when === 'any' ? null : { reply, when };
};
const isTimer = (t) => t && typeof t === 'object' && Array.isArray(t.messages) && t.interval && typeof t.interval === 'object';
const isQuote = (q) => q && typeof q === 'object' && typeof (q.quote ?? q.message ?? q.text) === 'string' && !('command' in q);
const isUsers = (o) => o && typeof o === 'object' && Array.isArray(o.users) && o.users.some((u) => u && typeof u.username === 'string' && ('points' in u || 'minutes' in u));

function parts(obj) {
    if (Array.isArray(obj)) {
        if (obj.some(isCmd)) return { commands: obj };
        if (obj.some(isTimer)) return { timers: obj };
        if (obj.some(isQuote)) return { quotes: obj };
        return {};
    }
    if (!obj || typeof obj !== 'object') return {};
    const o = obj.streamelements && typeof obj.streamelements === 'object' ? obj.streamelements : obj;
    if (isUsers(o)) return { users: [o] };
    const out = {};
    if (list(o.commands).some(isCmd)) out.commands = o.commands;
    if (list(o.timers).some(isTimer)) out.timers = o.timers;
    const q = Array.isArray(o.quotes) ? o.quotes : list(o.quotes?.docs);
    if (q.some(isQuote)) out.quotes = q;
    const users = [o.points, o.alltime, o.top, o.watchtime].filter(isUsers);
    if (users.length) out.users = users;
    return out;
}

export function isStreamElements(obj) {
    const p = parts(obj);
    return !!(p.commands || p.timers || p.quotes || p.users);
}

export function parseStreamElements(obj, { platform = 'twitch' } = {}) {
    const p = parts(obj);
    const bundle = emptyBundle('streamelements', 'api-json');
    for (const c of list(p.commands)) {
        if (!isCmd(c)) continue;
        const r = seRoles(c.accessLevel);
        const notes = [...r.notes];
        const gaps = [];
        if (list(c.keywords).length) notes.push(`Its keywords (${list(c.keywords).slice(0, 5).map((k) => str(k, 30)).join(', ')}) were not kept: it answers to its command name`);
        if (num(c.cost, 0) > 0) gaps.push({ gap: 'currency.cost', detail: `StreamElements cost ${num(c.cost, 0)} points` });
        const never = c.enabledOnline === false && c.enabledOffline === false;
        const e = commandEntry({
            sourceId: c._id || c.command, name: c.command, aliases: list(c.aliases), reply: c.reply, enabled: c.enabled !== false && !never, roles: r.roles, regulars: !!r.regulars, options: never ? null : optionsOf(c),
            cooldown: { global: num(c.cooldown?.global, 0), user: num(c.cooldown?.user, 0) }, uses: c.count ?? null, notes, gaps, translate: translateStreamElements, updatedAt: c.updatedAt,
        });
        if (!e) { bundle.dropped.push({ category: 'commands', name: str(c.command, 100), reason: 'Its name has a space or is empty, so it cannot be a chat command' }); continue; }
        bundle.commands.push(e.entry);
        bundle.counters.push(...e.counters);
    }
    for (const t of list(p.timers)) {
        if (!isTimer(t)) continue;
        const msgs = list(t.messages).map((m) => translateStreamElements(typeof m === 'string' ? m : String(m?.message ?? m?.text ?? '')));
        const texts = msgs.map((m) => str(m.text, 500)).filter(Boolean).slice(0, 10);
        const onlineOn = t.onlineEnabled !== false;
        const offlineOn = t.offlineEnabled === true;
        const minutes = Math.max(1, Math.round(num(onlineOn ? t.interval.online : t.interval.offline, 15)));
        const notes = msgs.flatMap((m) => m.changes);
        if (onlineOn && offlineOn && num(t.interval.offline, minutes) !== minutes) notes.push(`Its offline interval (${num(t.interval.offline, 0)} minutes) was not kept`);
        const actions = texts.length === 1
            ? [{ type: 'chat.send', platform: 'event', text: texts[0] }]
            : texts.length ? [{ type: 'random', branches: texts.map((text) => ({ actions: [{ type: 'chat.send', platform: 'event', text }] })) }] : [];
        bundle.timers.push({
            sourceId: String(t._id || t.name), name: str(t.name || 'Timer', 100), enabled: t.enabled !== false, intervalSeconds: minutes * 60,
            chatLines: Math.max(0, num(t.chatLines, 0)), liveOnly: onlineOn && !offlineOn, actions, inTurn: texts.length > 1, gaps: [], notes, vars: [...new Set(msgs.flatMap((m) => m.unsupported))],
        });
    }
    let qn = 0;
    for (const q of list(p.quotes)) {
        if (!isQuote(q)) continue;
        qn++;
        bundle.quotes.push({ sourceId: String(q._id ?? q.id ?? q.quoteId ?? qn), text: str(q.quote ?? q.message ?? q.text, 500), author: str(q.author ?? q.username ?? '', 100) || null,
            game: str(q.game ?? q.category ?? '', 100) || null, createdAt: q.createdAt || null });
    }
    const rows = [];
    for (const u of list(p.users)) {
        for (const x of list(u.users)) {
            if (!x || typeof x.username !== 'string') continue;
            rows.push({ platform, login: x.username, name: x.displayName || null,
                points: 'points' in x ? x.points : null, watchMinutes: 'minutes' in x ? x.minutes : null });
        }
    }
    bundle.viewers = loyaltyViewers(rows, ['StreamElements keeps names, not account ids: CertiFried matches the names to viewers it already knows and asks Twitch for the rest']);
    return bundle;
}

/** A loyalty CSV (username, points, watch minutes or hours) as a StreamElements bundle. */
export function parseLoyaltyCsv(text, { source = 'streamelements' } = {}) {
    const bundle = emptyBundle(source, 'csv');
    bundle.viewers = loyaltyViewers(loyaltyCsvRows(text), ['The file has names, not account ids: CertiFried matches the names to viewers it already knows and asks Twitch for the rest']);
    return bundle;
}

export default { isStreamElements, parseStreamElements, parseLoyaltyCsv, seRoles };
