import './fixtures/test-log-dir.js';
/*
 * Roles for as long as somebody is in a voice channel (core/voice-roles.js, Utilities page). Discord's own payloads go through discord.js,
 * the tables are kept in memory (fixtures/mini-mysql.js). No database, no Discord.
 */
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { ChannelType as C, Client, Collection, Events, PermissionFlagsBits as P } from 'discord.js';
import { miniSql } from './fixtures/mini-mysql.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const voice = await import('../core/voice-roles.js');
const { quietRoleChange } = await import('../core/quiet-role-changes.js');
const { logMemberRoleUpdate } = await import('../core/log-manager.js');
const { default: voiceEvent } = await import('../events/voiceStateUpdate.js');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const id = (n) => `1000000000000000${String(n).padStart(2, '0')}`;
const G = id(1), BOT = id(2), OWNER = id(3), MOD = id(4), ANN = id(5), BEN = id(6), CARL = id(7), DORA = id(8), JUKEBOX = id(9);
const TALK = id(10), GAMES = id(11), BOSS = id(12), MODS = id(13), BOTS = id(14), HIGH = id(15);
const LOUNGE = id(20), ROOMS = id(21), ROOM = id(22), AFK = id(23), CHAT = id(24), SECRET = id(25);
const NAMES = { [TALK]: 'In voice', [GAMES]: 'Gaming', [BOSS]: 'Boss', [MODS]: 'Mods', [BOTS]: 'Bot', [HIGH]: 'High' };

const real = { execute: pool.execute, query: pool.query };
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });
let db;
beforeEach(() => {
    for (const w of worlds.splice(0)) w.client.token = null;   // the bots of the test before are gone, however it ended
    db = miniSql({
        voice_roles: { unique: [['guild_id', 'role_id']], defaults: { places: null } }, voice_role_grants: { unique: [['guild_id', 'user_id', 'role_id']] },
        quarantined_users: {}, role_persistence: { auto: 'id' }, audit_logs: { auto: 'id' },
    });
    db.on(/UNION/, () => [...db.rows('voice_roles'), ...db.rows('voice_role_grants')]);
    db.on(/now_n/, () => db.rows('voice_roles').map((r) => ({ ...r, now_n: db.rows('voice_role_grants').filter((g) => g.role_id === r.role_id).length })));
    // Every other table (settings of features that are not looked at here): empty.
    const run = async (sql, p) => { try { return await db.execute(sql, p); } catch (e) { if (/no table|cannot read|unknown|expected/.test(e.message)) return [[]]; throw e; } };
    Object.assign(pool, { execute: run, query: run });
});
const records = () => db.rows('voice_role_grants').map((g) => [g.user_id, g.role_id]);
const rule = (role_id, places = null) => db.execute('INSERT INTO voice_roles (guild_id, role_id, places) VALUES (?, ?, ?)', [G, role_id, places]);
const record = (user_id, role_id) => db.execute('INSERT INTO voice_role_grants (guild_id, user_id, role_id) VALUES (?, ?, ?)', [G, user_id, role_id]);
const until = async (ok) => { for (const end = Date.now() + 20_000; !ok() && Date.now() < end;) await new Promise((r) => setTimeout(r, 10)); assert.ok(ok(), 'in time'); };
const worlds = [];

