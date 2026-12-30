/*
 * A stand-in server and database for moderation (core/member-actions.js): members with a rank and permissions, a mod log that keeps what
 * is posted, bans, cases with their numbers, and the change history of the dashboard. No MariaDB, no Discord.
 */
import { Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../../utils/db.js';
import configCache from '../../utils/configCache.js';

export const G = '100000000000000001';
export const BOT = '100000000000000002';
export const OWNER = '100000000000000010';
export const MOD = '100000000000000020';     // may time out, kick and ban; rank 20
export const MANAGER = '100000000000000021'; // Manage Server only; rank 20
export const HELPER = '100000000000000022';  // a bot-manager role at most: no Discord permission; rank 20
export const THEM = '100000000000000030';    // rank 5
export const PEER = '100000000000000031';    // rank 20
export const GONE = '100000000000000040';    // not in the server
const LOG = '200000000000000001';

/** cases: infractions. changes: dashboard_changes. rules: escalation_rules. aliases: /modreason. noNotes: migration 685 has not run. */
export const db = { cases: [], changes: [], rules: [], config: {}, aliases: {}, timers: [], last: 0, noNotes: false };

const COLUMNS = ['id', 'guild_id', 'user_id', 'moderator_id', 'type', 'reason', 'duration_minutes', 'created_at', 'expires_at', 'is_active', 'case_number'];
async function answer(sql, params = []) {
    const q = String(sql).replace(/\s+/g, ' ').replace(/`/g, '').trim();
    let m;
    if ((m = /^INSERT(?: IGNORE)? INTO dashboard_changes \((.+?)\)/.exec(q))) {
        const row = { id: db.changes.length + 1, reverted_at: null };
        m[1].split(',').forEach((c, i) => { row[c.trim()] = params[i]; });
        db.changes.push(row);
        return [{ insertId: row.id, affectedRows: 1 }, []];
    }
    if (/^SELECT .+ FROM dashboard_changes WHERE guild_id = \? AND id = \?/.test(q)) return [db.changes.filter((c) => c.id === Number(params[1])), []];
    if (/^UPDATE dashboard_changes SET reverted_at/.test(q)) { db.changes.find((c) => c.id === Number(params[2])).reverted_at = new Date(); return [{ affectedRows: 1 }, []]; }
    if (/^SELECT .+ FROM moderation_config/.test(q)) return [[{ guild_id: G, mod_log_channel_id: LOG, ...db.config }], []];
    if (/^SELECT .+ FROM escalation_rules/.test(q)) return [db.rules, []];
    if (/^SELECT full_reason FROM moderation_reason_aliases/.test(q)) return [db.aliases[params[1]] ? [{ full_reason: db.aliases[params[1]] }] : [], []];
    if (/^INSERT INTO timed_moderation/.test(q)) { db.timers.push({ id: db.timers.length + 1, seconds: params[3], executed: 0 }); return [{ insertId: db.timers.length, affectedRows: 1 }, []]; }
    if (/^UPDATE timed_moderation SET executed = 1/.test(q)) { const open = db.timers.filter((t) => !t.executed); open.forEach((t) => { t.executed = 1; }); return [{ affectedRows: open.length }, []]; }
    if (/^UPDATE timed_moderation SET expires_at/.test(q)) { db.timers.find((t) => t.id === params.at(-1)).seconds = params[0]; return [{ affectedRows: 1 }, []]; }
    if (/^SELECT .+ FROM timed_moderation/.test(q)) return [db.timers.filter((t) => !t.executed), []];
    if (/^SELECT COUNT\(\*\) AS n FROM infractions/.test(q)) return [[{ n: db.cases.filter((c) => c.user_id === params[1]).length }], []];
    if (/^SELECT .+ FROM infractions WHERE guild_id = \? AND id = \?/.test(q)) return [db.cases.filter((c) => c.id === params[1]).map((c) => ({ ...c })), []];
    if (/^SELECT .+ FROM infractions WHERE guild_id = \? AND user_id = \?/.test(q)) {
        const mine = db.cases.filter((c) => c.user_id === params[1] && !(c.type === 'Note' && q.includes("type <> 'Note'"))).sort((a, b) => b.id - a.id);
        return [mine.slice(0, params[2] ?? 10).map((c) => ({ ...c })), []];
    }
    if (/^UPDATE infractions SET reason = \?/.test(q)) { const c = db.cases.find((x) => x.id === params[2]); if (c) c.reason = params[0]; return [{ affectedRows: c ? 1 : 0 }, []]; }
    if (/^DELETE FROM infractions WHERE guild_id = \? AND id = \?/.test(q)) { const n = db.cases.length; db.cases = db.cases.filter((c) => c.id !== params[1]); return [{ affectedRows: n - db.cases.length }, []]; }
    if ((m = /^INSERT IGNORE INTO infractions \((.+?)\)/.exec(q))) {
        const row = Object.fromEntries(m[1].split(',').map((c, i) => [c.trim(), params[i]]));
        if (db.cases.some((c) => c.id === row.id)) return [{ affectedRows: 0 }, []];
        db.cases.push(row);
        return [{ affectedRows: 1 }, []];
    }
    return [/^SELECT/i.test(q) ? [] : { affectedRows: 1, insertId: 1 }, []];
}
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
pool.execute = pool.query = answer;
pool.getConnection = async () => ({
    beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {},
    query: async () => [[{ last: db.last }], []],
    execute: async (sql, params) => {
        if (/^\s*UPDATE moderation_case_counters/.test(sql)) { db.last++; return [{ affectedRows: 1 }, []]; }
        const [guild_id, user_id, moderator_id, type, reason, duration_minutes, expires_at, case_number] = params;
        if (type === 'Note' && db.noNotes) throw Object.assign(new Error("Data truncated for column 'type' at row 1"), { errno: 1265 });
        db.cases.push({ id: 500 + db.last, guild_id, user_id, moderator_id, type, reason, duration_minutes, created_at: new Date(), expires_at, is_active: 1, case_number });
        return [{ affectedRows: 1, insertId: 500 + db.last }, []];
    },
});
export async function close() { Object.assign(pool, real); await pool.end().catch(() => {}); }
export { COLUMNS };

const bits = (...flags) => new PermissionsBitField(flags);

/** A fresh server. config: the moderation_config row (dm_on_…, default_mute_minutes, protected_role_ids …). openLog: every member can read the mod log. */
export function world({ config = {}, rules = [], openLog = false } = {}) {
    Object.assign(db, { cases: [], changes: [], rules, config, aliases: {}, timers: [], last: 40, noNotes: false });
    configCache.invalidateGuild(G);
    const did = [];      // what Discord was asked to do
    const looked = [];   // members asked for, and whether the cache would have done
    const posts = [];    // the mod log
    const dms = [];
    const bans = new Map();
    const user = (id, username) => ({ id, username, tag: username, globalName: null, bot: false, displayAvatarURL: () => 'https://cdn.example/a.png', send: async (m) => { dms.push([id, m.embeds?.[0]?.data?.title ?? m.content]); return { id: '1' }; } });
    const member = (id, username, position, ...flags) => {
        const m = {
            id, user: user(id, username), displayName: username, permissions: bits(...flags), roles: { highest: { position }, cache: new Collection() },
            bannable: position < 50, kickable: position < 50, moderatable: position < 50, communicationDisabledUntilTimestamp: null,
            kick: async (reason) => { did.push(['kick', id, reason]); members.delete(id); },
            timeout: async (ms, reason) => { did.push(['timeout', id, ms, reason]); m.communicationDisabledUntilTimestamp = ms ? Date.now() + ms : null; },
        };
        return m;
    };
    const members = new Collection([
        member(OWNER, 'owner', 60), member(MOD, 'mod', 20, P.ModerateMembers, P.KickMembers, P.BanMembers), member(MANAGER, 'manager', 20, P.ManageGuild), member(HELPER, 'helper', 20),
        member(THEM, 'them', 5), member(PEER, 'peer', 20),
    ].map((m) => [m.id, m]));
    const gone = user(GONE, 'gone');
    const everybody = new Map([...members.values()].map((m) => [m.id, m.user]).concat([[GONE, gone]]));   // Discord knows them, in the server or not
    const unknown = (code) => Object.assign(new Error('Unknown'), { code });
    const channel = { id: LOG, name: 'mod-log', isTextBased: () => true, permissionsFor: () => bits(...(openLog ? [P.ViewChannel] : [])), send: async (m) => { posts.push(m.embeds[0].data); return { id: '1' }; } };
    const guild = {
        id: G, name: 'Test', ownerId: OWNER, createdTimestamp: 0, memberCount: 50,
        channels: { cache: new Collection([[LOG, channel]]), fetch: async (id) => (id === LOG ? channel : null) },
        roles: { cache: new Collection(), everyone: { id: G } },
        members: {
            me: { permissions: bits(P.Administrator), roles: { highest: { position: 50 } } }, cache: members,
            fetch: async (o) => { const id = String(o?.user ?? o); looked.push([id, !!o?.force]); if (!members.has(id)) throw unknown(10007); return members.get(id); },
            ban: async (who, o) => { did.push(['ban', who.id, o.reason, o.deleteMessageSeconds ?? 0]); bans.set(who.id, { reason: o.reason }); members.delete(who.id); },
            unban: async (who, reason) => { if (!bans.has(who.id)) throw unknown(10026); did.push(['unban', who.id, reason]); bans.delete(who.id); },
        },
        bans: { fetch: async ({ user: id }) => { if (!bans.has(id)) throw unknown(10026); return bans.get(id); } },
    };
    channel.guild = guild;
    const reported = [];
    guild.client = {
        user: { id: BOT, tag: 'Bot', username: 'Bot', bot: true }, guilds: { cache: new Collection([[G, guild]]) },
        users: { cache: new Collection(), fetch: async (id) => everybody.get(id) ?? Promise.reject(unknown(10013)) },
        globalBanManager: { recordCrossGuildAction: async (...a) => { reported.push(a); } },
    };
    return { guild, members, bans, did, looked, posts, dms, reported, gone };
}
