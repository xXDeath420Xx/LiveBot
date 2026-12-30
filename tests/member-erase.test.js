import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { ChannelType, Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';

/*
 * Erasing former members (core/member-purge.js, core/member-erase.js): what goes, what stays, and that an erase takes what its count showed
 * and nothing else. Then the section on the Moderation page (_erase-members.ejs) and its route. A server with channels, threads and
 * messages in memory; no MariaDB, no Discord.
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
const G = '100000000000000001';
const OWNER = '100000000000000010', ADMIN = '100000000000000011', MANAGER = '100000000000000021', HERE = '100000000000000030', GONE = '100000000000000040', LEFT = '100000000000000041', BOT = '100000000000000002', HOOK = '100000000000000077';

// ── the tables ──
let jobs = [], nextId = 1, config = null, archived = [], forgotten = [], migrated = true, ownBot = false, reposted = [], uses = {}, dbFails = null;
const asked = [];
const real = { execute: pool.execute, query: pool.query };
pool.execute = pool.query = async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    asked.push(q);
    if (dbFails?.test(q)) throw Object.assign(new Error('the database is away'), { code: 'ECONNREFUSED' });
    if (/FROM member_purge_config/.test(q)) return [config ? [{ ...config }] : []];
    if (/^INSERT INTO member_purge_config/.test(q)) {
        const [guild_id, enabled, on_leave, on_kick, on_ban, include_mentions, exempt_mod_logs, exempt_channels, archive_before, grace_minutes] = params;
        config = { guild_id, enabled, on_leave, on_kick, on_ban, include_mentions, exempt_mod_logs, exempt_channels, archive_before, grace_minutes };
        return [{ affectedRows: 1 }];
    }
    if (/^INSERT INTO member_purge_jobs/.test(q)) {
        const names = /\((.+?)\) VALUES/.exec(q)[1].split(',').map((c) => c.trim());
        const values = /VALUES \((.+)\)$/.exec(q)[1].split(',').map((v) => v.trim());
        let i = 0;
        const row = Object.fromEntries(names.map((c, n) => [c, values[n] === '?' ? params[i++] : values[n].replace(/'/g, '')]));
        jobs.push({ id: nextId++, user_id: null, result: null, error: null, done_channels: null, messages_found: 0, messages_deleted: 0, messages_failed: 0, messages_scanned: 0, channels_done: 0, channels_total: 0, started_at: new Date(), ...row });
        return [{ insertId: jobs.at(-1).id }];
    }
    if (/^UPDATE member_purge_jobs SET/.test(q)) {
        if (/result = \?/.test(q) && !migrated) throw Object.assign(new Error("Unknown column 'result'"), { code: 'ER_BAD_FIELD_ERROR' });
        const all = /WHERE guild_id = \?/.test(q) ? jobs.filter((j) => j.status === 'interrupted' && j.reason !== 'manual') : jobs.filter((j) => j.id === params.at(-1));
        let i = 0;
        for (const row of all) for (const [, column, value] of /SET (.+) WHERE/.exec(q)[1].matchAll(/(\w+) ?= ?(\?|COALESCE\(\?, \w+\)|NOW\(\)|NULL|\d+|'[^']*')/g)) row[column] = value.startsWith('COALESCE') ? params[i++] ?? row[column] : value === '?' ? params[i++] : value === 'NOW()' ? new Date() : value === 'NULL' ? null : value.replace(/'/g, '');
        return [{ affectedRows: 1 }];
    }
    if (/^DELETE FROM member_purge_jobs WHERE status = 'planned'/.test(q)) { jobs = jobs.filter((j) => j.status !== 'planned' || !params.includes(j.id)); return [{}]; }
    if (/FROM member_purge_jobs/.test(q)) {
        const stands = (j) => j.status === 'interrupted' && j.reason !== 'manual';
        const open = (j) => (/status = 'planned' OR/.test(q) ? j.status === 'planned' || stands(j) : /status <> 'planned'/.test(q) ? j.status !== 'planned' : /status = 'planned'/.test(q) ? j.status === 'planned' : /status IN \('planned', 'running'\)/.test(q) ? ['planned', 'running'].includes(j.status) || stands(j) : /status = 'interrupted' AND reason <> 'manual'/.test(q) ? stands(j) : true);
        let found = jobs.filter((j) => open(j) && (!/reason = 'manual'/.test(q) || j.reason === 'manual'));
        if (/WHERE id = \?/.test(q)) found = found.filter((j) => j.id === params[0] && (params.length < 2 || j.guild_id === params[1]));
        if (/user_id = \?/.test(q)) found = found.filter((j) => j.user_id === params[1]);
        if (/INTERVAL \? MINUTE/.test(q)) found = found.filter((j) => j.started_at <= Date.now() - params[1] * 60_000);
        if (/COUNT\(DISTINCT user_id\)/.test(q)) return [[{ n: new Set(found.filter((j) => j.guild_id === params[0]).map((j) => j.user_id)).size }]];
        if (/id DESC/.test(q)) found.reverse();
        return [found.map((j) => ({ ...j, age: (Date.now() - j.started_at) / 1000 }))];
    }
    if (/FROM takeover_archived_messages/.test(q)) return [archived.filter((a) => a.job === params[0] && a.guild_id === params[1] && a.id > params[2])];
    if (/^SELECT message_id, user_id FROM proxy_messages/.test(q)) return [reposted];
    if (/^DELETE FROM proxy_messages/.test(q)) { reposted = reposted.filter((r) => !params.includes(r.message_id)); return [{}]; }
    if (/FROM log_event_config/.test(q)) return [params.slice(1).filter((event) => uses[event]).map((event) => ({ event_type: event, id: uses[event] }))];
    const setting = /^SELECT (\w+) AS id FROM (\w+) WHERE guild_id = \?$/.exec(q);
    if (setting) return [uses[`${setting[2]}.${setting[1]}`] ? [{ id: uses[`${setting[2]}.${setting[1]}`] }] : []];
    if (/FROM guild_bot_mapping/.test(q)) return [ownBot ? [{ bot_id: 'a' }] : []];
    if (/^INSERT INTO takeover_archived_messages/.test(q)) {
        if (/purge_job_id/.test(q) && !migrated) throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' });
        archived.push({ id: archived.length + 1, guild_id: params[0], channel_id: params[1], message_id: params[2], author_id: params[3], author_name: params[4], content: params[5], embeds: params[6], job: params[8] ?? null });
        return [{ affectedRows: 1 }];
    }
    if (/^DELETE FROM message_logs WHERE message_id IN/.test(q)) { forgotten.push(...params); return [{ affectedRows: params.length }]; }
    return [/^SELECT/i.test(q) ? [] : { affectedRows: 1, insertId: 1 }];
};
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

// ── the server ──
let time, deleted, members, membersFail, onFetch, soon;
const user = (id, username) => ({ id, username, tag: username, bot: id === BOT || id === HOOK, send: async (m) => { dms.push(m); } });
const dms = [];
let channels;
const bits = (...f) => new PermissionsBitField(f);
const ALL = [P.ViewChannel, P.ReadMessageHistory, P.ManageMessages, P.ManageThreads];
function room(id, name, { may = ALL, type = ChannelType.GuildText, archivedThreads = [], parent = null } = {}) {
    const text = type !== ChannelType.GuildForum;
    const c = {
        id, name, type, parent, parentId: parent?.id ?? null, flags: { bitfield: 0 }, list: [], isTextBased: () => text, isThread: () => !!parent || type === ChannelType.PublicThread, permissionsFor: () => bits(...may),
        messages: { fetch: async ({ limit, before, cache }) => {
            assert.equal(cache, false, 'years of messages are not kept in memory');
            await onFetch?.(c);
            const rest = c.list.filter((m) => !m.gone && (!before || BigInt(m.id) < BigInt(before))).sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1)).slice(0, limit);
            return new Collection(rest.map((m) => [m.id, m]));
        }, delete: async (id) => {
            const m = c.list.find((x) => x.id === id);
            assert.equal(purge.wasErased(id), true, 'marked before Discord says that it is gone');
            m.gone = true;
            deleted.push(m.content || m.embeds[0]?.title);
        } },
        ...(parent || type === ChannelType.PublicThread ? {} : { threads: { fetchArchived: async (o, keep) => { assert.equal(keep, false); return { threads: new Collection(o.type === 'public' ? archivedThreads.map((t) => [t.id, t]) : []), hasMore: false }; } } }),
    };
    return c;
}
function post(channel, author, content, more = {}) {
    time += 60_000;
    const id = String((BigInt(time) - 1420070400000n) << 22n);
    const m = { id, channelId: channel.id, author, content, embeds: [], webhookId: null, createdTimestamp: time, mentions: { users: new Collection() }, client: { user: { id: BOT } }, ...more, delete: async () => { throw new Error('ChannelNotCached'); } };   // as discord.js for a closed thread
    channel.list.push(m);
    return m;
}
const guild = {
    id: G, name: 'Maple', ownerId: OWNER, client: { users: { fetch: async (id) => ({ [HERE]: user(HERE, 'here'), [GONE]: user(GONE, 'gone'), [LEFT]: user(LEFT, 'left') })[id] ?? Promise.reject(Object.assign(new Error('Unknown User'), { code: 10013 })) } },
    members: { me: {}, fetch: async (o) => {
        if (membersFail) throw new Error('timeout');
        if (!o || o.time) return members;
        const ids = [].concat(o?.user ?? o);
        const found = members.filter((m) => ids.includes(m.id));
        if (Array.isArray(o?.user)) return found;
        if (!found.size) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
        return found.first();
    } },
};
const purge = await import('../core/member-purge.js');
const erase = await import('../core/member-erase.js');
const { handle } = await import('../commands/admin/admin-purge-handler.js');
const { default: onDelete } = await import('../events/messageDelete.js');
const { invalidateGuildMappingCache } = await import('../utils/custom-bot-check.js');
const member = (id, ...may) => ({ id, permissions: bits(...may), roles: { highest: { position: 1 } }, user: user(id, id) });

const setTimeoutNow = globalThis.setTimeout;
beforeEach(() => {
    jobs = []; nextId = 1; config = null; archived = []; forgotten = []; migrated = true; ownBot = false; reposted = []; uses = {}; dbFails = null; invalidateGuildMappingCache(); guild.client.isDefaultBot = false; deleted = []; membersFail = false; onFetch = null; soon = false; dms.length = 0;
    time = Date.parse('2026-11-01T12:00:00Z');
    members = new Collection([member(OWNER), member(ADMIN, P.Administrator), member(MANAGER, P.ManageGuild), member(HERE)].map((m) => [m.id, m]));
    // Deleting waits 350 ms after every message; not here.
    globalThis.setTimeout = (fn, ms, ...a) => setTimeoutNow(fn, { 350: 0, 4000: 10, ...(soon && { 600000: 10 }) }[ms] ?? ms, ...a);   // and the page looks every four seconds
    const lobby = room('200000000000000001', 'lobby');
    const closed = room('200000000000000021', 'How do I start', { type: ChannelType.PublicThread });
    const forum = room('200000000000000002', 'help', { type: ChannelType.GuildForum, archivedThreads: [closed] });
    const modLog = room('200000000000000003', 'mod-log');
    const appeal = room('200000000000000031', 'what happened then', { type: ChannelType.PublicThread, parent: modLog });
    const staff = room('200000000000000004', 'rules', { may: [P.ViewChannel, P.ReadMessageHistory] });
    channels = { lobby, forum, closed, modLog, appeal, staff };
    guild.channels = { cache: new Collection([lobby, forum, modLog, appeal, staff].map((c) => [c.id, c])), fetch: async () => { if (membersFail) throw new Error('timeout'); return guild.channels.cache; } };
    post(lobby, user(GONE, 'gone'), 'hello from gone');
    post(lobby, user(HERE, 'here'), 'hello from here');
    post(lobby, user(HERE, 'here'), `<@${GONE}> thanks for the raid`);
    post(lobby, user(BOT, 'bot'), `<@${GONE}> reached level 5`);
    post(lobby, user(HOOK, 'News'), 'a post of a webhook', { webhookId: HOOK, author: { id: HOOK, username: 'News', bot: false } });
    post(lobby, user(BOT, 'bot'), '', { embeds: [{ title: 'Joined: Gone', description: 'Welcome gone', fields: [] }] });
    post(lobby, user(LEFT, 'left'), 'bye from left');
    post(closed, user(GONE, 'gone'), 'a question in a closed post');
    post(modLog, user(BOT, 'bot'), `<@${GONE}> was warned`);
    post(modLog, user(GONE, 'gone'), 'gone was staff once');
    post(appeal, user(GONE, 'gone'), 'said in a thread of the mod log');
    post(staff, user(GONE, 'gone'), 'where the bot may not delete');
});
after(() => { globalThis.setTimeout = setTimeoutNow; });

/** Start a job and wait for its end. */
const done = async (start) => { let end; const over = new Promise((r) => { end = r; }); const started = await start(end); return started.ok ? { ...started, ...(await over) } : started; };
const count = (o = {}) => done((onDone) => erase.countErase(guild, { by: ADMIN, ...o, onDone }));
const eraseFrom = (countId, o = {}) => done((onDone) => erase.eraseCounted(guild, { by: ADMIN, countId, ...o, onDone }));
const settle = async () => { for (let n = 0; n < 400 && jobs.some((j) => ['running', 'planned'].includes(j.status)); n++) await new Promise((r) => setTimeoutNow(r, 5)); await new Promise((r) => setTimeoutNow(r, 5)); };
const on = (o = {}) => { config = { guild_id: G, ...purge.DEFAULTS, enabled: 1, grace_minutes: 0, exempt_channels: null, ...o }; };
const SILENT = 'Discord or the database did not answer', no403 = () => Object.assign(new Error('Missing Access'), { status: 403 });
const texts = () => Object.values(channels).flatMap((c) => c.list.filter((m) => !m.gone).map((m) => m.content || m.embeds[0].title));

test('a count finds what former members wrote and what bots posted about them, and touches nothing', async () => {
    const r = await count();
    assert.deepEqual([r.stats.found, r.people, deleted.length, archived.length, forgotten.length], [4, 2, 0, 0, 0]);
    const kept = JSON.parse(jobs[0].result);
    assert.deepEqual(kept.people, [{ id: GONE, name: 'gone', messages: 3 }, { id: LEFT, name: 'left', messages: 1 }], 'who, and how many');
    assert.deepEqual(kept.channels.map((c) => [c.name, c.found]), [['lobby', 3], ['help', 1]], 'closed forum posts too');
    assert.deepEqual(kept.why, { author: 3, record: 1, mention: 0, named: 0 });
    assert.deepEqual(kept.stays, [{ name: 'mod-log', kind: 'record' }, { name: 'rules', kind: 'locked' }], 'and what stays');
    assert.deepEqual([jobs[0].status, jobs[0].dry_run, jobs[0].messages_found], ['complete', 1, 4]);
});

test('other people\'s messages stay unless the server chose otherwise; a webhook is nobody who left', async () => {
    await count();
    const { countId } = { countId: 1 };
    await eraseFrom(countId);
    assert.deepEqual(deleted.sort(), [`<@${GONE}> reached level 5`, 'a question in a closed post', 'bye from left', 'hello from gone'].sort());
    for (const stays of ['hello from here', `<@${GONE}> thanks for the raid`, 'a post of a webhook', 'Joined: Gone', 'said in a thread of the mod log', `<@${GONE}> was warned`, 'where the bot may not delete']) assert.ok(texts().includes(stays), stays);
    assert.deepEqual([archived.length, archived[0].job, forgotten.length], [4, 2, 4], 'a copy marked with the job, and the stored copy of the delete log gone');
});

test('with "also messages that mention them", what others wrote to them and embeds with their name go too', async () => {
    config = { guild_id: G, ...purge.DEFAULTS, include_mentions: 1, exempt_channels: null };
    const r = await count({ userId: GONE });
    assert.deepEqual(r.stats.byReason, { author: 2, record: 1, mention: 1, named: 1 });
});

test('whose words are they: a bot\'s post about one person goes, one that names somebody else too stays, and so does what a webhook passes on', async () => {
    const { lobby } = channels, them = `<@${GONE}>`;
    lobby.list.length = 0;
    const hook = { webhookId: HOOK, author: { id: HOOK, username: 'x', bot: true } }, ours = { ...hook, applicationId: BOT };
    const say = (content, more) => post(lobby, user(BOT, 'bot'), content, more);
    say(`Winners: ${them}, <@${HERE}>`);
    say(`${them} won`);
    say('', { embeds: [{ title: 'log by webhook', description: `Member ${them}` }], ...ours });
    say('component post', { components: [{ components: [{ content: `${them} left` }] }] });
    say(`${them} said by another bot's webhook`, { ...hook, applicationId: '100000000000000088' });
    say('an alert of AutoMod', { author: user(GONE, 'gone'), type: 24 });
    say('the start of a thread', { author: user(GONE, 'gone'), type: 21 });
    const luna = say('as Luna', ours), sol = say(`hi ${them}, as Sol`, ours);
    reposted = [{ message_id: luna.id, user_id: GONE }, { message_id: sol.id, user_id: HERE }];
    const goes = [`${them} won`, 'as Luna', 'component post', 'log by webhook'].sort();
    await count({ userId: GONE });
    await eraseFrom(1);
    assert.deepEqual(deleted.filter((t) => t !== 'a question in a closed post').sort(), goes);
    assert.deepEqual(reposted, [{ message_id: sol.id, user_id: HERE }], 'and who had sent it');
    on({ enabled: 0, include_mentions: 1 });
    await count({ userId: GONE });
    await eraseFrom(3);
    assert.deepEqual(lobby.list.filter((m) => !m.gone).map((m) => m.content), ['an alert of AutoMod', 'the start of a thread'], 'also what mentions them: all but the record and what nobody can delete');
});

test('somebody who only ever wrote under another name is found as well', async () => {
    for (const c of Object.values(channels)) c.list.length = 0;
    const m = post(channels.lobby, { id: HOOK, username: 'Luna', bot: true }, 'as Luna', { webhookId: HOOK });
    reposted = [{ message_id: m.id, user_id: GONE }];
    assert.deepEqual([(await count()).stats.found, JSON.parse(jobs[0].result).people], [1, [{ id: GONE, name: null, messages: 1 }]]);
});

test('moderation records are where the settings send them, whatever the channel is called; when they cannot be read, nothing is erased', async () => {
    const kinds = async () => (await purge.channelScope(guild, { ...purge.DEFAULTS, exempt_channels: null })).skipped.map((s) => `${s.name}: ${s.kind}`);
    const plain = ['mod-log: record', 'rules: locked'];
    assert.deepEqual(await kinds(), plain);
    for (const setting of ['moderation_config.mod_log_channel_id', 'ban_request_config.request_channel_id', 'raid_detection_config.alert_channel_id', 'logging_config.log_channel_id', 'ban']) {
        uses = { [setting]: channels.lobby.id };
        assert.deepEqual(await kinds(), ['lobby: record', ...plain], setting);
    }
    const { LOG_CHANNEL_GROUPS } = await import('../core/logs-setup-plan.js');
    uses = { 'logging_config.log_channel_id': channels.lobby.id, ...Object.fromEntries(LOG_CHANNEL_GROUPS['cf-mod-log'].map((event) => [event, channels.modLog.id])) };
    assert.deepEqual(await kinds(), plain, 'every moderation event has a channel of its own, so the default one is an ordinary log');
    await count();
    dbFails = /FROM moderation_config/;
    const r = await eraseFrom(1);
    assert.deepEqual([r.error, jobs[1].status, deleted.length], [SILENT, 'interrupted', 0]);
});

test('an erase takes what its count showed: not somebody who is back, nothing newer, no other channel', async () => {
    await count();
    members.set(LEFT, member(LEFT));
    post(channels.lobby, user(BOT, 'bot'), `<@${GONE}> came up again later`).createdTimestamp = Date.now() + 60_000;
    const added = room('200000000000000005', 'opened-later');
    post(added, user(GONE, 'gone'), 'in a channel nobody was shown');
    guild.channels.cache.set(added.id, added);
    const r = await eraseFrom(1);
    assert.deepEqual([r.stats.deleted, r.people], [3, 1]);
    assert.ok(texts().includes('bye from left') && texts().includes(`<@${GONE}> came up again later`));
    assert.equal(added.list[0].gone, undefined);
});

test('a closed post that somebody has opened again since the count still belongs to its channel', async () => {
    await count({ userId: GONE });
    channels.closed.parentId = channels.forum.id;
    channels.forum.threads.fetchArchived = async () => ({ threads: new Collection(), hasMore: false });
    guild.channels.cache.set(channels.closed.id, channels.closed);
    await eraseFrom(1);
    assert.ok(deleted.includes('a question in a closed post'));
});

test('what could not be read is said: private threads without Manage Threads, and a list or page Discord refused', async () => {
    const { lobby, forum, closed } = channels;
    lobby.permissionsFor = () => bits(P.ViewChannel, P.ReadMessageHistory, P.ManageMessages);
    closed.messages.fetch = async () => { throw no403(); };
    let r = await count();
    assert.deepEqual([r.stats.unread, JSON.parse(jobs[0].result).blind], [['How do I start'], ['lobby']]);
    forum.threads.fetchArchived = async () => { throw no403(); };
    r = await count();
    assert.deepEqual(r.stats.unread, ['help']);
    const p = await open(ADMIN);
    assert.match(p.text('cfk-erase-rows'), /Private threads that are closed, because the bot needs Manage Threads to see them, in #lobby\.Not read to the end, because Discord did not answer: #help\. Count again to find the rest\./);
});

test('once erased, no name stays with the jobs, and the same count cannot be used again', async () => {
    await count();
    await eraseFrom(1);
    for (const j of jobs) { assert.deepEqual([j.target_ids, j.user_id], [null, null]); assert.doesNotMatch(String(j.result), new RegExp(`gone|left|${GONE}`)); assert.equal(JSON.parse(j.result).peopleTotal, 2); }
    assert.match((await eraseFrom(1)).text, /erased already\. Count again/);
});

test('without a finished count, after a change of the settings, or before the migration there is nothing to press', async () => {
    assert.equal((await eraseFrom(1)).text, 'Count first, so that you see what goes.');
    await count();
    await erase.saveEraseSettings(guild, { by: ADMIN, exempt_channels: [channels.lobby.id, '100000000000000999'] });
    assert.equal(config.exempt_channels, channels.lobby.id, 'only channels of this server');
    membersFail = true;
    assert.match((await erase.saveEraseSettings(guild, { by: OWNER, exempt_channels: [channels.lobby.id, '100000000000000999'] })).text, /could not be checked\. Nothing was saved/, 'and none is dropped while Discord does not say');
    membersFail = false;
    assert.match((await eraseFrom(1)).text, /settings were changed since this count/);
    await count();
    assert.equal(jobs[1].messages_found, 1, 'the exempt channel is left alone');
    assert.equal(JSON.parse(jobs[1].result).stays[0].kind, 'chosen');
    migrated = false;
    await count();
    assert.deepEqual([jobs[2].messages_found, jobs[2].result], [1, null]);
    assert.match((await eraseFrom(3)).text, /migration 687.+Nothing was erased/);
    assert.equal(deleted.length, 0);
});

test('Administrator, asked live; and never about somebody who is in the server or when Discord does not say who is', async () => {
    assert.match((await count({ by: GONE })).text, /^You are not in this server, or Discord did not answer just now/);
    for (const by of [MANAGER]) for (const r of [await count({ by }), await eraseFrom(1, { by }), await erase.stopErase(guild, { by, jobId: 1 }), await erase.resumeErase(guild, { by }), await erase.saveEraseSettings(guild, { by, enabled: 1 })]) assert.equal(r.text, erase.NEEDED);
    assert.deepEqual([jobs.length, config], [0, null]);
    assert.match((await count({ userId: HERE })).text, /here is still in this server\. This only erases people who have left/);
    assert.equal((await count({ userId: '100000000000000099' })).text, 'Discord knows nobody with this ID.');
    membersFail = true;
    assert.equal((await count({ by: OWNER, userId: GONE })).text, 'Discord did not answer just now. Try again in a moment.');
    membersFail = false;
    await count();
    membersFail = true;
    const r = await done((onDone) => erase.eraseCounted(guild, { by: OWNER, countId: 1, onDone }));   // the owner is known without the member list
    assert.deepEqual([r.error, jobs[1].status, deleted.length], [SILENT, 'interrupted', 0], 'then nothing is deleted');
    const now = await done((onDone) => erase.eraseNow(guild, { by: OWNER, onDone }));
    assert.match(now.error, /did not send the whole member list, so nobody can tell who has left\. Nothing was deleted/);
    assert.equal(deleted.length, 0);
});

test('one at a time, and it can be stopped: what is deleted stays deleted, the rest stays', async () => {
    await count();
    let second;
    onFetch = async (c) => { if (c.name === 'help' || second) return; second = [await erase.countErase(guild, { by: ADMIN }), null]; };
    const r = await done(async (onDone) => { const s = await erase.eraseCounted(guild, { by: ADMIN, countId: 1, onDone }); onFetch = async (c) => { if (c.name === 'How do I start') { second = await erase.countErase(guild, { by: ADMIN }); await erase.stopErase(guild, { by: ADMIN, jobId: s.jobId }); } }; return s; });
    assert.match(second.text, /Job #2 is still running in this server/);
    assert.deepEqual([r.cancelled, jobs[1].status], [true, 'cancelled']);
    assert.ok(texts().includes('a question in a closed post'));
    assert.match((await erase.stopErase(guild, { by: ADMIN, jobId: 2 })).text, /already cancelled/);
    assert.ok(JSON.parse(jobs[0].result).people.length, 'the count is still good for another try');
});

test('after a restart it goes on where it was, by the same count', async () => {
    await count();
    jobs.push({ ...jobs[0], id: 2, dry_run: 0, status: 'interrupted', phase: 'purge', result: JSON.stringify({ ...JSON.parse(jobs[0].result), people: undefined, countId: 1 }), done_channels: JSON.stringify([channels.lobby.id]), messages_found: 3, messages_deleted: 3 });
    const r = await done((onDone) => erase.resumeErase(guild, { by: ADMIN, onDone }));
    assert.deepEqual([r.jobId, deleted, jobs[1].messages_deleted, jobs[1].status], [2, ['a question in a closed post'], 4, 'complete'], 'the lobby was finished before');
    assert.equal(jobs[0].target_ids, null, 'the names of the count go as well');
    assert.equal((await erase.resumeErase(guild, { by: ADMIN })).text, 'Nothing was interrupted.');
});

test('a count that a restart interrupted still shows all of it: whom it had found, and what it had counted', async () => {
    const row = { guild_id: G, user_id: null, kind: 'backfill', reason: 'manual', status: 'interrupted', dry_run: 1, started_at: new Date(), done_channels: JSON.stringify([channels.lobby.id]), messages_found: 0, messages_scanned: 7, result: null };
    jobs.push({ ...row, id: 1, phase: 'find', target_ids: JSON.stringify([[GONE, 'gone'], [LEFT, 'left']]) });   // both wrote in the lobby, which it had read
    await done((onDone) => erase.resumeErase(guild, { by: ADMIN, onDone }));
    assert.deepEqual(JSON.parse(jobs[0].result).people.map((p) => p.name), ['gone', 'left']);
    const all = JSON.parse(jobs[0].result);
    jobs.push({ ...row, id: 2, phase: 'purge', target_ids: jobs[0].target_ids, messages_found: 50, result: JSON.stringify({ ...all, channels: all.channels.slice(0, 1), people: [{ id: GONE, name: 'gone', messages: 2 }, { id: LEFT, name: 'left', messages: 1 }] }) });
    await done((onDone) => erase.resumeErase(guild, { by: ADMIN, onDone }));
    const { channels: where, people } = JSON.parse(jobs[1].result);
    assert.deepEqual([where, people, jobs[1].messages_found], [all.channels, all.people, 4]);
});

test('when Discord stops answering in the middle, an erase stands still, keeps its names and goes on from there', async () => {
    await count();
    const { lobby } = channels, remove = lobby.messages.delete;
    let left = 1;
    lobby.messages.delete = async (id) => { if (!left--) throw new Error('socket hang up'); return remove(id); };
    let r = await eraseFrom(1);
    assert.deepEqual([r.error, jobs[1].status, jobs[1].messages_deleted, deleted.length], [SILENT, 'interrupted', 1, 1]);
    assert.equal(forgotten.length, 1, 'the stored copy of what is gone went all the same');
    assert.ok(jobs[0].target_ids && jobs[1].target_ids);
    lobby.messages.delete = async (id) => { if (lobby.list.find((m) => m.id === id).content.startsWith('hello')) throw Object.assign(new Error('Unknown Message'), { status: 404 }); return remove(id); };
    config = { guild_id: G, ...purge.DEFAULTS, include_mentions: 1, exempt_channels: null };
    assert.match((await erase.resumeErase(guild, { by: ADMIN })).text, /settings were changed since job #2 was started\. Leave it and count again/);
    config = null;
    r = await done((onDone) => erase.resumeErase(guild, { by: ADMIN, onDone }));
    assert.deepEqual([jobs[1].status, jobs[1].messages_deleted, jobs[1].messages_failed, jobs[1].target_ids], ['complete', 3, 1, null], 'one that was gone already does not stop it');
    lobby.messages.fetch = async () => { throw new Error('socket hang up'); };
    r = await count();
    assert.deepEqual([r.error, jobs[2].status], [SILENT, 'interrupted'], 'nor is a channel that did not answer one that was read');
    const p = await open(ADMIN);
    assert.match(p.text('cfk-erase-rows'), /CountingInterruptedIt got to .+ and can go on from there\.What stopped it: Discord or the database did not answerGo onLeave it/);
});

test('automatic erases that Discord did not answer are tried again after a while, one after the other, until they are switched off', async () => {
    on();
    soon = true;
    const { lobby } = channels, read = lobby.messages.fetch;
    let tries = 0;
    lobby.messages.fetch = async (o) => { if (++tries < 3) throw new Error('socket hang up'); return read(o); };
    const row = { guild_id: G, kind: 'member', phase: 'purge', dry_run: 0, result: null, done_channels: null, started_at: new Date(), status: 'running', reason: 'leave' };
    jobs.push({ ...row, id: 1, target_ids: JSON.stringify([[GONE, null]]) }, { ...row, id: 2, target_ids: JSON.stringify([[LEFT, null]]) });
    const all = () => jobs.map((j) => j.status);
    await erase.takeUp({ guilds: { cache: new Collection([[G, guild]]) } });
    for (let n = 0; n < 200 && all().some((s) => s !== 'complete'); n++) await new Promise((r) => setTimeoutNow(r, 5));
    assert.deepEqual([all(), deleted.length, tries > 3], [['complete', 'complete'], 4, true]);
    jobs = [{ ...row, id: 3, status: 'interrupted', target_ids: JSON.stringify([[GONE, null]]) }];
    config.enabled = 0;
    post(lobby, user(GONE, 'gone'), 'written before they left');
    await erase.takeUp({ guilds: { cache: new Collection([[G, guild]]) } });
    for (let n = 0; n < 40 && jobs[0].status === 'interrupted'; n++) await new Promise((r) => setTimeoutNow(r, 5));
    assert.deepEqual([jobs[0].status, deleted.length], ['cancelled', 4]);
});

test('where a server has chosen it, whoever leaves is erased after the waiting time, everybody who is due in one job', async () => {
    assert.equal((await erase.eraseLater(guild, GONE, 'leave')).queued, false, 'off until somebody switches it on');
    on();
    for (const [id, why] of [[GONE, 'leave'], [LEFT, 'kick'], [GONE, 'leave']]) await erase.eraseLater(guild, id, why);
    assert.deepEqual([await erase.waitingIn(G), jobs.length], [2, 2], 'nobody is on the list twice');
    await settle();
    assert.deepEqual([jobs.length, jobs[0].status, jobs[0].messages_deleted, jobs[0].user_id, jobs[0].target_ids], [1, 'complete', 4, null, null]);
    assert.equal(archived.length, 4);
    on({ grace_minutes: 5 });
    await erase.eraseLater(guild, GONE, 'leave');
    await new Promise((r) => setTimeoutNow(r, 20));
    assert.equal(jobs[1].status, 'planned', 'the waiting time');
});

test('a ban counts as a ban, whichever event comes first; whoever is back stays, and so does everybody once it is switched off', async () => {
    on({ on_ban: 0, grace_minutes: 5 });
    await erase.eraseLater(guild, GONE, 'ban');
    assert.equal((await erase.eraseLater(guild, GONE, 'leave')).why, 'it was a ban');
    await erase.eraseLater(guild, LEFT, 'leave');
    assert.equal(jobs.length, 1);
    await erase.eraseLater(guild, LEFT, 'ban');
    assert.equal(jobs.length, 0, 'what a banned person wrote is to stay in this server');
    const other = '100000000000000050';
    on();
    await erase.eraseLater(guild, other, 'leave');
    members.set(other, member(other));
    await settle();
    on();
    await erase.eraseLater(guild, '100000000000000051', 'leave');
    config.enabled = 0;
    await settle();
    assert.deepEqual([jobs, deleted], [[], []]);
});

test('a restart loses nobody, and an erase of one person never becomes one of everybody', async () => {
    on({ grace_minutes: 5 });
    const row = { guild_id: G, kind: 'member', phase: 'purge', dry_run: 0, target_ids: null, result: null, done_channels: null, started_at: new Date(Date.now() - 6 * 60_000) };
    jobs.push({ ...row, id: 1, user_id: LEFT, reason: 'manual', status: 'running' }, { ...row, id: 2, user_id: GONE, reason: 'ban', status: 'running', phase: 'find' });
    nextId = 3;
    const client = { guilds: { cache: new Collection([[G, guild]]) } };
    await erase.takeUp(client);
    for (let n = 0; n < 200 && jobs[1].status !== 'complete'; n++) await new Promise((r) => setTimeoutNow(r, 5));
    assert.deepEqual([jobs[0].status, jobs[1].status, jobs[1].messages_deleted], ['interrupted', 'complete', 3], 'an automatic one goes on, somebody has to say so for another');
    assert.ok(texts().includes('bye from left'), 'the others who left were never meant');
    jobs = [{ ...row, id: 3, user_id: LEFT, reason: 'leave', status: 'planned', target_ids: JSON.stringify([[LEFT, null]]) }];
    await erase.takeUp(client);
    await settle();
    assert.deepEqual([jobs[0].status, texts().includes('bye from left')], ['complete', false], 'the waiting time ran on meanwhile');
});

test('the main bot leaves a server that has a bot of its own to that one', async () => {
    on();
    ownBot = guild.client.isDefaultBot = true;
    assert.equal((await erase.eraseLater(guild, '100000000000000052', 'leave')).why, 'the server has a bot of its own');
    jobs.push({ id: 1, guild_id: G, status: 'running', reason: 'manual' });
    await erase.takeUp({ isDefaultBot: true, guilds: { cache: new Collection([[G, guild]]) } });
    assert.deepEqual([jobs.length, jobs[0].status], [1, 'running'], 'it may well be running there');
});

test('the command: a count by default, the real thing with the name of the server, and the result by DM', async () => {
    const run = async (sub, { by = ADMIN, ...options } = {}) => {
        const told = [];
        const say = async (m) => { told.push(m.content ?? m.embeds?.[0]?.data ?? m); };
        const i = { guild, user: { ...user(by, 'admin') }, member: members.get(by), options: { getSubcommand: () => sub, getUser: () => options.user ?? null, getString: (n) => options[n] ?? null, getBoolean: (n) => options[n] ?? null, getInteger: (n) => options[n] ?? null }, reply: say, editReply: say, deferReply: async () => {} };
        await handle(i);
        await settle();
        return told[0];
    };
    for (const sub of ['settings', 'departed', 'member', 'backfill', 'status', 'resume', 'cancel']) assert.equal(await run(sub, { by: MANAGER }), erase.NEEDED, sub);
    assert.match((await run('backfill', { confirm: 'maple' })).title, /^Dry run/, 'not the name');
    assert.equal(deleted.length, 0);
    assert.match(dms[0].embeds[0].data.description, /\*\*4\*\* message\(s\) would be deleted/);
    assert.match((await run('member', { user: user(GONE, 'gone'), confirm: 'Maple' })).title, /^Erasing gone/);
    assert.deepEqual([deleted.length, jobs[1].target_ids], [3, null]);
    assert.match(dms[1].embeds[0].data.title, /^Purged gone/);
    assert.match(JSON.stringify(await run('settings', { archive: false })), /45 days/);
    assert.equal(config.archive_before, 0);
});

test('the log of used commands does not name whom somebody erased', async () => {
    const { keepsOptionsPrivate } = await import('../core/command-words.js');
    assert.deepEqual(['utilities erase member', 'erase member', 'utilities selfbot'].map((path) => keepsOptionsPrivate(path)), [true, true, false]);
});

test('an erased message is not written to the delete log', async () => {
    const m = post(channels.lobby, user(GONE, 'gone'), 'not logged');
    config = { guild_id: G, ...purge.DEFAULTS, exempt_channels: null };
    await purge.run(guild, new Map([[GONE, 'gone']]), { dryRun: false });
    assert.equal(purge.wasErased(m.id), true);
    const starboard = [];
    const gone = (id) => onDelete.execute({ id, guild, guildId: G, client: { isDefaultBot: false, user: { id: BOT }, starboardManager: { handleMessageDelete: async (x) => { starboard.push(x.id); } } }, content: 'words', embeds: [], attachments: new Collection(), channel: { id: channels.lobby.id, name: 'lobby' }, channelId: channels.lobby.id, partial: false, author: m.author });
    asked.length = 0;
    await gone(m.id);
    assert.deepEqual([starboard, asked], [[m.id], []], 'its copy on the starboard goes with it, and nobody asks how to log it');
    await gone('900000000000000001');
    assert.ok(asked.length > 0, 'another message is looked up and logged as ever');
});

test('migration 687 can run twice, and the sweep only takes the copies of erased messages', async () => {
    const { up, down, RETENTION_ROWS } = await import('../migrations/687_member_erase.js');
    const { sweepGuard } = await import('../jobs/retention-sweeper.js');
    const { COPY_DAYS } = erase;
    const have = new Set(), done = [];
    const db = { query: async (sql, params = []) => {
        if (/information_schema/.test(sql)) return [have.has(params.join('.')) ? [{ 1: 1 }] : []];
        done.push(sql);
        const [, table, change, column] = /ALTER TABLE `(\w+)` (ADD|DROP) COLUMN `(\w+)`/.exec(sql) ?? [];
        if (change) have[change === 'ADD' ? 'add' : 'delete'](`${table}.${column}`);
        return [{}];
    } };
    await up(db);
    assert.deepEqual([...have], ['member_purge_jobs.result', 'takeover_archived_messages.purge_job_id']);
    const first = done.splice(0).filter((sql) => /ALTER/.test(sql));
    assert.equal(first.length, 2);
    await up(db);
    assert.deepEqual(done.filter((sql) => !/^INSERT IGNORE INTO data_retention_policy/.test(sql)), []);
    await down(db);
    assert.equal(have.size, 0);
    done.length = 0;
    await up(db);
    assert.deepEqual(done.filter((sql) => /ALTER/.test(sql)), first, 'and again after it was undone');
    assert.deepEqual(RETENTION_ROWS.map(([table, , days]) => [table, days, sweepGuard(table)]), [['takeover_archived_messages', COPY_DAYS, '`purge_job_id` IS NOT NULL'], ['member_purge_jobs', 90, null]]);
});

// ── the page ──
const { default: router } = await import('../dashboard/routes/api/features/member-erase.js');
const { rpcHandlers } = await import('../core/bot-bridge/server.js');
const { openPage, viaApp } = await import('./fixtures/page-dom.js');
const app = express();
let summary;
app.use(express.json(), (req, res, next) => { Object.assign(req, { guildObject: guild, user: { id: req.get('x-as') } }); res.on('finish', () => { summary = res.locals.changeSummary ?? summary; }); next(); });
app.use('/api/guilds/:guildId/erase', router);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const api = `/api/guilds/${G}/erase`;
const bot = { isDefaultBot: true, guilds: { cache: new Collection([[G, guild]]) } };
const here = { getLocalClientForGuild: () => bot };
after(() => { server.closeAllConnections?.(); server.close(); delete globalThis.botManager; });
beforeEach(() => { summary = undefined; globalThis.botManager = here; });
const open = (who, o = {}) => openPage('_erase-members', { locals: { guild: { id: G } }, answer: viaApp(origin, who), ...o });
const until = async (p, pattern) => { for (let n = 0; n < 100 && !pattern.test(p.text('cfk-erase-rows')); n++) await p.idle(); assert.match(p.text('cfk-erase-rows'), pattern); };

test('the page: count, look at what goes and what stays, and erase it after one question that says there is no way back', async () => {
    const p = await open(ADMIN);
    await p.submit(p.$('cfk-erase-form'));
    await until(p, /Nothing is erased yet/);
    const shown = p.text('cfk-erase-rows');
    assert.match(shown, /4 messages by or about 2 people who have leftNothing is erased yetCounted .+Erase them/);
    assert.match(shown, /In 2 channels#lobby 3, #help 1/);
    assert.match(shown, /2 peoplegone3 messagesCount only themleft1 messageCount only them/);
    assert.match(shown, /What staysWhat other members wrote, also when it mentions them, and bot posts that name somebody else too\.Moderation records: #mod-log\.Where the bot may not delete messages: #rules\.Discord's own audit log, which keeps 45 days\./);
    assert.doesNotMatch(shown + p.text('cfk-erase-settings'), /\bundefined\b|\bNaN\b/);
    await p.press('Erase them');
    assert.deepEqual([deleted.length, summary], [0, undefined]);
    assert.match(p.text('cfk-erase-rows'), /Erase these 4 messages for good\?Discord has no undo, and neither do we\. It takes about 1 minute\. .+ You can download the texts here for 30 days\.Erase for goodCancel/);
    await p.press('Erase for good');
    await until(p, /4 messages erased/);
    assert.deepEqual([deleted.length, summary], [4, 'Started erasing the messages of former members (job 2)']);
    assert.match(p.text('cfk-erase-rows'), /4 messages erased.+2 peopleDownload the copyIn 2 channels.+Earlier.+4 messages counted/);
    assert.equal(p.all('#cfk-erase-rows a')[0].getAttribute('href'), `${api}/2/copy`);
    assert.deepEqual(p.unnamed(), []);
});

test('one person: by their ID, or out of a count of everybody; an empty ID is not everybody', async () => {
    const p = await open(ADMIN);
    p.$('cfk-erase-who').value = 'one';
    p.$('cfk-erase-who').dispatchEvent(new p.window.Event('change'));
    assert.equal(p.$('cfk-erase-one').hidden, false);
    await p.submit(p.$('cfk-erase-form'));
    assert.match(p.text('cfk-erase-foot'), /Choose the person first/);
    assert.equal(jobs.length, 0);
    p.$('cfk-erase-person').value = `<@${LEFT}>`;
    await p.submit(p.$('cfk-erase-form'));
    await until(p, /1 message by or about left/);
    p.$('cfk-erase-who').value = '';
    await p.submit(p.$('cfk-erase-form'));
    await until(p, /by or about 2 people who have left/);
    await p.click(p.all('#cfk-erase-rows button').find((b) => b.getAttribute('aria-label') === 'Count only the messages of gone'));
    await until(p, /3 messages by or about gone/);
});

test('without Administrator: the numbers, no name, and nothing to press', async () => {
    await count();
    const p = await open(MANAGER);
    const text = p.text('cfk-erase-rows');
    assert.match(text, /4 messages by or about 2 people who have left/);
    assert.doesNotMatch(text, /gone|lobby|mod-log|Erase them|Count only/);
    assert.match(p.text('cfk-erase-foot'), /You need the Administrator permission/);
    assert.ok(p.all('form input, form select, form button').every((c) => c.disabled));
    const as = async (method, path, body) => (await viaApp(origin, MANAGER)(method, api + path, body && JSON.stringify(body)));
    for (const [method, path, body] of [['POST', '/count', {}], ['POST', '/1/start', {}], ['POST', '/1/stop', {}], ['POST', '/1/resume', {}], ['PUT', '/settings', { exempt_mod_logs: false }]]) assert.deepEqual(await as(method, path, body), { status: 400, body: { error: erase.NEEDED } }, path);
    assert.equal((await as('GET', '/1/copy')).status, 403);
    assert.doesNotMatch(JSON.stringify(await as('GET', '/progress')), /gone|lobby/);
});

test('the settings: erasing on its own is switched on after a question, and what is not saved yet survives a count', async () => {
    const p = await open(ADMIN);
    p.dialog.yes = false;
    assert.deepEqual([p.$('cfk-erase-enabled').checked, p.$('cfk-erase-when').hidden, p.$('cfk-erase-records').checked, p.$('cfk-erase-archive').checked, p.$('cfk-erase-wait').value], [false, true, true, true, '5']);
    assert.deepEqual(p.all('#cfk-erase-channels option').map((o) => o.textContent), ['#help', '#lobby', '#mod-log', '#rules'], 'not the threads');
    p.all('#cfk-erase-channels option')[1].selected = true;
    p.$('cfk-erase-enabled').checked = true;
    p.$('cfk-erase-enabled').dispatchEvent(new p.window.Event('change'));
    assert.equal(p.$('cfk-erase-when').hidden, false);
    await p.submit(p.$('cfk-erase-settings'));
    assert.match(p.dialog.asked[0], /^Erase everybody who leaves from now on\? It happens automatically and for good/);
    assert.equal(config, null, 'thought better of it');
    await p.submit(p.$('cfk-erase-form'));
    await until(p, /Nothing is erased yet/);
    assert.deepEqual([p.$('cfk-erase-enabled').checked, p.$('cfk-erase-channels').selectedOptions.length], [true, 1]);
    p.dialog.yes = true;
    await p.submit(p.$('cfk-erase-settings'));
    assert.deepEqual([config.enabled, config.exempt_channels, config.grace_minutes], [1, channels.lobby.id, 5]);
    assert.equal(summary, 'Erasing former members: automatically 5 minutes after they leave, are kicked, or are banned; what mentions them stays; moderation records stay; 1 channel left alone; with a copy');
    assert.match(p.text('cfk-erase-rows'), /The settings below were changed since\. Count again before you erase/);
    assert.ok(!p.all('#cfk-erase-rows button').some((b) => b.textContent === 'Erase them'));
    for (const id of ['cfk-erase-leave', 'cfk-erase-kick', 'cfk-erase-ban']) p.$(id).checked = false;
    await p.submit(p.$('cfk-erase-settings'));
    assert.match(p.text('cfk-erauto-foot'), /Choose when people are erased/);
});

test('the dashboard has it done where the bot of the server is, and says so when that one does not answer', async () => {
    const asked = [];
    const there = rpcHandlers({ ...here, getClient: () => null, getClientForGuild: () => bot });
    globalThis.botManager = { getLocalClientForGuild: () => null, getClientForGuild: () => ({ botId: '100000000000000003' }), remoteRpc: async (method, args, key) => { asked.push([method, args[0].action, key]); return there[method](...args); } };
    const post = viaApp(origin, ADMIN);
    assert.equal((await post('POST', `${api}/count`, '{}')).body.jobId, 1);
    await settle();
    assert.equal((await post('POST', `${api}/1/start`, '{}')).body.jobId, 2);
    await settle();
    assert.deepEqual([asked, deleted.length], [[['erase.call', 'count', '100000000000000003'], ['erase.call', 'erase', '100000000000000003']], 4]);
    assert.equal((await there['erase.call']({ guildId: G, action: 'constructor' })).ok, false);
    globalThis.botManager.remoteRpc = async () => { throw new Error('connect refused'); };
    const r = await post('POST', `${api}/count`, '{}');
    assert.deepEqual([r.status, /did not answer just now\. Try again/.test(r.body.error)], [503, true]);
});

test('the copy is a file for administrators: what was erased, by whom, where and when', async () => {
    await count();
    await eraseFrom(1);
    archived.push({ ...archived[0], id: 9, content: 'a post another bot had made', job: null });
    for (const [id, more] of [[80n, { content: '', attachments: new Map([['1', { name: 'cat.png' }]]) }], [81n, { content: '', components: [{ components: [{ content: 'a component post' }] }] }]]) channels.lobby.list.push({ ...channels.lobby.list[0], id: `9000000000000000${id}`, gone: false, ...more });
    const before = archived.length;
    jobs.push({ id: 7, guild_id: G, status: 'running' });
    await purge.run(guild, new Map([[GONE, 'gone']]), { dryRun: false, jobId: 7, config: { ...purge.DEFAULTS, exempt_channels: null } });
    assert.deepEqual(archived.slice(before).map((a) => a.content).sort(), ['[file: cat.png]', 'a component post']);
    const get = (who, id) => fetch(`${origin}${api}/${id}/copy`, { headers: { 'x-as': who } });
    const r = await get(ADMIN, 2);
    assert.match(r.headers.get('content-disposition'), /attachment; filename="erased-messages-2\.csv"/);
    const lines = (await r.text()).trim().split('\r\n');
    assert.equal(lines.length, 5);
    assert.match(lines[0], /Time \(UTC\),Channel,Name,User ID,Message/);
    assert.ok(lines.includes(`2026-11-01 12:01:00,lobby,gone,${GONE},hello from gone`), lines.join('\n'));
    assert.equal((await get(ADMIN, 1)).status, 404, 'a count has none');
});