const VoiceUpdate = (() => { const r = createRequire(import.meta.url); return r(path.join(path.dirname(r.resolve('discord.js')), 'client/actions/VoiceStateUpdate.js')); })();
/** A bot in one server. `people`: user id -> roles they have; `inVoice`: user id -> channel, as Discord says when the bot connects. */
function world({ people = { [ANN]: [], [BEN]: [], [CARL]: [] }, inVoice = {}, uncached = [] } = {}) {
    const client = new Client({ intents: [] });
    client.user = client.users._add({ id: BOT, username: 'bot', discriminator: '0', avatar: null, bot: true }); client.isReady = () => true; client.token = 'x'; client.isDefaultBot = false;
    const has = new Map(Object.entries({ [BOT]: [BOTS], [MOD]: [MODS], [OWNER]: [], ...people }));
    const data = (uid) => ({ user: { id: uid, username: `user${uid.slice(-1)}`, discriminator: '0', avatar: null, bot: uid === JUKEBOX || uid === BOT }, roles: [...has.get(uid)], joined_at: '2026-01-01T00:00:00Z', flags: 0 });
    const role = (rid, position, permissions = 0n) => ({ id: rid, name: NAMES[rid] ?? '@everyone', position, permissions: String(permissions), color: 0, managed: false });
    const channel = (cid, type, name, parent_id = null) => ({ id: cid, type, name, parent_id, position: 0, permission_overwrites: [] });
    const guild = client.guilds._add({ id: G, name: 'Fixture server', owner_id: OWNER, member_count: 9, afk_channel_id: AFK, emojis: [], stickers: [], features: [], premium_tier: 0,
        roles: [role(G, 0), role(TALK, 1), role(GAMES, 2), role(BOSS, 3, P.ManageGuild), role(MODS, 4, P.ManageRoles), role(BOTS, 5, P.ManageRoles), role(HIGH, 6)],
        channels: [channel(ROOMS, C.GuildCategory, 'Rooms'), channel(LOUNGE, C.GuildVoice, 'Lounge'), channel(ROOM, C.GuildVoice, 'Ann\'s room', ROOMS), channel(AFK, C.GuildVoice, 'AFK', ROOMS), channel(CHAT, C.GuildText, 'chat'),
            { ...channel(SECRET, C.GuildVoice, '___hidden___', ROOMS), flags: 1 << 17 }],
        members: [...has.keys()].filter((u) => !uncached.includes(u)).map(data), voice_states: Object.entries(inVoice).map(([user_id, channel_id]) => ({ user_id, channel_id })) });
    const w = { client, guild, has, did: [], why: [], answer: null, looks: [] };
    // Discord's side of a role change: it happens, and the member as the bot knows them follows.
    const change = (sign) => async (route, { reason } = {}) => {
        const [, uid, rid] = /members\/(\d+)\/roles\/(\d+)$/.exec(route);
        const no = w.answer?.(sign, uid, rid);
        if (no) throw Object.assign(new Error(no.message ?? 'refused'), no);
        if (!has.has(uid)) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
        w.did.push([sign, uid, rid]); w.why.push(reason);
        has.set(uid, sign === '+' ? [...has.get(uid), rid] : has.get(uid).filter((r) => r !== rid));
        guild.members.cache.get(uid)?._patch({ roles: has.get(uid) });
    };
    Object.assign(client.rest, { put: change('+'), delete: change('-'), get: async (route) => {
        const uid = /members\/(\d+)$/.exec(route)?.[1];
        if (!has.has(uid)) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
        return data(uid);
    } });
    client.on(Events.VoiceStateUpdate, (a, b) => w.looks.push(voice.noteVoiceMove(a, b, { settleMs: w.settleMs ?? 0 })));
    /** They are in this channel now (null: they left voice). */
    w.go = async (uid, channel_id, { quick = false } = {}) => {
        new VoiceUpdate(client).handle({ guild_id: G, user_id: uid, channel_id, session_id: 's', ...(uid !== BOT && has.has(uid) ? { member: data(uid) } : {}) });
        if (!quick) await Promise.all(w.looks.splice(0));
    };
    w.roles = (uid) => has.get(uid);
    worlds.push(w);
    return w;
}

test('joining gives the role, moving changes what changes, leaving takes it back', async () => {
    await rule(TALK); await rule(GAMES, ROOMS);
    const w = world(); voice.voiceRolesChanged(G);
    await w.go(ANN, LOUNGE);
    assert.deepEqual(w.did, [['+', ANN, TALK]], 'every voice channel');
    await w.go(ANN, ROOM);
    assert.deepEqual(w.did.slice(1), [['+', ANN, GAMES]], 'a category stands for the channels in it; the other role stays');
    assert.deepEqual(records(), [[ANN, TALK], [ANN, GAMES]]);
    await w.go(ANN, AFK);
    assert.deepEqual(w.did.slice(2), [['-', ANN, TALK], ['-', ANN, GAMES]], 'the AFK channel does not count');
    await w.go(ANN, null);
    assert.equal(w.did.length, 4);
    assert.deepEqual([w.roles(ANN), records()], [[], []]);
    await rule(MODS, `${AFK},${id(99)}`); voice.voiceRolesChanged(G);
    await w.go(BEN, AFK);
    assert.deepEqual(w.did.slice(4), [['+', BEN, MODS]], 'unless it is chosen itself');
});

test('a voice channel the bot cannot see counts like any other, without its placeholder name', async () => {
    await rule(GAMES, ROOMS);
    const w = world(); voice.voiceRolesChanged(G);
    await w.go(ANN, SECRET); await w.go(ANN, null);
    assert.deepEqual(w.did, [['+', ANN, GAMES], ['-', ANN, GAMES]]);
    assert.match(w.why[0], /^In a voice channel \(a private channel\)/);
});

