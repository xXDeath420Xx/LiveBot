#!/usr/bin/env node
/*
 * Command smoke harness (audit 2026-11-22, item 11): run slash command handlers against a mock interaction, offline.
 *
 *   node scripts/ci/command-smoke.mjs [name ...] [--json out.json] [--timeout ms]
 *
 * For each top-level command (all of commands/<category>/*.js, or the names given) and each of its subcommands it
 *   1. builds data.toJSON() (what Discord would be sent),
 *   2. calls execute() with a mock ChatInputCommandInteraction: a guild, channel, member with every permission, the
 *      required options filled with plausible values (first choice, 'test', 1, a mock user/channel/role), optional
 *      ones empty, and every reply / defer / edit / follow-up / modal captured,
 *   3. records the outcome: replied (with the first reply text), threw (message + first frame in the repo), or timeout.
 *
 * Meant to be run with NO .env and no database (the worktree has neither): a handler that reads the database meets a
 * refused connection, which is reported separately as "db" because it is the harness, not the handler. Nothing reaches
 * Discord (the client is a mock with no token) and no API key is set, so no paid or outside call can succeed.
 * Exit code 1 when any handler threw something that is not a database/network refusal.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';
import { Collection, PermissionsBitField, ChannelType } from 'discord.js';

process.env.CF_OFFLINE_MODE ??= '1';
process.env.NODE_TEST_CONTEXT ??= 'child';   // utils/db.js: no eager connect, no idle timer
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(n); if (i === -1) return null; const v = args[i + 1]; args.splice(i, 2); return v; };
const jsonOut = flag('--json');
const TIMEOUT = Number(flag('--timeout') || 8000);
const only = new Set(args);

const G = '111111111111111111', C = '222222222222222222', U = '333333333333333333', R = '444444444444444444', BOT = '555555555555555555';

// ---------------------------------------------------------------- mock Discord objects
function mockUser(id = U, name = 'smoketester') {
    return { id, username: name, globalName: name, tag: `${name}#0`, bot: false, toString: () => `<@${id}>`, displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/0.png', avatarURL: () => null, createdTimestamp: Date.now() - 86400e3 * 400, createdAt: new Date(Date.now() - 86400e3 * 400), send: async () => ({ id: '9' }), fetch: async function () { return this; }, fetchFlags: async () => ({ has: () => false, toArray: () => [] }), flags: { has: () => false, toArray: () => [] } };
}
const sent = [];
function mockMessage(content = '') {
    return { id: String(800000000000000000n + BigInt(sent.length)), content, edit: async (x) => mockMessage(x), delete: async () => {}, react: async () => {}, pin: async () => {}, createMessageComponentCollector: () => new EventEmitter(), awaitMessageComponent: async () => { throw new Error('harness: no component interaction'); }, url: 'https://discord.com/channels/x/y/z', embeds: [], components: [], reactions: { cache: new Collection() }, channel: null };
}
function mockChannel(id = C, name = 'general', type = ChannelType.GuildText) {
    const ch = {
        id, name, type, guildId: G, nsfw: false, parentId: null, topic: null, rateLimitPerUser: 0,
        isTextBased: () => true, isVoiceBased: () => false, isThread: () => false, isDMBased: () => false, toString: () => `<#${id}>`,
        permissionsFor: () => new PermissionsBitField(PermissionsBitField.All),
        send: async (x) => { sent.push(x); return mockMessage(typeof x === 'string' ? x : x?.content); },
        messages: { fetch: async () => new Collection(), cache: new Collection(), delete: async () => {} },
        createMessageComponentCollector: () => new EventEmitter(), awaitMessageComponent: async () => { throw new Error('harness: no component interaction'); }, sendTyping: async () => {},
        bulkDelete: async () => new Collection(), createWebhook: async () => ({ id: '7', token: 't', url: 'https://discord.com/api/webhooks/7/t' }), fetchWebhooks: async () => new Collection(),
        permissionOverwrites: { edit: async () => {}, create: async () => {}, cache: new Collection() }, setRateLimitPerUser: async () => {}, edit: async () => ch, delete: async () => {}, clone: async () => ch,
        threads: { create: async () => mockChannel('666666666666666666', 'thread'), cache: new Collection() },
        members: new Collection(),
    };
    return ch;
}
function mockRole(id = R, name = 'role') {
    return { id, name, position: 1, rawPosition: 1, color: 0, hexColor: '#000000', managed: false, editable: true, members: new Collection(), toString: () => `<@&${id}>`, permissions: new PermissionsBitField(0n), comparePositionTo: (other) => 1 - (other?.position ?? 0), edit: async function () { return this; }, delete: async () => {}, setPosition: async function () { return this; } };
}
function mockGuild() {
    const channel = mockChannel();
    const role = mockRole();
    const everyone = mockRole(G, '@everyone');
    const ch = new Collection([[channel.id, channel]]);
    const roles = new Collection([[role.id, role], [G, everyone]]);
    const guild = {
        id: G, name: 'Smoke Test Server', ownerId: U, memberCount: 2, preferredLocale: 'en-US', createdTimestamp: Date.now() - 86400e3 * 900, createdAt: new Date(Date.now() - 86400e3 * 900),
        iconURL: () => null, bannerURL: () => null, features: [], premiumTier: 0, premiumSubscriptionCount: 0, verificationLevel: 1,
        channels: { cache: ch, fetch: async (id) => (id ? ch.get(id) || null : ch), create: async (o) => mockChannel('777777777777777777', o?.name || 'new') },
        roles: { cache: roles, everyone, highest: role, fetch: async (id) => (id ? roles.get(id) || null : roles), create: async (o) => mockRole('888888888888888888', o?.name), botRoleFor: () => role },
        emojis: { cache: new Collection(), fetch: async () => new Collection(), create: async () => ({ id: '1', name: 'e' }) },
        stickers: { cache: new Collection() },
        bans: { fetch: async () => new Collection(), create: async () => {}, remove: async () => {} },
        invites: { fetch: async () => new Collection() },
        scheduledEvents: { fetch: async () => new Collection(), create: async () => ({ id: '1' }) },
        autoModerationRules: { fetch: async () => new Collection(), create: async (o) => ({ id: '131313131313131313', ...o }), cache: new Collection() },
        fetchAuditLogs: async () => ({ entries: new Collection() }),
        fetchOwner: async () => guild.members.cache.get(U),
        fetch: async () => guild,
        voiceStates: { cache: new Collection() },
        presences: { cache: new Collection() },
    };
    const member = mockMember(guild, mockUser(), [role.id]);
    const me = mockMember(guild, mockUser(BOT, 'CertiFried'), [role.id]);
    const members = new Collection([[U, member], [BOT, me]]);
    guild.members = { cache: members, me, fetch: async (o) => (typeof o === 'string' ? members.get(o) || null : members), fetchMe: async () => me, ban: async () => {}, unban: async () => {}, kick: async () => {}, search: async () => members, list: async () => members };
    return { guild, channel, member, role };
}
function mockMember(guild, user, roleIds) {
    const roles = new Collection(roleIds.map((id) => [id, guild.roles?.cache?.get?.(id) || mockRole(id)]));
    return {
        id: user.id, user, guild, nickname: null, displayName: user.username, displayHexColor: '#000000', joinedTimestamp: Date.now() - 86400e3 * 100, joinedAt: new Date(Date.now() - 86400e3 * 100),
        permissions: new PermissionsBitField(PermissionsBitField.All), permissionsIn: () => new PermissionsBitField(PermissionsBitField.All),
        roles: { cache: roles, highest: roles.first() || mockRole(), add: async () => {}, remove: async () => {}, set: async () => {} },
        voice: { channel: null, channelId: null }, presence: null, pending: false, communicationDisabledUntilTimestamp: null,
        kickable: true, bannable: true, manageable: true, moderatable: true,
        kick: async () => {}, ban: async () => {}, timeout: async () => {}, setNickname: async () => {}, edit: async function () { return this; }, disableCommunicationUntil: async () => {}, send: async () => ({ id: '9' }), fetch: async function () { return this; },
        displayAvatarURL: () => user.displayAvatarURL(), toString: () => `<@${user.id}>`, isCommunicationDisabled: () => false,
    };
}

// ---------------------------------------------------------------- option filling
function defaultFor(opt, ctx) {
    if (Array.isArray(opt.choices) && opt.choices.length) return opt.choices[0].value;
    switch (opt.type) {
        case 3: return opt.name.includes('url') || opt.name.includes('link') ? 'https://example.com/test' : (opt.name.includes('color') ? '#5865f2' : 'test');
        case 4: return Math.max(1, opt.min_value ?? 1);
        case 10: return Math.max(1, opt.min_value ?? 1);
        case 5: return false;
        case 6: return ctx.user;
        case 7: return ctx.channel;
        case 8: return ctx.role;
        case 9: return ctx.user;
        case 11: return { id: '121212121212121212', name: 'test.png', contentType: 'image/png', size: 1024, url: 'https://cdn.discordapp.com/attachments/1/2/test.png', proxyURL: 'https://media.discordapp.net/attachments/1/2/test.png', width: 64, height: 64 };
        default: return null;
    }
}

function mockInteraction(cmdJson, groupName, subName, subOptions, ctx, client) {
    const replies = [];
    const values = new Map();
    for (const o of subOptions || []) if (o.required) values.set(o.name, defaultFor(o, ctx));
    const get = (name) => (values.has(name) ? values.get(name) : null);
    const reqErr = (name) => { throw new Error(`harness: required option ${name} missing`); };
    const options = {
        getSubcommand: (required = true) => subName ?? (required ? reqErr('subcommand') : null),
        getSubcommandGroup: () => groupName ?? null,
        getString: (n) => get(n), getInteger: (n) => get(n), getNumber: (n) => get(n), getBoolean: (n) => get(n),
        getUser: (n) => get(n), getMember: (n) => (get(n) ? ctx.member : null), getChannel: (n) => get(n), getRole: (n) => get(n),
        getMentionable: (n) => get(n), getAttachment: (n) => get(n), getFocused: (full) => (full ? { name: '', value: '' } : ''),
        get: (n) => (values.has(n) ? { name: n, value: values.get(n) } : null), data: [...values].map(([name, value]) => ({ name, value })),
        resolved: {},
    };
    const record = (kind) => async (x) => { replies.push({ kind, x }); it.replied = it.replied || kind === 'reply' || kind === 'editReply'; return mockMessage(typeof x === 'string' ? x : x?.content); };
    const it = {
        id: '999999999999999999', type: 2, commandName: cmdJson.name, commandId: '1', commandType: 1, applicationId: BOT, locale: 'en-US', guildLocale: 'en-US',
        guild: ctx.guild, guildId: G, channel: ctx.channel, channelId: C, member: ctx.member, user: ctx.user, client,
        memberPermissions: new PermissionsBitField(PermissionsBitField.All), appPermissions: new PermissionsBitField(PermissionsBitField.All),
        options, replied: false, deferred: false, ephemeral: false, createdTimestamp: Date.now(),
        isChatInputCommand: () => true, isCommand: () => true, isAutocomplete: () => false, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false,
        isRepliable: () => true, inGuild: () => true, inCachedGuild: () => true, isFromMessage: () => false,
        reply: record('reply'), followUp: record('followUp'), editReply: record('editReply'), deleteReply: async () => {}, fetchReply: async () => mockMessage(),
        deferReply: async () => { it.deferred = true; replies.push({ kind: 'defer' }); }, deferUpdate: async () => {}, update: record('update'),
        showModal: async (m) => { replies.push({ kind: 'modal', x: m }); }, awaitModalSubmit: async () => { throw new Error('harness: no modal submit'); },
        toString: () => `/${cmdJson.name}`,
    };
    it._replies = replies;
    return it;
}

function mockClient(ctx) {
    const client = new EventEmitter();
    Object.assign(client, {
        user: mockUser(BOT, 'CertiFried'), application: { id: BOT, commands: { fetch: async () => new Collection(), cache: new Collection() } },
        guilds: { cache: new Collection([[G, ctx.guild]]), fetch: async () => ctx.guild },
        channels: { cache: new Collection([[C, ctx.channel]]), fetch: async (id) => (id === C ? ctx.channel : null) },
        users: { cache: new Collection([[U, ctx.user]]), fetch: async () => ctx.user },
        ws: { ping: 42, status: 0 }, isReady: () => true, uptime: 1000, readyTimestamp: Date.now() - 1000, isDefaultBot: true, botId: 'default',
        commands: new Collection(), rest: { get: async (route) => (/\/(channels|members|roles|bans|messages|threads\/archived)/.test(String(route)) && !/\/threads\/active/.test(String(route)) ? [] : {}), post: async () => ({}), put: async () => ({}), patch: async () => ({}), delete: async () => ({}), on: () => {} },
        emojis: { cache: new Collection() },
    });
    return client;
}

// ---------------------------------------------------------------- run
const DB_ERR = /ER_ACCESS_DENIED|ECONNREFUSED|ER_BAD_DB|connect ETIMEDOUT|Access denied for user|Pool is closed|ER_NO_SUCH_TABLE|getaddrinfo|ENOTFOUND|EAI_AGAIN|fetch failed|No database selected|Too many connections|connect ECONNREFUSED|Queue limit|ER_NOT_SUPPORTED_AUTH_MODE|PROTOCOL_CONNECTION_LOST/;
function frameOf(err) {
    const line = String(err?.stack || '').split('\n').find((l) => l.includes(ROOT) && !l.includes('command-smoke.mjs') && !l.includes('node_modules'));
    return line ? line.trim().replace(ROOT + '/', '') : '';
}
function replyText(r) {
    const x = r?.x;
    if (!x) return r?.kind || '';
    if (typeof x === 'string') return x;
    const parts = [x.content, ...(x.embeds || []).map((e) => { const j = e?.toJSON ? e.toJSON() : e; return [j?.title, j?.description].filter(Boolean).join(': '); })];
    if (x.components && !parts.filter(Boolean).length) parts.push('[components]');
    return parts.filter(Boolean).join(' | ').slice(0, 160);
}

async function loadCommands() {
    const out = new Map();
    for (const cat of fs.readdirSync(path.join(ROOT, 'commands'))) {
        const dir = path.join(ROOT, 'commands', cat);
        if (!fs.statSync(dir).isDirectory()) continue;
        for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
            try {
                const mod = (await import(pathToFileURL(path.join(dir, f)).href)).default;
                if (mod?.data && mod?.execute) out.set(mod.data.name, { mod, file: `commands/${cat}/${f}` });
            } catch (err) {
                if (!/-handlers?\.js$/.test(f)) out.set(`(load) ${cat}/${f}`, { loadError: err, file: `commands/${cat}/${f}` });
            }
        }
    }
    return out;
}

function invocations(json) {
    const opts = json.options || [];
    const subs = opts.filter((o) => o.type === 1);
    const groups = opts.filter((o) => o.type === 2);
    const list = [];
    for (const g of groups) for (const s of g.options || []) list.push({ group: g.name, sub: s.name, options: s.options });
    for (const s of subs) list.push({ group: null, sub: s.name, options: s.options });
    if (!list.length) list.push({ group: null, sub: null, options: opts });
    return list;
}

const unhandled = [];
process.on('unhandledRejection', (e) => unhandled.push(e));
process.on('uncaughtException', (e) => unhandled.push(e));

const commands = await loadCommands();
const results = [];
for (const [name, entry] of commands) {
    if (only.size && !only.has(name) && !only.has(name.replace(/^\(load\) /, ''))) continue;
    if (entry.loadError) { results.push({ command: name, file: entry.file, outcome: 'load-error', detail: entry.loadError.message, frame: frameOf(entry.loadError) }); continue; }
    let json;
    try { json = entry.mod.data.toJSON(); } catch (err) { results.push({ command: name, file: entry.file, outcome: 'bad-data', detail: err.message }); continue; }
    for (const inv of invocations(json)) {
        const ctx0 = mockGuild();
        const ctx = { ...ctx0, user: ctx0.member.user };
        const client = mockClient(ctx);
        ctx.guild.client = client; ctx.channel.client = client; ctx.channel.guild = ctx.guild; ctx.member.client = client;
        const it = mockInteraction(json, inv.group, inv.sub, inv.options, ctx, client);
        const label = [name, inv.group, inv.sub].filter(Boolean).join(' ');
        const before = unhandled.length;
        let outcome, detail = '', frame = '';
        try {
            await Promise.race([
                Promise.resolve().then(() => entry.mod.execute(it, client)),
                new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('timeout'), { harnessTimeout: true })), TIMEOUT).unref()),
            ]);
            outcome = it._replies.some((r) => r.kind !== 'defer') ? 'replied' : (it._replies.length ? 'deferred-only' : 'no-reply');
            detail = replyText(it._replies.find((r) => r.kind !== 'defer'));
        } catch (err) {
            if (err?.harnessTimeout) { outcome = 'timeout'; detail = it._replies.length ? `after ${it._replies.map((r) => r.kind).join(',')}` : ''; }
            else { outcome = DB_ERR.test(String(err?.message) + String(err?.code)) ? 'db' : 'threw'; detail = String(err?.message || err).slice(0, 200); frame = frameOf(err); }
        }
        // A handler that caught a DB refusal and replied is fine; one that replied after an unhandled rejection is not.
        const late = unhandled.slice(before).filter((e) => !DB_ERR.test(String(e?.message) + String(e?.code)));
        if (late.length && outcome !== 'threw') { outcome = 'unhandled'; detail = String(late[0]?.message || late[0]).slice(0, 200); frame = frameOf(late[0]); }
        if (outcome === 'replied' && DB_ERR.test(detail)) outcome = 'db';
        results.push({ command: label, file: entry.file, outcome, detail, frame });
    }
}

const by = (o) => results.filter((r) => r.outcome === o);
const bad = results.filter((r) => ['threw', 'unhandled', 'load-error', 'bad-data'].includes(r.outcome));
for (const r of results) console.log(`${r.outcome.padEnd(13)} /${r.command}${r.detail ? `  ${r.detail.replace(/\s+/g, ' ')}` : ''}${r.frame ? `  [${r.frame}]` : ''}`);
console.log(`\n${results.length} invocation(s): ${['replied', 'deferred-only', 'no-reply', 'db', 'timeout', 'threw', 'unhandled', 'load-error', 'bad-data'].map((o) => `${o} ${by(o).length}`).join(', ')}`);
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(results, null, 2));
process.exit(bad.length ? 1 : 0);
