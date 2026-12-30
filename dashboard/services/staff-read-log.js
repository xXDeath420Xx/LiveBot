/*
 * A line in a server's own log when CertiFried staff read what its members wrote (29 December 2026).
 *
 * Two people can open the dashboard of every server (isSuperAdmin; /privacy names them). What they change is posted to that
 * server's log by server.js; what they only read was not. Opening Message lookup, Modmail, a ticket or a transcript of a server
 * they do not run themselves is now posted there too, under the same setting as their changes: Logging, Dashboard changes,
 * CertiFried staff. One post a minute after the first page: what was opened, never what it said. No ping, no direct message.
 */
import { logFeatureEvent as featureLog } from '../../core/feature-log.js';
import logger from '../../utils/logger.js';

/** Whether this person runs the server themselves: its owner, or Administrator / Manage Server there (from their sign-in). */
export function managesGuild(user, guildId) {
    const entry = (user?.guilds || []).find((g) => g.id === guildId);
    if (!entry) return false;
    try { return !!entry.owner || (BigInt(entry.permissions || 0) & 0x28n) !== 0n; } catch { return !!entry.owner; }
}

const PAGES = new Map([['message-lookup', 'Message lookup'], ['modmail', 'Modmail']]);
const READS = [
    [/^\/api\/guilds\/(?<guild>\d{17,20})\/message-lookup\/?$/i, () => 'A stored message'],
    [/^\/api\/guilds\/(?<guild>\d{17,20})\/modmail\/threads\/(?<id>\d+)\/(?:messages|transcript)\/?$/i, (id) => `Modmail conversation ${id}`],
    [/^\/api\/guilds\/(?<guild>\d{17,20})\/tickets\/(?<id>\d+)\/?$/i, (id) => `Ticket ${id}`],
    [/^\/transcripts\/(?<guild>\d{17,20})\/modmail\/(?<id>\d+)\/?$/i, (id) => `Transcript of Modmail conversation ${id}`],
    [/^\/transcripts\/(?<guild>\d{17,20})\/ticket\/(?<id>\d+)\/?$/i, (id) => `Transcript of ticket ${id}`],
    [/^\/transcripts\/transcript-(?<id>\d+)-(?<guild>\d{17,20})\.html$/i, (id) => `Transcript of ticket ${id}`],
];

/** What an address opens, when that is something members wrote: { guildId, what }, or null. */
export function privateRead(url) {
    let u; try { u = new URL(String(url), 'http://site'); } catch { return null; }
    const page = u.pathname.match(/^\/manage\/(\d{17,20})\/?$/i);
    if (page) { const what = PAGES.get(u.searchParams.get('page')); return what ? { guildId: page[1], what } : null; }
    for (const [re, what] of READS) {
        const m = u.pathname.match(re);
        if (m) return { guildId: m.groups.guild, what: what(m.groups.id) };
    }
    return null;
}

export function staffReadLog({ logFeatureEvent = featureLog, waitMs = 60_000, later = setTimeout } = {}) {
    const waiting = new Map();   // `${guildId}:${userId}` -> { guild, user, items: Map<what, times> }
    const post = (key) => {
        const { guild, user, items } = waiting.get(key);
        waiting.delete(key);
        void logFeatureEvent(() => guild, 'http.staffAction', () => ({
            title: 'CertiFried staff opened stored content',
            description: [...items].map(([what, times]) => `• ${what}${times > 1 ? ` ×${times}` : ''}`).join('\n'),
            // Their name, not a mention: this post must not ping anybody.
            fields: [['By', `${user.username} (${user.id})`], ['Where', 'Web dashboard']],
            footer: 'Who can do this, and what for: certifriedmultitool.com/privacy',
        }));
    };
    return function staffReads(req, res, next) {
        const read = req.method === 'GET' && !req.cfShadow ? privateRead(req.originalUrl) : null;
        if (!read) return next();
        res.on('finish', () => {
            try {
                // The admin check sets both, so a member who opens the transcript of their own ticket has neither.
                const guild = req.guildObject;
                if (!req.isSuperAdmin || guild?.id !== read.guildId || managesGuild(req.user, guild.id)) return;
                if ((res.statusCode < 200 || res.statusCode > 299) && res.statusCode !== 304) return;   // nothing was shown
                const key = `${guild.id}:${req.user.id}`;
                if (!waiting.has(key)) {
                    waiting.set(key, { guild, user: { id: req.user.id, username: req.user.username }, items: new Map() });
                    later(post, waitMs, key)?.unref?.();
                }
                const { items } = waiting.get(key);
                items.set(read.what, (items.get(read.what) || 0) + 1);
            } catch (error) {
                logger.warn(`[StaffReadLog] ${error.message}`);
            }
        });
        next();
    };
}

export default { staffReadLog, privateRead, managesGuild };