test('a role somebody already had stays theirs, and bots get none', async () => {
    await rule(TALK);
    const w = world({ people: { [BEN]: [TALK], [JUKEBOX]: [] } }); voice.voiceRolesChanged(G);
    for (const who of [BEN, JUKEBOX]) { await w.go(who, LOUNGE); await w.go(who, null); }
    assert.deepEqual([w.did, records()], [[], []]);
});

test('it is no role somebody chose: a new member who only looked into a voice channel stays on the auto-prune clock', async () => {
    await rule(TALK);
    const { systemRoleIds } = await import('../core/auto-prune.js');
    assert.deepEqual(await systemRoleIds(G), [TALK]);
});

test('somebody the bot does not have in memory is asked for first', async () => {
    await rule(TALK);
    const w = world({ people: { [ANN]: [TALK], [BEN]: [] }, inVoice: { [ANN]: LOUNGE, [BEN]: LOUNGE }, uncached: [ANN, BEN] }); voice.voiceRolesChanged(G);
    await voice.sweepVoiceRoles(w.guild);
    assert.deepEqual([w.did, records()], [[['+', BEN, TALK]], [[BEN, TALK]]]);
});

test('in and out again within a moment: nothing happens; several moves at once are one change', async () => {
    await rule(TALK);
    const w = world(); voice.voiceRolesChanged(G);
    w.settleMs = 30;
    await w.go(ANN, LOUNGE, { quick: true }); await w.go(ANN, null, { quick: true });
    for (const c of [LOUNGE, ROOM, LOUNGE]) await w.go(BEN, c, { quick: true });
    await Promise.all(w.looks);
    assert.deepEqual(w.did, [['+', BEN, TALK]]);
});

test('leaving while the role is still being given takes it back right after', async () => {
    await rule(TALK);
    const w = world(); voice.voiceRolesChanged(G);
    const put = w.client.rest.put;
    w.client.rest.put = async (...a) => { await w.go(ANN, null, { quick: true }); return put(...a); };
    await w.go(ANN, LOUNGE, { quick: true });
    await Promise.all(w.looks);
    assert.deepEqual([w.did, w.roles(ANN), records()], [[['+', ANN, TALK], ['-', ANN, TALK]], [], []]);
});

test('after a restart: who left meanwhile loses the role, who came gets it, who left the server does not bring it back', async () => {
    await rule(TALK);
    for (const who of [ANN, BEN, DORA]) await record(who, TALK);
    await db.execute('INSERT INTO role_persistence (guild_id, user_id, role_ids, left_at) VALUES (?, ?, ?, NOW())', [G, DORA, JSON.stringify([TALK, GAMES])]);
    const w = world({ people: { [ANN]: [TALK], [BEN]: [TALK], [CARL]: [] }, inVoice: { [BEN]: LOUNGE, [CARL]: ROOM } });
    await voice.startVoiceRoles(w.client);
    assert.deepEqual(w.did.sort(), [['+', CARL, TALK], ['-', ANN, TALK]]);
    assert.deepEqual(records().sort(), [[BEN, TALK], [CARL, TALK]]);
    assert.deepEqual(db.rows('role_persistence').map((r) => r.role_ids), [JSON.stringify([GAMES])], 'sticky roles give the others back');
    // Another bot serves the server: hands off.
    const other = world({ inVoice: { [ANN]: LOUNGE } });
    await voice.startVoiceRoles(other.client, { skip: async () => true });
    assert.deepEqual(other.did, []);
});

test('an outage is not everybody leaving', async () => {
    await rule(TALK); await record(ANN, TALK);
    const w = world({ people: { [ANN]: [TALK] } }); voice.voiceRolesChanged(G);
    w.guild.available = false;
    assert.equal(await voice.sweepVoiceRoles(w.guild), 0);
    assert.deepEqual([w.did, records()], [[], [[ANN, TALK]]]);
});

