/*
 * A stand-in server and database for "Turn on the basics" (core/basics.js): the five settings tables with the defaults the real ones
 * have, the change history, and a server whose channels keep what is posted in them. No MariaDB, no Discord.
 */
import { ChannelType, Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../../utils/db.js';
import configCache from '../../utils/configCache.js';

export const G = '100000000000000001';
export const OWNER = { id: '100000000000000010', username: 'owner' };
export const HELPER = { id: '100000000000000020', username: 'helper' };
const BOT = '100000000000000002';

const DEFAULTS = {
    raid_detection_config: { enabled: 0, join_threshold: 10, join_timeframe_seconds: 30, new_account_age_hours: 24, new_account_ratio: '0.70', action: 'alert', alert_channel_id: null, purge_messages: 0, auto_lockdown_enabled: 0 },
    anti_nuke_config: { enabled: 0, max_channel_deletes: 3, max_role_deletes: 3, max_kick_bans: 3, max_webhook_creates: 5, max_message_deletes: 100, action_on_trigger: 'strip', alert_channel_id: null, lockdown_on_trigger: 0, notify_owner: 1 },
    phishing_config: { enabled: 1, action: 'delete', alert_channel_id: null, scan_images: 1, obf_enabled: 0 },
    selfbot_detection_config: { enabled: 0, action: 'alert', alert_channel_id: null, purge_messages: 0 },
    moderation_config: { mod_log_channel_id: null, muted_role_id: null },
};

/** The SQL these modules send. `db.rows` table -> the server's row; `db.writes` what changed; `db.changes` dashboard_changes. */
export const db = { rows: {}, writes: [], changes: [] };
async function answer(sql, params = []) {
    const q = String(sql).replace(/\s+/g, ' ').replace(/`/g, '').trim();
    let m;
    if ((m = /^SELECT .+ FROM dashboard_changes WHERE guild_id = \? AND id = \?/.exec(q))) return [db.changes.filter((c) => c.id === Number(params[1])), []];
    if ((m = /^SELECT .+ FROM (\w+) WHERE guild_id = \?/.exec(q)) && (m[1] in DEFAULTS || m[1] === 'logging_config')) {
        // "Is it switched on" (core/feature-setup.js) asks for the row only when its switch is on.
        const on = /WHERE guild_id = \? AND (\w+) = 1 LIMIT \d+$/.exec(q);
        if (on && !Number(db.rows[m[1]]?.[on[1]])) return [[], []];
        return [db.rows[m[1]] ? [{ ...db.rows[m[1]] }] : [], []];
    }
    if (q.startsWith('SELECT')) return [[], []];
    if ((m = /^INSERT INTO dashboard_changes \((.+?)\)/.exec(q))) {
        const row = { id: db.changes.length + 1, reverted_at: null };
        m[1].split(',').forEach((c, i) => { row[c.trim()] = params[i]; });
        db.changes.push(row);
        return [{ insertId: row.id, affectedRows: 1 }, []];
    }
    if (/^UPDATE dashboard_changes SET reverted_at/.test(q)) { db.changes.find((c) => c.id === Number(params[2])).reverted_at = new Date(); return [{ affectedRows: 1 }, []]; }
    if ((m = /^INSERT INTO (\w+) \((.+?)\) VALUES \((.+?)\) ON DUPLICATE KEY UPDATE (.+)$/.exec(q)) && m[1] in DEFAULTS) {
        const given = {};
        const left = [...params];
        const values = m[3].split(',').map((v) => (v.trim() === '?' ? left.shift() : Number(v)));
        m[2].split(',').forEach((c, i) => { given[c.trim()] = values[i]; });
        db.writes.push([m[1], given]);
        if ('new_account_ratio' in given) given.new_account_ratio = Number(given.new_account_ratio).toFixed(2);   // DECIMAL(3,2) reads back as text
        if (!db.rows[m[1]]) db.rows[m[1]] = { ...DEFAULTS[m[1]], ...given };
        else for (const c of m[4].split(',').map((s) => s.trim().split(' ')[0])) db.rows[m[1]][c] = given[c];
        return [{ affectedRows: 1 }, []];
    }
    if ((m = /^UPDATE (\w+) SET (.+?) WHERE guild_id = \?( AND (\w+) = \?)?$/.exec(q)) && m[1] in DEFAULTS) {
        const cols = m[2].split(',').map((s) => s.trim().split(' ')[0]);
        if (!db.rows[m[1]] || (m[4] && db.rows[m[1]][m[4]] !== params[cols.length + 1])) return [{ affectedRows: 0 }, []];
        db.writes.push([m[1], Object.fromEntries(cols.map((c, i) => [c, params[i]]))]);
        cols.forEach((c, i) => { db.rows[m[1]][c] = params[i]; });
        return [{ affectedRows: 1 }, []];
    }
    return [{ affectedRows: 0 }, []];
}
const real = { execute: pool.execute, query: pool.query };
pool.execute = pool.query = answer;
export async function close() { Object.assign(pool, real); await pool.end().catch(() => {}); }

const bits = (...flags) => new PermissionsBitField(flags);
export const FULL = [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.ViewAuditLog, P.ManageRoles, P.ManageMessages, P.ModerateMembers, P.KickMembers, P.ManageChannels];

/** A fresh server. `perms`: the bot's permissions; `rows`: saved settings (merged into the table defaults). */
export function world({ perms = FULL, rows = {} } = {}) {
    db.rows = Object.fromEntries(Object.entries(rows).map(([t, r]) => [t, { guild_id: G, ...DEFAULTS[t], ...r }]));
    db.writes = [];
    db.changes = [];
    configCache.invalidateGuild(G);
    const posts = [];
    const me = { id: BOT, permissions: bits(...perms), roles: { highest: { position: 50 } } };
    const role = (id, name, position, ...flags) => ({ id, name, position, managed: false, permissions: bits(...flags) });
    const roles = new Collection([role(G, '@everyone', 0), role('300000000000000001', 'Moderator', 20, P.BanMembers), role('300000000000000002', 'Member', 5), role('300000000000000003', 'Admin', 30, P.Administrator)].map((r) => [r.id, r]));
    const channels = new Collection();
    const guild = {
        id: G, name: 'Test', ownerId: OWNER.id, client: { user: { id: BOT } },
        roles: { cache: roles, everyone: roles.get(G) },
        members: {
            me,
            fetch: async (id) => {
                if (id === OWNER.id) return { id, permissions: bits(P.Administrator), roles: { cache: new Collection() } };
                if (id === HELPER.id) return { id, permissions: bits(P.ViewChannel), roles: { cache: new Collection() } };
                throw new Error('Unknown Member');
            },
        },
        channels: { cache: channels, fetch: async (id) => channels.get(id) ?? null, made: [] },
    };
    /** `everyone`: whether @everyone can read it. `bot`: what the bot may do there. */
    const addChannel = (id, name, { type = ChannelType.GuildText, everyone = true, bot = [P.ViewChannel, P.SendMessages, P.EmbedLinks] } = {}) => {
        const channel = {
            id, name, type, guildId: G, rawPosition: channels.size, isTextBased: () => type === ChannelType.GuildText,
            permissionsFor: (who) => (who === me ? bits(...bot) : bits(...(everyone ? [P.ViewChannel] : []))),
            send: async (m) => { posts.push({ at: id, mentions: m.allowedMentions, ...m.embeds[0].data }); return { id: '1' }; },
        };
        channels.set(id, channel);
        return channel;
    };
    guild.channels.create = async (o) => { guild.channels.made.push(o); return addChannel('200000000000000099', o.name, { type: o.type, everyone: false }); };
    global.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, guild]]) } }) };
    return { guild, posts, addChannel };
}
