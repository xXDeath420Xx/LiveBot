/*
 * A made-up server with Question of the Day for the tests: tables in memory (mini-mysql.js), channels that keep what is posted in them, and
 * the dashboard's real routes. No database, no Discord.
 *
 *   const w = await qotdWorld();
 *   w.db, w.guild, w.posts            the tables, the server, what was posted: [{ to, ...message, pinned, thread }]
 *   w.library(n), w.deck(name, [..])  fill the library; make a deck of the server, returns its id
 *   w.channel(id, values)             a row of qotd_channels
 *   await w.call(method, path, body)  the dashboard's API as the admin (or `as`)
 *   await w.command(path, options)    /qotd <path>, returns the answer as text
 */
import './test-log-dir.js';
import http from 'node:http';
import express from 'express';
import { Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { miniSql } from './mini-mysql.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../../utils/db.js');
const { default: configCache } = await import('../../utils/configCache.js');
const { _setDb: forgetSettings } = await import('../../core/feature-config.js');
const { default: apiFeatures } = await import('../../dashboard/routes/api/features/feature-config.js');
const { default: apiQotd } = await import('../../dashboard/routes/api/features/qotd.js');
const { default: apiPreview } = await import('../../dashboard/routes/api/features/post-preview.js');
const { default: command } = await import('../../commands/community/qotd.js');

const id = (n) => `1000000000000000${String(n).padStart(2, '0')}`;
export const G = id(1), OTHER = id(2), BOT = id(3), ADMIN = id(4), HELPER = id(5), OWNER = id(6);
export const GENERAL = id(20), TALK = id(21), STAFF = id(22), QUIET = id(23), GONE = id(29), NEWS_ROLE = id(30), VIP = id(31);

const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection, bm: global.botManager };
export async function putBack() { global.botManager = real.bm; Object.assign(pool, { execute: real.execute, query: real.query, getConnection: real.getConnection }); await pool.end().catch(() => {}); }

const NEW_CHANNEL = {
    schedule_type: 'daily', schedule_time: '09:00:00', schedule_days: null, custom_interval_minutes: null, timezone: 'UTC', mode: 'sequential', active_deck_id: null, ping_role_ids: null,
    embed_title: 'Question of the Day', embed_description: null, embed_color: null, thread_enabled: 0, thread_name: null, pin_message: 0, enabled: 1, last_posted_at: null, source_mode: 'library',
    repeat_window_days: 90, cross_guild_spacing_days: 14, theme_blocklist: null, post_format: 'question', poll_duration_hours: 24, poll_multiselect: 0, schedule_set_at: null, deck_round_from: null,
    get created_at() { return new Date(); },
};

function tables(timezone, config) {
    const db = miniSql({
        qotd_channels: { unique: [['channel_id']], defaults: NEW_CHANNEL },
        qotd_decks: { auto: 'deck_id', defaults: { guild_id: null, description: null, is_community: 0, card_count: 0, times_used: 0, deck_type: 'question' } },
        qotd_cards: { auto: 'card_id', defaults: { options: null, image_url: null, times_used: 0, last_used_at: null, card_type: 'question' } },
        qotd_queue: { auto: 'queue_id', defaults: { added_by: null } },
        qotd_history: { auto: 'history_id' },
        qotd_library: { auto: 'library_id', defaults: { options: null, card_type: 'question', active: 1, times_used: 0 } },
        qotd_suggestions: { auto: 'suggestion_id', defaults: { status: 'pending', reviewed_by: null, deck_id: null, card_id: null } },
        guild_settings: { rows: [{ guild_id: G, timezone }] },
        guild_feature_config: { unique: [['guild_id', 'feature_key']], rows: config ? [{ guild_id: G, feature_key: 'qotd', config: JSON.stringify(config) }] : [] },
    });
    const since = (days) => Date.now() - days * 86_400_000;
    const distinct = (rows, key) => [...new Set(rows.map((r) => r[key]))].map((v) => ({ [key]: v }));
    db.on(/^\s*SELECT DISTINCT variant_group FROM qotd_history\s+WHERE guild_id (=|<>) \?/, ([g, days], sql) => distinct(db.rows('qotd_history')
        .filter((r) => r.variant_group && (sql.includes('<>') ? r.guild_id !== g : r.guild_id === g) && new Date(r.posted_at) > since(days)), 'variant_group'));
    db.on(/SELECT DISTINCT card_id FROM qotd_history/, ([g, days]) => distinct(db.rows('qotd_history').filter((r) => r.guild_id === g && r.card_id && new Date(r.posted_at) > since(days)), 'card_id'));
    db.on(/SELECT variant_group, MAX\(posted_at\) AS last_seen FROM qotd_history/, ([g]) => {
        const here = db.rows('qotd_history').filter((r) => r.guild_id === g && r.variant_group);
        return distinct(here, 'variant_group').map(({ variant_group: group }) => ({ variant_group: group, last_seen: new Date(Math.max(...here.filter((r) => r.variant_group === group).map((r) => new Date(r.posted_at)))) }));
    });
    db.on(/SELECT DISTINCT theme FROM qotd_library/, () => distinct(db.rows('qotd_library'), 'theme'));
    db.on(/SELECT theme, COUNT\(\*\) AS n FROM qotd_library/, () => distinct(db.rows('qotd_library'), 'theme').map(({ theme }) => ({ theme, n: db.rows('qotd_library').filter((r) => r.theme === theme).length })));
    db.on(/COUNT\(\*\) AS reviewed/, () => [{ reviewed: db.rows('qotd_suggestions').filter((s) => s.status !== 'pending').length }]);
    return db;
}

