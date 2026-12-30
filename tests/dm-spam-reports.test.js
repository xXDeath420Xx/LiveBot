import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';

/*
 * Reports of scam DMs and the list servers share (core/dm-spam-reports.js), against a small stand-in database:
 *   - a report counts only after staff of that server confirmed it, and it takes different servers AND different members
 *   - a server that switched reports off takes none
 *   - the review card goes only to a channel of the server the report was made in, and only its staff can decide on it
 */
const BAD = '100000000000000050';
const server = (n) => String(100000000000000000n + BigInt(n));
const person = (n) => String(100000000000001000n + BigInt(n));

const db = { reports: [], configs: new Map(), listed: [], counted: 0 };
const reset = () => { db.reports = []; db.configs.clear(); db.listed = []; db.counted = 0; };
const real = { execute: pool.execute, query: pool.query };
pool.execute = pool.query = async (sql, p = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT \* FROM join_gate_config/.test(q)) return [[db.configs.get(p[0])].filter(Boolean), []];
    if (/^SELECT jgc\.network_report_threshold/.test(q)) return [[...new Set(db.reports.map((r) => r.guild_id))].map((g) => db.configs.get(g)).filter(Boolean), []];
    if (/^INSERT INTO dm_spam_reports/.test(q)) { db.reports.push({ id: db.reports.length + 1, reported_user_id: p[0], reporter_user_id: p[1], guild_id: p[2], content_hash: p[3], verdict: 'pending' }); return [{ insertId: db.reports.length }, []]; }
    if (/^UPDATE dm_spam_reports SET verdict/.test(q)) { db.reports.find((r) => r.id === p[2]).verdict = p[0]; return [{ affectedRows: 1 }, []]; }
    if (/FROM dm_spam_reports WHERE id = \? AND guild_id = \?/.test(q)) return [db.reports.filter((r) => r.id === p[0] && r.guild_id === p[1]), []];
    if (/FROM dm_spam_reports WHERE id = \?/.test(q)) return [db.reports.filter((r) => r.id === p[0]), []];
    if (/FROM dm_spam_reports WHERE reported_user_id = \? AND reporter_user_id = \?/.test(q)) {
        return [db.reports.filter((r) => r.reported_user_id === p[0] && r.reporter_user_id === p[1] && r.content_hash === p[2] && r.guild_id === p[3]), []];
    }
    if (/^INSERT INTO network_member_activity/.test(q)) { db.counted += 1; return [{}, []]; }
    if (/FROM dm_spam_reports WHERE reported_user_id = \?/.test(q)) {
        const counted = q.includes("'pending'") ? ['pending', 'confirmed'] : ['confirmed'];
        const rows = db.reports.filter((r) => r.reported_user_id === p[0] && counted.includes(r.verdict));
        return [q.includes('GROUP BY guild_id') ? [...new Set(rows.map((r) => r.guild_id))].map((g) => ({ guild_id: g, ids: rows.filter((r) => r.guild_id === g).map((r) => r.id).join(',') })) : rows, []];
    }
    if (/^INSERT INTO blacklisted_users/.test(q)) { db.listed.push(p[0]); return [{ insertId: 1 }, []]; }
    return [[], []];
};
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { createReport, setVerdict, handleReviewButton } = await import('../core/dm-spam-reports.js');
const report = (guildId, reporter, client = null) => createReport({ reporter: { id: reporter }, reported: { id: BAD }, guildId, content: `hello from ${reporter} in ${guildId}`, client });

test('reports nobody looked at put nobody on the shared list', async () => {
    reset();
    for (let i = 1; i <= 5; i++) assert.equal((await report(server(i), person(i))).ok, true);
    assert.deepEqual(db.listed, []);
});

test('one person reporting from many servers is one opinion, also when every report is confirmed', async () => {
    reset();
    for (let i = 1; i <= 4; i++) { const { reportId } = await report(server(i), person(1)); await setVerdict(reportId, 'confirmed', person(90 + i)); }
    assert.deepEqual(db.listed, []);
});

