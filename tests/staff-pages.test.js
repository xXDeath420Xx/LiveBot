/*
 * What somebody may set on a page of the dashboard is what they could do themselves in Discord. Manage Server opens every page and gives
 * neither the right to ban, nor to ping everybody, nor to write in every channel.
 *   - ban request roles: approver roles ban with /ban, requester roles kick (core/ban-requests.js)
 *   - scheduled messages: the bot writes and pings on somebody's behalf, again and again (core/scheduled-announcements-manager.js)
 * The real routes and rules; no database, no Discord.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { twoServers, HERE, OURS, STAFF } from './fixtures/two-servers.js';

const { default: pool } = await import('../utils/db.js');
const { default: moderation } = await import('../dashboard/routes/api/features/moderation-messages.js');
const { default: scheduled } = await import('../dashboard/routes/api/features/scheduled-messages.js');

const HELPER = '300000000000000021', KICKS = '300000000000000022', BANS = '300000000000000023', PINGS = '300000000000000024';   // STAFF is the owner
const [MODS, JUNIORS, OLD, NEWS] = ['500000000000000011', '500000000000000012', '500000000000000013', '500000000000000014'];
const CLOSED = '400000000000000009';   // a channel only the owner can write in
const RIGHTS = { [HELPER]: [], [KICKS]: [P.KickMembers], [BANS]: [P.BanMembers, P.KickMembers], [PINGS]: [P.MentionEveryone] };

const w = twoServers().install();
const { guild, channel } = w;
for (const [id, name, mentionable] of [[MODS, 'Mods', false], [JUNIORS, 'Juniors', false], [NEWS, 'News', true]]) guild.roles.cache.set(id, { id, name, mentionable, position: 5, permissions: new PermissionsBitField() });
const everybody = guild.members.fetch;
guild.members.fetch = async (id) => { const m = await everybody(id); return RIGHTS[m.id] ? { ...m, permissions: new PermissionsBitField([P.ManageGuild, ...RIGHTS[m.id]]) } : m; };
const mayWrite = (who) => ({ has: () => who.id === STAFF });
guild.channels.cache.set(CLOSED, { ...channel, id: CLOSED, name: 'news', permissionsFor: mayWrite });

let rows = {}, wrote = [];
const real = { execute: pool.execute, query: pool.query };
pool.execute = pool.query = async (sql, p = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (!/^SELECT/.test(q)) { wrote.push(q); return [{ affectedRows: 1, insertId: 5 }]; }
    if (/COUNT\(\*\)/.test(q)) return [[{ n: 0 }]];
    return [rows[/ FROM (\w+)/.exec(q)?.[1]] ?? []];
};

let by = STAFF;
const app = express().use(express.json(), (req, _res, next) => { Object.assign(req, { user: { id: by, username: 'kestrel' }, guildObject: guild, botClient: w.client }); next(); });
app.use('/api/guilds/:guildId/moderation', moderation);
app.use('/api/guilds/:guildId/scheduled-messages', scheduled);
const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
test.after(async () => { server.close(); Object.assign(pool, real); delete globalThis.botManager; await pool.end().catch(() => {}); });

/** What somebody reads after sending `body`: [status, the refusal or null, was anything saved]. */
async function send(who, method, path, body) {
    by = who; wrote = [];
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/guilds/${HERE}/${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return [r.status, (await r.json()).error ?? null, wrote.length > 0];
}
const saved = async (...args) => { const [status, error, written] = await send(...args); assert.deepEqual([error, written, status < 300], [null, true, true], JSON.stringify(args)); };
const refused = async (why, ...args) => { const [status, error, written] = await send(...args); assert.match(error ?? 'saved', why, JSON.stringify(args)); assert.deepEqual([status, written], [403, false]); };

test('ban requests: a role that may ban or kick is added by somebody who may do that', async () => {
    const save = (who, approverRoleIds, requesterRoleIds, channelId = OURS) => [who, 'PUT', 'moderation/ban-requests', { channelId, approverRoleIds, requesterRoleIds }];
    rows = {};
    await refused(/approver role can ban with \/ban\. You need the Ban Members permission/, ...save(HELPER, [MODS], []));
    await refused(/approver role can ban/, ...save(KICKS, [MODS], [JUNIORS]));
    await refused(/requester role can kick with \/ban\. You need the Kick Members permission/, ...save(HELPER, [], [JUNIORS]));
    await saved(...save(KICKS, [], [JUNIORS]));
    await saved(...save(BANS, [MODS], [JUNIORS]));
    await saved(...save(STAFF, [MODS], [JUNIORS]));

    // What is on the lists stays, whoever saves the rest of the box; a role can be taken off by everybody. One that is gone is neither.
    rows = { ban_request_config: [{ request_channel_id: null, approver_role_ids: JSON.stringify([MODS, OLD]), requester_role_ids: JSON.stringify([JUNIORS]) }] };
    await saved(...save(HELPER, [MODS], [JUNIORS]));
    await saved(...save(HELPER, [], []));
    await refused(/approver role can ban/, ...save(HELPER, [MODS, JUNIORS], [JUNIORS]));
    await refused(/requester role can kick/, ...save(HELPER, [MODS], [JUNIORS, MODS]));
});

const daily = { mode: 'days', days: [0, 1, 2, 3, 4, 5, 6], time: '18:00' };
const ROW = { id: 5, guild_id: HERE, channel_id: OURS, name: 'Evening', message_content: 'Good evening', embed_data: null, poll_data: null, ping_role_id: null, schedule_type: 'daily', schedule_value: '18:00', next_run: new Date(Date.now() + 3600_000), end_at: null, max_runs: null, run_count: 0, enabled: 1 };
/** What the page sends for ROW, with changes. */
const form = (more = {}) => ({ name: 'Evening', channel_id: OURS, message_content: 'Good evening', embed: null, poll: null, ping_role_id: '', schedule: daily, end_date: '', max_runs: '', enabled: true, ...more });

test('scheduled messages: a new one goes where somebody can write and pings what they could ping', async () => {
    rows = { scheduled_announcements: [ROW] };
    const make = (who, more) => [who, 'POST', 'scheduled-messages', form(more)];
    await saved(...make(HELPER));
    await saved(...make(HELPER, { ping_role_id: NEWS }));   // everybody may mention it
    await refused(/You cannot ping "Mods" yourself/, ...make(HELPER, { ping_role_id: MODS }));
    await refused(/You cannot ping everyone yourself/, ...make(HELPER, { ping_role_id: 'everyone' }));
    await refused(/You cannot write in #news yourself/, ...make(PINGS, { channel_id: CLOSED }));
    for (const ping_role_id of [MODS, 'everyone']) await saved(...make(PINGS, { ping_role_id }));
    await saved(...make(STAFF, { channel_id: CLOSED, ping_role_id: 'everyone' }));
});

test('scheduled messages: a saved ping does not carry the words of somebody who could not ping', async () => {
    const change = (who, more) => [who, 'PUT', 'scheduled-messages/5', more];
    for (const ping_role_id of [MODS, 'everyone']) {
        rows = { scheduled_announcements: [{ ...ROW, ping_role_id }] };
        await saved(...change(HELPER, form({ ping_role_id })));   // nothing about the post is different
        await saved(...change(HELPER, form({ ping_role_id, name: 'Another name for the page' })));
        for (const more of [{ message_content: 'Look at my shop' }, { embed: { title: 'Mine' } }, { poll: { question: 'Mine?', answers: 'Yes\nNo' } }, { schedule: { mode: 'interval', interval_value: 60, interval_unit: 'minutes' } }]) {
            await refused(/You cannot ping/, ...change(HELPER, form({ ping_role_id, ...more })));
        }
        await saved(...change(HELPER, form({ message_content: 'Look at my shop' })));   // without the ping
        await saved(...change(HELPER, { enabled: false }));
        await saved(...change(PINGS, form({ ping_role_id, message_content: 'New words' })));
        rows = { scheduled_announcements: [{ ...ROW, ping_role_id, enabled: 0 }] };
        await refused(/You cannot ping/, ...change(HELPER, { enabled: true }));
        await saved(...change(PINGS, { enabled: true }));
    }
    // Set up by the owner in a channel others cannot write in: it stays there, but nobody else moves one to it.
    rows = { scheduled_announcements: [{ ...ROW, channel_id: CLOSED }] };
    await saved(...change(HELPER, form({ channel_id: CLOSED, message_content: 'New words' })));
    rows = { scheduled_announcements: [ROW] };
    await refused(/You cannot write in #news yourself/, ...change(HELPER, form({ channel_id: CLOSED })));
});

test('scheduled messages: "Send now" is writing and pinging right now', async () => {
    const now = (who) => [who, 'POST', 'scheduled-messages/5/send', {}];
    for (const [more, why] of [[{ ping_role_id: MODS }, /You cannot ping "Mods"/], [{ ping_role_id: 'everyone' }, /You cannot ping everyone/], [{ channel_id: CLOSED }, /You cannot write in #news/]]) {
        rows = { scheduled_announcements: [{ ...ROW, ...more }] };
        w.ours.length = 0;
        await refused(why, ...now(HELPER));
        assert.deepEqual(w.did(), [], 'nothing is posted');
        assert.equal((await send(...now(STAFF)))[1], null);
        assert.deepEqual(w.did(), ['send']);
    }
});