test('a saved change counts at once for the people in voice, and only for a role this person could give', async () => {
    const w = world({ inVoice: { [ANN]: LOUNGE, [BEN]: ROOM } });
    await voice.startVoiceRoles(w.client);
    assert.deepEqual(w.did, []);
    assert.equal(await voice.saveVoiceRole(w.guild, MOD, { roleId: TALK, places: [ROOMS] }), null);
    await until(() => w.did.length === 1);
    assert.equal(await voice.saveVoiceRole(w.guild, MOD, { roleId: TALK, places: null }), null);
    await until(() => w.did.length === 2);
    assert.deepEqual(w.did, [['+', BEN, TALK], ['+', ANN, TALK]]);
    await voice.removeVoiceRole(G, TALK);
    await until(() => w.did.length === 4 && !records().length);   // the record goes right after the role
    assert.deepEqual([w.roles(ANN), w.roles(BEN), records()], [[], [], []]);
    assert.match(await voice.saveVoiceRole(w.guild, MOD, { roleId: MODS, places: null }), /./, 'their own top role');
    assert.match(await voice.saveVoiceRole(w.guild, MOD, { roleId: HIGH, places: null }), /./);
    assert.match(await voice.saveVoiceRole(w.guild, OWNER, { roleId: BOSS, places: null }), /Manage Server.*does not give out a role like that/, 'anybody who can join would get it');
    assert.match(await voice.saveVoiceRole(w.guild, OWNER, { roleId: HIGH, places: null }), /"High" cannot be given\. At or above the bot's highest role/);
    assert.deepEqual(db.rows('voice_roles'), []);
});

test('rules that were read just before a change are not kept after it', async () => {
    await rule(TALK);
    const w = world(); voice.voiceRolesChanged(G);
    const { execute } = pool;
    pool.execute = async (sql, p) => {
        const answer = await execute(sql, p);
        if (/FROM voice_roles WHERE/.test(sql)) { pool.execute = execute; await rule(GAMES); voice.voiceRolesChanged(G); }
        return answer;
    };
    await w.go(ANN, LOUNGE);
    await w.go(BEN, LOUNGE);
    assert.deepEqual(w.did.filter(([, who]) => who === BEN), [['+', BEN, TALK], ['+', BEN, GAMES]]);
});

test('what could not be done is tried again, and never forgotten', async () => {
    await rule(TALK);
    const w = world(); voice.voiceRolesChanged(G);
    w.answer = () => ({ code: 50013, message: 'Missing Permissions' });
    await w.go(ANN, LOUNGE);
    assert.deepEqual([w.did, records()], [[], []], 'Discord said no, so she does not have it');
    w.answer = null;
    assert.equal(await voice.sweepVoiceRoles(w.guild), 1);
    // The role was moved above the bot while she has it.
    const role = w.guild.roles.cache.get(TALK);
    role.rawPosition = 9;
    await w.go(ANN, null);
    assert.deepEqual([w.did.length, records()], [1, [[ANN, TALK]]]);
    role.rawPosition = 1;
    w.answer = () => ({ message: 'socket hang up' });
    assert.equal(await voice.sweepVoiceRoles(w.guild), 0);
    assert.deepEqual(records(), [[ANN, TALK]]);
    w.answer = null;
    assert.equal(await voice.sweepVoiceRoles(w.guild), 1);
    assert.deepEqual([w.roles(ANN), records()], [[], []]);
    w.answer = () => ({ message: 'socket hang up' });
    await w.go(BEN, LOUNGE);
    assert.deepEqual(records(), [[BEN, TALK]], 'no answer: he may have it, so it is taken back later');
});

test('quarantined members get none, and a voice role is not saved as theirs', async () => {
    await rule(TALK); await rule(GAMES, ROOM);
    const w = world(); voice.voiceRolesChanged(G);
    await w.go(ANN, LOUNGE);
    assert.deepEqual([...await voice.rolesFromVoice(G, ANN)], [TALK]);
    await db.execute('INSERT INTO quarantined_users (guild_id, user_id) VALUES (?, ?)', [G, ANN]);
    await w.go(ANN, ROOM);
    assert.deepEqual(w.did, [['+', ANN, TALK]]);
    await w.go(ANN, null);
    assert.deepEqual(w.did.slice(1), [['-', ANN, TALK]]);
});

test('the event of Discord does it, a second later', async () => {
    await rule(TALK);
    const w = world(); voice.voiceRolesChanged(G);
    w.client.removeAllListeners(Events.VoiceStateUpdate);
    w.client.on(Events.VoiceStateUpdate, (a, b) => voiceEvent.execute(a, b));
    await w.go(ANN, LOUNGE);
    assert.deepEqual(w.did, []);
    await until(() => w.did.length === 1);
    assert.deepEqual(w.did, [['+', ANN, TALK]]);
});

test('the role log leaves these changes out and keeps the ones people make', async () => {
    const { guild } = world();
    const member = (uid, roles) => ({ id: uid, guild, user: { id: uid, tag: 'somebody' }, partial: false, roles: { cache: new Collection(roles.map((r) => [r, { id: r }])) } });
    const logged = () => db.rows('audit_logs').map((r) => [r.user_id, r.old_value, r.new_value]);
    quietRoleChange(G, DORA, TALK);
    await logMemberRoleUpdate(member(DORA, []), member(DORA, [TALK]));
    assert.deepEqual(logged(), []);
    await logMemberRoleUpdate(member(DORA, [TALK]), member(DORA, [GAMES]));
    await logMemberRoleUpdate(member(MOD, []), member(MOD, [TALK]));
    assert.deepEqual(logged(), [[DORA, null, 'Gaming'], [MOD, null, 'In voice']]);
});

test('the form: a role of this server, and voice channels and categories of this server', () => {
    const { guild } = world();
    const form = (o) => voice.voiceRoleFromForm({ role_id: TALK, scope: 'only', ...o }, guild);
    assert.deepEqual(form({ place_ids: [LOUNGE, ROOMS, LOUNGE, CHAT, id(77)] }).rule, { roleId: TALK, places: [LOUNGE, ROOMS] });
    assert.deepEqual(form({ place_ids: ROOM }).rule.places, [ROOM], 'one arrives as text');
    assert.deepEqual(form({ scope: 'all', place_ids: [LOUNGE] }).rule, { roleId: TALK, places: null });
    for (const place_ids of [undefined, [], CHAT]) assert.match(form({ place_ids }).error, /at least one/, 'never widened to every channel by accident');
    for (const role_id of ['', G, id(77), undefined]) assert.match(form({ role_id }).error, /Choose a role/);
    // Every place of it was deleted: it counts nowhere.
    assert.deepEqual(voice.rolesFor([{ roleId: TALK, places: [id(77)] }, { roleId: GAMES, places: [] }], guild, LOUNGE), []);
});

async function page(voiceRoles) {
    const { createViewEngine } = await import('../dashboard/services/view-engine.js');
    const { parseHTML } = await import('linkedom');
    const views = path.join(root, 'dashboard/views'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-roles-'));
    try {
        const file = path.join(dir, 'p.ejs');
        fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/utilities'))}) %>`);
        const html = await createViewEngine({ viewsDir: views, cache: false }).renderFile(file, {
            guild: { id: G, memberCount: 10 }, roles: [TALK, GAMES, MODS].map((r) => ({ id: r, name: NAMES[r] })), channels: [], categories: [{ id: ROOMS, name: 'Rooms', type: 4 }],
            voiceChannels: [{ id: LOUNGE, name: 'Lounge', type: 2 }, { id: AFK, name: 'AFK', type: 2 }],
            autoPublisherConfig: null, autorolesConfig: null, tempChannels: null, voiceLocks: [], ...(voiceRoles && { voiceRoles }),
        });
        return parseHTML(`<html><body>${html}</body></html>`).document.querySelector('#cfk-vr');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('the Utilities page shows every such role with where it counts, and a form for a new one', async () => {
    const el = await page([
        { roleId: TALK, places: null, now: 1, problem: null },
        { roleId: GAMES, places: [ROOMS, LOUNGE, id(77)], now: 3, problem: 'The bot cannot give "Gaming".' },
        { roleId: id(78), places: null, now: 0, problem: null },
    ]);
    const forms = (name) => [...el.querySelectorAll(`form[action="/manage/${G}/voice-roles/${name}"]`)];
    const shown = (f) => [f.querySelector('[name="role_id"]').getAttribute('value'), f.querySelector('[name="scope"][checked]').getAttribute('value'), [...f.querySelectorAll('[name="place_ids"] option[selected]')].map((o) => o.textContent)];
    const [talk, games, fresh, ...more] = forms('save');
    assert.equal(more.length, 0, 'a deleted role can only be removed');
    assert.deepEqual([shown(talk), shown(games)], [[TALK, 'all', []], [GAMES, 'only', ['Category: Rooms', 'Lounge']]]);
    assert.deepEqual([...fresh.querySelectorAll('[name="role_id"] option')].map((o) => o.textContent), ['Choose a role', 'Mods'], 'one rule per role');
    assert.deepEqual(forms('remove').map((f) => f.querySelector('[name="role_id"]').getAttribute('value')), [TALK, GAMES, id(78)]);
    const text = el.textContent.replace(/\s+/g, ' ');
    for (const re of [/1 member has it from the bot right now/, /3 members have it/, /No members have it/, /One of them was deleted/, /The bot cannot give "Gaming"/, /Deleted role \(/]) assert.match(text, re);
    assert.doesNotMatch(text, /undefined|NaN/);
    const ids = [...el.querySelectorAll('[id]')].map((n) => n.id);
    assert.equal(new Set(ids).size, ids.length, 'ids are unique');
    for (const c of el.querySelectorAll('select, input:not([type="hidden"])')) assert.ok(c.closest('label') || el.querySelector(`label[for="${c.id}"]`), `${c.name} has a label`);
    const unread = await page(undefined);
    assert.equal(unread.querySelectorAll('form').length, 0, 'not loaded: nothing to save over');
    assert.match(unread.textContent, /could not be read/);
});