test('three servers, three members, all confirmed: listed; many members of one server are not enough', async () => {
    reset();
    for (let i = 1; i <= 4; i++) { const { reportId } = await report(server(1), person(i)); await setVerdict(reportId, 'confirmed', person(90)); }
    assert.deepEqual(db.listed, [], 'one server');
    const ids = [];
    for (let i = 2; i <= 3; i++) ids.push((await report(server(i), person(10 + i))).reportId);
    await setVerdict(ids[0], 'rejected', person(91));
    await setVerdict(ids[1], 'confirmed', person(92));
    assert.deepEqual(db.listed, [], 'a false positive does not count');
    await setVerdict(ids[0], 'confirmed', person(91));
    assert.deepEqual(db.listed, [BAD]);
});

test('no server can make one report enough', async () => {
    reset();
    db.configs.set(server(1), { guild_id: server(1), network_report_threshold: 1, network_report_window_hours: 72, dm_report_enabled: 1 });
    const { reportId } = await report(server(1), person(1));
    await setVerdict(reportId, 'confirmed', person(90));
    assert.deepEqual(db.listed, []);
});

test('the same report sent twice is one report: one card, counted once', async () => {
    reset();
    const sent = [];
    const own = { id: '100000000000000401', send: async () => { sent.push(1); } };
    const client = { guilds: { cache: new Map([[server(8), { channels: { cache: new Map([[own.id, own]]) } }]]) } };
    db.configs.set(server(8), { guild_id: server(8), dm_report_enabled: 1, dm_report_channel_id: own.id });
    const first = await report(server(8), person(1), client);
    assert.deepEqual(await report(server(8), person(1), client), first);
    await report(server(8), person(2), client);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual([db.reports.length, db.counted, sent.length], [2, 2, 2]);
});

test('a server that switched reports off takes none', async () => {
    reset();
    db.configs.set(server(7), { guild_id: server(7), dm_report_enabled: 0 });
    assert.deepEqual(await report(server(7), person(1)), { ok: false, reason: 'switched_off' });
    assert.equal(db.reports.length, 0);
});

test('the review card is posted only in a channel of the same server', async () => {
    reset();
    const sent = [];
    const channel = (id, guildId) => ({ id, guildId, send: async () => { sent.push(id); } });
    const own = channel('100000000000000401', server(8));
    const foreign = channel('100000000000000402', server(9));
    const client = {
        channels: { cache: new Map([[own.id, own], [foreign.id, foreign]]), fetch: async (id) => (id === foreign.id ? foreign : own) },
        guilds: { cache: new Map([[server(8), { channels: { cache: new Map([[own.id, own]]), fetch: async () => { throw new Error('not in this server'); } } }],
            [server(10), { channels: { cache: new Map(), fetch: async () => { throw new Error('not in this server'); } } }]]) },
    };
    db.configs.set(server(8), { guild_id: server(8), dm_report_enabled: 1, dm_report_channel_id: own.id });
    db.configs.set(server(10), { guild_id: server(10), dm_report_enabled: 1, dm_report_channel_id: foreign.id });
    await report(server(8), person(1), client);
    await report(server(10), person(2), client);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(sent, [own.id]);
});

test('only staff of the server the report was made in can decide with the buttons', async () => {
    reset();
    const { reportId } = await report(server(1), person(1));
    const press = async (guildId, ...flags) => {
        const said = [];
        const guild = { id: guildId, ownerId: person(99) };
        await handleReviewButton({
            customId: `dmsr:confirm:${reportId}`, guildId, guild, user: { id: person(50) }, message: { components: [], edit: async () => {} },
            member: { id: person(50), guild, permissions: new PermissionsBitField(flags), roles: { cache: new Map() } },
            reply: async (r) => { said.push(r.content); },
        });
        return { said: said[0], verdict: db.reports[0].verdict };
    };
    const member = await press(server(1));
    assert.match(member.said, /Only staff of this server/);
    assert.equal(member.verdict, 'pending');
    const elsewhere = await press(server(2), P.BanMembers);
    assert.equal(elsewhere.said, 'This report was not made in this server.');
    assert.equal(elsewhere.verdict, 'pending');
    assert.equal((await press(server(1), P.ModerateMembers)).verdict, 'confirmed');
});