/** Statements the tables in memory do not read as they are written. */
function plainer(run) {
    return async (sql, params) => {
        const last = /COALESCE\(MAX\(position\), 0\) AS last FROM (\w+) WHERE (\w+) = \?/.exec(sql);
        if (last) return [[{ last: Math.max(0, ...(await run(`SELECT position FROM ${last[1]} WHERE ${last[2]} = ?`, params))[0].map((r) => r.position)) }]];
        if (/SET card_count = \(SELECT COUNT/.test(sql)) return run('UPDATE qotd_decks SET card_count = ? WHERE deck_id = ?', [(await run('SELECT card_id FROM qotd_cards WHERE deck_id = ?', [params[0]]))[0].length, params[1]]);
        if (/^\s*INSERT INTO qotd_history/.test(sql)) return run(sql.replace('thread_id)', 'thread_id, posted_at)').replace(/\?\)\s*$/, '?, NOW())'), params);
        const out = await run(sql.replace(/ ORDER BY position\s*$/, (m) => (/^\s*UPDATE/.test(sql) ? '' : m)), params);
        if (/^\s*DELETE FROM qotd_decks/.test(sql)) await run('DELETE FROM qotd_cards WHERE deck_id = ?', params);           // foreign keys
        if (/^\s*DELETE FROM qotd_channels/.test(sql)) await run('DELETE FROM qotd_queue WHERE channel_id = ?', [params[0]]);
        return out;
    };
}

let server;
export async function qotdWorld({ timezone = 'Europe/Berlin', config = null } = {}) {
    const db = tables(timezone, config);
    const execute = plainer(db.execute);
    Object.assign(pool, { execute, query: execute, getConnection: async () => { const c = await db.getConnection(); return { ...c, execute: plainer(c.execute), query: plainer(c.execute) }; } });
    configCache.clear();
    forgetSettings();

    const ALL = [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.CreatePublicThreads, P.PinMessages], posts = [];
    const guild = { id: G, name: 'Fixture server', ownerId: OWNER, memberCount: 40 };
    const user = (uid, name) => ({ id: uid, username: name, tag: name, bot: uid === BOT });
    const member = (uid, name, may = []) => ({ id: uid, guild, user: user(uid, name), displayName: name, permissions: new PermissionsBitField(may), roles: { highest: { position: 1 }, cache: new Collection() } });
    const people = new Collection([member(BOT, 'Bot', ALL), member(ADMIN, 'Ada', [P.ManageGuild, P.MentionEveryone]), member(HELPER, 'Ben', [P.ManageGuild]), member(OWNER, 'Olga')].map((m) => [m.id, m]));
    const channel = (cid, name, may) => ({
        id: cid, name, type: 0, guild, guildId: G, isTextBased: () => true, isThread: () => false, toString: () => `<#${cid}>`,
        permissionsFor: (m) => new PermissionsBitField(may(m.id)),
        send: async (message) => {
            const m = { id: String(500 + posts.length), url: `https://discord.com/channels/${G}/${cid}/${500 + posts.length}`, to: cid, author: { id: BOT }, embeds: [], ...message, pinned: false, thread: null };
            m.embeds = (message.embeds ?? []).map((e) => (typeof e.toJSON === 'function' ? e.toJSON() : e));
            Object.assign(m, { pin: async () => { m.pinned = true; }, unpin: async () => { m.pinned = false; }, startThread: async (t) => { m.thread = t.name; return { id: `9${m.id}` }; } });
            posts.push(m);
            return m;
        },
        messages: { fetchPinned: async () => new Collection(posts.filter((p) => p.pinned && p.to === cid).map((p) => [p.id, p])) },
    });
    const channels = new Collection([channel(GENERAL, 'general', () => ALL), channel(TALK, 'talk', () => ALL), channel(STAFF, 'staff', (m) => (m === BOT ? ALL : [])), channel(QUIET, 'quiet', (m) => (m === BOT ? [P.ViewChannel] : ALL))].map((c) => [c.id, c]));
    const roles = new Collection([[G, { id: G, name: '@everyone' }], [NEWS_ROLE, { id: NEWS_ROLE, name: 'News', mentionable: true }], [VIP, { id: VIP, name: 'VIP', mentionable: false }]]);
    const client = { user: user(BOT, 'Bot'), isReady: () => true, commands: new Map([['qotd', command]]) };
    Object.assign(guild, {
        client, channels: { cache: channels, fetch: async (cid) => channels.get(String(cid)) ?? Promise.reject(Object.assign(new Error('Unknown Channel'), { code: 10003 })) }, roles: { cache: roles },
        members: { me: people.get(BOT), cache: people, fetch: async (q) => (typeof q === 'object' ? people.filter((m) => q.user.includes(m.id)) : people.get(q) ?? Promise.reject(Object.assign(new Error('Unknown Member'), { code: 10007 }))) },
        emojis: { cache: new Collection() },
    });
    client.guilds = { cache: new Collection([[G, guild]]) };
    client.channels = { cache: channels };
    global.botManager = { getClientForGuild: (g) => (g === G ? client : null), getLocalClientForGuild: (g) => (g === G ? client : null), getDefaultClient: () => client, guildBotMapping: new Map(), clients: new Map([['default', client]]) };

    const summaries = [];
    const app = express().use(express.json());
    app.use((req, res, next) => { req.user = { id: req.get('x-user') ?? ADMIN, username: 'ada' }; res.on('finish', () => { if (res.locals.changeSummary) summaries.push(res.locals.changeSummary); }); next(); });
    app.use('/api/guilds/:guildId/feature-config', apiFeatures);
    app.use('/api/guilds/:guildId/qotd', apiQotd);
    app.use('/api/guilds/:guildId/preview', apiPreview);
    server?.close();
    server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((ok) => server.once('listening', ok));
    server.unref();
    const base = `http://127.0.0.1:${server.address().port}`;

    const w = {
        db, guild, client, posts, summaries, base,
        library(n, more = {}) { for (let i = 1; i <= n; i++) db.insert('qotd_library', { slug: `q${i}`, content: `Library question ${i}?`, theme: `topic-${i % 3}`, variant_group: `g${i}`, ...more }); },
        deck(name, cards, guildId = G) {
            const deckId = db.insert('qotd_decks', { guild_id: guildId, deck_name: name, card_count: cards.length }).deck_id;
            cards.forEach((c, i) => db.insert('qotd_cards', { deck_id: deckId, position: i + 1, ...(typeof c === 'string' ? { content: c } : c) }));
            return deckId;
        },
        channel: (cid, values = {}) => db.insert('qotd_channels', { channel_id: cid, guild_id: G, created_at: new Date(Date.now() - 30 * 86_400_000), ...values }),
        row: (cid) => db.rows('qotd_channels').find((r) => r.channel_id === cid) ?? null,
        async call(method, path, body, as = ADMIN) {
            const r = await fetch(`${base}/api/guilds/${G}${path}`, { method, headers: { 'Content-Type': 'application/json', 'x-user': as }, ...(body && { body: JSON.stringify(body) }) });
            return { status: r.status, ...await r.json() };
        },
        async command(path, options = {}, { channelId = STAFF, parentId = null, as = ADMIN } = {}) {
            const words = path.split(' '), said = [];
            const get = (name) => options[name] ?? null;
            const interaction = {
                guildId: G, guild, channelId, channel: { parentId }, client, member: people.get(as), user: people.get(as).user,
                options: { getSubcommandGroup: () => (words.length > 1 ? words[0] : null), getSubcommand: () => words.at(-1), getString: get, getInteger: get, getBoolean: get, getChannel: (name) => (options[name] ? channels.get(options[name]) ?? null : null) },
                deferReply: async (o) => { interaction.quiet = !!o?.ephemeral; }, reply: async (o) => { said.push(o); }, editReply: async (o) => { said.push(o); },
            };
            await command.execute(interaction);
            return said.map((o) => [o.content, ...(o.embeds ?? []).map((e) => [e.data.title, e.data.description, ...(e.data.fields ?? []).map((f) => `${f.name}: ${f.value}`)].join('\n'))].filter(Boolean).join('\n')).join('\n');
        },
    };
    return w;
}
export const closeServer = () => server?.close();
/** What a post asks, as text. */
export const asked = (post) => post.poll?.question.text ?? post.embeds[0].description;
